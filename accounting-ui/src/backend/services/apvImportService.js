// Phase 5B.1 - Transaction Upload / Import: Accounts Payable Vouchers.
//
// The engine (transactionImportEngine.js) parses, validates, stages and commits
// exactly as for Journal Vouchers. Each APV is created by the SAME service as
// the APV form (apvCreateService.createApvRecord): Draft only, the importer as
// maker, voucher-number uniqueness, open period, required lines, currency /
// balance resolution, supplier rule (an ACTIVE SUPPLIER of the company),
// branch ownership and references, currency snapshot, payment status seeded
// from the AP control amount, and the APV CREATE audit (with the batch).
//
// APV-specific preview rules:
//   - Supplier Code (one per voucher): a General Library SUPPLIER of the
//     company, ACTIVE, shared or of the import's branch;
//   - every APV credits an Accounts Payable account (COA flag AP CODE) by a
//     net positive amount - the payable that CVs settle and AP aging reads;
//   - base currency only.
// NOT importable in Phase 5B.1 (refused with a clear message, never guessed):
// VAT and withholding tax. A tax-bearing APV needs its structured tax entries
// (Input VAT schedule, EWT / ATC / BIR 2307) built by the APV form's tax
// popups; a filled ATC / EWT / VAT / TIN column is refused, and so is a line on
// a tax-control account.
// Phase 5B.1A: tax-control accounts are identified ONLY by their Chart of
// Accounts validation (coa_validations) - the same four flags the transaction
// grid keeps off ordinary journal lines (pages/TRANSACTIONS/taxAccountRules.mjs
// PROTECTED_TAX_VALIDATIONS) and the RFP -> APV conversion refuses
// (rfpService TAX_CONTROL_VALIDATIONS): INPUT VAT / OUTPUT VAT (VAT) and
// EXPANDED TAX / FINAL TAX (withholding). Never by account title or code. The
// flags are re-read at commit, so a flag added after the preview still blocks.
const Engine = require("./transactionImportEngine");
const { createApvRecord } = require("./apvCreateService");

const TAX_MESSAGE = "VAT and withholding tax (EWT) cannot be imported yet - enter tax-bearing APVs in the APV form, where the tax is recorded for the VAT and BIR reports. Remove this value.";
const VAT_CONTROL_VALIDATIONS = ["INPUT VAT", "OUTPUT VAT"];
const WITHHOLDING_CONTROL_VALIDATIONS = ["EXPANDED TAX", "FINAL TAX"];
const TAX_CONTROL_VALIDATIONS = [...VAT_CONTROL_VALIDATIONS, ...WITHHOLDING_CONTROL_VALIDATIONS];

const COLUMNS = [
  { key: "voucherNo", header: "Voucher No", required: true, aliases: ["voucher no", "voucher number", "apv no", "apv number"], width: 18,
    note: "Required. Rows with the same Voucher No form one APV - keep its rows together. Must be new for this company." },
  { key: "transactionDate", header: "Transaction Date", required: true, aliases: ["transaction date", "apv date", "date"], width: 16,
    note: "Required on the voucher's first row (YYYY-MM-DD or an Excel date)." },
  { key: "dueDate", header: "Due Date", aliases: ["due date"], width: 14, note: "Optional, one per voucher (YYYY-MM-DD). Blank = the Transaction Date. Drives AP aging." },
  { key: "supplierCode", header: "Supplier Code", required: true, aliases: ["supplier code", "supplier", "payee code", "vendor code"], width: 16,
    note: "Required on the voucher's first row: the General Library code of an active Supplier of this company (shared, or of the selected branch)." },
  { key: "supplierName", header: "Supplier Name", aliases: ["supplier name", "payee name", "vendor name"], width: 26, note: "Optional, for your reference - the General Library name is used." },
  { key: "referenceNo", header: "Reference No", aliases: ["reference no", "reference number", "reference", "invoice no", "supplier invoice no"], width: 16, note: "Optional, one per voucher (e.g. the supplier's invoice number)." },
  { key: "description", header: "Description", aliases: ["description", "voucher description"], width: 30, note: "Optional, one per voucher." },
  { key: "remarks", header: "Remarks", aliases: ["remarks"], width: 24, note: "Optional, one per voucher." },
  { key: "accountCode", header: "Account Code", required: true, aliases: ["account code", "acct code"], width: 16,
    note: "Required on every row. A shared account or one of the selected branch's own accounts. Each APV must credit an Accounts Payable account (AP CODE)." },
  { key: "accountTitle", header: "Account Title", aliases: ["account title", "account name"], width: 28, note: "Optional, for your reference - the Chart of Accounts title is used." },
  { key: "particulars", header: "Particulars", aliases: ["particulars", "line description"], width: 28, note: "Optional line description." },
  { key: "genRef", header: "Gen Ref", aliases: ["gen ref", "general library code", "party code"], width: 14, note: "Optional General Library code of this company / branch." },
  { key: "debit", header: "Debit", required: true, aliases: ["debit"], width: 14, note: "Amount on ONE side per row: Debit or Credit, positive, at most 2 decimals." },
  { key: "credit", header: "Credit", required: true, aliases: ["credit"], width: 14, note: "Each APV's total Debit must equal its total Credit." },
  { key: "branchCode", header: "Branch Code", aliases: ["branch code", "branch"], width: 14, note: "Optional. If filled, must be the branch selected for the import." },
  { key: "currencyCode", header: "Currency", aliases: ["currency", "currency code"], width: 10, note: "Optional. Base currency only (foreign-currency import is not available yet)." },
];

