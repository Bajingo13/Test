// Invoice creation, shared by POST /api/invoices and the invoice import
// (Phase 5C.1).
//
// Moved VERBATIM out of the server.js route handler (the same pattern as
// apvCreateService.js / cvCreateService.js) so the import creates each Draft
// invoice with exactly the same rules: Draft only (Maker-Checker), EWT
// resolution, voucher uniqueness, open period, required lines, currency,
// EWT reconciliation, customer rule, branch, lines, structured tax entries
// (validateVatTaxEntry for every OUTPUT_VAT / INPUT_VAT entry), snapshot,
// receivable seeding (updateInvoicePaymentStatus), the server-minted
// verification token + signature (InvoiceVerificationService), the CREATE
// audit and the maker. The caller owns beginTransaction / commit / rollback.
//
// resolveCompanyId is called at the point the route always resolved the
// company. branchId (optional): a FIXED branch (the import's batch branch).
// auditNote / auditExtra (optional): appended to the CREATE audit row.
const { logAudit } = require("../lib/audit");
const PostingControl = require("../lib/postingControl");
const TransactionCurrencyService = require("./transactionCurrencyService");
const AccountingPeriodService = require("./accountingPeriodService");
const TaxEntryService = require("./taxEntryService");
const TransactionPartyService = require("./transactionPartyService");
const InvoiceVerificationService = require("./invoiceVerificationService");
const { resolveTaxWithholding } = require("./apvCreateService");
const { assertVoucherNoUnique, normalizeVoucherNo } = require("./voucherNumberService");
const { assertRequiredTransactionLines } = require("./transactionLineValidation");
const { updateInvoicePaymentStatus } = require("./paymentApplicationService");
const TxBranch = require("./transactionBranchEnforcement");

