const { HttpError } = require("../lib/httpError");

// Phase 4D: reusable guards for Void / Reverse of a Posted document.
// Every check runs inside the caller's transaction AFTER the caller has
// locked the document's header row (SELECT ... FOR UPDATE). The same header
// row is locked by bank-reconciliation matching (bankReconMatchGuard) and by
// deposit-slip creation (depositSlipService.lockAndResolve), so those writes
// and a Void / Reverse of the same document serialize on it. The bank
// accounts involved are locked FOR SHARE on their bank_codes rows, which
// Finalize locks FOR UPDATE first - so a concurrent Finalize waits for this
// transaction, or this one waits for it and then (locking reads) sees
// FINALIZED.

const DOCS = {
  APV: { lines: "apv_lines", fk: "apv_id", header: "apv_headers", bankColumn: null, matchType: null, slipColumn: null },
  CV: { lines: "cv_lines", fk: "cv_id", header: "cv_headers", bankColumn: "bank_account_id", matchType: "CV", slipColumn: "cv_id" },
  // Phase 4E: a JV is reconciled per line (bank_recon_matches.book_source_type
  // JV, book_source_id = the JV) - any CONFIRMED line match protects the whole
  // JV. A PCV is never a reconciliation book source and never on a deposit slip.
  JV: { lines: "jv_lines", fk: "jv_id", header: "jv_headers", bankColumn: null, matchType: "JV", slipColumn: null },
  PCV: { lines: "petty_cash_lines", fk: "petty_cash_id", header: "petty_cash_headers", bankColumn: null, matchType: null, slipColumn: null },
  // Phase 4F: a Debit / Credit Memo is never a reconciliation book source and
  // never on a deposit slip (its bank lines, if any, only meet the
  // finalized-period check).
  MEMO: { lines: "memo_lines", fk: "memo_id", header: "memo_headers", bankColumn: null, matchType: null, slipColumn: null },
};

function docOf(module) {
  const d = DOCS[module];
  if (!d) throw new Error(`reversalGuardService: unsupported module ${module}`);
  return d;
}

// Claims the document's header row for a Void / Reverse without queueing: a
// second Void / Reverse (or any other write holding the row) gets 409 at once
// instead of holding a pool connection while it waits - waiting requests could
// otherwise starve the one doing the work until the lock wait timed out (500).
async function lockDocumentForChange(conn, sql, params, module) {
  try {
    const [rows] = await conn.execute(`${sql} FOR UPDATE NOWAIT`, params);
    return rows;
  } catch (err) {
    if (err && err.code === "ER_LOCK_NOWAIT") {
      throw new HttpError(409, `This ${module} is being changed by another request right now. Refresh to see the result.`, "TRANSACTION_BUSY");
    }
    throw err;
  }
}

// A reversed document keeps status Posted (its reversing JV carries the
// opposite entry). Voiding it as well would remove its effect a second time.
// C2.5-2H: a LOCKING read, so a reversal committed after this transaction's
// snapshot began is always seen (the header row lock already serializes Void
// and Reverse; this keeps the check correct even if a caller reads first).
async function assertNotReversed(conn, { module, companyId, id }) {
  const existing = await findPostedReversalLocked(conn, { module, companyId, id });
  if (existing) {
    throw Object.assign(
      new HttpError(409, `This ${module} was already reversed by ${existing.voucherNo}, so it cannot also be voided.`, "TRANSACTION_ALREADY_REVERSED"),
      { reversalJvId: existing.id, reversalVoucher: existing.voucherNo }
    );
  }
}

// Phase 4D.1: the Posted reversing JV of a document, read with a LOCKING read
// so it is seen even when the caller's transaction snapshot predates a
// reversal that committed while it waited on the document's row lock.
async function findPostedReversalLocked(conn, { module, companyId, id }) {
  const [rows] = await conn.execute(
    `SELECT id, voucher_no AS voucherNo FROM jv_headers
      WHERE company_id <=> ? AND source_module = ? AND source_reference_id = ? AND UPPER(status) = 'POSTED'
      ORDER BY id LIMIT 1 FOR SHARE`,
    [companyId ?? null, `${module}_REVERSAL`, Number(id)]
  );
  return rows[0] || null;
}

// Bank accounts (bank_codes ids) the document moves money through: its own
// bank_account_id (CV) plus every line posted to a bank-linked GL account.
// C2.5-2B (FS-10): several companies may now own configurations for one
// shared GL account. With companyId, only the document company's own
// configurations (plus still-unassigned legacy ones, which its own sessions
// may reference) count - the finalized-period check below is company-scoped
// anyway, so another company's bank never affects this document.
async function bankAccountsTouched(conn, module, id, companyId) {
  const d = docOf(module);
  const scoped = companyId !== undefined && companyId !== null;
  const [rows] = await conn.execute(
    `SELECT DISTINCT b.id FROM ${d.lines} l JOIN bank_codes b ON b.coa_account_id = l.account_id WHERE l.${d.fk} = ?${scoped ? " AND (b.company_id = ? OR b.company_id IS NULL)" : ""}`,
    scoped ? [id, companyId] : [id]
  );
  const ids = new Set(rows.map((r) => Number(r.id)));
  if (d.bankColumn) {
    const [[h]] = await conn.execute(`SELECT ${d.bankColumn} AS bankAccountId FROM ${d.header} WHERE id = ?`, [id]);
    if (h && h.bankAccountId) ids.add(Number(h.bankAccountId));
  }
  return [...ids];
}

