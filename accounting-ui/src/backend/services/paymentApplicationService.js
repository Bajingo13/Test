const TransactionCurrencyService = require("./transactionCurrencyService");
const FxAccountService = require("./fxAccountService");
const ControlAmountService = require("./controlAmountService");
// Multi-Branch Foundation: a payment may only settle a document of its own branch.
const { assertSameBranchApplication } = require("./branchApplicationGuard");
const { roundMoney } = TransactionCurrencyService;

// Extracted from server.js verbatim (Checkpoint 3B) so this logic is
// directly unit-testable against the real DB, the same way
// transactionCurrencyService.js already is - server.js has no test harness
// of its own. Every call site in server.js still calls these by the same
// bare names via a destructured require, so behavior/call signatures are
// completely unchanged.

// Checkpoint 4: realized FX at settlement must be measured from the
// CURRENT CARRYING basis, not always the document's original historical
// rate - otherwise a gain already recognized by a month-end revaluation
// gets recognized a SECOND time here. Lazily required to avoid a require
// cycle (fxRevaluationService doesn't depend on this file, but keeping
// the require local to the call site matches this file's existing lazy-
// require style for FX-adjacent services). Returns the ORIGINAL snapshot
// rate unchanged when no prior POSTED revaluation exists for this
// document - the historical rate itself is never touched either way.
async function resolveSettlementSourceRate(conn, sourceType, sourceId, originalRate, applicationDate) {
  const FxRevaluationService = require("./fxRevaluationService");
  const carrying = await FxRevaluationService.getCarryingBasis(conn, sourceType, sourceId, applicationDate);
  return carrying ? carrying.rate : originalRate;
}

async function updateInvoicePaymentStatus(conn, invoiceId) {
  // P0 TC1-062 mirror: the receivable is the AR control amount (net of any
  // customer withholding line), not max(total_debit, total_credit).
  const live = await ControlAmountService.getDocumentBalance(conn, "INV", invoiceId);
  if (!live) return;
  const { totalAmount, paidAmount, balanceAmount } = live;

  // Checkpoint 3B (section 25): for a foreign-currency invoice, the
  // FOREIGN balance is the payment-status authority - "never mark Paid
  // based only on rounded base-value coincidence." total_debit/paid_amount
  // (base) keep being tracked exactly as before regardless, for every
  // existing base-currency report that reads them directly.
  const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, {
    transactionType: "INV",
    transactionId: invoiceId,
    foreignOriginalOverride: live.foreignOriginal,
  });

  let paymentStatus = "Unpaid";
  if (foreignState.hasForeignCurrency) {
    const { foreignOriginalAmount, foreignPaidAmount } = foreignState;
    if (foreignPaidAmount > 0 && foreignPaidAmount < foreignOriginalAmount) {
      paymentStatus = "Partially Paid";
    } else if (foreignPaidAmount >= foreignOriginalAmount && foreignOriginalAmount > 0) {
      paymentStatus = "Paid";
    }
  } else if (paidAmount > 0 && paidAmount < totalAmount) {
    paymentStatus = "Partially Paid";
  } else if (paidAmount >= totalAmount && totalAmount > 0) {
    paymentStatus = "Paid";
  }

  await conn.execute(
    `UPDATE invoice_headers
     SET paid_amount = ?,
         balance_amount = ?,
         payment_status = ?,
         foreign_paid_amount = ?,
         foreign_balance_amount = ?
     WHERE id = ?`,
    [
      paidAmount,
      balanceAmount,
      paymentStatus,
      foreignState.hasForeignCurrency ? foreignState.foreignPaidAmount : null,
      foreignState.hasForeignCurrency ? foreignState.foreignBalanceAmount : null,
      invoiceId,
    ]
  );
}

async function updateApvPaymentStatus(conn, apvId) {
  // P0 TC1-062: the payable is the AP control amount (Gross - EWT for an APV
  // that withholds), not max(total_debit, total_credit) - a CV paying the
  // real payable must fully settle the APV.
  const live = await ControlAmountService.getDocumentBalance(conn, "APV", apvId);
  if (!live) return;
  const { totalAmount, paidAmount, balanceAmount } = live;

  // See updateInvoicePaymentStatus above for why a foreign-currency APV
  // uses its FOREIGN balance as the payment-status authority instead.
  const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, {
    transactionType: "APV",
    transactionId: apvId,
    foreignOriginalOverride: live.foreignOriginal,
  });

  let paymentStatus = "Unpaid";
  if (foreignState.hasForeignCurrency) {
    const { foreignOriginalAmount, foreignPaidAmount } = foreignState;
    if (foreignPaidAmount > 0 && foreignPaidAmount < foreignOriginalAmount) {
      paymentStatus = "Partially Paid";
    } else if (foreignPaidAmount >= foreignOriginalAmount && foreignOriginalAmount > 0) {
      paymentStatus = "Paid";
    }
  } else if (paidAmount > 0 && paidAmount < totalAmount) {
    paymentStatus = "Partially Paid";
  } else if (paidAmount >= totalAmount && totalAmount > 0) {
    paymentStatus = "Paid";
  }

  await conn.execute(
    `UPDATE apv_headers
     SET paid_amount = ?,
         balance_amount = ?,
         payment_status = ?,
         foreign_paid_amount = ?,
         foreign_balance_amount = ?
     WHERE id = ?`,
    [
      paidAmount,
      balanceAmount,
      paymentStatus,
      foreignState.hasForeignCurrency ? foreignState.foreignPaidAmount : null,
      foreignState.hasForeignCurrency ? foreignState.foreignBalanceAmount : null,
      apvId,
    ]
  );
}