async function createInvoiceRecord(conn, { user, body, resolveCompanyId, branchId: fixedBranchId, auditNote = "", auditExtra = null }) {
  const {
    voucherNo,
    customerId,
    customerName,
    transactionDate,
    dueDate,
    terms,
    referenceNo,
    description,
    remarks,
    totalDebit,
    totalCredit,
    status,
    invoiceType,
    recurrenceFrequency,
    lines,
    atcCode,
    taxWithheldAmount,
    currency,
  } = body;

  const total = Number(totalDebit || 0); // gross in the TRANSACTION currency
  const finalStatus = status || "DRAFT";
  PostingControl.assertDraftOnCreate("INV", finalStatus);

  // EWT stays completely unchanged - still operates on the raw
  // transaction-currency lines/gross, exactly as the EWT phase built it.
  const ewt = await resolveTaxWithholding(conn, {
    moduleLabel: "Invoice",
    atcCode,
    lines,
    totalCredit: total,
    clientTaxWithheldAmount: taxWithheldAmount,
    vatKeyword: "output vat",
  });

  const companyId = await resolveCompanyId();
  await assertVoucherNoUnique(conn, { module: "INV", companyId, voucherNo });
  await AccountingPeriodService.assertPeriodOpen({
    companyId, transactionDate, operation: "CREATE", user,
  }, conn);
  assertRequiredTransactionLines(lines);
  const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
    user, companyId, transactionType: "INV", transactionId: null, currencyPayload: currency,
    lines, grossAmount: total, vatKeyword: "output vat", taxWithheldAmount: ewt.taxWithheldAmount,
    isPosting: String(finalStatus).toUpperCase() === "POSTED",
  });

  // Phase 7C.1: reconciles the submitted EWT journal line (if any)
  // against the authoritative `ewt` result computed above - a brand-new
  // transaction has no existing atc_code, so any non-null atcCode here
  // is by definition a new EWT application and requires a matching
  // line. Throws before any row is written; caught by this route's own
  // catch block below (rollback + statusCode/code-aware response).
  const reconciledEwt = TaxEntryService.reconcileEwtTaxEntry({
    ewt, lines: currencyResult.lines, existingAtcCode: null, expectedSide: "debit", moduleLabel: "Invoice",
  });

  // P1: the INV party must be a CUSTOMER of this company (server-enforced, Drafts included).
  await TransactionPartyService.resolveTransactionParty(conn, { module: "INV", companyId, partyId: customerId });
  const txBranchId = await TxBranch.prepareCreate(conn, user, { companyId, body, partyIds: [customerId], forcedBranchId: fixedBranchId }); // Phase C-1
  const [result] = await conn.execute(
    `INSERT INTO invoice_headers (
      company_id,
      voucher_no,
      customer_id,
      customer_name,
      transaction_date,
      due_date,
      terms,
      reference_no,
      description,
      remarks,
      total_debit,
      total_credit,
      paid_amount,
      balance_amount,
      payment_status,
      status,
      invoice_type,
      recurrence_frequency,
      atc_code,
      tax_type,
      tax_rate,
      tax_withheld_amount,
      taxable_base,
      currency_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId,
      normalizeVoucherNo(voucherNo),
      customerId || null,
      customerName || "",
      transactionDate || null,
      dueDate || transactionDate || null,
      terms || null,
      referenceNo || "",
      description || "",
      remarks || "",
      currencyResult.baseTotalDebit,
      currencyResult.baseTotalCredit,
      0,
      currencyResult.baseTotalDebit,
      "Unpaid",
      finalStatus,
      invoiceType === "Recurring" ? "Recurring" : "Standard",
      invoiceType === "Recurring" ? recurrenceFrequency || "Monthly" : null,
      ewt.atcCode,
      ewt.taxType,
      ewt.taxRate,
      // Stored EWT figures are BASE-currency (BIR remittance/Form 2307
      // reports assume PHP) - the snapshot table below separately keeps
      // the transaction-currency (foreign) EWT for display/audit.
      ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
      ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
      currencyResult.currencyId,
    ]
  );

  const invoiceId = result.insertId;
  await TxBranch.assign(conn, "invoice_headers", invoiceId, txBranchId);

  // Phase 7C: each client line may carry an optional `taxEntry` object
  // (from the Input/Output VAT or EWT popup) - it survives
  // resolveTransactionCurrency() untouched (computeBaseLines() spreads
  // `...line` first) since that function has no reason to know about it.
  // A VAT-type entry's amount is independently re-validated against the
  // ONE centralized helper before it's allowed onto this line - see
  // taxEntryService.js's own comment on why a mismatch is rejected
  // rather than silently corrected, unlike EWT's header-only precedent.
  const taxEntriesToSave = [];

  for (const line of currencyResult.lines) {
    if (line.taxEntry && (line.taxEntry.entryType === "INPUT_VAT" || line.taxEntry.entryType === "OUTPUT_VAT")) {
      TaxEntryService.validateVatTaxEntry(line.taxEntry, line.foreignDebit || line.foreignCredit);
    }

    const [lineResult] = await conn.execute(
      `INSERT INTO invoice_lines (
        invoice_id,
        account_id,
        account_code,
        account_title,
        particulars,
        debit,
        credit,
        gen_ref,
        gen_name,
        foreign_debit,
        foreign_credit
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceId,
        line.accountId || null,
        line.accountCode || "",
        line.accountTitle || "",
        line.particulars || "",
        line.baseDebit,
        line.baseCredit,
        line.genRef || "",
        line.genName || "",
        line.foreignDebit,
        line.foreignCredit,
      ]
    );

    if (reconciledEwt && line === reconciledEwt.lineRef) {
      // Phase 7C.1: the EWT line's saved metadata comes from the
      // RECONCILED (backend-authoritative) entry, never the client's raw
      // taxEntry - see reconcileEwtTaxEntry()'s own comment for why this
      // is what guarantees header/structured-entry/journal-line
      // agreement by construction.
      taxEntriesToSave.push({
        ...reconciledEwt.entry,
        lineId: lineResult.insertId,
        accountId: line.accountId || null,
      });
    } else if (line.taxEntry) {
      // Phase 7C bug fix (caught via Playwright, see the completion
      // report's "bugs discovered/fixed" item): a RELOADED taxEntry
      // already carries its OWN lineId/accountId fields (from
      // loadTaxEntries()'s own SELECT aliases) - spreading it AFTER
      // these two let that stale, previous-save lineId silently
      // clobber the line that was just actually inserted THIS save.
      // The structural fields (lineId/accountId) must always win over
      // whatever the client echoed back; only the content fields
      // (party/amounts/etc.) come from the client's taxEntry.
      taxEntriesToSave.push({
        ...line.taxEntry,
        lineId: lineResult.insertId,
        accountId: line.accountId || null,
      });
    }
  }

  await TaxEntryService.saveTaxEntries(conn, {
    companyId, transactionType: "INV", transactionId: invoiceId,
    entries: taxEntriesToSave, userId: user.id,
  });

  await TransactionCurrencyService.saveSnapshot(conn, {
    companyId, transactionType: "INV", transactionId: invoiceId,
    currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
    baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
    rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
    userId: user.id, lockNow: String(finalStatus).toUpperCase() === "POSTED",
  });

  // P0 TC1-062 mirror: seed paid/balance/payment_status from the
  // authoritative AR control amount (net of customer withholding), the
  // same way PUT /api/invoices already recomputes it after an edit.
  await updateInvoicePaymentStatus(conn, invoiceId);

  // Mints this invoice's verification token + HMAC signature exactly
  // once, inside this same transaction - see invoiceVerificationService's
  // own header for why it is never regenerated afterward (reprints, PDF
  // exports, and emails all reuse it).
  await InvoiceVerificationService.issueVerification(conn, {
    invoiceId,
    voucherNo: normalizeVoucherNo(voucherNo),
    transactionDate: transactionDate || null,
    customerId: customerId || null,
    customerName: customerName || "",
    totalDebit: currencyResult.baseTotalDebit,
    totalCredit: currencyResult.baseTotalCredit,
    currencyId: currencyResult.currencyId,
    companyId,
  });

  await logAudit(conn, {
    module: "INV",
    entityType: "INV",
    entityId: invoiceId,
    companyId,
    action: "CREATE",
    description: `Invoice ${voucherNo} created (${finalStatus})${auditNote}`,
    afterData: {
      voucherNo, customerName, transactionDate, status: finalStatus,
      totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
      currencyCode: currencyResult.currencyCode,
      ...(auditExtra || {}),
    },
    user,
  });

  await PostingControl.recordCreated(conn, "INV", invoiceId, user);

  return { id: invoiceId, voucherNo: normalizeVoucherNo(voucherNo), status: finalStatus, totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit };
}

module.exports = { createInvoiceRecord };
