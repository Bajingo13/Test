const pool = require("../db");
const { postedOnlySql } = require("./reportRecognitionService");
const ControlAmount = require("./controlAmountService");
const MemoReversal = require("./memoReversalSql"); // Phase 4F

// AP List of Payables and Payments - a period, multi-supplier summary, the
// AP structural mirror of AR Billings & Collections (ArBillingsCollections
// Service.js). Deliberately NOT a copy of that file's approach for the
// Payments figure, because AP genuinely differs from AR here (see below) -
// per this task's own instruction not to assume the AR implementation can
// simply be copied.
//
// PAYABLES: the APV's AP control amount (controlAmountService - P0 TC1-062;
// previously apv_headers.total_credit), transaction_date-ranged, filtered
// with the EXACT VOID/CANCELLED + reversal-JV exclusion
// agingReportService.js's own AP branch already established (mirrored
// verbatim below, not imported - AgingReportService's exported functions
// are as-of-date snapshot tools and cannot directly serve a period range,
// so this file is not calling into it, but the correctness predicate text
// is kept byte-identical on purpose so the two never silently drift
// apart). agingReportService.js itself is NOT modified.
//
// PAYMENTS: transaction_applications (source_type IN ('APV','AP_BEGINNING'),
// applied_type='CV'), NOT a flat cv_headers.total_credit sum. This is the
// one deliberate divergence from AR Billings & Collections' flat-OR-total
// convention: Invoice/OR have no void/cancel/reverse lifecycle at all, so
// a flat total is always safe there. APV/CV DO have void/cancel/reverse -
// voidCancelService.js's unwindCvApplications DELETES a voided/cancelled/
// reversed CV's transaction_applications rows and rewrites the affected
// APV/AP_BEGINNING balance columns, so this reconstruction is naturally
// self-correcting for CV lifecycle events with no extra CV-status filter
// needed. A flat CV total would NOT self-correct (a reversed CV's own
// status column is left untouched by the reverse route) and would risk
// overstating Payments.
//
// Debit/Credit Memo direction is the confirmed OPPOSITE of AR (verified
// directly in the Subsidiary Ledger AP branch's own SUM(credit-debit)
// formula and its code comment): a Debit Memo DECREASES AP, a Credit Memo
// INCREASES AP.
//
// Ending Payable = Beginning Payable + Payables + Credit Memos - Payments
// - Debit Memos.

// APV recognition: Posted only (Draft / Cancelled / Void APVs are not
// payables - decided 2026-11-10). Phase 4F.2A: a reversed APV is no longer
// excluded from EVERY period (that rewrote periods before its reversal); it
// stays a payable on its own date and its reversal is a negative payable on
// the reversal date (fetchApvPayables), like the AP Statement (Phase 4F.1).
// Multi-Branch Phase C-2A: built per call so postedOnlySql() applies the
// report request's branch scope.

// The first Posted reversing JV of an original (a legacy duplicate is not
// counted twice), aliased rj; the caller requires the original to be Posted.
const firstReversalSql = (sourceModule) => `
      AND rj.source_module = '${sourceModule}' AND UPPER(rj.status) = 'POSTED'
      AND rj.id = (SELECT MIN(r1.id) FROM jv_headers r1
                    WHERE r1.company_id = rj.company_id AND r1.source_module = '${sourceModule}'
                      AND r1.source_reference_id = rj.source_reference_id AND UPPER(r1.status) = 'POSTED')
      AND ${postedOnlySql("rj")}`;

async function getSuppliersInScope({ companyId, partyId }) {
  if (partyId) {
    const [rows] = await pool.execute(
      "SELECT id, code, name FROM general_libraries WHERE id = ? AND company_id = ? AND party_type = 'SUPPLIER'",
      [partyId, companyId]
    );
    return rows;
  }

  const [rows] = await pool.execute(
    "SELECT id, code, name FROM general_libraries WHERE company_id = ? AND party_type = 'SUPPLIER' AND status = 'ACTIVE' ORDER BY code",
    [companyId]
  );
  return rows;
}

