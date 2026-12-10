// Phase 5B.2 - Transaction Upload / Import: Cash Vouchers (base currency).
//
// The engine (transactionImportEngine.js) parses, validates, stages and commits
// exactly as for JV / APV. Each CV is created by the SAME service as the CV
// form (cvCreateService.createCvRecord): Draft only (Maker-Checker), maker =
// importer, voucher uniqueness, open period, required lines, currency, payment
// details, supplier rule, branch, lines, payment applications through
// paymentApplicationService.applyApvPayment (Commit B: a Draft CV's
// applications are intended allocations - they never settle an APV / AP
// beginning balance until the CV is posted; caps count the Draft's own rows),
// snapshot, PAYMENT_APPLIED / CREATE audit. Nothing is re-implemented here.
//
// One sheet, two kinds of row (works the same in Excel and CSV):
//   Row Type LINE  (or blank) - an accounting line (Account Code, Debit, Credit)
//   Row Type APPLY            - a payment allocation: Apply To (APV / AP
//                               BEGINNING), Source Reference (the APV voucher
//                               number / the beginning balance document
//                               number) and Amount Applied
// Rows of one CV share its Voucher No and stay together.
//
// Preview checks (re-run at commit): supplier (an ACTIVE SUPPLIER, shared or
// of the branch); complete payment details for the method (the posting rule of
// paymentDetailsService - every imported CV is postable); no tax-control
// account and no tax column (VAT / EWT are not imported); allocations through
// TransactionBranchService.validateApplications (the read-only CV -> APV
// pre-check: document, company, branch, supplier, posted, not reversed, open
// balance, per-CV cap) - in a company WITHOUT branches in its company-level
// mode, which applies the save path's own branch rule (both sides without a
// branch) - plus base currency only; the AP debit equals the allocations
// (ControlAmountService, posting rule).
// Phase 5B.2A - non-blocking WARNINGS (the CV form and backend accept these):
//   - the CV does not credit the selected bank's Chart of Accounts account, or
//     (no bank) credits no BANK / CASH account - bank reconciliation will not
//     see the payment on a bank account;
//   - several CVs of the file propose more, together, on one APV / beginning
//     balance than is open now - each may be imported as a Draft; posting
//     decides (a later posting that no longer fits is refused, never overpays).
const Engine = require("./transactionImportEngine");
const { createCvRecord } = require("./cvCreateService");
const PaymentDetails = require("./paymentDetailsService");
const ControlAmountService = require("./controlAmountService");
const TransactionBranchService = require("./transactionBranchService");

const TAX_MESSAGE = "VAT and withholding tax (EWT) cannot be imported - enter tax-bearing CVs in the CV form, where the tax is recorded for the VAT and BIR reports. Remove this value.";
const TAX_CONTROL = { "INPUT VAT": "VAT", "OUTPUT VAT": "VAT", "EXPANDED TAX": "EWT", "FINAL TAX": "EWT" };
const APPLY_KINDS = { APV: "APV", "AP BEGINNING": "AP_BEGINNING", "AP_BEGINNING": "AP_BEGINNING", "BEGINNING BALANCE": "AP_BEGINNING", "AP BEGINNING BALANCE": "AP_BEGINNING", BEGINNING: "AP_BEGINNING" };
const { text, codeKey, round2 } = Engine;

