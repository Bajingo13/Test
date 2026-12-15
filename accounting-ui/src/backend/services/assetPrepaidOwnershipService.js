// AB-RELEASE-04E (FS-11): ownership reconciliation for fixed_assets and
// prepaid_accounts rows that have no company (company_id IS NULL).
//
// Shared by scripts/assetPrepaidOwnership.js (operator tool, dry-run by default)
// and the SUPER_ADMIN Unassigned Records view (routes/unassignedRecords.routes.js).
//
// Categories (deterministic; NEVER names, party names, amounts, dates or a shared
// chart account):
//   A  SINGLE_COMPANY   exactly one company exists            -> that company (company level)
//   B  BRANCH_COA       every chart code on the record resolves ONLY to branch-specific
//                       chart rows whose branches all belong to ONE company
//                                                             -> that company (+ the branch
//                                                                when they all share one)
//   C  AMBIGUOUS        no code, a shared chart row (branch_id NULL), codes pointing to
//                       several companies                     -> unassigned, owner decides
//   D  ORPHAN_CODE      a code that matches no chart row       -> unassigned, owner reviews
//
// assign(): one record, inside a transaction, only while it is still unowned (a
// change of an existing owner needs allowReassign + a reason - privileged, tool
// only). Company must exist; a branch must belong to that company. Every
// assignment writes asset_prepaid_ownership_log (old -> new, rule, actor, reason)
// and an audit_logs row (company = the new owner).
const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { logAudit } = require("../lib/audit");
const { KINDS } = require("../lib/assetPrepaidScope");

const TABLES = ["fixed_assets", "prepaid_accounts"];
const CODE_COLUMNS = { fixed_assets: ["asset_account_code"], prepaid_accounts: ["account_code", "expense_account_code"] };

async function assertSchema(db = pool) {
  const [rows] = await db.query(
    "SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'company_id' AND TABLE_NAME IN ('fixed_assets', 'prepaid_accounts')"
  );
  const [[log]] = await db.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_prepaid_ownership_log'");
  if (rows.length !== 2 || !log.n) {
    throw new Error("fixed_assets/prepaid_accounts ownership columns are missing - apply fs11_fixed_asset_prepaid_company_ownership_migration.sql first.");
  }
}

function summaryOf(table, row) {
  return table === "fixed_assets"
    ? { code: row.asset_code, name: row.asset_name, category: row.category, date: row.acquisition_date, amount: row.acquisition_cost, status: row.status, codes: { asset: row.asset_account_code } }
    : { code: row.prepaid_code, name: row.description, party: row.party_name, date: row.start_date, amount: row.amount, status: row.status, codes: { prepaid: row.account_code, expense: row.expense_account_code } };
}

// Evidence for one record from its chart codes (category B / C / D).
async function chartEvidence(db, table, row) {
  const codes = [...new Set(CODE_COLUMNS[table].map((c) => String(row[c] ?? "").trim()).filter(Boolean))];
  if (!codes.length) return { category: "C", reason: "no account code on the record", codes: [] };
  const companies = new Set();
  const branches = new Set();
  const detail = [];
  for (const code of codes) {
    const [hits] = await db.execute(
      "SELECT c.id, c.branch_id, b.company_id FROM chart_of_accounts c LEFT JOIN branches b ON b.id = c.branch_id WHERE TRIM(c.code) = ?",
      [code]
    );
    detail.push({ code, rows: hits.map((h) => ({ coaId: h.id, branchId: h.branch_id, companyId: h.company_id })) });
    if (!hits.length) return { category: "D", reason: `account code ${code} matches no chart of accounts row`, codes: detail };
    if (hits.some((h) => h.branch_id === null)) {
      return { category: "C", reason: `account code ${code} is a shared chart account (no ownership evidence)`, codes: detail };
    }
    for (const h of hits) {
      companies.add(Number(h.company_id));
      branches.add(Number(h.branch_id));
    }
  }
  if (companies.size !== 1) return { category: "C", reason: "account codes belong to branches of several companies", codes: detail };
  const companyId = [...companies][0];
  return {
    category: "B",
    reason: "every account code is branch-specific to one company",
    proposal: { companyId, branchId: branches.size === 1 ? [...branches][0] : null },
    codes: detail,
  };
}

// Every unowned record with its category and (for A / B) a proposal. Read-only.
async function classify(db = pool) {
  await assertSchema(db);
  const [companies] = await db.query("SELECT id, name FROM companies ORDER BY id");
  const out = [];
  for (const table of TABLES) {
    const [rows] = await db.query(`SELECT * FROM ${table} WHERE company_id IS NULL ORDER BY id`);
    for (const row of rows) {
      let ev;
      if (companies.length === 1) {
        ev = { category: "A", reason: "exactly one company exists", proposal: { companyId: Number(companies[0].id), branchId: null } };
      } else if (companies.length === 0) {
        ev = { category: "C", reason: "no company exists yet - create the company first" };
      } else {
        ev = await chartEvidence(db, table, row);
      }
      out.push({ table, id: row.id, ...summaryOf(table, row), branchId: row.branch_id, ...ev });
    }
  }
  return { companies: companies.map((c) => ({ id: Number(c.id), name: c.name })), records: out };
}