// Refuses a Void / Reverse that would change what a bank reconciliation or a
// deposit slip already records:
//   - the document is on an active deposit slip (a line not yet released);
//   - the document has a CONFIRMED match in a reconciliation session -
//     finalized (BANK_RECON_FINALIZED) or still open (BANK_RECON_MATCHED);
//   - effectiveDate (Void: the document's own date - it disappears from that
//     date; Reverse: the reversal date) falls on or before the period end of
//     a FINALIZED reconciliation of a bank account the document touches.
// Nothing is changed here; the caller rolls back on the thrown 409.
async function assertBankReconciliationAllows(conn, { module, companyId, id, operation, effectiveDate }) {
  const d = docOf(module);
  const label = operation === "REVERSE" ? "reversed" : "voided";

  if (d.slipColumn) {
    const [slips] = await conn.execute(
      `SELECT s.id, s.deposit_no AS depositNo, s.status
         FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id
        WHERE l.${d.slipColumn} = ? AND l.released_at IS NULL AND s.company_id = ?
        LIMIT 1 FOR SHARE`,
      [id, companyId]
    );
    if (slips[0]) {
      throw new HttpError(
        409,
        `This ${module} is on deposit slip ${slips[0].depositNo} (${String(slips[0].status).toLowerCase()}), so it cannot be ${label}. Remove it from the deposit slip (or cancel the slip) first.`,
        "DOCUMENT_ON_DEPOSIT_SLIP"
      );
    }
  }

  const banks = await bankAccountsTouched(conn, module, id, companyId);
  if (banks.length) {
    // Shared locks on the bank accounts' own bank_codes rows - the per-bank
    // mutex that Finalize (FOR UPDATE) and session creation
    // (bankReconSessionService) already take. Neither side modifies that row,
    // so these are plain record locks: no gap locks and no index change to
    // collide with (locking the session index range deadlocked against
    // Finalize's own UPDATE of the indexed status column).
    await conn.query(`SELECT id FROM bank_codes WHERE id IN (?) ORDER BY id FOR SHARE`, [banks]);
  }

  if (d.matchType) {
    const [matches] = await conn.execute(
      `SELECT m.id, s.id AS sessionId, s.status, DATE_FORMAT(s.period_end, '%Y-%m-%d') AS periodEnd
         FROM bank_recon_matches m JOIN bank_recon_sessions s ON s.id = m.session_id
        WHERE m.book_source_type = ? AND m.book_source_id = ? AND m.status = 'CONFIRMED' AND s.company_id <=> ?
        ORDER BY (s.status = 'FINALIZED') DESC, s.period_end DESC
        LIMIT 1 FOR SHARE`,
      [d.matchType, id, companyId]
    );
    const mt = matches[0];
    if (mt && String(mt.status).toUpperCase() === "FINALIZED") {
      throw new HttpError(
        409,
        `This ${module} is reconciled in finalized bank reconciliation #${mt.sessionId} (period ending ${mt.periodEnd}), so it cannot be ${label}. Reopen that reconciliation and unmatch it first.`,
        "BANK_RECON_FINALIZED"
      );
    }
    if (mt) {
      throw new HttpError(
        409,
        `This ${module} is matched in bank reconciliation #${mt.sessionId}, so it cannot be ${label}. Unmatch it in that reconciliation first.`,
        "BANK_RECON_MATCHED"
      );
    }
  }

  if (banks.length && effectiveDate) {
    // A locking read: it sees the latest committed status even when this
    // transaction's snapshot predates a Finalize it just waited for.
    const [fin] = await conn.query(
      `SELECT id, DATE_FORMAT(period_end, '%Y-%m-%d') AS periodEnd FROM bank_recon_sessions
        WHERE bank_account_id IN (?) AND company_id <=> ? AND status = 'FINALIZED' AND period_end >= ?
        ORDER BY period_end DESC LIMIT 1 FOR SHARE`,
      [banks, companyId, effectiveDate]
    );
    if (fin[0]) {
      throw new HttpError(
        409,
        operation === "REVERSE"
          ? `A reversal dated ${effectiveDate} would fall inside finalized bank reconciliation #${fin[0].id} (period ending ${fin[0].periodEnd}). Reopen that reconciliation first.`
          : `This ${module} falls inside finalized bank reconciliation #${fin[0].id} (period ending ${fin[0].periodEnd}); voiding it would change that reconciliation. Reverse it instead, or reopen the reconciliation first.`,
        "BANK_RECON_PERIOD_FINALIZED"
      );
    }
  }
}

module.exports = { lockDocumentForChange, assertNotReversed, assertBankReconciliationAllows, bankAccountsTouched, findPostedReversalLocked };