const COLUMNS = [
  { key: "rowType", header: "Row Type", aliases: ["row type", "type"], width: 10,
    note: "LINE (or blank) for an accounting line; APPLY for a payment allocation to an APV or AP beginning balance." },
  { key: "voucherNo", header: "Voucher No", required: true, aliases: ["voucher no", "voucher number", "cv no", "cv number"], width: 18,
    note: "Required on every row. Rows with the same Voucher No form one CV - keep its rows together. Must be new for this company." },
  { key: "transactionDate", header: "Transaction Date", required: true, aliases: ["transaction date", "cv date", "date"], width: 16, note: "Required on the CV's first row (YYYY-MM-DD or an Excel date)." },
  { key: "supplierCode", header: "Supplier Code", required: true, aliases: ["supplier code", "payee code", "supplier", "payee"], width: 16,
    note: "Required on the CV's first row: the General Library code of an active Supplier (shared, or of the selected branch)." },
  { key: "supplierName", header: "Supplier Name", aliases: ["supplier name", "payee name"], width: 24, note: "Optional, for your reference - the General Library name is used." },
  { key: "referenceNo", header: "Reference No", aliases: ["reference no", "reference number", "reference"], width: 16, note: "Optional, one per CV." },
  { key: "description", header: "Description", aliases: ["description"], width: 28, note: "Optional, one per CV." },
  { key: "paymentMethod", header: "Payment Method", required: true, aliases: ["payment method", "method"], width: 14, note: "Cash, Check or Bank Transfer - one per CV." },
  { key: "bankCode", header: "Bank Code", aliases: ["bank code", "bank account", "bank"], width: 14,
    note: "Bank account code (File Setup > Bank Codes). Required for Check and Bank Transfer; optional for Cash. The CV must credit this bank's Chart of Accounts account." },
  { key: "checkNo", header: "Check No", aliases: ["check no", "check number", "cheque no"], width: 14, note: "Check payments: required." },
  { key: "checkDate", header: "Check Date", aliases: ["check date", "cheque date"], width: 14, note: "Check payments: required (YYYY-MM-DD)." },
  { key: "transferReference", header: "Transfer Reference", aliases: ["transfer reference", "payment reference"], width: 18, note: "Bank Transfer payments: required." },
  { key: "transferDate", header: "Transfer Date", aliases: ["transfer date", "payment date"], width: 14, note: "Bank Transfer payments: required (YYYY-MM-DD)." },
  { key: "accountCode", header: "Account Code", required: true, aliases: ["account code", "acct code"], width: 16,
    note: "LINE rows: required. A shared account or one of the selected branch's own accounts." },
  { key: "accountTitle", header: "Account Title", aliases: ["account title", "account name"], width: 24, note: "Optional, for your reference." },
  { key: "particulars", header: "Particulars", aliases: ["particulars", "line description"], width: 24, note: "Optional line description." },
  { key: "genRef", header: "Gen Ref", aliases: ["gen ref", "general library code", "party code"], width: 12, note: "Optional General Library code of this company / branch." },
  { key: "debit", header: "Debit", required: true, aliases: ["debit"], width: 14, note: "LINE rows: Debit or Credit, positive, at most 2 decimals. A CV paying APVs debits Accounts Payable (AP CODE)." },
  { key: "credit", header: "Credit", required: true, aliases: ["credit"], width: 14, note: "LINE rows. Each CV's Debit total must equal its Credit total." },
  { key: "applyTo", header: "Apply To", aliases: ["apply to", "source type", "settles"], width: 14, note: "APPLY rows: APV or AP BEGINNING." },
  { key: "sourceRef", header: "Source Reference", aliases: ["source reference", "source no", "apv no", "document no"], width: 18,
    note: "APPLY rows: the APV's voucher number, or the AP beginning balance's document number - of the same supplier and branch, Posted, with an open balance." },
  { key: "amountApplied", header: "Amount Applied", aliases: ["amount applied", "applied amount", "allocation"], width: 14,
    note: "APPLY rows: the amount this CV pays on that document. The total must equal the CV's Accounts Payable debit." },
  { key: "branchCode", header: "Branch Code", aliases: ["branch code", "branch"], width: 12, note: "Optional. If filled, must be the branch selected for the import." },
  { key: "currencyCode", header: "Currency", aliases: ["currency", "currency code"], width: 10, note: "Optional. Base currency only." },
];

function classifyRow(d) {
  const t = text(d.rowType).toUpperCase();
  if (!t || t === "LINE") return "LINE";
  if (["APPLY", "APPLICATION", "ALLOCATION"].includes(t)) return "APPLY";
  return null;
}

function parseExtraRow({ row, data, label }) {
  const errors = [];
  const err = (column, message) => errors.push({ row, column, message });
  for (const k of ["accountCode", "debit", "credit"]) {
    if (text(data[k]) !== "") err(label[k], `An APPLY row is a payment allocation - leave ${label[k]} blank (accounting lines are LINE rows).`);
  }
  const kindRaw = text(data.applyTo).toUpperCase().replace(/\s+/g, " ");
  const sourceType = APPLY_KINDS[kindRaw] || null;
  if (!kindRaw) err(label.applyTo, "Apply To is required on an APPLY row (APV or AP BEGINNING).");
  else if (!sourceType) err(label.applyTo, `Apply To "${text(data.applyTo)}" must be APV or AP BEGINNING.`);
  const sourceRef = text(data.sourceRef);
  if (!sourceRef) err(label.sourceRef, "Source Reference is required on an APPLY row.");
  else if (sourceRef.length > 100) err(label.sourceRef, "Source Reference is longer than 100 characters.");
  const amt = Engine.parseAmount(data.amountApplied);
  let amount = 0;
  if (amt.error) err(label.amountApplied, `Amount Applied ${amt.error}`);
  else if (amt.blank || !(amt.value > 0)) err(label.amountApplied, "Amount Applied must be a positive amount.");
  else amount = amt.value;
  return { row, kind: "APPLY", sourceType, sourceRef, amount, sourceId: null, voucherNo: null, errors };
}

