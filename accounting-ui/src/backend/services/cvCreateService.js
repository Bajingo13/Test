// CV creation, shared by POST /api/cv and the CV import (Phase 5B.2).
//
// Moved VERBATIM out of the server.js route handler (the same pattern as
// apvCreateService.js) so the import creates each Draft CV with exactly the
// same rules: realized-FX line stripping, Draft-only (Maker-Checker), EWT
// resolution, voucher uniqueness, open period, required lines, AP control
// amount, currency, payment details, supplier rule, branch, lines, payment
// applications (applyApvPayment - Commit B: a Draft never settles), realized
// FX, snapshot, PAYMENT_APPLIED / CREATE audit and the maker. The caller owns
// beginTransaction / commit / rollback.
//
// resolveCompanyId is called at the point the route always resolved the
// company. branchId (optional): a FIXED branch (the import's batch branch).
// req (optional): the request, for the FX settlement audit's request meta.
// auditNote / auditExtra (optional): appended to the CREATE audit row.
const { logAudit } = require("../lib/audit");
const PostingControl = require("../lib/postingControl");
const { logFxSettlementAudit } = require("../lib/fxSettlementAudit");
const TransactionCurrencyService = require("./transactionCurrencyService");
const AccountingPeriodService = require("./accountingPeriodService");
const ControlAmountService = require("./controlAmountService");
const TransactionPartyService = require("./transactionPartyService");
const PaymentDetails = require("./paymentDetailsService");
const { resolveTaxWithholding } = require("./apvCreateService");
const { assertVoucherNoUnique, normalizeVoucherNo } = require("./voucherNumberService");
const { assertRequiredTransactionLines } = require("./transactionLineValidation");
const { assertWriteStatus } = require("./voidCancelService");
const { applyApvPayment, applyForeignSettlementToLines, stripRealizedFxLines } = require("./paymentApplicationService");
const TxBranch = require("./transactionBranchEnforcement");

