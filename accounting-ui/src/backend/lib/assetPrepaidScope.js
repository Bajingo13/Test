// AB-RELEASE-04E (FS-11): company + branch scope for Fixed Assets and Prepaid
// Expenses. One place for the rules every one of the 14 routes applies:
//
//   company   - CurrencyService.resolveCompanyIdForWrite: explicit companyId,
//               else the header company (X-Active-Company), else only an
//               unambiguous company. Authorization is always checked (an explicit
//               companyId never overrides it); a missing company is never "all".
//   ownership - only rows with company_id = <resolved company>. Rows without an
//               owner (company_id NULL) are invisible here: they exist only in the
//               SUPER_ADMIN Unassigned Records view.
//   branch    - setup screens: the transaction visibility rule
//               (TransactionBranchEnforcement.visibleSql / canSee); reports: the
//               report branch rule (lib/reportBranchContext.predicate).
//               branch_id NULL = company-level record.
//   by id     - another company's / an unowned / an invisible record answers 404,
//               exactly like an unknown id (existence is never confirmed).
//
// Calculations are untouched: only WHERE clauses and the owner columns change.
const pool = require("../db");
const { HttpError } = require("./httpError");
const CurrencyService = require("../services/currencyService");
const TxBranch = require("../services/transactionBranchEnforcement");
const TransactionBranchService = require("../services/transactionBranchService");
const BranchResolution = require("./branchResolution");
const ActiveBranch = require("./activeBranchContext");
const ReportBranch = require("./reportBranchContext");
const { logAudit } = require("./audit");

const KINDS = {
  fixed_assets: { label: "Fixed asset", module: "FILESETUP.FIXED_ASSETS", entityType: "FIXED_ASSET", codeCol: "asset_code", nameCol: "asset_name" },
  prepaid_accounts: { label: "Prepaid account", module: "FILESETUP.PREPAID_ACCOUNTS", entityType: "PREPAID_ACCOUNT", codeCol: "prepaid_code", nameCol: "description" },
};

const present = (v) => v !== undefined && v !== null && String(v).trim() !== "";

// The company of a request (query or body companyId, else header, else unambiguous).
async function companyFor(req) {
  const explicit = present(req.query?.companyId) ? req.query.companyId : req.body?.companyId;
  return CurrencyService.resolveCompanyIdForWrite(req.user, explicit);
}

// Setup screens: SQL predicate on alias for the rows this user may see.
async function setupVisibleSql(req, companyId, alias) {
  return TxBranch.visibleSql(req.user, companyId, alias);
}

// Reports: the request's report branch predicate ("" when unrestricted).
function reportBranchSql(alias) {
  const p = ReportBranch.predicate(alias);
  return p ? ` AND ${p}` : "";
}

// The branch a NEW record is stored under:
//   - an explicit branchId: must be an authorized branch of the company;
//   - else the header's active branch, when it belongs to the company;
//   - else company level (NULL) for users who see every branch of the company;
//   - else (branch-restricted user) their single active branch, or 400.
async function branchForCreate(req, companyId, db = pool) {
  if (present(req.body?.branchId)) {
    return TransactionBranchService.resolveTransactionBranch(req.user, companyId, req.body.branchId, db);
  }
  const active = ActiveBranch.requestedBranchId();
  if (active && (await ActiveBranch.branchCompany(active)) === Number(companyId)) {
    return TransactionBranchService.resolveTransactionBranch(req.user, companyId, active, db);
  }
  if (req.user?.roleCode === "SUPER_ADMIN") return null;
  const authorized = await BranchResolution.authorizedBranchIds(req.user, companyId, db);
  const [[all]] = await db.execute("SELECT COUNT(*) AS n FROM branches WHERE company_id = ?", [companyId]);
  if (authorized.length === Number(all.n)) return null;
  return TxBranch.resolveCreateBranch(db, req.user, { companyId, requestedBranchId: undefined });
}

// A record of this company the user may see, locked for update when `forUpdate`;
// 404 otherwise (unknown, another company's, unowned, or another branch's).
async function loadOwned(db, req, table, id, companyId, { forUpdate = false } = {}) {
  const kind = KINDS[table];
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, `${kind.label} not found`);
  const [rows] = await db.execute(`SELECT * FROM ${table} WHERE id = ? AND company_id = ?${forUpdate ? " FOR UPDATE" : ""}`, [n, companyId]);
  const row = rows[0];
  if (!row || (await TxBranch.canSee(req.user, companyId, row.branch_id, db)) !== true) {
    throw new HttpError(404, `${kind.label} not found`);
  }
  return row;
}

// For an update: keep the stored branch unless a new branchId is given (validated).
async function branchForUpdate(req, companyId, existing, db = pool) {
  if (!Object.prototype.hasOwnProperty.call(req.body || {}, "branchId")) return existing.branch_id;
  if (!present(req.body.branchId)) {
    // moving a record to company level needs the same authority as creating one there
    const authorized = req.user?.roleCode === "SUPER_ADMIN" ? null : await BranchResolution.authorizedBranchIds(req.user, companyId, db);
    const [[all]] = await db.execute("SELECT COUNT(*) AS n FROM branches WHERE company_id = ?", [companyId]);
    if (authorized && authorized.length !== Number(all.n)) throw new HttpError(403, "Only a user of every branch can make this a company-level record.", "BRANCH_ACCESS_DENIED");
    return null;
  }
  return TransactionBranchService.resolveTransactionBranch(req.user, companyId, req.body.branchId, db);
}

// Audit row for a successful create / update / delete (inside the write's transaction).
// Values are the record's own register fields (no secrets exist in these tables).
async function audit(db, req, table, { action, id, companyId, before = null, after = null }) {
  const kind = KINDS[table];
  const ref = (after || before || {})[kind.codeCol] || `#${id}`;
  await logAudit(db, {
    module: kind.module,
    entityType: kind.entityType,
    entityId: id,
    action,
    description: `${kind.label} ${ref} ${action === "CREATE" ? "created" : action === "UPDATE" ? "updated" : "deleted"}`,
    beforeData: before,
    afterData: after,
    user: req.user,
    ipAddress: req.ip || null,
    userAgent: (typeof req.get === "function" && req.get("user-agent")) || null,
    companyId,
  });
}

module.exports = { KINDS, companyFor, setupVisibleSql, reportBranchSql, branchForCreate, branchForUpdate, loadOwned, audit };