async function loadExtraContext(db, { companyId }) {
  const [suppliers] = await db.query("SELECT id, code, name, party_type AS partyType, status, branch_id AS branchId FROM general_libraries WHERE company_id = ?", [companyId]);
  const suppliersByCode = new Map();
  for (const s of suppliers) {
    const k = codeKey(s.code);
    if (!suppliersByCode.has(k)) suppliersByCode.set(k, []);
    suppliersByCode.get(k).push(s);
  }
  const [flags] = await db.query(
    "SELECT coa_id AS id, UPPER(TRIM(validation_name)) AS flag FROM coa_validations WHERE UPPER(TRIM(validation_name)) IN ('AP CODE', 'BANK / CASH', 'INPUT VAT', 'OUTPUT VAT', 'EXPANDED TAX', 'FINAL TAX')"
  );
  const ids = (flag) => new Set(flags.filter((f) => f.flag === flag).map((f) => Number(f.id)));
  const taxControl = new Map();
  for (const f of flags) if (TAX_CONTROL[f.flag] && !taxControl.has(Number(f.id))) taxControl.set(Number(f.id), TAX_CONTROL[f.flag]);
  // C2.5-2B (FS-10): only the import company's own bank configurations.
  const [banks] = await db.query("SELECT id, bank_code AS code, coa_account_id AS coaAccountId, status FROM bank_codes WHERE company_id = ?", [companyId]);
  const banksByCode = new Map(banks.map((b) => [codeKey(b.code), b]));
  const [[base]] = await db.query("SELECT id FROM currencies WHERE company_id = ? AND is_base_currency = 1 ORDER BY id LIMIT 1", [companyId]);
  return { suppliersByCode, apControlIds: ids("AP CODE"), bankCashIds: ids("BANK / CASH"), taxControl, banksByCode, baseCurrencyId: base ? Number(base.id) : null };
}

// resolve APPLY references to document ids (company-scoped, read-only)
async function resolveSources(db, companyId, allocations, ctx) {
  for (const a of allocations) {
    if (!a.sourceType || !a.sourceRef || a.errors.length) continue;
    const rowErr = (message) => a.errors.push({ row: a.row, column: "Source Reference", message });
    if (a.sourceType === "APV") {
      const [rows] = await db.query("SELECT id, voucher_no AS voucherNo, currency_id AS currencyId FROM apv_headers WHERE company_id = ? AND voucher_no = ?", [companyId, a.sourceRef]);
      if (!rows.length) { rowErr(`APV ${a.sourceRef} does not exist in this company.`); continue; }
      const r = rows[0];
      if (r.currencyId !== null && ctx.baseCurrencyId !== null && Number(r.currencyId) !== ctx.baseCurrencyId) { rowErr(`APV ${a.sourceRef} is in a foreign currency - foreign-currency settlement cannot be imported; use the CV form.`); continue; }
      Object.assign(a, { sourceId: Number(r.id), voucherNo: r.voucherNo });
    } else {
      const [rows] = await db.query(
        `SELECT l.id, l.reference_no AS voucherNo, l.currency_id AS currencyId FROM arap_beginning_balance_lines l
           JOIN arap_beginning_balance_headers h ON h.id = l.header_id
          WHERE h.company_id = ? AND h.balance_type = 'AP' AND l.reference_no = ?`,
        [companyId, a.sourceRef]
      );
      if (!rows.length) { rowErr(`AP beginning balance ${a.sourceRef} does not exist in this company.`); continue; }
      if (rows.length > 1) { rowErr(`AP beginning balance document ${a.sourceRef} matches ${rows.length} beginning balance lines - it is ambiguous; pay it from the CV form.`); continue; }
      const r = rows[0];
      if (r.currencyId !== null && ctx.baseCurrencyId !== null && Number(r.currencyId) !== ctx.baseCurrencyId) { rowErr(`AP beginning balance ${a.sourceRef} is in a foreign currency - foreign-currency settlement cannot be imported; use the CV form.`); continue; }
      Object.assign(a, { sourceId: Number(r.id), voucherNo: r.voucherNo });
    }
  }
}