// ===================== CHECKPOINT 3B/3D: PAYMENT APPLICATIONS =====================
// Shared by OR (Invoice/AR_BEGINNING) and CV (APV/AP_BEGINNING) POST/PUT
// handlers - one code path for locking, currency/FX validation,
// overpayment protection, and the transaction_applications insert, instead
// of four near-duplicate copies.
//
// Checkpoint 3D: AR_BEGINNING/AP_BEGINNING now go through the SAME
// buildApplication/FX-account machinery as INV/APV - each beginning
// balance LINE is its own "source document" with its own
// transaction_currency_snapshots row (transaction_type='AR_BEGINNING'/
// 'AP_BEGINNING', transaction_id=line.id, see
// beginningBalanceCurrencyService.js). No second FX engine was built; this
// is the exact same buildApplication() call INV/APV already use, just fed
// the beginning-balance line's own snapshot instead of an invoice/APV
// header's.
//
// `paymentCurrencyCode`/`paymentExchangeRate`/`baseCurrencyCode` describe
// the OR/CV's OWN resolved currency (from its own resolveTransactionCurrency
// call) - never re-derived here.
async function applyInvoicePayment(conn, {
  appItem,
  appliedType, // "OR"
  appliedId,
  paymentCurrencyCode,
  paymentExchangeRate,
  baseCurrencyCode,
  fallbackDate,
  isPosting,
  companyId,
}) {
  const sourceId = appItem.sourceId ?? appItem.invoiceId ?? null;
  const requestedAmount = Number(appItem.amount || 0);
  if (!sourceId || requestedAmount <= 0) return null;

  const applicationDate = appItem.applicationDate || fallbackDate || new Date().toISOString().slice(0, 10);
  const sourceType = appItem.sourceType === "AR_BEGINNING" ? "AR_BEGINNING" : "INV";
  await assertSameBranchApplication(conn, { appliedType, appliedId, sourceType, sourceId });

  if (sourceType === "AR_BEGINNING") {
    const [rows] = await conn.execute(
      `SELECT COALESCE(l.balance_amount, l.debit, 0) AS balanceAmount, h.company_id AS companyId, h.status AS headerStatus, l.party_id AS partyId
       FROM arap_beginning_balance_lines l
       JOIN arap_beginning_balance_headers h ON h.id = l.header_id
       WHERE l.id = ? FOR UPDATE`,
      [sourceId]
    );
    if (!rows.length) throw new Error(`AR beginning balance ${sourceId} was not found.`);
    if (companyId && rows[0].companyId !== companyId) {
      throw new Error(`AR beginning balance ${sourceId} does not belong to this company - cross-company payment application is not allowed.`);
    }
    await assertInvoicePayable(conn, { label: `AR beginning balance ${sourceId}`, status: rows[0].headerStatus, balanceAmount: rows[0].balanceAmount, partyId: rows[0].partyId, appliedType, appliedId });

    const sourceSnapshot = await TransactionCurrencyService.getSnapshot("AR_BEGINNING", sourceId);
    const isForeign = !!sourceSnapshot && sourceSnapshot.currencyId !== sourceSnapshot.baseCurrencyId;

    let currentBalance;
    if (isForeign) {
      const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "AR_BEGINNING", transactionId: sourceId });
      currentBalance = foreignState.foreignBalanceAmount;
    } else {
      currentBalance = Number(rows[0].balanceAmount || 0);
    }

    const application = TransactionCurrencyService.buildApplication({
      sourceCurrencyCode: isForeign ? sourceSnapshot.currencyCode : baseCurrencyCode,
      sourceExchangeRate: isForeign ? await resolveSettlementSourceRate(conn, "AR_BEGINNING", sourceId, sourceSnapshot.exchangeRate, applicationDate) : 1,
      paymentCurrencyCode,
      paymentExchangeRate,
      foreignAmountApplied: requestedAmount,
      perspective: "RECEIVABLE",
      isPosting,
    });

    if (application.foreignAmountApplied - currentBalance > 0.01) {
      throw exceedsBalance(`Payment amount cannot exceed AR beginning balance of ${currentBalance.toFixed(2)}.`);
    }

    let fxAccount = null;
    if (application.fxDifference !== 0 && isPosting) {
      fxAccount = await FxAccountService.requireFxAccount(companyId, application.fxDirection);
    }

    const [insertResult] = await conn.execute(
      `INSERT INTO transaction_applications (
         source_type, source_id, applied_type, applied_id, amount, application_date,
         source_currency_code, payment_currency_code, foreign_amount_applied,
         source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount,
         fx_difference, fx_direction, fx_account_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "AR_BEGINNING", sourceId, appliedType, appliedId, application.baseAmount, applicationDate,
        application.sourceCurrencyCode, application.paymentCurrencyCode, application.foreignAmountApplied,
        application.sourceExchangeRate, application.paymentExchangeRate, application.sourceBaseAmount, application.paymentBaseAmount,
        application.fxDifference, application.fxDirection, fxAccount?.accountId || null,
      ]
    );

    // Base paid/balance always advance by application.baseAmount (===
    // sourceBaseAmount, valued at the beginning balance's own historical
    // opening rate - see buildApplication's comment on why baseAmount must
    // be sourceBaseAmount, not paymentBaseAmount).
    await conn.execute(
      `UPDATE arap_beginning_balance_lines
       SET paid_amount = COALESCE(paid_amount, 0) + ?,
           balance_amount = GREATEST(COALESCE(balance_amount, debit, 0) - ?, 0),
           status = CASE WHEN GREATEST(COALESCE(balance_amount, debit, 0) - ?, 0) <= 0 THEN 'Paid' ELSE 'Partially Paid' END
       WHERE id = ?`,
      [application.baseAmount, application.baseAmount, application.baseAmount, sourceId]
    );

    if (isForeign) {
      const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "AR_BEGINNING", transactionId: sourceId });
      await conn.execute(
        `UPDATE arap_beginning_balance_lines SET foreign_paid_amount = ?, foreign_balance_amount = ? WHERE id = ?`,
        [foreignState.foreignPaidAmount, foreignState.foreignBalanceAmount, sourceId]
      );
    }

    return { ...application, applicationId: insertResult.insertId, fxAccount };
  }

  // Row-lock the invoice first (section 33) - serializes two concurrent
  // applications against the same invoice so the balance check below can't
  // race.
  const [invRows] = await conn.execute(
    "SELECT COALESCE(balance_amount, total_debit, 0) AS balanceAmount, company_id AS companyId, status, customer_id AS partyId, voucher_no AS voucherNo FROM invoice_headers WHERE id = ? FOR UPDATE",
    [sourceId]
  );
  if (!invRows.length) throw new Error(`Invoice ${sourceId} was not found.`);
  // P0 TC1-062 mirror: cap against the LIVE receivable (AR control amount -
  // applications), never a stale stored balance or the gross debit total.
  const liveInv = await ControlAmountService.getDocumentBalance(conn, "INV", sourceId);
  invRows[0].balanceAmount = liveInv.balanceAmount;
  if (companyId && invRows[0].companyId !== companyId) {
    throw new Error(`Invoice ${sourceId} does not belong to this company - cross-company payment application is not allowed.`);
  }
  await assertInvoicePayable(conn, { label: `Invoice ${invRows[0].voucherNo || sourceId}`, status: invRows[0].status, balanceAmount: invRows[0].balanceAmount, partyId: invRows[0].partyId, appliedType, appliedId });

  const sourceSnapshot = await TransactionCurrencyService.getSnapshot("INV", sourceId);
  const isForeign = !!sourceSnapshot && sourceSnapshot.currencyId !== sourceSnapshot.baseCurrencyId;

  let currentBalance;
  if (isForeign) {
    const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "INV", transactionId: sourceId, foreignOriginalOverride: liveInv.foreignOriginal });
    currentBalance = foreignState.foreignBalanceAmount;
  } else {
    currentBalance = Number(invRows[0].balanceAmount || 0);
  }

  const application = TransactionCurrencyService.buildApplication({
    sourceCurrencyCode: isForeign ? sourceSnapshot.currencyCode : baseCurrencyCode,
    sourceExchangeRate: isForeign ? await resolveSettlementSourceRate(conn, "INV", sourceId, sourceSnapshot.exchangeRate, applicationDate) : 1,
    paymentCurrencyCode,
    paymentExchangeRate,
    foreignAmountApplied: requestedAmount,
    perspective: "RECEIVABLE",
    isPosting,
  });

  if (application.foreignAmountApplied - currentBalance > 0.01) {
    throw exceedsBalance(`Payment amount cannot exceed invoice balance of ${currentBalance.toFixed(2)}.`);
  }

  // Checkpoint 3FX: resolve the configured FX account for THIS
  // application's own direction as soon as we know we need one - throws a
  // clear, specific error (which account is missing) and rolls back the
  // whole atomic transaction, rather than discovering the gap only after
  // journal lines were already partially built. Only required when
  // actually POSTING (section 13: "Do not post FX entries while Draft") -
  // a Draft application may carry a nonzero fxDifference (the estimate)
  // without any FX account configured yet; applyForeignSettlementToLines
  // is never invoked for a Draft save in the first place (server.js only
  // calls it from the Post flow), so there is nothing to post here either.
  let fxAccount = null;
  if (application.fxDifference !== 0 && isPosting) {
    fxAccount = await FxAccountService.requireFxAccount(companyId, application.fxDirection);
  }

  const [insertResult] = await conn.execute(
    `INSERT INTO transaction_applications (
       source_type, source_id, applied_type, applied_id, amount, application_date,
       source_currency_code, payment_currency_code, foreign_amount_applied,
       source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount,
       fx_difference, fx_direction, fx_account_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sourceType, sourceId, appliedType, appliedId, application.baseAmount, applicationDate,
      application.sourceCurrencyCode, application.paymentCurrencyCode, application.foreignAmountApplied,
      application.sourceExchangeRate, application.paymentExchangeRate, application.sourceBaseAmount, application.paymentBaseAmount,
      application.fxDifference, application.fxDirection, fxAccount?.accountId || null,
    ]
  );

  await updateInvoicePaymentStatus(conn, sourceId);
  return { ...application, applicationId: insertResult.insertId, fxAccount };
}