async function fetchApvPayables(companyId, to) {
  const [rows] = await pool.execute(
    `
    SELECT h.id, h.supplier_id AS party_id,
      DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS transaction_date,
      ${ControlAmount.baseOriginalExpr("APV", "h", "ca")} AS amount
    FROM apv_headers h
    LEFT JOIN ${ControlAmount.aggregateSql("APV")} ca ON ca.doc_id = h.id
    WHERE h.transaction_date <= ? AND h.company_id = ? AND ${postedOnlySql("h")}

    UNION ALL

    -- Phase 4F.2A: a reversed APV's reversal, a negative payable on the reversal date.
    SELECT h.id, h.supplier_id AS party_id,
      DATE_FORMAT(rj.transaction_date, '%Y-%m-%d') AS transaction_date,
      -${ControlAmount.baseOriginalExpr("APV", "h", "ca")} AS amount
    FROM jv_headers rj
    JOIN apv_headers h ON h.id = rj.source_reference_id AND h.company_id = rj.company_id
    LEFT JOIN ${ControlAmount.aggregateSql("APV")} ca ON ca.doc_id = h.id
    WHERE rj.transaction_date <= ? AND rj.company_id = ? AND UPPER(h.status) = 'POSTED'${firstReversalSql("APV_REVERSAL")}
    `,
    [to, companyId, to, companyId]
  );
  return rows;
}

async function fetchApBeginningPayables(companyId, to) {
  const [rows] = await pool.execute(
    `
    SELECT l.id, l.party_id,
      DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transaction_date,
      l.credit AS amount
    FROM arap_beginning_balance_lines l
    JOIN arap_beginning_balance_headers h ON h.id = l.header_id
    WHERE h.balance_type = ? AND h.balance_date <= ? AND h.company_id = ? AND ${postedOnlySql("h")}
    `,
    ["AP", to, companyId]
  );
  return rows;
}

async function fetchApvPayments(companyId, to) {
  const [rows] = await pool.execute(
    `
    SELECT ta.amount, DATE_FORMAT(ta.application_date, '%Y-%m-%d') AS application_date,
      apv.supplier_id AS party_id
    FROM transaction_applications ta
    JOIN apv_headers apv ON apv.id = ta.source_id
    JOIN cv_headers pay_cv ON pay_cv.id = ta.applied_id
    WHERE ta.source_type = 'APV' AND ta.applied_type = 'CV'
      AND ta.application_date <= ? AND apv.company_id = ?
      -- Phase 4F.2A: a Posted CV allocation only (never a Draft), in the report branch scope
      AND ${postedOnlySql("pay_cv")}
    `,
    [to, companyId]
  );
  return rows;
}

async function fetchApBeginningPayments(companyId, to) {
  const [rows] = await pool.execute(
    `
    SELECT ta.amount, DATE_FORMAT(ta.application_date, '%Y-%m-%d') AS application_date,
      bbl.party_id AS party_id
    FROM transaction_applications ta
    JOIN arap_beginning_balance_lines bbl ON bbl.id = ta.source_id
    JOIN arap_beginning_balance_headers bblh ON bblh.id = bbl.header_id
    JOIN cv_headers pay_cv ON pay_cv.id = ta.applied_id
    WHERE ta.source_type = 'AP_BEGINNING' AND ta.applied_type = 'CV'
      AND ta.application_date <= ? AND bblh.company_id = ?
      -- Phase 4F.2A: Posted CVs only, in the report branch scope
      AND ${postedOnlySql("pay_cv")}
    `,
    [to, companyId]
  );
  return rows;
}

// Phase 4F.2A: a REVERSED CV's payment. Reversing a CV deletes its
// transaction_applications rows (voidCancelService.unwindCvApplications), so
// the two queries above lose it in every period, including those before the
// reversal. Its allocation is restored here from the CV's AP control amount:
// a Posted CV must allocate EXACTLY what it moves on the AP control account
// (controlAmountService.assertControlAmountFullyApplied, since 2026-11-19 -
// unallocated payments are refused), so that amount is what the deleted rows
// held. One row on the CV's date, its opposite on the reversal date: a period
// before the reversal keeps the payment, a period containing it nets to zero.
// Restored only for a CV with a flagged AP control line (the rule above
// applies) and no surviving application rows (never counted twice).
// Phase 4F.2B: a CV reversed AFTER the history table exists has its exact
// allocations archived (fetchArchivedCvPayments) - this reconstruction is
// then skipped for it, so it only covers reversals made before that.
async function fetchReversedCvPayments(companyId, to) {
  const settled = ControlAmount.paymentSettledExpr("CV", "h.total_credit", "ca");
  const common = `
    FROM jv_headers rj
    JOIN cv_headers h ON h.id = rj.source_reference_id AND h.company_id = rj.company_id
    LEFT JOIN ${ControlAmount.aggregateSql("CV")} ca ON ca.doc_id = h.id
    WHERE rj.company_id = ? AND UPPER(h.status) = 'POSTED' AND COALESCE(ca.has_control, 0) = 1
      AND NOT EXISTS (SELECT 1 FROM transaction_applications ta WHERE ta.applied_type = 'CV' AND ta.applied_id = h.id)
      AND NOT EXISTS (SELECT 1 FROM transaction_application_history th WHERE th.applied_type = 'CV' AND th.applied_id = h.id AND th.unwind_type = 'REVERSE')${firstReversalSql("CV_REVERSAL")}`;
  const [rows] = await pool.execute(
    `
    SELECT h.payee_id AS party_id, DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS application_date, ${settled} AS amount
    ${common} AND h.transaction_date <= ? AND ${postedOnlySql("h")}
    UNION ALL
    SELECT h.payee_id AS party_id, DATE_FORMAT(rj.transaction_date, '%Y-%m-%d') AS application_date, -${settled} AS amount
    ${common} AND rj.transaction_date <= ?
    `,
    [companyId, to, companyId, to]
  );
  return rows;
}

