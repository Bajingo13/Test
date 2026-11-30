const { HttpError } = require("../lib/httpError");
const TransactionCurrencyService = require("./transactionCurrencyService");
const { updateApvPaymentStatus } = require("./paymentApplicationService");

// Phase 7K: shared helpers for the explicit APV/CV Cancel (Draft -> Cancelled)
// and Void (Posted -> Void) accounting actions. Validation only + the CV
// settlement unwind - no new ledger/tax/EWT logic. Recognition is driven
// entirely by status (reportRecognitionService.postedOnlySql), so a
// Cancelled/Void header keeps every row/line/tax entry it had and simply
// stops being "financially recognized".

// The only transaction statuses the APV/CV write paths accept. Cancelled /
// Void are reached ONLY through the dedicated /cancel and /void endpoints,
// never through plain create/update.
const WRITE_STATUSES = ["DRAFT", "POSTED"];
const CANCELLED = "Cancelled";
const VOID = "Void";

function normalizeStatus(value) {
  return String(value == null ? "" : value).trim();
}

// Rejects an arbitrary status string on the plain create/update path.
function assertWriteStatus(status) {
  const up = normalizeStatus(status).toUpperCase();
  if (up && !WRITE_STATUSES.includes(up)) {
    throw new HttpError(
      400,
      `Invalid transaction status "${status}". Allowed on this action: Draft, Posted.`,
      "INVALID_TRANSACTION_STATUS"
    );
  }
}

// A trimmed, non-empty reason of at most 500 chars (fits audit_logs.description).
function assertReason(reason) {
  const r = typeof reason === "string" ? reason.trim() : "";
  if (!r) {
    throw new HttpError(400, "A reason is required.", "REASON_REQUIRED");
  }
  if (r.length > 500) {
    throw new HttpError(400, "Reason must be 500 characters or fewer.", "REASON_TOO_LONG");
  }
  return r;
}

// Mirrors PUT /api/cv/:id's "reverse the payment effects of this CV's
// previous applications" block, verbatim in behaviour: delete this CV's
// transaction_applications, restore any AP_BEGINNING lines, then recompute
// every affected APV's payment status. Used by CV Cancel, Void and Reverse.
//
// Phase 4F.2B (Commit A): `archive` is passed ONLY by the CV REVERSE route
// ({ effectiveUntil: reversal date, reversalJvId, userId }). Before the live
// rows are deleted, each one is copied - every field, in the caller's
// transaction - into transaction_application_history, so AP aging as of a
// date before the reversal still sees the payment. The rows are read
// FOR UPDATE first (the route already holds the CV row), the copy count must
// equal the rows read, and UNIQUE(original_application_id) refuses a second
// copy: any failure throws and the whole reversal rolls back. Cancel (a
// Draft) and Void (never happened) pass no `archive` and keep deleting with
// no history, exactly as before.
async function unwindCvApplications(conn, cvId, archive = null) {
  const [oldApplications] = await conn.execute(
    `SELECT id, source_type AS sourceType, source_id AS sourceId, amount
       FROM transaction_applications
      WHERE applied_type = 'CV' AND applied_id = ?
      FOR UPDATE`,
    [cvId]
  );

  if (archive && oldApplications.length) {
    let copied;
    try {
      [copied] = await conn.execute(
      `INSERT INTO transaction_application_history (
         original_application_id, company_id, branch_id, source_type, source_id, applied_type, applied_id,
         application_date, amount, source_currency_code, payment_currency_code, foreign_amount_applied,
         source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount,
         fx_difference, fx_direction, fx_account_id, application_created_at,
         unwind_type, effective_until, reversal_jv_id, unwound_by
       )
       SELECT ta.id, c.company_id, c.branch_id, ta.source_type, ta.source_id, ta.applied_type, ta.applied_id,
              ta.application_date, ta.amount, ta.source_currency_code, ta.payment_currency_code, ta.foreign_amount_applied,
              ta.source_exchange_rate, ta.payment_exchange_rate, ta.source_base_amount, ta.payment_base_amount,
              ta.fx_difference, ta.fx_direction, ta.fx_account_id, ta.created_at,
              'REVERSE', ?, ?, ?
         FROM transaction_applications ta
         JOIN cv_headers c ON c.id = ta.applied_id
        WHERE ta.applied_type = 'CV' AND ta.applied_id = ?`,
      [archive.effectiveUntil, archive.reversalJvId ?? null, archive.userId ?? null, cvId]
      );
    } catch (err) {
      // UNIQUE(original_application_id): an application already archived must
      // never be archived twice (and never surfaced as a voucher-number clash).
      if (err && err.code === "ER_DUP_ENTRY") {
        throw new HttpError(409, "A payment application of this CV is already archived; the reversal was not saved.", "APPLICATION_ALREADY_ARCHIVED");
      }
      throw err;
    }
    if (copied.affectedRows !== oldApplications.length) {
      throw new HttpError(500, "Payment applications could not be archived completely; the reversal was not saved.", "APPLICATION_ARCHIVE_INCOMPLETE");
    }
  }

  await conn.execute(
    `DELETE FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?`,
    [cvId]
  );

  for (const oldItem of oldApplications) {
    const oldAmount = Number(oldItem.amount || 0);
    if (oldItem.sourceType === "AP_BEGINNING") {
      await conn.execute(
        `
        UPDATE arap_beginning_balance_lines
        SET paid_amount = GREATEST(COALESCE(paid_amount, 0) - ?, 0),
            balance_amount = LEAST(COALESCE(balance_amount, credit, 0) + ?, COALESCE(credit, 0)),
            status = CASE
              WHEN GREATEST(COALESCE(paid_amount, 0) - ?, 0) <= 0 THEN 'Unpaid'
              WHEN LEAST(COALESCE(balance_amount, credit, 0) + ?, COALESCE(credit, 0)) > 0 THEN 'Partially Paid'
              ELSE 'Paid'
            END
        WHERE id = ?
        `,
        [oldAmount, oldAmount, oldAmount, oldAmount, oldItem.sourceId]
      );

      const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, {
        transactionType: "AP_BEGINNING",
        transactionId: oldItem.sourceId,
      });
      if (foreignState.hasForeignCurrency) {
        await conn.execute(
          `UPDATE arap_beginning_balance_lines SET foreign_paid_amount = ?, foreign_balance_amount = ? WHERE id = ?`,
          [foreignState.foreignPaidAmount, foreignState.foreignBalanceAmount, oldItem.sourceId]
        );
      }
    }
  }

  const affectedApvIds = [
    ...new Set(
      oldApplications.filter((a) => a.sourceType === "APV").map((a) => Number(a.sourceId))
    ),
  ];
  for (const apvId of affectedApvIds) {
    await updateApvPaymentStatus(conn, apvId);
  }

  return {
    unwoundApplications: oldApplications.length,
    affectedApvIds,
    ...(archive ? { archivedApplications: oldApplications.length } : {}), // Phase 4F.2B
  };
}

module.exports = {
  WRITE_STATUSES,
  CANCELLED,
  VOID,
  normalizeStatus,
  assertWriteStatus,
  assertReason,
  unwindCvApplications,
};