// APV payment eligibility - the SAME rule /api/apv/unpaid uses to build the
// selection list, enforced again here on save so a hand-crafted request
// cannot pay a non-payable APV:
//   Posted, belongs to the company (checked by the caller), not reversed by a
//   POSTED APV_REVERSAL journal voucher, and has an outstanding balance.
// Draft / Cancelled / Void / reversed / fully paid -> 400 APV_NOT_PAYABLE.
function notPayable(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = "APV_NOT_PAYABLE";
  return err;
}

// Phase C-1: the invoice / AR beginning-balance mirror of assertApvPayable.
// Payable = Posted (Draft / Void / Cancelled are not receivables) and owed by
// the paying OR's customer. Fully paid / over-application, company and branch
// are refused by the existing caps, company checks and branchApplicationGuard.
// Reads are LOCKING only (no snapshot - see branchApplicationGuard).
// Phase C-2B: an over-application is a 400 (the request is invalid), with a
// code the entry screens show in-page - previously a plain Error (500).
function exceedsBalance(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = "APPLICATION_EXCEEDS_BALANCE";
  return err;
}

function invoiceNotPayable(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = "INVOICE_NOT_PAYABLE";
  return err;
}

async function assertInvoicePayable(conn, { label, status, balanceAmount, partyId, appliedType, appliedId }) {
  if (String(status || "").toUpperCase() !== "POSTED") {
    throw invoiceNotPayable(`${label} is not Posted (status: ${status || "unknown"}) and cannot be paid.`);
  }
  // Fully paid / over-applied: refused by the existing balance cap below
  // ("cannot exceed invoice balance of 0.00") - kept as the single message.
  if (String(appliedType || "").toUpperCase() === "OR" && appliedId && partyId !== null && partyId !== undefined) {
    const [orRows] = await conn.execute("SELECT customer_id FROM or_headers WHERE id = ? FOR UPDATE", [appliedId]);
    const payer = orRows[0]?.customer_id;
    if (payer !== null && payer !== undefined && Number(payer) !== Number(partyId)) {
      throw invoiceNotPayable(`${label} belongs to another customer.`);
    }
  }
}

