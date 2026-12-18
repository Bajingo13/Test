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

// ---------------------------------------------------------------------------
// C2.5-2G - account numbers EMBEDDED in bank labels.
//
// A number typed into a bank name, account name or bank code ("BDO Savings
// 1234-5678-90") would bypass account_no masking. These helpers redact such
// numbers in every DISPLAYED bank label. Stored data is never changed and no
// accounting value is involved: they apply only to bank_name, account_name
// and bank_code as they leave the server.
//
// Detection (context-aware):
//   - a run of 6 or more digits, optionally separated by single spaces,
//     dots, slashes or hyphens, not touching another digit
//       -> "****" + its last 4 digits    "BDO 1234-5678-90" -> "BDO ****7890"
//   - shorter numbers are kept ("Branch 2024", "Code 12345", "2 accts")
//   - a BANK CODE equal to its linked GL (COA) code is kept as is - GL codes
//     are 6-7 digits in production and are not account numbers
//   - only bank-label fields are passed through these helpers: GL codes,
//     voucher / document numbers, amounts and dates elsewhere are untouched
// Known false positives (acceptable - the audited reveal shows the original):
// an ISO date or a GL code typed INSIDE a bank name is also masked.
//
// The JavaScript and SQL versions use the same pattern and replacement and
// are tested against each other.
const EMBEDDED_NUMBER_PATTERN = "(?<![0-9])[0-9](?:[ ./-]?[0-9])+[ ./-]?([0-9])[ ./-]?([0-9])[ ./-]?([0-9])[ ./-]?([0-9])(?![0-9])";
const EMBEDDED_NUMBER_RE = new RegExp(EMBEDDED_NUMBER_PATTERN, "g");

function redactEmbeddedNumbers(value) {
  if (value === null || value === undefined) return value;
  return String(value).replace(EMBEDDED_NUMBER_RE, (_m, a, b, c, d) => `${MASK}${a}${b}${c}${d}`);
}

// A bank code equal to its linked GL code is a GL code, not an account number.
function redactBankCode(code, coaCode) {
  if (code === null || code === undefined) return code;
  if (coaCode !== null && coaCode !== undefined && String(code).trim() !== "" && String(code).trim() === String(coaCode).trim()) return code;
  return redactEmbeddedNumbers(code);
}

const COLUMN_REF = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
function assertColumn(column, fn) {
  if (!COLUMN_REF.test(column)) throw new Error(`${fn}: invalid column reference ${column}`);
}

// The SQL text must contain NO literal "?": mysql2's pool.query(sql, params)
// formats parameters client-side and would replace every "?" - including the
// ones inside this regex - with a parameter value. The pattern is therefore
// emitted with CHAR(63) in place of each "?" (identical regex, server side).
// (CHAR(63) alone is a BINARY string, which REGEXP_REPLACE refuses to mix
// with utf8mb4 text - hence USING utf8mb4.)
// AB-RELEASE-04H: all three REGEXP_REPLACE operands are converted explicitly to
// utf8mb4 / utf8mb4_bin. Plain literals took the CONNECTION collation (mysql2:
// utf8mb4_unicode_ci) while CHAR(63 USING utf8mb4) took utf8mb4's default
// (utf8mb4_0900_ai_ci); MySQL 8.4 rejected the mix ("Illegal mix of collations
// ... for operation 'regexp_replace'") for every bank_codes column, even on an
// empty table. With one explicit collation on every operand the result no longer
// depends on the server default, the connection collation or the column's own
// collation or character set. utf8mb4_bin exists on every MySQL version that has
// REGEXP_REPLACE, and a binary comparison is exact for this digits-and-separators
// pattern, so what is masked is unchanged.
const SQL_PATTERN_EXPR = `CONCAT(${EMBEDDED_NUMBER_PATTERN.split("?").map((part) => `_utf8mb4'${part}'`).join(", CHAR(63 USING utf8mb4), ")}) COLLATE utf8mb4_bin`;

// SQL: the displayed value of a bank name / account name column.
function redactedLabelSql(column) {
  assertColumn(column, "redactedLabelSql");
  return `REGEXP_REPLACE(CONVERT(${column} USING utf8mb4) COLLATE utf8mb4_bin, ${SQL_PATTERN_EXPR}, _utf8mb4'${MASK}$1$2$3$4' COLLATE utf8mb4_bin)`;
}

// SQL: the displayed bank code (kept when it equals the linked GL code).
function redactedBankCodeSql(codeColumn, coaCodeColumn) {
  assertColumn(codeColumn, "redactedBankCodeSql");
  assertColumn(coaCodeColumn, "redactedBankCodeSql");
  return `(CASE WHEN ${codeColumn} IS NOT NULL AND TRIM(${codeColumn}) <> '' AND TRIM(${codeColumn}) = TRIM(${coaCodeColumn}) THEN ${codeColumn} ELSE ${redactedLabelSql(codeColumn)} END)`;
}

// A displayed (redacted) label sent back unchanged by an edit form must not
// overwrite the stored value: true when `incoming` is exactly the redacted
// form of `stored` and differs from it.
function isRedactedEcho(incoming, stored, redactFn = redactEmbeddedNumbers) {
  if (incoming === undefined || incoming === null || stored === undefined || stored === null) return false;
  const shown = redactFn(String(stored));
  return shown !== String(stored) && String(incoming).trim() === String(shown).trim();
}

module.exports = {
  MASK,
  maskAccountNo,
  maskedAccountNoSql,
  EMBEDDED_NUMBER_PATTERN,
  redactEmbeddedNumbers,
  redactBankCode,
  redactedLabelSql,
  redactedBankCodeSql,
  isRedactedEcho,
};
