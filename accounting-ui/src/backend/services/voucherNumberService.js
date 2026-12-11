const { HttpError } = require("../lib/httpError");

// Phase 7G: voucher/reference numbers are unique PER COMPANY, not globally.
// Different companies may legitimately use the same INV-0001 / CV-0001; the
// same company may not reuse one. The authoritative, concurrency-safe
// protection is the composite UNIQUE index each header table now carries
// (see phase7g_voucher_no_company_scope_migration.sql). This helper is the
// application-level pre-check that turns the common (non-race) case into a
// clean 409 instead of a raw ER_DUP_ENTRY.
//
// Manual numbering is preserved - voucher_no stays user-typed free text.
// This phase only changes SCOPE + duplicate protection, never introduces an
// auto-numbering scheme.

// Whitelisted module -> header table. `extraCol`/`extraVal` scope memo_headers
// (shared by Debit + Credit Memo) so DEBIT-0001 and CREDIT-0001 can coexist
// in one company while two DEBIT-0001 cannot.
const MODULE_TABLE = {
  INV: { table: "invoice_headers", label: "Invoice" },
  APV: { table: "apv_headers", label: "APV" },
  OR: { table: "or_headers", label: "OR" },
  CV: { table: "cv_headers", label: "CV" },
  JV: { table: "jv_headers", label: "JV" },
  PO: { table: "purchase_order_headers", label: "Purchase Order" },
  PCV: { table: "petty_cash_headers", label: "Petty Cash Voucher" },
  DM: { table: "memo_headers", label: "Debit Memo", extraCol: "memo_type", extraVal: "DEBIT" },
  CM: { table: "memo_headers", label: "Credit Memo", extraCol: "memo_type", extraVal: "CREDIT" },
  // Phase 7H: quotation numbers use their own column and are auto-generated,
  // so this pre-check almost never fires - it exists so the same 409
  // contract covers a concurrent-generation race alongside the DB
  // UNIQUE(company_id, quotation_no) backstop.
  QUOTATION: { table: "quotation_headers", label: "Quotation", numberCol: "quotation_no" },
};

// The ONE canonical transform, used by BOTH the duplicate pre-check and the
// header INSERT/UPDATE (see server.js) so the string the DB unique index
// compares is always the same one we checked. SQL NULL is preserved (CV/PO
// permit a null voucher_no); a non-null value is trimmed; "" stays "".
function normalizeVoucherNo(value) {
  if (value == null) return null;
  return String(value).trim();
}

// `conn` is the same transaction connection the insert/update will use.
// `excludeId` = the row being edited (skip self-conflict); null on create.
// A blank voucher number is not checked - it is not a meaningful number and
// this phase does not add a "voucher number required" rule.
async function assertVoucherNoUnique(conn, { module, companyId, voucherNo, excludeId = null }) {
  const cfg = MODULE_TABLE[module];
  if (!cfg) throw new Error(`assertVoucherNoUnique: unknown module "${module}"`);

  const vno = normalizeVoucherNo(voucherNo);
  if (!vno) return; // null or "" - not a meaningful number, nothing to check

  const numberCol = cfg.numberCol || "voucher_no";
  const where = ["company_id = ?", `${numberCol} = ?`];
  const params = [companyId, vno];
  if (cfg.extraCol) {
    where.push(`${cfg.extraCol} = ?`);
    params.push(cfg.extraVal);
  }
  if (excludeId != null && !Number.isNaN(Number(excludeId))) {
    where.push("id <> ?");
    params.push(Number(excludeId));
  }

  // cfg.table / cfg.extraCol come from the fixed whitelist above, never from
  // request input.
  const [rows] = await conn.query(
    `SELECT id FROM ${cfg.table} WHERE ${where.join(" AND ")} LIMIT 1`,
    params
  );
  if (rows.length) {
    throw new HttpError(
      409,
      `Voucher number ${vno} already exists for this company.`,
      "DUPLICATE_VOUCHER_NO"
    );
  }
}

// Uniform response for the race-condition backstop: a DB ER_DUP_ENTRY on a
// voucher-number composite index reaching the route's catch block. Returns
// true if it handled the error (a 409 was sent), false otherwise.
function handleVoucherDupError(err, res) {
  if (err && err.code === "ER_DUP_ENTRY") {
    res.status(409).json({
      message: "Voucher number already exists for this company.",
      code: "DUPLICATE_VOUCHER_NO",
    });
    return true;
  }
  return false;
}

// C2.5-2I: number prefixes the system uses for reversing JVs. A manually
// entered (or imported) JV must not use them, or it could take the number a
// later reversal needs. jv_headers.voucher_no compares with
// utf8mb4_0900_ai_ci (case-, accent- and width-insensitive), so the check
// folds the same way (NFKD, combining marks removed, upper case).
const RESERVED_JV_VOUCHER_PREFIXES = ["JV-REV-", "JV-REVID-", "JV-FXR-REV-"];
function foldForCompare(v) {
  return String(v).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}
function reservedJvVoucherPrefix(voucherNo) {
  const v = normalizeVoucherNo(voucherNo);
  if (!v) return null;
  const f = foldForCompare(v);
  return RESERVED_JV_VOUCHER_PREFIXES.find((p) => f.startsWith(p)) || null;
}
// storedVoucherNo: the JV's current number on an edit - a legacy Draft that
// already carries such a number may keep it (it is only refused when set or
// changed to a reserved number). Reading and reporting are never affected.
function assertNotReservedJvVoucherNo(voucherNo, { storedVoucherNo = null } = {}) {
  const prefix = reservedJvVoucherPrefix(voucherNo);
  if (!prefix) return;
  if (storedVoucherNo != null && normalizeVoucherNo(storedVoucherNo) === normalizeVoucherNo(voucherNo)) return;
  throw new HttpError(
    400,
    `Voucher numbers starting with ${prefix} are reserved for system reversing entries. Choose another voucher number.`,
    "RESERVED_VOUCHER_NUMBER"
  );
}

module.exports = {
  assertVoucherNoUnique, handleVoucherDupError, normalizeVoucherNo, MODULE_TABLE,
  RESERVED_JV_VOUCHER_PREFIXES, reservedJvVoucherPrefix, assertNotReservedJvVoucherNo,
};