async function validateDocument(doc, ctx, derr, { lineErrors, db, companyId, branchId, user }) {
  // supplier
  const code = doc.header.supplierCode;
  if (!code) derr("Supplier Code", "Supplier Code is required on the CV's first row.");
  else {
    const all = ctx.suppliersByCode.get(codeKey(code)) || [];
    const bId = ctx.branch ? Number(ctx.branch.id) : null;
    const visible = all.filter((s) => s.branchId === null || (bId !== null && Number(s.branchId) === bId));
    const row = doc.headerRow.supplierCode || doc.firstRow;
    const serr = (message) => doc.errors.push({ row, column: "Supplier Code", message });
    if (!all.length) serr(`Supplier ${code} does not exist in this company's General Libraries.`);
    else if (!visible.length) serr(`Supplier ${code} belongs to another branch and is not available in ${ctx.branch ? `branch ${ctx.branch.code}` : "this company"}.`);
    else {
      const s = visible[0];
      if (String(s.partyType || "").toUpperCase() !== "SUPPLIER") serr(`${s.name} (${s.code}) is set up as ${String(s.partyType || "no party type").toUpperCase()} in General Libraries; a CV requires a SUPPLIER.`);
      else if (String(s.status || "").toUpperCase() !== "ACTIVE") serr(`Supplier ${s.code} is inactive in General Libraries; choose an active supplier.`);
      else doc.extra.supplier = { id: Number(s.id), code: s.code, name: s.name };
    }
  }

  // payment details - the posting rule (every imported CV is postable)
  let bank = null;
  if (doc.header.bankCode) {
    bank = ctx.banksByCode.get(codeKey(doc.header.bankCode)) || null;
    if (!bank) derr("Bank Code", `Bank code ${doc.header.bankCode} does not exist.`);
  }
  if (!doc.header.paymentMethod) derr("Payment Method", "Payment Method is required on the CV's first row (Cash, Check or Bank Transfer).");
  else if (!doc.header.bankCode || bank) {
    const body = {
      paymentMethod: doc.header.paymentMethod, bankAccountId: bank ? bank.id : null,
      checkNo: doc.header.checkNo || null, checkDate: doc.header.checkDate || null,
      paymentReference: doc.header.transferReference || null, paymentDate: doc.header.transferDate || null,
    };
    try {
      doc.extra.payment = await PaymentDetails.resolvePaymentDetails(db, body, { isPosting: true, companyId, user });
    } catch (e) {
      if (!e || !e.statusCode || e.statusCode >= 500) throw e;
      derr("Payment Method", e.message);
    }
  }

  // tax-control accounts are not imported
  for (const l of doc.lines) {
    const kind = l.accountId ? ctx.taxControl.get(Number(l.accountId)) : null;
    if (kind) doc.errors.push({ row: l.row, column: "Account Code", message: `Account ${l.accountCode} is ${kind === "VAT" ? "a VAT" : "a withholding tax (Expanded / Final Tax)"} account. ${TAX_MESSAGE}` });
  }

  if (lineErrors) return;

  // Phase 5B.2A: the CV form / backend do not require a bank or cash credit
  // (the form's payment amount falls back to gross less withholding) - a
  // warning, so a valid CV workflow is not refused.
  const credits = doc.lines.filter((l) => l.credit > 0);
  if (bank && bank.coaAccountId) {
    if (!credits.some((l) => Number(l.accountId) === Number(bank.coaAccountId))) {
      doc.warnings.push({ row: doc.headerRow.bankCode || doc.firstRow, column: "Bank Code", message: `The CV does not credit bank ${bank.code}'s Chart of Accounts account, so bank reconciliation will not see this payment on that bank. Check the credit line.` });
    }
  } else if (!credits.some((l) => ctx.bankCashIds.has(Number(l.accountId)))) {
    doc.warnings.push({ row: doc.firstRow, column: "Credit", message: "The CV credits no cash or bank account (BANK / CASH), so no bank or cash movement is recorded. Check the credit line." });
  }

  // allocations
  const allocations = doc.extraRows.filter((x) => x.kind === "APPLY");
  const apLines = doc.lines.filter((l) => ctx.apControlIds.has(Number(l.accountId)));
  if (allocations.length && !apLines.length) derr("Account Code", "A CV that pays APVs / beginning balances must debit the Accounts Payable account (AP CODE).");
  await resolveSources(db, companyId, allocations, ctx);
  const resolved = allocations.filter((a) => a.sourceId && !a.errors.length);
  if (resolved.length && doc.extra.supplier) {
    // Phase 5B.2A: every company is pre-checked - a company without branches
    // through the company-level mode (the save path's both-without-branch rule).
    const check = await TransactionBranchService.validateApplications(user, {
      companyId, branchId, companyLevel: branchId === null, paymentType: "CV", partyId: doc.extra.supplier.id,
      applications: resolved.map((a) => ({ sourceType: a.sourceType, sourceId: a.sourceId, amount: a.amount })),
    }, db);
    check.items.forEach((item, i) => {
      if (!item.ok) resolved[i].errors.push({ row: resolved[i].row, column: "Source Reference", message: `${resolved[i].sourceType === "APV" ? "APV" : "AP beginning balance"} ${resolved[i].sourceRef}: ${item.message}` });
      else resolved[i].openAmount = item.balanceAmount;
    });
  }
  if (allocations.some((a) => a.errors.length)) { derr("Source Reference", "Some payment allocations of this CV have errors - see their rows."); return; }

  // the AP debit equals the allocations (the posting rule)
  try {
    await ControlAmountService.assertControlAmountFullyApplied(db, {
      type: "CV", isPosting: true,
      lines: doc.lines.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit })),
      appliedTotal: round2(allocations.reduce((s, a) => s + a.amount, 0)),
    });
  } catch (e) {
    if (!e || !e.statusCode || e.statusCode >= 500) throw e;
    derr("Amount Applied", e.message);
  }
  doc.extra.allocated = round2(allocations.reduce((s, a) => s + a.amount, 0));
}

