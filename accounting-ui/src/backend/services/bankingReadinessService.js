// Phase C2.5-2E (FS-10) - banking readiness gate (fail closed).
//
// Bank ownership is complete for a company when NONE of its own documents
// (OR / CV headers, deposit slips, reconciliation sessions, import batches,
// statement lines) points at a bank configuration that is
//   - unassigned (bank_codes.company_id IS NULL), or
//   - owned by another company,
// and the FS-10 schema exists. Until then, BANKING WRITES for that company are
// refused (409 BANKING_NOT_READY): bank-linked OR / CV saves and postings,
// deposit slips, reconciliation sessions / imports / matching / adjustments /
// finalize, AI write actions, new bank configurations and the COA sync.
// Unrelated accounting (documents without a bank, JV, APV, invoices, reports,
// other companies) keeps working.
//
// It only REPORTS. It never assigns, copies or re-points anything - ownership
// is decided by a person with scripts/bankOwnership.js. Diagnostics never
// contain a full account number (masked only), and another company's bank is
// described without its identity to non-Super-Admin users.
const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { maskAccountNo, redactBankCode } = require("../lib/bankAccountMask");

const REFERENCE_TABLES = [
  "or_headers",
  "cv_headers",
  "deposit_slips",
  "bank_recon_sessions",
  "bank_recon_import_batches",
  "bank_recon_statement_lines",
];
const NOT_READY_MESSAGE =
  "Banking is unavailable for this company until bank ownership is completed. An administrator can see what is outstanding under Bank Codes > Readiness.";

let schemaKnownReady = false; // the column is never removed by the app once present

async function schemaReady(db = pool) {
  if (schemaKnownReady) return true;
  const [rows] = await db.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND COLUMN_NAME = 'company_id' LIMIT 1"
  );
  schemaKnownReady = rows.length > 0;
  return schemaKnownReady;
}

async function presentTables(db) {
  const [rows] = await db.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)", [REFERENCE_TABLES]);
  return new Set(rows.map((r) => r.t));
}

// Blocking references of one company: [{ type, bankId, ownerCompanyId, table, count }]
async function companyBlockers(db, companyId) {
  const out = [];
  const present = await presentTables(db);
  for (const table of REFERENCE_TABLES) {
    if (!present.has(table)) continue;
    const [rows] = await db.query(
      `SELECT x.bank_account_id AS bankId, b.company_id AS ownerCompanyId, COUNT(*) AS n
         FROM ${table} x JOIN bank_codes b ON b.id = x.bank_account_id
        WHERE x.company_id = ? AND (b.company_id IS NULL OR b.company_id <> x.company_id)
        GROUP BY x.bank_account_id, b.company_id`,
      [companyId]
    );
    for (const r of rows) {
      out.push({
        type: r.ownerCompanyId === null ? "UNASSIGNED_BANK_REFERENCED" : "FOREIGN_BANK_REFERENCED",
        bankId: Number(r.bankId),
        ownerCompanyId: r.ownerCompanyId === null ? null : Number(r.ownerCompanyId),
        table,
        count: Number(r.n),
      });
    }
  }
  return out;
}

// { ready, reason, blockers }
async function companyReadiness(db, companyId) {
  if (!(await schemaReady(db))) return { ready: false, reason: "SCHEMA_NOT_MIGRATED", blockers: [] };
  const cid = Number(companyId);
  if (!Number.isInteger(cid) || cid <= 0) return { ready: true, reason: null, blockers: [] };
  const blockers = await companyBlockers(db, cid);
  return { ready: blockers.length === 0, reason: blockers.length ? "OWNERSHIP_INCOMPLETE" : null, blockers };
}

// Throws 409 BANKING_NOT_READY (no details - those are in the diagnostics).
async function assertBankingReady(db, companyId) {
  const r = await companyReadiness(db || pool, companyId);
  if (!r.ready) throw new HttpError(409, NOT_READY_MESSAGE, "BANKING_NOT_READY");
}

// Express middleware for routes whose access middleware already resolved the
// reconciliation session (req.reconSession.companyId). A legacy session with
// no company is left to its own (Super Admin) handling.
function requireBankingReady(req, res, next) {
  const companyId = req.reconSession?.companyId;
  if (!companyId) return next();
  assertBankingReady(pool, companyId)
    .then(() => next())
    .catch((err) => {
      if (err instanceof HttpError) return res.status(err.statusCode).json({ message: err.message, code: err.code });
      console.error("BANKING READINESS ERROR:", err && err.stack ? err.stack : err);
      return res.status(500).json({ message: "Failed to verify banking readiness" });
    });
}

