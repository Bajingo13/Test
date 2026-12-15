// Phase C2.5-2B (FS-10) - company-owned bank configurations.
//
// bank_codes.company_id is the owner (fs10_bank_company_ownership_migration.sql).
//   - Every read and write is scoped to ONE explicitly resolved company.
//     Super Admin and users of several companies must name it; a user of
//     exactly one company may omit it. CurrencyService's "lowest company"
//     fallback is deliberately NOT used here.
//   - A configuration with company_id NULL (legacy / unresolved) is invisible
//     and unusable to everyone until the ownership tooling assigns it.
//   - Branch visibility follows the linked GL account: a configuration whose
//     COA account is branch-only is visible only to users authorized for that
//     branch (same rule as the Chart of Accounts itself).
//   - Another company's id, an unassigned id, a hidden-branch id and a missing
//     id all get the same 404, so existence is never disclosed.
//   - Account numbers leave this module masked. The full number is returned
//     only by revealAccountNo (FILESETUP.BANK_CODES / VIEW_SENSITIVE, audited,
//     number never logged).
//   - Distinct companies may each own a configuration for the same shared GL
//     account: uniqueness is (company_id, coa_account_id) and
//     (company_id, bank_code). Ownership is never inferred from a GL account.
const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { logAudit } = require("../lib/audit");
const { maskAccountNo, maskedAccountNoSql, redactEmbeddedNumbers, redactBankCode, redactedLabelSql, redactedBankCodeSql, isRedactedEcho } = require("../lib/bankAccountMask");
// C2.5-2G: displayed bank labels have embedded account numbers redacted.
const shownCode = (row) => redactBankCode(row.bank_code, row.coa_code);
const BranchResolution = require("../lib/branchResolution");
const UserAccessService = require("./userAccessService");
const ActiveCompany = require("../lib/activeCompanyContext");

const NOT_FOUND = "Bank code not found";
const MAX = { bankCode: 50, bankName: 255, accountNo: 100, accountName: 255 };
const STATUSES = new Set(["ACTIVE", "INACTIVE"]);

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const present = (v) => v !== undefined && v !== null && v !== "";

// ---- company context --------------------------------------------------------

async function companyIdsFor(user, db = pool) {
  if (user?.roleCode === "SUPER_ADMIN") {
    const [rows] = await db.execute("SELECT id FROM companies ORDER BY id");
    return rows.map((r) => Number(r.id));
  }
  return (await UserAccessService.getAccessibleCompanyIds(user.id)).map(Number);
}

async function canUseCompany(user, companyId, db = pool) {
  if (!user || !companyId) return false;
  if (user.roleCode === "SUPER_ADMIN") {
    const [rows] = await db.execute("SELECT 1 FROM companies WHERE id = ? LIMIT 1", [companyId]);
    return rows.length > 0;
  }
  return UserAccessService.userHasCompanyAccess(user.id, companyId);
}

// The company a bank request works in. Explicit and permitted, never guessed:
//   companyId given  -> must exist and be one of the caller's companies (403 otherwise)
//   not given        -> only a non-Super-Admin user of exactly one company
//                       gets that company; everyone else 400 COMPANY_REQUIRED.
async function resolveBankCompany(user, explicitCompanyId, db = pool) {
  // AB-RELEASE-04C: an explicit companyId wins; else the company visibly selected
  // in the shared header (X-Active-Company) - validated exactly the same way.
  const requestedCompanyId = present(explicitCompanyId) ? explicitCompanyId : ActiveCompany.activeCompanyId();
  if (present(requestedCompanyId)) {
    const companyId = toId(requestedCompanyId);
    if (!companyId) throw new HttpError(400, "Select a valid company.", "COMPANY_REQUIRED");
    if (!(await canUseCompany(user, companyId, db))) {
      throw new HttpError(403, "You do not have access to this company", "COMPANY_FORBIDDEN");
    }
    return companyId;
  }
  if (user?.roleCode !== "SUPER_ADMIN") {
    const ids = await companyIdsFor(user, db);
    if (ids.length === 1) return ids[0];
    if (ids.length === 0) throw new HttpError(403, "You are not assigned to any company.", "COMPANY_FORBIDDEN");
  }
  throw new HttpError(400, "Select the company whose bank codes you want to work with.", "COMPANY_REQUIRED");
}

// ---- visibility -------------------------------------------------------------