function presentExtra(doc) {
  return {
    supplierCode: doc.extra.supplier ? doc.extra.supplier.code : doc.header.supplierCode || "",
    supplierName: doc.extra.supplier ? doc.extra.supplier.name : "",
    paymentMethod: doc.extra.payment ? doc.extra.payment.paymentMethod : doc.header.paymentMethod || "",
    bankCode: doc.header.bankCode || "",
    allocated: doc.extra.allocated || 0,
  };
}
const presentExtraRow = (x) => ({ row: x.row, kind: x.kind, applyTo: x.sourceType, sourceRef: x.sourceRef, amount: x.amount, openAmount: x.openAmount ?? null, competing: !!x.competing, errors: x.errors });

// Phase 5B.2A: several CVs of ONE file proposing, together, more than is open
// on a document. Valid Drafts are not refused for this (Commit B: only a posted
// CV settles; posting re-validates and never overpays) - the user is warned.
function collectWarnings(documents) {
  const bySource = new Map();
  for (const d of documents) {
    for (const a of d.extraRows || []) {
      if (a.kind !== "APPLY" || !a.sourceId || a.errors.length || a.openAmount == null) continue;
      const key = `${a.sourceType}:${a.sourceId}`;
      if (!bySource.has(key)) bySource.set(key, { a, open: Number(a.openAmount), uses: [] });
      bySource.get(key).uses.push({ doc: d, alloc: a });
    }
  }
  const out = [];
  for (const { a, open, uses } of bySource.values()) {
    const vouchers = [...new Set(uses.map((u) => u.doc.voucherNo))];
    if (vouchers.length < 2) continue;
    const total = round2(uses.reduce((t, u) => t + u.alloc.amount, 0));
    if (total - open <= 0.005) continue;
    const label = `${a.sourceType === "APV" ? "APV" : "AP beginning balance"} ${a.sourceRef}`;
    const parts = vouchers.map((v) => `${v} (${round2(uses.filter((u) => u.doc.voucherNo === v).reduce((t, u) => t + u.alloc.amount, 0)).toFixed(2)})`);
    const message = `${label}: CVs ${parts.join(", ")} propose ${total.toFixed(2)} together, but only ${open.toFixed(2)} is open. They can be imported as Drafts; only allocations that still fit when each CV is posted will settle - a later posting that no longer fits is refused, never overpaid.`;
    out.push(message);
    for (const u of uses) {
      u.alloc.competing = true;
      if (!u.doc.warnings.some((w) => w.message === message)) u.doc.warnings.push({ row: u.alloc.row, column: "Source Reference", message });
    }
  }
  return out;
}

