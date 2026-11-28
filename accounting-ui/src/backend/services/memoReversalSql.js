const ControlAmount = require("./controlAmountService");
const { postedOnlySql } = require("./reportRecognitionService");

// Phase 4F: party-ledger recognition of a REVERSED Debit / Credit Memo.
//
// A memo is a party entry: AR / AP balances, statements, the subsidiary
// ledger, aging and the AP payables report read it straight from
// memo_headers (party_id / party_type), never from GL lines. Its reversal
// is a separate Posted JV (source_module MEMO_REVERSAL, source_reference_id
// = the memo, dated the reversal date; the memo itself stays Posted). The
// GL nets through that JV on its own; the party ledgers recognise it here,
// always AS OF the reversal date, so an earlier period is never rewritten:
//
//   movement consumers (statements, subsidiary ledger, AP payables): the
//     memo stays on its own date, and a "<TYPE> MEMO REVERSAL" row with the
//     exact opposite party amount appears on the reversal date
//     (reversalRowsSql) - a period before the reversal shows the memo, a
//     period containing it shows both, the balance after it nets to zero;
//   as-of document consumers (aging -> overdue, dashboard receivables /
//     payables): the memo is no longer an open item once the reversal is
//     dated on or before the as-of date (notReversedAsOfSql).
//
// The amount is the memo's own signed party amount (memoSignedBaseExpr on
// the memo row), negated - the reversal can never differ from what the memo
// added. The reversal JV carries the memo's branch, so the report's branch
// scope is applied to it (postedOnlySql("mrj")).

const SOURCE_MODULE = "MEMO_REVERSAL";

// Appended to a memo query aliased `h`; binds ONE extra parameter: the as-of date.
function notReversedAsOfSql(h = "h") {
  return ` AND NOT EXISTS (
    SELECT 1 FROM jv_headers mrev
     WHERE mrev.company_id = ${h}.company_id AND mrev.source_module = '${SOURCE_MODULE}'
       AND mrev.source_reference_id = ${h}.id AND UPPER(mrev.status) = 'POSTED'
       AND mrev.transaction_date <= ?)`;
}

// FROM / WHERE of the reversal rows for one party ledger. The memo row is
// aliased `memo` with its control aggregate `mma`; the reversal JV `mrj`.
// Binds, in order: partyId (when partyFilter), the date-filter parameters
// (dateSql), companyId.
function reversalFromWhereSql(ledger, { dateSql, partyTypeSql, partyFilter = true }) {
  return `FROM jv_headers mrj
    JOIN memo_headers memo ON memo.id = mrj.source_reference_id AND memo.company_id = mrj.company_id
    LEFT JOIN ${ControlAmount.memoAggregateSql(ledger)} mma ON mma.doc_id = memo.id
    WHERE mrj.source_module = '${SOURCE_MODULE}' AND UPPER(memo.status) = 'POSTED'
      ${partyFilter ? "AND memo.party_id = ?" : ""} AND memo.party_type = ${partyTypeSql}
      AND mrj.transaction_date ${dateSql} AND mrj.company_id = ? AND ${postedOnlySql("mrj")}`;
}

// The memo's signed party amount (DM +AR / -AP, CM -AR / +AP) on the memo
// row of reversalFromWhereSql; the reversal row carries its negation.
function memoSignedSql(ledger) {
  return ControlAmount.memoSignedBaseExpr(ledger, "memo", "mma");
}

module.exports = { SOURCE_MODULE, notReversedAsOfSql, reversalFromWhereSql, memoSignedSql };
