const ControlAmount = require("./controlAmountService");
const { postedOnlySql } = require("./reportRecognitionService");

// Phase 4F.1: AP Statement of Accounts / AP Subsidiary Ledger recognition of a
// REVERSED APV or CV (report-only; no stored record is read differently or
// changed).
//
// Both reports are party movement ledgers: an APV adds its AP control amount
// (credit) on its date, a CV removes what it SETTLED on the AP control
// account (debit) on its date. A reversal keeps the original Posted and adds
// a separate Posted JV (source_module APV_REVERSAL / CV_REVERSAL,
// source_reference_id = the original) dated the reversal date. These rows put
// the exact opposite of the original's own row on that date:
//   APV REVERSAL  debit  = the APV's AP control amount (same expression as
//                          its own credit row)
//   CV REVERSAL   credit = what the CV settled on the AP control account
//                          (same expression as its own debit row: the net of
//                          its AP control lines - every APV, partial payment
//                          and AP beginning balance it paid - never its gross
//                          when control lines exist)
// so a period before the reversal still shows the original (never rewritten),
// a period containing it shows both, and the balance after it is what the GL
// AP control account says (the reversing JV mirrors every original line).
//
// Unlike the memo reversal rows (memoReversalSql.js: a memo's signed party
// amount by memo_type), these reuse the APV / CV document expressions.
//
// Only the FIRST Posted reversal of an original is recognised (a legacy
// duplicate reversal - possible before Phase 4D - is not counted twice), and
// only while the original itself is Posted (a legacy original that was also
// voided is already gone from these reports - its reversal must not leave a
// phantom opposite row). The reversal JV inherits the original's branch, so
// the report's branch scope applies to it (postedOnlySql("arj")).

const ORIGINALS = {
  APV: {
    sourceModule: "APV_REVERSAL", header: "apv_headers", partyColumn: "supplier_id", label: "APV REVERSAL",
    agg: () => ControlAmount.aggregateSql("APV"),
    amount: () => ControlAmount.baseOriginalExpr("APV", "apv_headers", "ca"),
    side: "debit", sortOrder: 1,
  },
  CV: {
    sourceModule: "CV_REVERSAL", header: "cv_headers", partyColumn: "payee_id", label: "CV REVERSAL",
    agg: () => ControlAmount.aggregateSql("CV"),
    amount: () => ControlAmount.paymentSettledExpr("CV", "cv_headers.total_credit", "ca"),
    side: "credit", sortOrder: 2,
  },
};

// One UNION branch of reversal rows for `type` (APV | CV). Column list matches
// the report's own branches; `withDueDate` adds the statement's due_date column.
// Binds, in order: partyId, the date-filter parameters (dateSql), companyId.
function reversalBranchSql(type, { dateSql, withDueDate = false }) {
  const d = ORIGINALS[type];
  const amount = d.amount();
  const debit = d.side === "debit" ? amount : "0";
  const credit = d.side === "credit" ? amount : "0";
  return `
    SELECT
      arj.id, DATE_FORMAT(arj.transaction_date, '%Y-%m-%d') AS transaction_date,
      '${d.label}' AS source_type, arj.voucher_no AS reference_no, arj.id AS transaction_id,
      CONCAT('Reversal of ', ${d.header}.voucher_no) AS particulars,${withDueDate ? "\n      NULL AS due_date," : ""}
      ${debit} AS debit, ${credit} AS credit, ${d.sortOrder} AS sort_order
    FROM jv_headers arj
    JOIN ${d.header} ON ${d.header}.id = arj.source_reference_id AND ${d.header}.company_id = arj.company_id
    LEFT JOIN ${d.agg()} ca ON ca.doc_id = ${d.header}.id
    WHERE arj.source_module = '${d.sourceModule}' AND UPPER(${d.header}.status) = 'POSTED'
      AND arj.id = (SELECT MIN(r1.id) FROM jv_headers r1
                     WHERE r1.company_id = arj.company_id AND r1.source_module = '${d.sourceModule}'
                       AND r1.source_reference_id = arj.source_reference_id AND UPPER(r1.status) = 'POSTED')
      AND ${d.header}.${d.partyColumn} = ? AND arj.transaction_date ${dateSql} AND arj.company_id = ? AND ${postedOnlySql("arj")}`;
}

module.exports = { reversalBranchSql };