async function assertApvPayable(conn, apvId, apv) {
  const label = apv.voucherNo ? `APV ${apv.voucherNo}` : `APV ${apvId}`;
  if (String(apv.status || "").toUpperCase() !== "POSTED") {
    throw notPayable(`${label} is not Posted (status: ${apv.status || "unknown"}) and cannot be paid.`);
  }
  const [rev] = await conn.execute(
    `SELECT 1 FROM jv_headers
     WHERE company_id = ? AND source_module = 'APV_REVERSAL' AND source_reference_id = ?
       AND UPPER(status) = 'POSTED'
     LIMIT 1`,
    [apv.companyId, apvId]
  );
  if (rev.length) throw notPayable(`${label} has been reversed and cannot be paid.`);
  if (Number(apv.balanceAmount || 0) <= 0.005) {
    throw notPayable(`${label} is already fully paid.`);
  }
}

// Phase 4F.2B (Commit B): the stored paid / balance / status of an AP
// beginning-balance line moves only when a POSTED CV settles or unsettles it.
// The columns stay incremental (an imported line may already carry a paid
// amount from the previous system that no application row represents); the
// foreign columns are recomputed from Posted CVs' applications.
// Phase 4F.2B: what THIS (not yet Posted) CV already proposes for one payable -
// the live / stored balances count only Posted CVs, so without it one Draft
// could propose the same open amount twice. A Posted CV's rows are already in
// those balances (returns 0).
async function ownPendingAllocation(conn, { sourceType, sourceId, appliedType, appliedId }) {
  if (String(appliedType || "").toUpperCase() !== "CV" || !appliedId) return { base: 0, foreign: 0 };
  const [[row]] = await conn.execute(
    `SELECT COALESCE(SUM(ta.amount), 0) AS base, COALESCE(SUM(COALESCE(ta.foreign_amount_applied, ta.amount)), 0) AS foreignAmt
       FROM transaction_applications ta JOIN cv_headers c ON c.id = ta.applied_id
      WHERE ta.source_type = ? AND ta.source_id = ? AND ta.applied_type = 'CV' AND ta.applied_id = ? AND UPPER(c.status) <> 'POSTED'
      FOR SHARE`, // a LOCKING read: sees a concurrent request's rows committed while this one waited on the payable's row lock
    [sourceType, sourceId, appliedId]
  );
  return { base: Number(row.base) || 0, foreign: Number(row.foreignAmt) || 0 };
}