async function createCvRecord(conn, { user, body, resolveCompanyId, branchId: fixedBranchId, req = null, auditNote = "", auditExtra = null }) {
  req = req || { user };
  const {
    voucherNo,
    payeeId,
    payeeName,
    transactionDate,
    referenceNo,
    checkNo,
    description,
    totalDebit,
    totalCredit,
    status,
    paymentMethod,
    bankAccountId,
    checkDate,
    lines: rawLines = [], // Phase 4F.2C: see stripRealizedFxLines below
    apvApplications = [],
    atcCode,
    taxWithheldAmount,
    payeeTin,
    currency,
  } = body;
  // Phase 4F.2C: realized-FX lines are system-generated from the allocations
  // (applyForeignSettlementToLines below) - a re-sent Draft's stored FX lines
  // are dropped here and regenerated, never taken from the client.
  const lines = stripRealizedFxLines(rawLines);

  const finalPayeeId = payeeId ?? body.supplierId ?? null;
  const finalPayeeName = payeeName || body.supplierName || "";
  const finalStatus = status || "Draft";
  PostingControl.assertDraftOnCreate("CV", finalStatus);
  assertWriteStatus(finalStatus); // Phase 7K
  const isPosting = String(finalStatus).toUpperCase() === "POSTED";

  const ewt = await resolveTaxWithholding(conn, {
    moduleLabel: "CV",
    atcCode,
    lines,
    totalCredit: Number(totalCredit) || 0,
    clientTaxWithheldAmount: taxWithheldAmount,
    vatKeyword: "input vat",
  });

  const companyId = await resolveCompanyId();
  await assertVoucherNoUnique(conn, { module: "CV", companyId, voucherNo });
  await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user }, conn);
  assertRequiredTransactionLines(lines);
  // P0 TC1-084 (Option A): a posted CV that moves the AP control account must be
  // fully applied - there is no unapplied/advance-payment subledger.
  await ControlAmountService.assertControlAmountFullyApplied(conn, {
    type: "CV", lines, isPosting,
    appliedTotal: (apvApplications || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0),
  });
  const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
    user, companyId, transactionType: "CV", transactionId: null, currencyPayload: currency,
    lines, grossAmount: Number(totalCredit) || 0, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
    isPosting,
  });

  // R9: one validated set of payment fields (method, bank account, check
  // or transfer details) - see paymentDetailsService.
  const payment = await PaymentDetails.resolvePaymentDetails(conn, body, { isPosting, companyId, user });
  // P1: the CV party must be a SUPPLIER of this company (server-enforced, Drafts included).
  await TransactionPartyService.resolveTransactionParty(conn, { module: "CV", companyId, partyId: finalPayeeId });
  const txBranchId = await TxBranch.prepareCreate(conn, user, { companyId, body, partyIds: [finalPayeeId], forcedBranchId: fixedBranchId }); // Phase C-1
  const [result] = await conn.execute(
    `INSERT INTO cv_headers(
      company_id,
      voucher_no,
      payee_id,
      payee_name,
      transaction_date,
      reference_no,
      check_no,
      description,
      total_debit,
      total_credit,
      status,
      payment_method,
      bank_account_id,
      check_date,
      payment_reference,
      payment_date,
      atc_code,
      tax_type,
      tax_rate,
      tax_withheld_amount,
      taxable_base,
      payee_tin,
      currency_id
    )
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      companyId,
      (normalizeVoucherNo(voucherNo) || ""),
      finalPayeeId,
      finalPayeeName,
      transactionDate || null,
      referenceNo || "",
      payment.checkNo,
      description || "",
      currencyResult.baseTotalDebit,
      currencyResult.baseTotalCredit,
      finalStatus,
      payment.paymentMethod,
      payment.bankAccountId,
      payment.checkDate,
      payment.paymentReference,
      payment.paymentDate,
      ewt.atcCode,
      ewt.taxType,
      ewt.taxRate,
      ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
      ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
      payeeTin || null,
      currencyResult.currencyId,
    ]
  );

  const cvId = result.insertId;
  await TxBranch.assign(conn, "cv_headers", cvId, txBranchId);

  for (const line of currencyResult.lines) {
    await conn.execute(
      `INSERT INTO cv_lines(
        cv_id,
        account_id,
        account_code,
        account_title,
        particulars,
        gen_ref,
        gen_name,
        debit,
        credit,
        foreign_debit,
        foreign_credit
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        cvId,
        line.accountId ?? null,
        line.accountCode || "",
        line.accountTitle || "",
        line.particulars || "",
        line.genRef || "",
        line.genName || "",
        line.baseDebit,
        line.baseCredit,
        line.foreignDebit,
        line.foreignCredit,
      ]
    );
  }

  const cvApplications = [];
  for (const appItem of apvApplications) {
    cvApplications.push(
      await applyApvPayment(conn, {
        appItem,
        appliedType: "CV",
        appliedId: cvId,
        paymentCurrencyCode: currencyResult.currencyCode,
        paymentExchangeRate: currencyResult.rateInfo.exchangeRate,
        baseCurrencyCode: currencyResult.baseCurrencyCode,
        fallbackDate: transactionDate,
        isPosting,
        companyId,
      })
    );
  }
  // Phase 4F.2C: realized FX is computed when the Draft is saved too, by the
  // same code, so the content the checker posts is the content the maker
  // prepared (and fingerprinted). Posting recomputes it from the same inputs:
  // unchanged -> identical; changed -> 409 POSTING_CONTENT_CHANGED. A Draft
  // whose FX account is not configured keeps its lines as entered; posting
  // it is refused with the clear 422 (applyApvPayment).
  const cvFxResult = await applyForeignSettlementToLines(conn, {
    headerTable: "cv_headers", lineTable: "cv_lines", lineIdCol: "cv_id",
    transactionId: cvId, applications: cvApplications, perspective: "PAYABLE",
    deferWhenAccountMissing: !isPosting,
  });
  await logFxSettlementAudit(conn, {
    req, moduleKey: "TRANSACTIONS.CV", appliedType: "CV", appliedId: cvId, companyId,
    applications: cvApplications, fxResult: isPosting ? cvFxResult : null, // Phase 4F.2C: a posting event only
  });

  await TransactionCurrencyService.saveSnapshot(conn, {
    companyId, transactionType: "CV", transactionId: cvId,
    currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
    baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
    rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
    userId: user.id, lockNow: isPosting,
  });

  // Phase 4: PAYMENT_APPLIED - curated, document-level summary of the
  // applications just created, mirroring OR CREATE's own PAYMENT_APPLIED
  // event and the existing logFxSettlementAudit summarization pattern.
  // cvApplications[i] pairs with apvApplications[i] at the same index
  // (possibly null when applyApvPayment skipped a raw entry).
  const cvAppliedPayments = apvApplications
    .map((appItem, i) => ({ appItem, result: cvApplications[i] }))
    .filter((p) => p.result)
    .map((p) => ({
      sourceType: p.appItem.sourceType === "AP_BEGINNING" ? "AP_BEGINNING" : "APV",
      sourceId: p.appItem.sourceId ?? p.appItem.apvId ?? null,
      amount: p.result.foreignAmountApplied,
      applicationDate: p.appItem.applicationDate || transactionDate,
    }));
  if (cvAppliedPayments.length > 0) {
    await logAudit(conn, {
      module: "TRANSACTIONS",
      entityType: "CV",
      entityId: cvId,
      companyId,
      action: "PAYMENT_APPLIED",
      description: `CV ${voucherNo} applied ${cvAppliedPayments.length} payment(s)`,
      afterData: { applications: cvAppliedPayments },
      user,
    });
  }

  // module/entityType: "TRANSACTIONS"/"CV" - matches CV's own existing
  // Cancel/Void/Reverse audit events, keeping CV's audit trail under one
  // consistent module value. CREATE only - APV application auditing is
  // described separately by PAYMENT_APPLIED above, not repeated here.
  await logAudit(conn, {
    module: "TRANSACTIONS",
    entityType: "CV",
    entityId: cvId,
    companyId,
    action: "CREATE",
    description: `CV ${voucherNo} created (${finalStatus})${auditNote}`,
    afterData: {
      voucherNo, payeeName: finalPayeeName, transactionDate, status: finalStatus,
      totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
      currencyCode: currencyResult.currencyCode,
      ...(auditExtra || {}),
    },
    user,
  });

  await PostingControl.recordCreated(conn, "CV", cvId, user);

  return { id: cvId, voucherNo: normalizeVoucherNo(voucherNo) || "", status: finalStatus, totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit };
}

module.exports = { createCvRecord };