async function loadExtraContext(db, { companyId }) {
  const [suppliers] = await db.query(
    "SELECT id, code, name, party_type AS partyType, status, branch_id AS branchId FROM general_libraries WHERE company_id = ?",
    [companyId]
  );
  const suppliersByCode = new Map();
  for (const s of suppliers) {
    const k = Engine.codeKey(s.code);
    if (!suppliersByCode.has(k)) suppliersByCode.set(k, []);
    suppliersByCode.get(k).push(s);
  }
  const [flags] = await db.query(
    "SELECT coa_id AS id, UPPER(TRIM(validation_name)) AS flag FROM coa_validations WHERE UPPER(TRIM(validation_name)) IN (?)",
    [["AP CODE", ...TAX_CONTROL_VALIDATIONS]]
  );
  const taxControl = new Map(); // account id -> "VAT" | "EWT"
  for (const f of flags) {
    if (VAT_CONTROL_VALIDATIONS.includes(f.flag)) taxControl.set(Number(f.id), "VAT");
    else if (WITHHOLDING_CONTROL_VALIDATIONS.includes(f.flag) && !taxControl.has(Number(f.id))) taxControl.set(Number(f.id), "EWT");
  }
  return {
    suppliersByCode,
    apControlIds: new Set(flags.filter((f) => f.flag === "AP CODE").map((f) => Number(f.id))),
    taxControl,
  };
}

function validateDocument(doc, ctx, derr, { lineErrors }) {
  // supplier
  const code = doc.header.supplierCode;
  if (!code) {
    derr("Supplier Code", "Supplier Code is required on the voucher's first row.");
  } else {
    const all = ctx.suppliersByCode.get(Engine.codeKey(code)) || [];
    const branchId = ctx.branch ? Number(ctx.branch.id) : null;
    const visible = all.filter((s) => s.branchId === null || (branchId !== null && Number(s.branchId) === branchId));
    const row = doc.headerRow.supplierCode || doc.firstRow;
    const serr = (message) => doc.errors.push({ row, column: "Supplier Code", message });
    if (!all.length) serr(`Supplier ${code} does not exist in this company's General Libraries.`);
    else if (!visible.length) serr(`Supplier ${code} belongs to another branch and is not available in ${ctx.branch ? `branch ${ctx.branch.code}` : "this company"}.`);
    else {
      const s = visible[0];
      if (String(s.partyType || "").toUpperCase() !== "SUPPLIER") serr(`${s.name} (${s.code}) is set up as ${String(s.partyType || "no party type").toUpperCase()} in General Libraries; an APV requires a SUPPLIER.`);
      else if (String(s.status || "").toUpperCase() !== "ACTIVE") serr(`Supplier ${s.code} is inactive in General Libraries; choose an active supplier.`);
      else doc.extra.supplier = { id: Number(s.id), code: s.code, name: s.name };
    }
  }

  // tax-bearing lines are not importable yet (row-level + one voucher-level message)
  const taxLines = doc.lines.filter((l) => l.accountId && ctx.taxControl.has(Number(l.accountId)));
  for (const l of taxLines) {
    const kind = ctx.taxControl.get(Number(l.accountId));
    doc.errors.push({
      row: l.row, column: "Account Code",
      message: kind === "VAT"
        ? `Account ${l.accountCode} is a VAT account (Input / Output VAT). ${TAX_MESSAGE}`
        : `Account ${l.accountCode} is a withholding tax account (Expanded / Final Tax). ${TAX_MESSAGE}`,
    });
  }
  if (taxLines.length) {
    const kinds = [...new Set(taxLines.map((l) => ctx.taxControl.get(Number(l.accountId))))].join(" and ");
    derr("Voucher No", `APV ${doc.voucherNo || "(no number)"} has ${kinds} line(s), so it cannot be imported - create it in the APV form, whose tax entry records the VAT / withholding for the reports.`);
  }

  // the payable: a net credit to an Accounts Payable (AP CODE) account
  if (!lineErrors) {
    const apLines = doc.lines.filter((l) => l.accountId && ctx.apControlIds.has(Number(l.accountId)));
    const apNet = Engine.round2(apLines.reduce((s, l) => s + l.credit - l.debit, 0));
    if (!apLines.length) derr("Account Code", "An APV must credit an Accounts Payable account (an account flagged AP CODE in the Chart of Accounts) - that is the amount owed to the supplier.");
    else if (apNet <= 0) derr("Credit", "The Accounts Payable lines of this APV must total a credit (the amount owed to the supplier).");
    else doc.extra.payable = apNet;
  }
}