async function refreshApBeginningForeign(conn, lineId) {
  const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "AP_BEGINNING", transactionId: lineId });
  if (foreignState.hasForeignCurrency) {
    await conn.execute(
      "UPDATE arap_beginning_balance_lines SET foreign_paid_amount = ?, foreign_balance_amount = ? WHERE id = ?",
      [foreignState.foreignPaidAmount, foreignState.foreignBalanceAmount, lineId]
    );
  }
}
// MySQL evaluates single-table UPDATE assignments left to right, a later
// expression seeing the columns already assigned - so `status` is derived
// from the NEW paid_amount / balance_amount (the previous inline SQL
// re-applied the amount there and could store Paid for a partial payment or
// Unpaid for a line still partly paid).
async function settleApBeginning(conn, lineId, baseAmount) {
  await conn.execute(
    `UPDATE arap_beginning_balance_lines
     SET paid_amount = COALESCE(paid_amount, 0) + ?,
         balance_amount = GREATEST(COALESCE(balance_amount, credit, 0) - ?, 0),
         status = CASE WHEN balance_amount <= 0 THEN 'Paid' ELSE 'Partially Paid' END
     WHERE id = ?`,
    [baseAmount, baseAmount, lineId]
  );
  await refreshApBeginningForeign(conn, lineId);
}
async function unsettleApBeginning(conn, lineId, baseAmount) {
  await conn.execute(
    `UPDATE arap_beginning_balance_lines
     SET paid_amount = GREATEST(COALESCE(paid_amount, 0) - ?, 0),
         balance_amount = LEAST(COALESCE(balance_amount, credit, 0) + ?, COALESCE(credit, 0)),
         status = CASE WHEN paid_amount <= 0 THEN 'Unpaid' WHEN balance_amount > 0 THEN 'Partially Paid' ELSE 'Paid' END
     WHERE id = ?`,
    [baseAmount, baseAmount, lineId]
  );
  await refreshApBeginningForeign(conn, lineId);
}