// Phase 4F.2B (Commit A): a CV reversed after the history table exists - its
// archived allocations, exactly as they were (amount, application date, the
// APV / AP beginning balance and so its supplier): the payment on its
// application date, its opposite on the reversal date (effective_until).
// Posted CVs only, in the report's branch scope.
async function fetchArchivedCvPayments(companyId, to) {
  const common = `
    FROM transaction_application_history th
    JOIN cv_headers h ON h.id = th.applied_id
    LEFT JOIN apv_headers apv ON th.source_type = 'APV' AND apv.id = th.source_id
    LEFT JOIN arap_beginning_balance_lines bbl ON th.source_type = 'AP_BEGINNING' AND bbl.id = th.source_id
    WHERE th.applied_type = 'CV' AND th.unwind_type = 'REVERSE' AND th.source_type IN ('APV', 'AP_BEGINNING')
      AND th.company_id = ? AND ${postedOnlySql("h")}`;
  const party = "COALESCE(apv.supplier_id, bbl.party_id)";
  const [rows] = await pool.execute(
    `
    SELECT ${party} AS party_id, DATE_FORMAT(th.application_date, '%Y-%m-%d') AS application_date, th.amount AS amount
    ${common} AND th.application_date <= ?
    UNION ALL
    SELECT ${party} AS party_id, DATE_FORMAT(th.effective_until, '%Y-%m-%d') AS application_date, -th.amount AS amount
    ${common} AND th.effective_until <= ?
    `,
    [companyId, to, companyId, to]
  );
  return rows;
}

async function fetchSupplierMemos(companyId, to) {
  const [rows] = await pool.execute(
    `
    SELECT h.id, h.party_id, h.memo_type,
      DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS transaction_date,
      -- P0 TC1-092b: the memo's AP CONTROL-LINE amount (signed for AP:
      -- Credit Memo +, Debit Memo -), split back into the existing
      -- debit-memo / credit-memo columns.
      CASE WHEN h.memo_type = 'DEBIT' THEN -${ControlAmount.memoSignedBaseExpr("AP", "h", "ma")} ELSE 0 END AS total_debit,
      CASE WHEN h.memo_type = 'CREDIT' THEN ${ControlAmount.memoSignedBaseExpr("AP", "h", "ma")} ELSE 0 END AS total_credit
    FROM memo_headers h
    LEFT JOIN ${ControlAmount.memoAggregateSql("AP")} ma ON ma.doc_id = h.id
    WHERE h.party_type = 'SUPPLIER' AND h.transaction_date <= ? AND h.company_id = ? AND ${postedOnlySql("h")}

    UNION ALL

    -- Phase 4F: a reversed memo's reversal on the reversal date, the opposite
    -- of the memo's own columns (memoReversalSql.js) - periods before the
    -- reversal keep the memo, later ones net it out.
    SELECT memo.id, memo.party_id, memo.memo_type,
      DATE_FORMAT(mrj.transaction_date, '%Y-%m-%d') AS transaction_date,
      CASE WHEN memo.memo_type = 'DEBIT' THEN ${MemoReversal.memoSignedSql("AP")} ELSE 0 END AS total_debit,
      CASE WHEN memo.memo_type = 'CREDIT' THEN -${MemoReversal.memoSignedSql("AP")} ELSE 0 END AS total_credit
    ${MemoReversal.reversalFromWhereSql("AP", { dateSql: "<= ?", partyTypeSql: "'SUPPLIER'", partyFilter: false })}
    `,
    [to, companyId, to, companyId]
  );
  return rows;
}