function countByCategory(records) {
  const c = { A: 0, B: 0, C: 0, D: 0 };
  for (const r of records) c[r.category] += 1;
  return c;
}

// Assign one record. actor = { user (req.user-like, may be null), label, ipAddress?, userAgent? }.
async function assign(db, { table, id, companyId, branchId = null, rule, actor, reason = null, allowReassign = false }) {
  if (!TABLES.includes(table)) throw new HttpError(400, "Unknown record type.", "OWNERSHIP_TABLE_INVALID");
  const recordId = Number(id);
  const company = Number(companyId);
  if (!Number.isInteger(recordId) || recordId <= 0) throw new HttpError(400, "Invalid record.", "OWNERSHIP_RECORD_INVALID");
  if (!Number.isInteger(company) || company <= 0) throw new HttpError(400, "Select a company.", "OWNERSHIP_COMPANY_REQUIRED");
  const branch = branchId === null || branchId === undefined || branchId === "" ? null : Number(branchId);
  if (branch !== null && (!Number.isInteger(branch) || branch <= 0)) throw new HttpError(400, "Invalid branch.", "OWNERSHIP_BRANCH_INVALID");
  if (!rule) throw new Error("rule is required");

  const conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
  const own = conn !== db;
  try {
    if (own) await conn.beginTransaction();
    const [[co]] = await conn.execute("SELECT id FROM companies WHERE id = ?", [company]);
    if (!co) throw new HttpError(404, "Company not found.", "OWNERSHIP_COMPANY_NOT_FOUND");
    if (branch !== null) {
      const [[b]] = await conn.execute("SELECT id, company_id FROM branches WHERE id = ?", [branch]);
      if (!b) throw new HttpError(404, "Branch not found.", "OWNERSHIP_BRANCH_NOT_FOUND");
      if (Number(b.company_id) !== company) throw new HttpError(400, "That branch belongs to another company.", "BRANCH_COMPANY_MISMATCH");
    }
    const [[row]] = await conn.execute(`SELECT * FROM ${table} WHERE id = ? FOR UPDATE`, [recordId]);
    if (!row) throw new HttpError(404, `${KINDS[table].label} not found.`, "OWNERSHIP_RECORD_NOT_FOUND");
    if (row.company_id !== null) {
      if (!allowReassign) throw new HttpError(409, "This record already has an owner; it is not unassigned.", "OWNERSHIP_ALREADY_ASSIGNED");
      if (!reason || !String(reason).trim()) throw new HttpError(400, "A reason is required to change an existing owner.", "OWNERSHIP_REASON_REQUIRED");
    }
    await conn.execute(`UPDATE ${table} SET company_id = ?, branch_id = ?, updated_at = updated_at WHERE id = ?`, [company, branch, recordId]);
    await conn.execute(
      `INSERT INTO asset_prepaid_ownership_log (table_name, record_id, old_company_id, new_company_id, old_branch_id, new_branch_id, rule, actor_user_id, actor_label, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [table, recordId, row.company_id, company, row.branch_id, branch, rule, actor?.user?.id ?? null, actor?.label || actor?.user?.username || null, reason]
    );
    const kind = KINDS[table];
    await logAudit(conn, {
      module: kind.module,
      entityType: kind.entityType,
      entityId: recordId,
      action: row.company_id === null ? "ASSIGN_OWNER" : "REASSIGN_OWNER",
      description: `${kind.label} ${row[kind.codeCol] || `#${recordId}`} ownership ${row.company_id === null ? "assigned" : "changed"} (${rule})`,
      beforeData: { company_id: row.company_id, branch_id: row.branch_id },
      afterData: { company_id: company, branch_id: branch, rule, reason },
      user: actor?.user || (actor?.label ? { id: null, username: actor.label } : null),
      ipAddress: actor?.ipAddress || null,
      userAgent: actor?.userAgent || null,
      companyId: company,
    });
    if (own) await conn.commit();
    return { table, id: recordId, before: { companyId: row.company_id, branchId: row.branch_id }, after: { companyId: company, branchId: branch }, rule };
  } catch (err) {
    if (own) await conn.rollback().catch(() => {});
    throw err;
  } finally {
    if (own) conn.release();
  }
}

module.exports = { TABLES, assertSchema, classify, countByCategory, assign, chartEvidence };