async function applyApvPayment(conn, {
  appItem,
  appliedType, // "CV"
  appliedId,
  paymentCurrencyCode,
  paymentExchangeRate,
  baseCurrencyCode,
  fallbackDate,
  isPosting,
  companyId,
}) {
  const sourceId = appItem.sourceId ?? appItem.apvId ?? null;
  const requestedAmount = Number(appItem.amount || 0);
  if (!sourceId || requestedAmount <= 0) return null;

  const applicationDate = appItem.applicationDate || fallbackDate || new Date().toISOString().slice(0, 10);
  const sourceType = appItem.sourceType === "AP_BEGINNING" ? "AP_BEGINNING" : "APV";
  await assertSameBranchApplication(conn, { appliedType, appliedId, sourceType, sourceId });

  if (sourceType === "AP_BEGINNING") {
    const [rows] = await conn.execute(
      `SELECT COALESCE(l.balance_amount, l.credit, 0) AS balanceAmount, h.company_id AS companyId, h.status AS headerStatus
       FROM arap_beginning_balance_lines l
       JOIN arap_beginning_balance_headers h ON h.id = l.header_id
       WHERE l.id = ? FOR UPDATE`,
      [sourceId]
    );
    if (!rows.length) throw new Error(`AP beginning balance ${sourceId} was not found.`);
    if (companyId && rows[0].companyId !== companyId) {
      throw new Error(`AP beginning balance ${sourceId} does not belong to this company - cross-company payment application is not allowed.`);
    }
    // Same eligibility as /api/apv/unpaid: only a Posted beginning balance
    // with an open balance is a payable.
    if (String(rows[0].headerStatus || "").toUpperCase() !== "POSTED") {
      throw notPayable(`AP beginning balance ${sourceId} is not Posted (status: ${rows[0].headerStatus || "unknown"}) and cannot be paid.`);
    }
    if (Number(rows[0].balanceAmount || 0) <= 0.005) {
      throw notPayable(`AP beginning balance ${sourceId} is already fully paid.`);
    }

    const sourceSnapshot = await TransactionCurrencyService.getSnapshot("AP_BEGINNING", sourceId);
    const isForeign = !!sourceSnapshot && sourceSnapshot.currencyId !== sourceSnapshot.baseCurrencyId;

    // Phase 4F.2B: stored balance counts Posted CVs only; a Draft CV may still
    // never propose more than is open, including its own earlier rows.
    const ownBb = await ownPendingAllocation(conn, { sourceType: "AP_BEGINNING", sourceId, appliedType, appliedId });
    let currentBalance;
    if (isForeign) {
      const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "AP_BEGINNING", transactionId: sourceId });
      currentBalance = Math.max(foreignState.foreignBalanceAmount - ownBb.foreign, 0);
    } else {
      currentBalance = Math.max(Number(rows[0].balanceAmount || 0) - ownBb.base, 0);
    }

    const application = TransactionCurrencyService.buildApplication({
      sourceCurrencyCode: isForeign ? sourceSnapshot.currencyCode : baseCurrencyCode,
      sourceExchangeRate: isForeign ? await resolveSettlementSourceRate(conn, "AP_BEGINNING", sourceId, sourceSnapshot.exchangeRate, applicationDate) : 1,
      paymentCurrencyCode,
      paymentExchangeRate,
      foreignAmountApplied: requestedAmount,
      perspective: "PAYABLE",
      isPosting,
    });

    if (application.foreignAmountApplied - currentBalance > 0.01) {
      throw exceedsBalance(`Payment amount cannot exceed AP beginning balance of ${currentBalance.toFixed(2)}.`);
    }

    let fxAccount = null;
    if (application.fxDifference !== 0) fxAccount = await payableFxAccount(companyId, application.fxDirection, isPosting); // Phase 4F.2C

    const [insertResult] = await conn.execute(
      `INSERT INTO transaction_applications (
         source_type, source_id, applied_type, applied_id, amount, application_date,
         source_currency_code, payment_currency_code, foreign_amount_applied,
         source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount,
         fx_difference, fx_direction, fx_account_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "AP_BEGINNING", sourceId, appliedType, appliedId, application.baseAmount, applicationDate,
        application.sourceCurrencyCode, application.paymentCurrencyCode, application.foreignAmountApplied,
        application.sourceExchangeRate, application.paymentExchangeRate, application.sourceBaseAmount, application.paymentBaseAmount,
        application.fxDifference, application.fxDirection, fxAccount?.accountId || null,
      ]
    );

    // Phase 4F.2B (Commit B): only a POSTED CV settles the beginning balance.
    // A Draft's row is its intended allocation; it is settled when the CV is
    // posted (PUT re-applies with isPosting; bulk posting calls
    // settleApBeginning for it).
    if (isPosting) await settleApBeginning(conn, sourceId, application.baseAmount);

    return { ...application, applicationId: insertResult.insertId, fxAccount };
  }

  const [apvRows] = await conn.execute(
    "SELECT COALESCE(balance_amount, total_credit, 0) AS balanceAmount, company_id AS companyId, voucher_no AS voucherNo, status FROM apv_headers WHERE id = ? FOR UPDATE",
    [sourceId]
  );
  if (!apvRows.length) throw new Error(`APV ${sourceId} was not found.`);
  // P0 TC1-062: cap against the LIVE payable (AP control amount -
  // applications), never a stale stored balance or the gross credit total.
  const liveApv = await ControlAmountService.getDocumentBalance(conn, "APV", sourceId);
  // Phase 4F.2B: the live balance counts Posted CVs only - a Draft CV may
  // still never propose more than is open, including its own earlier rows.
  const ownApv = await ownPendingAllocation(conn, { sourceType: "APV", sourceId, appliedType, appliedId });
  apvRows[0].balanceAmount = Math.max(Math.round((liveApv.balanceAmount - ownApv.base) * 100) / 100, 0);
  if (companyId && apvRows[0].companyId !== companyId) {
    throw new Error(`APV ${sourceId} does not belong to this company - cross-company payment application is not allowed.`);
  }
  await assertApvPayable(conn, sourceId, apvRows[0]);
  // Phase C-2B: the APV must be owed to the paying CV's payee (mirror of the
  // invoice-side customer check). Locking reads only - see
  // branchApplicationGuard; the APV row is already locked above (the
  // existing row-lock statement is kept verbatim).
  const [apvSupplierRows] = String(appliedType || "").toUpperCase() === "CV" && appliedId
    ? await conn.execute("SELECT supplier_id FROM apv_headers WHERE id = ? FOR UPDATE", [sourceId])
    : [[]];
  const apvSupplier = apvSupplierRows[0]?.supplier_id;
  if (apvSupplier !== null && apvSupplier !== undefined) {
    const [cvRows] = await conn.execute("SELECT payee_id FROM cv_headers WHERE id = ? FOR UPDATE", [appliedId]);
    const payee = cvRows[0]?.payee_id;
    if (payee !== null && payee !== undefined && Number(payee) !== Number(apvSupplier)) {
      throw notPayable(`APV ${apvRows[0].voucherNo || sourceId} belongs to another supplier.`);
    }
  }

  const sourceSnapshot = await TransactionCurrencyService.getSnapshot("APV", sourceId);
  const isForeign = !!sourceSnapshot && sourceSnapshot.currencyId !== sourceSnapshot.baseCurrencyId;

  let currentBalance;
  if (isForeign) {
    const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, { transactionType: "APV", transactionId: sourceId, foreignOriginalOverride: liveApv.foreignOriginal });
    currentBalance = Math.max(foreignState.foreignBalanceAmount - ownApv.foreign, 0);
  } else {
    currentBalance = Number(apvRows[0].balanceAmount || 0);
  }

  const application = TransactionCurrencyService.buildApplication({
    sourceCurrencyCode: isForeign ? sourceSnapshot.currencyCode : baseCurrencyCode,
    sourceExchangeRate: isForeign ? await resolveSettlementSourceRate(conn, "APV", sourceId, sourceSnapshot.exchangeRate, applicationDate) : 1,
    paymentCurrencyCode,
    paymentExchangeRate,
    foreignAmountApplied: requestedAmount,
    perspective: "PAYABLE",
    isPosting,
  });

  if (application.foreignAmountApplied - currentBalance > 0.01) {
    throw exceedsBalance(`Payment amount cannot exceed APV balance of ${currentBalance.toFixed(2)}.`);
  }

  // Phase 4F.2C: required (422) when posting; looked up for a Draft too, so
  // the Draft carries the realized FX the checker will post (see
  // payableFxAccount).
  let fxAccount = null;
  if (application.fxDifference !== 0) fxAccount = await payableFxAccount(companyId, application.fxDirection, isPosting);

  const [insertResult] = await conn.execute(
    `INSERT INTO transaction_applications (
       source_type, source_id, applied_type, applied_id, amount, application_date,
       source_currency_code, payment_currency_code, foreign_amount_applied,
       source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount,
       fx_difference, fx_direction, fx_account_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sourceType, sourceId, appliedType, appliedId, application.baseAmount, applicationDate,
      application.sourceCurrencyCode, application.paymentCurrencyCode, application.foreignAmountApplied,
      application.sourceExchangeRate, application.paymentExchangeRate, application.sourceBaseAmount, application.paymentBaseAmount,
      application.fxDifference, application.fxDirection, fxAccount?.accountId || null,
    ]
  );

  await updateApvPaymentStatus(conn, sourceId);
  return { ...application, applicationId: insertResult.insertId, fxAccount };
}