async function createCashVoucher(conn, { doc, lines, companyId, branchId, user, batchId }) {
  const s = doc.extra.supplier;
  const pay = doc.extra.payment;
  const allocations = doc.extraRows.filter((x) => x.kind === "APPLY");
  const made = await createCvRecord(conn, {
    user,
    body: {
      voucherNo: doc.voucherNo,
      payeeId: s.id,
      payeeName: s.name,
      transactionDate: doc.header.transactionDate,
      referenceNo: doc.header.referenceNo || "",
      description: doc.header.description || "",
      status: "Draft",
      paymentMethod: pay.paymentMethod,
      bankAccountId: pay.bankAccountId,
      checkNo: pay.checkNo || null,
      checkDate: pay.checkDate,
      paymentReference: pay.paymentReference,
      paymentDate: pay.paymentDate,
      lines,
      apvApplications: allocations.map((a) => ({ sourceType: a.sourceType, sourceId: a.sourceId, amount: a.amount, applicationDate: doc.header.transactionDate })),
      totalDebit: doc.totals.totalDebit,
      totalCredit: doc.totals.totalCredit,
      currency: { companyId },
    },
    resolveCompanyId: async () => companyId,
    branchId, // fixed to the batch's branch (re-validated for this user)
    auditNote: ` by import batch #${batchId}`,
    auditExtra: { importBatchId: batchId },
  });
  return { id: made.id };
}

module.exports = Engine.createImporter({
  documentType: "CV",
  label: "Cash Voucher",
  labelPlural: "CVs",
  short: "CV",
  filePrefix: "cv",
  headerTable: "cv_headers",
  columns: COLUMNS,
  headerFields: ["transactionDate", "supplierCode", "referenceNo", "description", "paymentMethod", "bankCode", "checkNo", "checkDate", "transferReference", "transferDate", "branchCode", "currencyCode"],
  dateFields: ["transactionDate", "checkDate", "transferDate"],
  textFields: ["rowType", "paymentMethod", "bankCode", "checkNo", "transferReference", "applyTo", "sourceRef"],
  maxLen: { checkNo: 100, transferReference: 100, bankCode: 50 },
  extraForbidden: [
    { key: "atcCode", label: "ATC Code", aliases: ["atc", "atc code"], message: TAX_MESSAGE },
    { key: "ewt", label: "EWT", aliases: ["ewt", "ewt amount", "ewt rate", "withholding", "withholding tax", "tax withheld", "tax withheld amount"], message: TAX_MESSAGE },
    { key: "vat", label: "VAT", aliases: ["vat", "vat rate", "vat amount", "input vat", "vat treatment", "vat code", "vatable amount"], message: TAX_MESSAGE },
    { key: "payeeTin", label: "Payee TIN", aliases: ["payee tin", "tin"], message: TAX_MESSAGE },
  ],
  instructions: [
    "Each CV has LINE rows (its accounting lines) and, when it pays APVs or AP beginning balances, APPLY rows (one per document paid). Keep all rows of a CV together.",
    "A CV that pays APVs debits Accounts Payable (AP CODE) by exactly the total of its APPLY rows and credits the bank / cash account.",
    "Imported CVs are Drafts: their allocations settle nothing until another authorized user posts the CV.",
    "Base currency only. VAT and withholding tax (EWT) are not imported - use the CV form for those.",
  ],
  exampleRows: [
    ["LINE", "EXAMPLE-CV-0001", "2026-02-15", "EXAMPLE-SUPPLIER", "Example Supplier Inc.", "OR-778", "Payment of APV-0001", "Check", "EXAMPLE-BANK", "000123", "2026-02-15", "", "", "EXAMPLE-AP", "Accounts Payable", "Payment", "", 5000, "", "", "", "", "", ""],
    ["LINE", "EXAMPLE-CV-0001", "", "", "", "", "", "", "", "", "", "", "", "EXAMPLE-CASH-IN-BANK", "Cash in Bank", "Payment", "", "", 5000, "", "", "", "", ""],
    ["APPLY", "EXAMPLE-CV-0001", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "APV", "EXAMPLE-APV-0001", 5000, "", ""],
  ],
  classifyRow,
  parseExtraRow,
  presentExtraRow,
  collectWarnings,
  loadExtraContext,
  validateDocument,
  presentExtra,
  createDocument: createCashVoucher,
});
