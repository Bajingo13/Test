// Phase C2.5-2B (FS-10) - server-side bank account number masking.
//
// Every response that carries a bank account number goes through one of
// these two helpers. The full number is returned ONLY by the audited reveal
// endpoint (POST /api/bank-codes/:id/reveal, FILESETUP.BANK_CODES /
// VIEW_SENSITIVE) - never in lists, details, prints, dashboards, AI tool
// output, logs, or as a hidden field next to the masked one.
//
//   missing / blank      -> ""
//   4 characters or less -> "****"         (the whole number would be the "last 4")
//   longer               -> "****" + last 4 characters
//
// The SQL fragment produces the same result inside a query, so a masked
// value can be selected directly and the raw column never reaches Node.

const MASK = "****";

function maskAccountNo(value) {
  if (value === null || value === undefined) return "";
  const s = String(value).trim();
  if (!s) return "";
  if (s.length <= 4) return MASK;
  return MASK + s.slice(-4);
}

// `column` must be a trusted, code-defined column reference (e.g. "bc.account_no").
function maskedAccountNoSql(column) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column)) {
    throw new Error(`maskedAccountNoSql: invalid column reference ${column}`);
  }
  const t = `TRIM(${column})`;
  return `(CASE WHEN ${column} IS NULL OR ${t} = '' THEN '' WHEN CHAR_LENGTH(${t}) <= 4 THEN '${MASK}' ELSE CONCAT('${MASK}', RIGHT(${t}, 4)) END)`;
}

module.exports = { MASK, maskAccountNo, maskedAccountNoSql };