// ===================== PHASE 4F.2C: REALIZED FX IS PART OF THE DRAFT =====================
//
// Maker-Checker fingerprints a CV's content when the checker starts posting
// and again before commit (lib/postingControl.js). Realized FX used to be
// computed only while posting - it rewrites the AP line's base amount, adds
// the gain / loss line and changes the header totals - so every unchanged
// foreign-currency Draft was refused (409 POSTING_CONTENT_CHANGED).
//
// Now the SAME server-side computation runs when the Draft is saved: the
// accounting content the checker approves is the content the maker prepared.
// It is derived deterministically from the voucher's own foreign-currency
// lines, its stored exchange rate and its allocations, so posting recomputes
// it from the same inputs: unchanged -> identical fingerprint -> posts; a
// changed amount, rate or allocation -> different content -> refused, and the
// maker re-saves the Draft. Nothing is excluded from the fingerprint.
//
// The FX lines are system-generated and base-currency only: a client never
// enters them, and when it re-sends a Draft's stored lines they are dropped
// (stripRealizedFxLines) before the lines are converted and regenerated.
const REALIZED_FX_PARTICULARS = ["Realized Foreign Exchange Gain", "Realized Foreign Exchange Loss"];
function isRealizedFxLine(line) {
  return REALIZED_FX_PARTICULARS.includes(String((line && line.particulars) || "").trim());
}
function stripRealizedFxLines(lines) {
  return (Array.isArray(lines) ? lines : []).filter((l) => !isRealizedFxLine(l));
}
// Posting: the existing clear 422 when the account is missing. A Draft: the
// account when configured, else null (the Draft saves without realized FX and
// posting reports the missing account).
async function payableFxAccount(companyId, direction, isPosting) {
  return isPosting ? FxAccountService.requireFxAccount(companyId, direction) : FxAccountService.findFxAccount(companyId, direction);
}

