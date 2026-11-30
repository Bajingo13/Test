const { logAudit } = require("../lib/audit");
const { updateApvPaymentStatus, unsettleApBeginning } = require("./paymentApplicationService");

// Phase 4F.2B (Commit B): one-time repair of stored payable balances written
// by the OLD Draft-CV behaviour (a Draft CV's application used to raise the
// APV's / AP beginning balance's stored paid amount before it was posted).
//
//   APV                - stored paid / balance / status are recomputed from
//                        Posted CVs' applications (updateApvPaymentStatus).
//                        Repeatable by construction: always the same result.
//   AP beginning line  - its stored paid amount is incremental (an imported
//                        line may carry a paid amount no application row
//                        represents), so each Draft-CV application that the
//                        old code had added is given back exactly once, and
//                        the line is marked with an audit row
//                        (DRAFT_SETTLEMENT_REPAIR). A marked line is never
//                        touched again, so a second run changes nothing.
//
// Run ONCE per company, right after the new code is deployed and before
// Draft CVs are edited: every Draft-CV application existing at that moment
// was written by the old code. diagnose() is read-only; repair() needs an
// open transaction and writes the before-image into each audit row.

const REPAIR_ACTION = "DRAFT_SETTLEMENT_REPAIR";

async function diagnose(conn, { companyId }) {
  const [apv] = await conn.execute(
    `SELECT h.id, h.voucher_no AS voucherNo, h.paid_amount AS storedPaid, h.balance_amount AS storedBalance, h.payment_status AS storedStatus,
            (SELECT COALESCE(SUM(ta.amount), 0) FROM transaction_applications ta JOIN cv_headers c ON ta.applied_type = 'CV' AND c.id = ta.applied_id
              WHERE ta.source_type = 'APV' AND ta.source_id = h.id AND UPPER(c.status) = 'POSTED') AS postedPaid,
            (SELECT COALESCE(SUM(ta.amount), 0) FROM transaction_applications ta JOIN cv_headers c ON ta.applied_type = 'CV' AND c.id = ta.applied_id
              WHERE ta.source_type = 'APV' AND ta.source_id = h.id AND UPPER(c.status) <> 'POSTED') AS draftAllocated
       FROM apv_headers h
      WHERE h.company_id = ? AND UPPER(h.status) = 'POSTED'
        AND EXISTS (SELECT 1 FROM transaction_applications ta JOIN cv_headers c ON ta.applied_type = 'CV' AND c.id = ta.applied_id
                     WHERE ta.source_type = 'APV' AND ta.source_id = h.id AND UPPER(c.status) <> 'POSTED')
      ORDER BY h.id`,
    [companyId]
  );
  const [beginning] = await conn.execute(
    `SELECT l.id, l.reference_no AS referenceNo, l.paid_amount AS storedPaid, l.balance_amount AS storedBalance, l.status AS storedStatus,
            (SELECT COALESCE(SUM(ta.amount), 0) FROM transaction_applications ta JOIN cv_headers c ON ta.applied_type = 'CV' AND c.id = ta.applied_id
              WHERE ta.source_type = 'AP_BEGINNING' AND ta.source_id = l.id AND UPPER(c.status) <> 'POSTED') AS draftAllocated,
            EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity_type = 'AP_BEGINNING_LINE' AND a.entity_id = l.id AND a.action = '${REPAIR_ACTION}') AS alreadyRepaired
       FROM arap_beginning_balance_lines l
       JOIN arap_beginning_balance_headers h ON h.id = l.header_id
      WHERE h.company_id = ? AND h.balance_type = 'AP'
        AND EXISTS (SELECT 1 FROM transaction_applications ta JOIN cv_headers c ON ta.applied_type = 'CV' AND c.id = ta.applied_id
                     WHERE ta.source_type = 'AP_BEGINNING' AND ta.source_id = l.id AND UPPER(c.status) <> 'POSTED')
      ORDER BY l.id`,
    [companyId]
  );
  const n = (v) => Math.round(Number(v || 0) * 100) / 100;
  return {
    apvs: apv.map((r) => ({ ...r, storedPaid: n(r.storedPaid), storedBalance: n(r.storedBalance), postedPaid: n(r.postedPaid), draftAllocated: n(r.draftAllocated), proposedPaid: n(r.postedPaid) })),
    beginningLines: beginning.map((r) => ({
      ...r, storedPaid: n(r.storedPaid), storedBalance: n(r.storedBalance), draftAllocated: n(r.draftAllocated), alreadyRepaired: !!Number(r.alreadyRepaired),
      proposedPaid: Number(r.alreadyRepaired) ? n(r.storedPaid) : Math.max(n(r.storedPaid) - n(r.draftAllocated), 0),
    })),
  };
}

async function repair(conn, { companyId, user }) {
  const before = await diagnose(conn, { companyId });
  const result = { apvsRecomputed: 0, beginningLinesRepaired: 0, beginningLinesSkipped: 0 };
  for (const a of before.apvs) {
    await conn.execute("SELECT id FROM apv_headers WHERE id = ? FOR UPDATE", [a.id]);
    await updateApvPaymentStatus(conn, a.id);
    result.apvsRecomputed += 1;
  }
  for (const l of before.beginningLines) {
    const [[locked]] = await conn.execute(
      `SELECT l.paid_amount, EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity_type = 'AP_BEGINNING_LINE' AND a.entity_id = l.id AND a.action = '${REPAIR_ACTION}') AS done
         FROM arap_beginning_balance_lines l WHERE l.id = ? FOR UPDATE`,
      [l.id]
    );
    if (Number(locked.done) || l.draftAllocated <= 0) { result.beginningLinesSkipped += 1; continue; }
    await unsettleApBeginning(conn, l.id, l.draftAllocated);
    const [[after]] = await conn.execute("SELECT paid_amount, balance_amount, status FROM arap_beginning_balance_lines WHERE id = ?", [l.id]);
    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "AP_BEGINNING_LINE", entityId: l.id, companyId, action: REPAIR_ACTION,
      description: `Draft CV allocations (${l.draftAllocated.toFixed(2)}) no longer counted as paid on AP beginning balance ${l.referenceNo || l.id}`.slice(0, 500),
      beforeData: { paidAmount: l.storedPaid, balanceAmount: l.storedBalance, status: l.storedStatus, draftAllocated: l.draftAllocated },
      afterData: { paidAmount: Number(after.paid_amount), balanceAmount: Number(after.balance_amount), status: after.status },
      user,
    });
    result.beginningLinesRepaired += 1;
  }
  return { before, result, after: await diagnose(conn, { companyId }) };
}

module.exports = { diagnose, repair, REPAIR_ACTION };