// Administrator diagnostics for the given companies. `isSuperAdmin` decides
// whether another company's bank may be identified.
async function diagnostics(db, companyIds, { isSuperAdmin = false } = {}) {
  const schema = (await schemaReady(db)) ? "MIGRATED" : "LEGACY";
  const ids = [...new Set(companyIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const [companies] = ids.length ? await db.query("SELECT id, name FROM companies WHERE id IN (?)", [ids]) : [[]];
  const nameOf = new Map(companies.map((c) => [Number(c.id), c.name]));
  if (schema === "LEGACY") {
    return {
      status: "NOT_READY",
      schema,
      companies: ids.map((id) => ({ companyId: id, name: nameOf.get(id) || null, ready: false, reason: "SCHEMA_NOT_MIGRATED", blockers: [] })),
      guidance: "Apply fs10_bank_company_ownership_migration.sql, then resolve ownership with scripts/bankOwnership.js.",
    };
  }
  const result = [];
  for (const id of ids) {
    const blockers = await companyBlockers(db, id);
    const bankIds = [...new Set(blockers.map((b) => b.bankId))];
    const [banks] = bankIds.length ? await db.query("SELECT id, bank_code AS code, coa_code AS coa, account_no AS acct FROM bank_codes WHERE id IN (?)", [bankIds]) : [[]];
    const bankOf = new Map(banks.map((b) => [Number(b.id), b]));
    const grouped = new Map();
    for (const b of blockers) {
      const key = `${b.type}:${b.bankId}`;
      if (!grouped.has(key)) {
        const bank = bankOf.get(b.bankId) || {};
        const identify = b.type === "UNASSIGNED_BANK_REFERENCED" || isSuperAdmin;
        grouped.set(key, {
          type: b.type,
          bankId: identify ? b.bankId : null,
          bankCode: identify ? redactBankCode(bank.code ?? null, bank.coa ?? null) : null,
          accountNoMasked: identify ? maskAccountNo(bank.acct) : null,
          ownerCompanyId: isSuperAdmin ? b.ownerCompanyId : null,
          references: {},
        });
      }
      grouped.get(key).references[b.table] = b.count;
    }
    result.push({ companyId: id, name: nameOf.get(id) || null, ready: blockers.length === 0, reason: blockers.length ? "OWNERSHIP_INCOMPLETE" : null, blockers: [...grouped.values()] });
  }
  const [[un]] = await db.query("SELECT COUNT(*) AS n FROM bank_codes WHERE company_id IS NULL");
  return {
    status: result.every((c) => c.ready) ? "READY" : "NOT_READY",
    schema,
    unassignedBankConfigurations: isSuperAdmin ? Number(un.n) : undefined,
    companies: result,
    guidance: result.every((c) => c.ready)
      ? "Bank ownership is complete for these companies."
      : "Resolve each listed bank with the reviewed ownership process (scripts/bankOwnership.js: diagnose, plan, dry run, execute). Nothing is assigned automatically.",
  };
}

// One-line boot summary (counts only; never blocks the boot, never assigns).
async function bootSummary(db = pool) {
  if (!(await schemaReady(db))) return "[banking-readiness] NOT READY - FS-10 schema missing; banking writes are refused.";
  const [rows] = await db.query("SELECT id FROM companies");
  let blocked = 0;
  for (const r of rows) if (!(await companyReadiness(db, r.id)).ready) blocked += 1;
  const [[un]] = await db.query("SELECT COUNT(*) AS n FROM bank_codes WHERE company_id IS NULL");
  return blocked
    ? `[banking-readiness] NOT READY for ${blocked} of ${rows.length} compan${rows.length === 1 ? "y" : "ies"} (${un.n} unassigned bank configuration(s)); banking writes for those companies are refused until ownership is resolved.`
    : `[banking-readiness] READY (${un.n} unassigned, unreferenced bank configuration(s)).`;
}

function resetSchemaCacheForTests() {
  schemaKnownReady = false;
}

module.exports = {
  REFERENCE_TABLES,
  NOT_READY_MESSAGE,
  schemaReady,
  companyReadiness,
  assertBankingReady,
  requireBankingReady,
  diagnostics,
  bootSummary,
  resetSchemaCacheForTests,
};