// ===================== CHECKPOINT 3FX: REALIZED FX SETTLEMENT LINES =====================
//
// Runs once per OR/CV, AFTER all of its applyInvoicePayment/applyApvPayment
// calls (one per selected source document) have completed and their
// journal lines (Cash + the auto-filled AR/AP line) are already inserted
// into or_lines/cv_lines at the OR/CV's own uniform rate. That uniform
// conversion is exactly right for every line EXCEPT the AR/AP settlement
// line, which today's rate does not touch - the historical basis it's
// settling belongs to the SOURCE document's own (unchanged) rate. This
// function corrects exactly that one line and adds the FX line(s) needed
// to keep the voucher balanced. If every application settled at its
// source's own rate (the only case Checkpoint 3B allowed), fxDifference is
// 0 for all of them and this is a complete no-op - same-rate behavior is
// untouched.
//
// Math (verified against both worked examples in the 3FX spec before
// writing this code): let aggregateSourceBase = SUM(sourceBaseAmount) and
// aggregatePaymentBase = SUM(paymentBaseAmount) across all applications.
// The Cash/Bank line was already converted at aggregatePaymentBase (the
// OR/CV's own uniform rate applied to the SAME foreign total the AR/AP
// line carries). Overriding the AR/AP line to aggregateSourceBase and
// adding a Gain CREDIT / Loss DEBIT line for
// SUM(fxDifference where >0) / SUM(-fxDifference where <0) respectively
// balances exactly for ANY mix of gains and losses, because
// aggregatePaymentBase - aggregateSourceBase == SUM(fxDifference) by
// construction (fxDifference := paymentBaseAmount - sourceBaseAmount per
// application) == totalGain - totalLoss. Section 17: gain and loss are
// kept as two SEPARATE lines (never netted into one), so every
// application's own contribution stays traceable via its stored
// fx_account_id/fx_difference/fx_direction row.
async function applyForeignSettlementToLines(conn, {
  headerTable, // "or_headers" | "cv_headers"
  lineTable, // "or_lines" | "cv_lines"
  lineIdCol, // "or_id" | "cv_id"
  transactionId,
  applications, // the array of (non-null) results from applyInvoicePayment/applyApvPayment
  perspective, // "RECEIVABLE" | "PAYABLE"
  deferWhenAccountMissing = false, // Phase 4F.2C (CV Draft): leave the lines as entered
}) {
  const withFx = applications.filter(Boolean);
  if (!withFx.length) return { totalGainAmount: 0, totalLossAmount: 0 };
  // Phase 4F.2C: a CV Draft whose realized-FX account is not configured keeps
  // its lines as entered; posting it is refused with the clear 422.
  if (deferWhenAccountMissing && withFx.some((a) => a.fxDifference !== 0 && !a.fxAccount)) {
    return { totalGainAmount: 0, totalLossAmount: 0, deferred: true };
  }

  const aggregateSourceBase = roundMoney(withFx.reduce((s, a) => s + a.sourceBaseAmount, 0));
  // Must classify by each application's own fxDirection (already
  // perspective-aware, computed by buildApplication), NOT by the raw sign
  // of fxDifference - for PAYABLE that sign is inverted relative to
  // RECEIVABLE (a positive fxDifference is a GAIN for a receivable but a
  // LOSS for a payable). Using the raw sign here would silently swap
  // gain/loss for every APV->CV settlement.
  const totalGainAmount = roundMoney(withFx.reduce((s, a) => s + (a.fxDirection === "REALIZED_GAIN" ? Math.abs(a.fxDifference) : 0), 0));
  const totalLossAmount = roundMoney(withFx.reduce((s, a) => s + (a.fxDirection === "REALIZED_LOSS" ? Math.abs(a.fxDifference) : 0), 0));

  if (totalGainAmount === 0 && totalLossAmount === 0) return { totalGainAmount, totalLossAmount };

  // Locate the settlement line the same way the frontend does (title
  // contains "receivable"/"payable") - the only account-classification
  // signal this system has (chart_of_accounts has no dedicated AR/AP
  // flag). Every application in `withFx` came from a modal that only ever
  // shows once an AR/AP line exists on this exact voucher (section 28 of
  // the 3B spec), so failing to find one here indicates real data
  // corruption, not a normal path - fail loudly rather than silently
  // skip the correction and post a wrong historical basis.
  const titleFilter = perspective === "PAYABLE" ? "payable" : "receivable";
  const [lineRows] = await conn.execute(
    `SELECT t.id, t.debit, t.credit
     FROM ${lineTable} t
     JOIN chart_of_accounts coa ON coa.id = t.account_id
     WHERE t.${lineIdCol} = ? AND LOWER(coa.title) LIKE ?
     ORDER BY t.id`, // Phase 4F.2C: deterministic - the Draft and its posting pick the same line
    [transactionId, `%${titleFilter}%`]
  );
  if (!lineRows.length) {
    throw new Error(
      `Could not locate the ${perspective === "PAYABLE" ? "Accounts Payable" : "Accounts Receivable"} line to apply the realized FX adjustment to.`
    );
  }
  const settlementLine = lineRows[0];
  const settlementColumn = perspective === "PAYABLE" ? "debit" : "credit";

  await conn.execute(
    `UPDATE ${lineTable} SET ${settlementColumn} = ? WHERE id = ?`,
    [aggregateSourceBase, settlementLine.id]
  );

  if (totalGainAmount > 0) {
    const gainAccount = withFx.find((a) => a.fxDirection === "REALIZED_GAIN")?.fxAccount;
    await conn.execute(
      `INSERT INTO ${lineTable} (${lineIdCol}, account_id, account_code, account_title, particulars, debit, credit)
       VALUES (?, ?, ?, ?, 'Realized Foreign Exchange Gain', 0, ?)`,
      [transactionId, gainAccount.accountId, gainAccount.accountCode, gainAccount.accountTitle, totalGainAmount]
    );
  }
  if (totalLossAmount > 0) {
    const lossAccount = withFx.find((a) => a.fxDirection === "REALIZED_LOSS")?.fxAccount;
    await conn.execute(
      `INSERT INTO ${lineTable} (${lineIdCol}, account_id, account_code, account_title, particulars, debit, credit)
       VALUES (?, ?, ?, ?, 'Realized Foreign Exchange Loss', ?, 0)`,
      [transactionId, lossAccount.accountId, lossAccount.accountCode, lossAccount.accountTitle, totalLossAmount]
    );
  }

  // Section 18: assert exact balance before letting the caller commit -
  // this is provably guaranteed by the math above, but a real assertion
  // (not just a comment) is what section 18 explicitly asks for. Any
  // failure rolls back the entire atomic transaction (the caller's
  // conn.rollback() in its catch block), never a partially-applied state.
  const [balanceRows] = await conn.execute(
    `SELECT COALESCE(SUM(debit), 0) AS totalDebit, COALESCE(SUM(credit), 0) AS totalCredit FROM ${lineTable} WHERE ${lineIdCol} = ?`,
    [transactionId]
  );
  const { totalDebit, totalCredit } = balanceRows[0];
  if (Math.abs(Number(totalDebit) - Number(totalCredit)) > 0.01) {
    throw new Error(
      `Realized FX settlement produced an unbalanced voucher (debit ${totalDebit} vs credit ${totalCredit}) - posting has been cancelled.`
    );
  }

  await conn.execute(`UPDATE ${headerTable} SET total_debit = ?, total_credit = ? WHERE id = ?`, [
    totalDebit, totalCredit, transactionId,
  ]);

  return { totalGainAmount, totalLossAmount };
}

module.exports = {
  assertInvoicePayable,
  updateInvoicePaymentStatus,
  updateApvPaymentStatus,
  applyInvoicePayment,
  applyApvPayment,
  assertApvPayable,
  applyForeignSettlementToLines,
  REALIZED_FX_PARTICULARS,
  isRealizedFxLine,
  stripRealizedFxLines,
  settleApBeginning, // Phase 4F.2B
  ownPendingAllocation, // Phase 4F.2B
  unsettleApBeginning, // Phase 4F.2B
};