function presentExtra(doc) {
  return {
    dueDate: doc.header.dueDate || doc.header.transactionDate || null,
    supplierCode: doc.extra.supplier ? doc.extra.supplier.code : doc.header.supplierCode || "",
    supplierName: doc.extra.supplier ? doc.extra.supplier.name : "",
    payable: doc.extra.payable || 0,
  };
}

async function createAccountsPayableVoucher(conn, { doc, lines, companyId, branchId, user, batchId }) {
  const s = doc.extra.supplier;
  const made = await createApvRecord(conn, {
    user,
    body: {
      voucherNo: doc.voucherNo,
      supplierId: s.id,
      supplierName: s.name,
      transactionDate: doc.header.transactionDate,
      dueDate: doc.header.dueDate || doc.header.transactionDate,
      referenceNo: doc.header.referenceNo || "",
      description: doc.header.description || "",
      remarks: doc.header.remarks || "",
      totalDebit: doc.totals.totalDebit,
      totalCredit: doc.totals.totalCredit,
      status: "Draft",
      lines,
      currency: { companyId },
    },
    resolveCompanyId: async () => companyId,
    branchId, // fixed to the batch's branch (re-validated for this user by createApvRecord)
    auditNote: ` by import batch #${batchId}`,
    auditExtra: { importBatchId: batchId },
  });
  return { id: made.id };
}

module.exports = Engine.createImporter({
  documentType: "APV",
  label: "Accounts Payable Voucher",
  labelPlural: "APVs",
  short: "APV",
  filePrefix: "apv",
  headerTable: "apv_headers",
  columns: COLUMNS,
  headerFields: ["transactionDate", "dueDate", "supplierCode", "referenceNo", "description", "remarks", "branchCode", "currencyCode"],
  dateFields: ["transactionDate", "dueDate"],
  extraForbidden: [
    { key: "atcCode", label: "ATC Code", aliases: ["atc", "atc code"], message: TAX_MESSAGE },
    { key: "ewt", label: "EWT", aliases: ["ewt", "ewt amount", "ewt rate", "withholding", "withholding tax", "tax withheld", "tax withheld amount"], message: TAX_MESSAGE },
    { key: "vat", label: "VAT", aliases: ["vat", "vat rate", "vat amount", "input vat", "vat treatment", "vat code", "vatable amount"], message: TAX_MESSAGE },
    { key: "payeeTin", label: "Payee TIN", aliases: ["payee tin", "tin"], message: TAX_MESSAGE },
  ],
  instructions: [
    "Each APV must credit an Accounts Payable account (AP CODE) for the amount owed to the supplier.",
    "VAT and withholding tax (EWT) are not imported yet: enter tax-bearing APVs in the APV form.",
  ],
  exampleRows: [
    ["EXAMPLE-APV-0001", "2026-01-31", "2026-02-28", "EXAMPLE-SUPPLIER", "Example Supplier Inc.", "SI-12345", "Office supplies", "", "EXAMPLE-EXPENSE", "Office Supplies Expense", "Bond paper", "", 5000, "", "", ""],
    ["EXAMPLE-APV-0001", "", "", "", "", "", "", "", "EXAMPLE-AP", "Accounts Payable", "Bond paper", "", "", 5000, "", ""],
  ],
  loadExtraContext,
  validateDocument,
  presentExtra,
  createDocument: createAccountsPayableVoucher,
});