// WHERE fragment (alias = bank_codes alias): owned by `companyId` and, when the
// linked COA account is branch-only, that branch is one the caller may see.
// `branchIds` = visibleBranchIds(user, companyId).
function visibilitySql(alias, companyId, branchIds) {
  const cid = toId(companyId);
  if (!cid) return { sql: "1 = 0", params: [] };
  const ids = (branchIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const hiddenBranch = ids.length ? `c.branch_id NOT IN (${ids.join(",")})` : "1 = 1";
  return {
    sql: `${alias}.company_id = ? AND NOT EXISTS (SELECT 1 FROM chart_of_accounts c WHERE c.id = ${alias}.coa_account_id AND c.branch_id IS NOT NULL AND ${hiddenBranch})`,
    params: [cid],
  };
}

// Branches whose branch-only GL accounts the user is AUTHORIZED for in this
// company (the Active Branch header only narrows what a page shows; it is not
// what a user may use - a document of another authorized branch may still
// use that branch's bank).
async function visibleBranchIds(user, companyId, db = pool) {
  return BranchResolution.authorizedBranchIds(user, companyId, db);
}

const LIST_COLUMNS = (alias) => `
  ${alias}.id,
  ${alias}.company_id AS companyId,
  ${redactedBankCodeSql(`${alias}.bank_code`, `${alias}.coa_code`)} AS bankCode,
  ${redactedLabelSql(`${alias}.bank_name`)} AS bankName,
  ${maskedAccountNoSql(`${alias}.account_no`)} AS accountNo,
  ${redactedLabelSql(`${alias}.account_name`)} AS accountName,
  ${alias}.coa_account_id AS coaAccountId,
  ${alias}.coa_code AS coaCode,
  ${alias}.status`;

async function listBankCodes(user, { companyId, status } = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  const vis = visibilitySql("bc", cid, await visibleBranchIds(user, cid, db));
  const params = [...vis.params];
  let statusSql = "";
  if (present(status)) {
    const s = String(status).toUpperCase();
    if (!STATUSES.has(s)) throw new HttpError(400, "Invalid status filter.");
    statusSql = " AND bc.status = ?";
    params.push(s);
  }
  const [rows] = await db.execute(
    `SELECT ${LIST_COLUMNS("bc")} FROM bank_codes bc WHERE ${vis.sql}${statusSql} ORDER BY bc.bank_code ASC, bc.id ASC`,
    params
  );
  return { companyId: cid, rows };
}

// Raw row (full number included) for internal use only - callers must never
// return `account_no` to a client.
async function loadVisibleRow(user, id, companyId, db = pool, { forUpdate = false } = {}) {
  const bid = toId(id);
  if (!bid) throw new HttpError(404, NOT_FOUND, "BANK_CODE_NOT_FOUND");
  const vis = visibilitySql("bc", companyId, await visibleBranchIds(user, companyId, db));
  const [rows] = await db.execute(
    `SELECT bc.* FROM bank_codes bc WHERE bc.id = ? AND ${vis.sql}${forUpdate ? " FOR UPDATE" : ""}`,
    [bid, ...vis.params]
  );
  if (!rows[0]) throw new HttpError(404, NOT_FOUND, "BANK_CODE_NOT_FOUND");
  return rows[0];
}

function toPublic(row) {
  return {
    id: row.id,
    companyId: row.company_id,
    bankCode: shownCode(row),
    bankName: redactEmbeddedNumbers(row.bank_name),
    accountNo: maskAccountNo(row.account_no),
    accountName: redactEmbeddedNumbers(row.account_name),
    coaAccountId: row.coa_account_id,
    coaCode: row.coa_code,
    status: row.status,
  };
}

async function getBankCode(user, id, { companyId } = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  return toPublic(await loadVisibleRow(user, id, cid, db));
}

// ---- sensitive reveal -------------------------------------------------------

// Route-level authorizePermission(FILESETUP.BANK_CODES, VIEW_SENSITIVE) runs
// first. The audit row records WHO revealed WHICH configuration - never the
// number itself (not even masked digits beyond what lists already show).
async function revealAccountNo(user, id, { companyId } = {}, meta = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  const row = await loadVisibleRow(user, id, cid, db);
  await logAudit(db, {
    module: "FILESETUP.BANK_CODES",
    entityType: "bank_code",
    entityId: row.id,
    action: "BANK_ACCOUNT_REVEAL",
    description: `Revealed full account number of bank code ${shownCode(row) || row.id}`,
    user: { ...user, ...meta },
    companyId: cid,
  });
  // VIEW_SENSITIVE also reveals the unredacted labels (C2.5-2G)
  return { id: row.id, accountNo: row.account_no ? String(row.account_no) : "", bankName: row.bank_name ?? "", accountName: row.account_name ?? "", bankCode: row.bank_code ?? "" };
}

// ---- create / update / delete ----------------------------------------------

function cleanText(value, field, label, { required = false } = {}) {
  const s = value === undefined || value === null ? "" : String(value).trim();
  if (required && !s) throw new HttpError(400, `${label} is required.`, "VALIDATION_ERROR");
  // C2.5-2G: a redacted label ("****1234") must never be stored as a value
  if (field !== "accountNo" && s.includes("****")) throw new HttpError(400, `${label} contains a masked value; reveal the original or type the full value.`, "VALIDATION_ERROR");
  if (s.length > MAX[field]) throw new HttpError(400, `${label} must be ${MAX[field]} characters or fewer.`, "VALIDATION_ERROR");
  return s;
}

function cleanAccountNo(value) {
  const s = cleanText(value, "accountNo", "Account number");
  // A masked placeholder (e.g. "****1234") must never be stored as the number.
  if (s.includes("*")) throw new HttpError(400, "Enter the full account number (masked values cannot be saved).", "VALIDATION_ERROR");
  return s;
}

function cleanStatus(value) {
  if (!present(value)) return "ACTIVE";
  const s = String(value).toUpperCase();
  if (!STATUSES.has(s)) throw new HttpError(400, "Status must be ACTIVE or INACTIVE.", "VALIDATION_ERROR");
  return s;
}

function duplicateError(err) {
  if (err && err.code === "ER_DUP_ENTRY") {
    return new HttpError(409, "This company already has a bank code with that code or Chart of Accounts link.", "BANK_CODE_DUPLICATE");
  }
  return err;
}

async function createBankCode(user, body = {}, meta = {}, db = pool) {
  const cid = await resolveBankCompany(user, body.companyId, db);
  // C2.5-2E: no new configurations while this company's ownership is incomplete
  await require("./bankingReadinessService").assertBankingReady(db, cid);
  const data = {
    bankCode: cleanText(body.bankCode, "bankCode", "Bank code", { required: true }),
    bankName: cleanText(body.bankName, "bankName", "Bank name"),
    accountNo: cleanAccountNo(body.accountNo),
    accountName: cleanText(body.accountName, "accountName", "Account name"),
    status: cleanStatus(body.status),
  };
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    let result;
    try {
      [result] = await conn.execute(
        `INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [cid, data.bankCode, data.bankName, data.accountNo, data.accountName, data.status]
      );
    } catch (err) {
      throw duplicateError(err);
    }
    await logAudit(conn, {
      module: "FILESETUP.BANK_CODES",
      entityType: "bank_code",
      entityId: result.insertId,
      action: "CREATE",
      description: `Created bank code ${redactBankCode(data.bankCode, null)}`,
      afterData: { bankCode: redactBankCode(data.bankCode, null), bankName: redactEmbeddedNumbers(data.bankName), accountName: redactEmbeddedNumbers(data.accountName), status: data.status, accountNoSet: data.accountNo !== "" },
      user: { ...user, ...meta },
      companyId: cid,
    });
    await conn.commit();
    return { id: result.insertId, companyId: cid };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// The stored account number is changed ONLY when the request says so
// (replaceAccountNo: true + accountNo). Without the flag any accountNo in the
// body - typically the masked value the form was loaded with - is ignored.
async function updateBankCode(user, id, body = {}, meta = {}, db = pool) {
  const cid = await resolveBankCompany(user, body.companyId, db);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const before = await loadVisibleRow(user, id, cid, conn, { forUpdate: true });
    const replace = body.replaceAccountNo === true;
    const data = {
      // C2.5-2G: a form that sends back the DISPLAYED (redacted) label keeps the stored one
      bankCode: body.bankCode === undefined || isRedactedEcho(body.bankCode, before.bank_code, (v) => redactBankCode(v, before.coa_code)) ? before.bank_code : cleanText(body.bankCode, "bankCode", "Bank code", { required: true }),
      bankName: body.bankName === undefined || isRedactedEcho(body.bankName, before.bank_name) ? before.bank_name : cleanText(body.bankName, "bankName", "Bank name"),
      accountName: body.accountName === undefined || isRedactedEcho(body.accountName, before.account_name) ? before.account_name : cleanText(body.accountName, "accountName", "Account name"),
      status: body.status === undefined ? before.status : cleanStatus(body.status),
      accountNo: replace ? cleanAccountNo(body.accountNo) : before.account_no,
    };
    try {
      await conn.execute(
        `UPDATE bank_codes SET bank_code = ?, bank_name = ?, account_no = ?, account_name = ?, status = ?
          WHERE id = ? AND company_id = ?`,
        [data.bankCode, data.bankName, data.accountNo, data.accountName, data.status, before.id, cid]
      );
    } catch (err) {
      throw duplicateError(err);
    }
    await logAudit(conn, {
      module: "FILESETUP.BANK_CODES",
      entityType: "bank_code",
      entityId: before.id,
      action: "UPDATE",
      description: `Updated bank code ${redactBankCode(data.bankCode, before.coa_code)}`,
      beforeData: { bankCode: shownCode(before), bankName: redactEmbeddedNumbers(before.bank_name), accountName: redactEmbeddedNumbers(before.account_name), status: before.status },
      afterData: {
        bankCode: redactBankCode(data.bankCode, before.coa_code),
        bankName: redactEmbeddedNumbers(data.bankName),
        accountName: redactEmbeddedNumbers(data.accountName),
        status: data.status,
        accountNoReplaced: replace && String(before.account_no || "") !== String(data.accountNo || ""),
      },
      user: { ...user, ...meta },
      companyId: cid,
    });
    await conn.commit();
    return { id: before.id, companyId: cid };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function deleteBankCode(user, id, { companyId } = {}, meta = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const row = await loadVisibleRow(user, id, cid, conn, { forUpdate: true });
    // or_headers / cv_headers have no foreign key to bank_codes; count every
    // referencing document regardless of company so a delete never strands one.
    const [[use]] = await conn.execute(
      `SELECT (SELECT COUNT(*) FROM or_headers WHERE bank_account_id = ?)
            + (SELECT COUNT(*) FROM cv_headers WHERE bank_account_id = ?) AS documents`,
      [row.id, row.id]
    );
    if (Number(use.documents) > 0) {
      throw new HttpError(409, `This bank code is used by ${use.documents} document(s) and cannot be deleted. Set it to Inactive instead.`, "BANK_CODE_IN_USE");
    }
    try {
      await conn.execute("DELETE FROM bank_codes WHERE id = ? AND company_id = ?", [row.id, cid]);
    } catch (err) {
      if (err.code === "ER_ROW_IS_REFERENCED_2") {
        throw new HttpError(409, "This bank code is used by a bank reconciliation or deposit slip and cannot be deleted. Set it to Inactive instead.", "BANK_CODE_IN_USE");
      }
      throw err;
    }
    await logAudit(conn, {
      module: "FILESETUP.BANK_CODES",
      entityType: "bank_code",
      entityId: row.id,
      action: "DELETE",
      description: `Deleted bank code ${shownCode(row) || row.id}`,
      beforeData: { bankCode: shownCode(row), bankName: redactEmbeddedNumbers(row.bank_name), accountName: redactEmbeddedNumbers(row.account_name), status: row.status },
      user: { ...user, ...meta },
      companyId: cid,
    });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// ---- explicit "Sync Bank Configuration from COA" ---------------------------
//
// Replaces the old automatic COA-save side effect. Affects ONLY the chosen
// company's own configurations:
//   create      - a BANK / CASH account the company can see that it has no
//                 configuration for (new row owned by the company)
//   updateCode  - an owned configuration whose linked COA code changed
//   reactivate  - an owned INACTIVE configuration linked to a BANK / CASH account
//   deactivate  - an owned ACTIVE configuration whose linked account is no
//                 longer BANK / CASH
// skipped (no change, reported):
//   unassigned  - an unassigned (legacy) configuration already references the
//                 account: ownership must be resolved first; never duplicated
//   codeTaken   - the company already uses that bank code for another config
// Another company's configurations are never read into the plan.

async function buildSyncPlan(user, companyId, db) {
  const branchIds = await visibleBranchIds(user, companyId, db);
  const [accounts] = await db.execute(
    `SELECT ca.id, ca.code, ca.title
       FROM chart_of_accounts ca
      WHERE EXISTS (SELECT 1 FROM coa_validations v WHERE v.coa_id = ca.id AND v.validation_name = 'BANK / CASH')
        AND ${BranchResolution.setupVisibilitySql("ca", branchIds)}
      ORDER BY ca.code, ca.id`
  );
  const vis = visibilitySql("bc", companyId, branchIds);
  const [owned] = await db.execute(
    `SELECT bc.id, bc.bank_code, bc.coa_account_id, bc.coa_code, bc.status,
            ca.code AS current_code,
            EXISTS (SELECT 1 FROM coa_validations v WHERE v.coa_id = bc.coa_account_id AND v.validation_name = 'BANK / CASH') AS is_bank
       FROM bank_codes bc
       LEFT JOIN chart_of_accounts ca ON ca.id = bc.coa_account_id
      WHERE ${vis.sql} AND bc.coa_account_id IS NOT NULL`,
    vis.params
  );
  const [codeRows] = await db.execute("SELECT bank_code FROM bank_codes WHERE company_id = ?", [companyId]);
  const usedCodes = new Set(codeRows.map((r) => String(r.bank_code || "").toUpperCase()));
  const ownedByCoa = new Map(owned.map((r) => [Number(r.coa_account_id), r]));
  const accountIds = accounts.map((a) => Number(a.id));
  const unassignedCoa = new Set();
  if (accountIds.length) {
    const [rows] = await db.query("SELECT DISTINCT coa_account_id FROM bank_codes WHERE company_id IS NULL AND coa_account_id IN (?)", [accountIds]);
    rows.forEach((r) => unassignedCoa.add(Number(r.coa_account_id)));
  }

  const plan = { create: [], updateCode: [], reactivate: [], deactivate: [], skipped: [] };
  for (const a of accounts) {
    const mine = ownedByCoa.get(Number(a.id));
    if (mine) {
      if (mine.current_code && mine.coa_code !== mine.current_code) plan.updateCode.push({ id: mine.id, coaAccountId: a.id, bankCode: mine.bank_code, fromCoaCode: mine.coa_code, toCoaCode: mine.current_code });
      if (String(mine.status).toUpperCase() !== "ACTIVE") plan.reactivate.push({ id: mine.id, coaAccountId: a.id, bankCode: mine.bank_code, coaCode: mine.coa_code });
      continue;
    }
    if (unassignedCoa.has(Number(a.id))) {
      plan.skipped.push({ coaAccountId: a.id, coaCode: a.code, reason: "UNASSIGNED_CONFIGURATION_EXISTS" });
      continue;
    }
    if (usedCodes.has(String(a.code || "").toUpperCase())) {
      plan.skipped.push({ coaAccountId: a.id, coaCode: a.code, reason: "BANK_CODE_IN_USE" });
      continue;
    }
    usedCodes.add(String(a.code || "").toUpperCase());
    plan.create.push({ coaAccountId: a.id, coaCode: a.code, title: a.title });
  }
  for (const r of owned) {
    if (!Number(r.is_bank) && String(r.status).toUpperCase() === "ACTIVE") {
      plan.deactivate.push({ id: r.id, coaAccountId: r.coa_account_id, bankCode: r.bank_code, coaCode: r.coa_code });
    }
  }
  return plan;
}

// C2.5-2G: the plan as shown to the client (labels redacted); the raw plan
// is only used internally to apply it.
function publicPlan(plan) {
  const code = (e) => (e.bankCode === undefined ? {} : { bankCode: redactBankCode(e.bankCode, e.fromCoaCode ?? e.coaCode ?? null) });
  return {
    create: plan.create.map((e) => ({ ...e, title: redactEmbeddedNumbers(e.title) })),
    updateCode: plan.updateCode.map((e) => ({ ...e, ...code(e) })),
    reactivate: plan.reactivate.map((e) => ({ ...e, ...code(e) })),
    deactivate: plan.deactivate.map((e) => ({ ...e, ...code(e) })),
    skipped: plan.skipped,
  };
}

function summarize(plan) {
  return {
    create: plan.create.length,
    updateCode: plan.updateCode.length,
    reactivate: plan.reactivate.length,
    deactivate: plan.deactivate.length,
    skipped: plan.skipped.length,
  };
}

async function previewSyncFromCoa(user, { companyId } = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  const plan = await buildSyncPlan(user, cid, db);
  return { companyId: cid, summary: summarize(plan), plan: publicPlan(plan) };
}

async function applySyncFromCoa(user, { companyId } = {}, meta = {}, db = pool) {
  const cid = await resolveBankCompany(user, companyId, db);
  // C2.5-2E: the sync never claims or works around unresolved ownership
  await require("./bankingReadinessService").assertBankingReady(db, cid);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // Serialize concurrent syncs of the same company.
    await conn.execute("SELECT id FROM companies WHERE id = ? FOR UPDATE", [cid]);
    const plan = await buildSyncPlan(user, cid, conn);
    for (const c of plan.create) {
      await conn.execute(
        `INSERT INTO bank_codes (company_id, bank_code, bank_name, account_name, coa_account_id, coa_code, status)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')`,
        [cid, c.coaCode, c.title, c.title, c.coaAccountId, c.coaCode]
      );
    }
    for (const u of plan.updateCode) {
      await conn.execute("UPDATE bank_codes SET coa_code = ? WHERE id = ? AND company_id = ?", [u.toCoaCode, u.id, cid]);
    }
    for (const r of plan.reactivate) {
      await conn.execute("UPDATE bank_codes SET status = 'ACTIVE' WHERE id = ? AND company_id = ?", [r.id, cid]);
    }
    for (const d of plan.deactivate) {
      await conn.execute("UPDATE bank_codes SET status = 'INACTIVE' WHERE id = ? AND company_id = ?", [d.id, cid]);
    }
    const summary = summarize(plan);
    await logAudit(conn, {
      module: "FILESETUP.BANK_CODES",
      entityType: "bank_code",
      entityId: null,
      action: "SYNC_FROM_COA",
      description: `Synced bank configuration from Chart of Accounts: ${summary.create} created, ${summary.updateCode} code updates, ${summary.reactivate} reactivated, ${summary.deactivate} deactivated, ${summary.skipped} skipped`,
      afterData: {
        summary,
        createdCoaAccountIds: plan.create.map((c) => c.coaAccountId),
        updatedIds: plan.updateCode.map((u) => u.id),
        reactivatedIds: plan.reactivate.map((r) => r.id),
        deactivatedIds: plan.deactivate.map((d) => d.id),
        skipped: plan.skipped.map((s) => ({ coaAccountId: s.coaAccountId, reason: s.reason })),
      },
      user: { ...user, ...meta },
      companyId: cid,
    });
    await conn.commit();
    return { companyId: cid, summary, plan: publicPlan(plan) };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// ---- consumers (documents, reconciliation, deposits, statements) ------------

// A bank configuration a document of `companyId` may reference: owned by that
// company (unassigned / other-company ids are "not found"). When `user` is
// given, the linked GL account's branch must also be visible to that user.
// Returns { id, status, companyId } or throws 404 BANK_ACCOUNT_NOT_FOUND.
async function assertBankInCompany(db, bankAccountId, companyId, { user = null, requireActive = false } = {}) {
  const bid = toId(bankAccountId);
  const cid = toId(companyId);
  const notFound = () => new HttpError(404, "Bank account not found", "BANK_ACCOUNT_NOT_FOUND");
  if (!bid || !cid) throw notFound();
  let sql = "SELECT bc.id, bc.status, bc.company_id FROM bank_codes bc WHERE bc.id = ? AND bc.company_id = ?";
  const params = [bid, cid];
  if (user) {
    const vis = visibilitySql("bc", cid, await visibleBranchIds(user, cid, db));
    sql += ` AND ${vis.sql}`;
    params.push(...vis.params);
  }
  const [rows] = await db.execute(sql, params);
  const row = rows[0];
  if (!row) throw notFound();
  if (requireActive && String(row.status || "").toUpperCase() !== "ACTIVE") {
    throw new HttpError(400, "The selected bank account is inactive.", "BANK_ACCOUNT_INACTIVE");
  }
  return { id: row.id, status: row.status, companyId: row.company_id };
}

module.exports = {
  NOT_FOUND,
  resolveBankCompany,
  visibilitySql,
  visibleBranchIds,
  listBankCodes,
  getBankCode,
  revealAccountNo,
  createBankCode,
  updateBankCode,
  deleteBankCode,
  previewSyncFromCoa,
  applySyncFromCoa,
  assertBankInCompany,
  toPublic,
};