function sumFor(rows, partyId, dateField, amountField, { before, from, to } = {}) {
  let total = 0;
  for (const r of rows) {
    if (String(r.party_id) !== String(partyId)) continue;
    const d = r[dateField];
    if (before) {
      if (d < before) total += Number(r[amountField] || 0);
    } else {
      if (d >= from && d <= to) total += Number(r[amountField] || 0);
    }
  }
  return total;
}

async function getApPayablesAndPayments({ from, to, companyId, partyId }) {
  const suppliers = await getSuppliersInScope({ companyId, partyId });

  const [apvRows, apBeginningRows, apvPaymentRows, apBeginningPaymentRows, memoRows, reversedCvRows, archivedCvRows] = await Promise.all([
    fetchApvPayables(companyId, to),
    fetchApBeginningPayables(companyId, to),
    fetchApvPayments(companyId, to),
    fetchApBeginningPayments(companyId, to),
    fetchSupplierMemos(companyId, to),
    fetchReversedCvPayments(companyId, to), // Phase 4F.2A
    fetchArchivedCvPayments(companyId, to), // Phase 4F.2B
  ]);

  const debitMemoRows = memoRows.filter((m) => m.memo_type === "DEBIT");
  const creditMemoRows = memoRows.filter((m) => m.memo_type === "CREDIT");

  const perSupplier = suppliers.map((s) => {
    const beginningPayable =
      sumFor(apvRows, s.id, "transaction_date", "amount", { before: from }) +
      sumFor(apBeginningRows, s.id, "transaction_date", "amount", { before: from }) -
      sumFor(apvPaymentRows, s.id, "application_date", "amount", { before: from }) -
      sumFor(apBeginningPaymentRows, s.id, "application_date", "amount", { before: from }) -
      sumFor(reversedCvRows, s.id, "application_date", "amount", { before: from }) -
      sumFor(archivedCvRows, s.id, "application_date", "amount", { before: from });

    const payables =
      sumFor(apvRows, s.id, "transaction_date", "amount", { from, to }) +
      sumFor(apBeginningRows, s.id, "transaction_date", "amount", { from, to });

    const payments =
      sumFor(apvPaymentRows, s.id, "application_date", "amount", { from, to }) +
      sumFor(apBeginningPaymentRows, s.id, "application_date", "amount", { from, to }) +
      sumFor(reversedCvRows, s.id, "application_date", "amount", { from, to }) +
      sumFor(archivedCvRows, s.id, "application_date", "amount", { from, to });

    const debitMemos = sumFor(debitMemoRows, s.id, "transaction_date", "total_debit", { from, to });
    const creditMemos = sumFor(creditMemoRows, s.id, "transaction_date", "total_credit", { from, to });

    const endingPayable = beginningPayable + payables + creditMemos - payments - debitMemos;

    return {
      partyId: s.id,
      partyCode: s.code,
      partyName: s.name,
      beginningPayable,
      payables,
      debitMemos,
      payments,
      creditMemos,
      endingPayable,
    };
  });

  // Mirrors AR Billings & Collections' exact judgment: an all-suppliers
  // view omits a supplier with no beginning payable and no period
  // activity (avoids a wall of meaningless zero rows); an explicitly
  // requested partyId is always shown, even at all-zero.
  const suppliersOut = partyId
    ? perSupplier
    : perSupplier.filter(
        (s) =>
          s.beginningPayable !== 0 ||
          s.payables !== 0 ||
          s.debitMemos !== 0 ||
          s.payments !== 0 ||
          s.creditMemos !== 0
      );

  const sum = (key) => suppliersOut.reduce((acc, s) => acc + s[key], 0);

  return {
    suppliers: suppliersOut,
    grandTotalBeginningPayable: sum("beginningPayable"),
    grandTotalPayables: sum("payables"),
    grandTotalDebitMemos: sum("debitMemos"),
    grandTotalPayments: sum("payments"),
    grandTotalCreditMemos: sum("creditMemos"),
    grandTotalEndingPayable: sum("endingPayable"),
  };
}

module.exports = { getApPayablesAndPayments };
