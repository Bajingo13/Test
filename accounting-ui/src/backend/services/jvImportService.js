// Phase 5A - Transaction Upload / Import: Journal Vouchers.
// Phase 5B.1: the parsing / staging / exactly-once commit / expiry engine moved
// to transactionImportEngine.js (shared with the APV importer); this file is the
// Journal Voucher definition - its template columns and how ONE Draft JV is
// created - and keeps the same exports as before.
//
// Rules (database-backed, never UI-only): imported JVs are always Draft, the
// importer is the maker (created_by / updated_by - Maker-Checker refuses their
// own posting); accounts usable in the batch's branch, General Library codes of
// the company / branch; each voucher balanced, positive amounts, one side per
// line, max 2 decimals; the period accepts a Draft (CREATE, as the JV form);
// voucher numbers unique per company and in the file; base currency only.
// Imported JVs are ordinary Drafts: source_module stays NULL (non-NULL marks a
// SYSTEM journal that can never be voided / reversed); the provenance is
// transaction_import_documents.
const { logAudit } = require("../lib/audit");
const PostingControl = require("../lib/postingControl");
const TransactionCurrencyService = require("./transactionCurrencyService");
const AccountingPeriodService = require("./accountingPeriodService");
const TxBranch = require("./transactionBranchEnforcement");
const Engine = require("./transactionImportEngine");

const COLUMNS = [
  { key: "voucherNo", header: "Voucher No", required: true, aliases: ["voucher no", "voucher number", "jv no", "jv number"], width: 18,
    note: "Required. Rows with the same Voucher No form one Journal Voucher - keep its rows together. Must be new for this company." },
  { key: "transactionDate", header: "Transaction Date", required: true, aliases: ["transaction date", "jv date", "date"], width: 16,
    note: "Required on the voucher's first row (YYYY-MM-DD or an Excel date). Later rows may leave it blank or repeat it." },
  { key: "referenceNo", header: "Reference No", aliases: ["reference no", "reference number", "reference"], width: 16, note: "Optional, one per voucher." },
  { key: "preparedFor", header: "Prepared For", aliases: ["prepared for"], width: 22, note: "Optional, one per voucher." },
  { key: "description", header: "Description", aliases: ["description", "voucher description"], width: 30, note: "Optional, one per voucher." },
  { key: "remarks", header: "Remarks", aliases: ["remarks"], width: 24, note: "Optional, one per voucher." },
  { key: "accountCode", header: "Account Code", required: true, aliases: ["account code", "acct code"], width: 16,
    note: "Required on every row. A shared account or one of the selected branch's own accounts." },
  { key: "accountTitle", header: "Account Title", aliases: ["account title", "account name"], width: 28, note: "Optional, for your reference - the Chart of Accounts title is used." },
  { key: "particulars", header: "Particulars", aliases: ["particulars", "line description"], width: 28, note: "Optional line description." },
  { key: "genRef", header: "Gen Ref", aliases: ["gen ref", "general library code", "party code"], width: 14, note: "Optional General Library code of this company / branch." },
  { key: "debit", header: "Debit", required: true, aliases: ["debit"], width: 14, note: "Amount on ONE side per row: Debit or Credit, positive, at most 2 decimals." },
  { key: "credit", header: "Credit", required: true, aliases: ["credit"], width: 14, note: "Each voucher's total Debit must equal its total Credit." },
  { key: "branchCode", header: "Branch Code", aliases: ["branch code", "branch"], width: 14, note: "Optional. If filled, must be the branch selected for the import." },
  { key: "currencyCode", header: "Currency", aliases: ["currency", "currency code"], width: 10, note: "Optional. Base currency only (foreign-currency import is not available yet)." },
];

async function createJournalVoucher(conn, { doc, lines, companyId, branchId, user, batchId, meta }) {
  PostingControl.assertDraftOnCreate("JV", "Draft");
  await TxBranch.validateReferences(conn, { companyId, branchId, lines }); // same check as the JV form
  await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: doc.header.transactionDate, operation: "CREATE", user }, conn);
  const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
    user, companyId, transactionType: "JV", transactionId: null, currencyPayload: { companyId },
    lines, grossAmount: doc.totals.totalDebit, vatKeyword: "vat", taxWithheldAmount: 0, isPosting: false,
  });
  const [h] = await conn.execute(
    `INSERT INTO jv_headers (company_id, voucher_no, transaction_date, reference_no, prepared_for, description, remarks,
       total_debit, total_credit, status, created_by, posted_by, posted_at, currency_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Draft', ?, NULL, NULL, ?)`,
    [companyId, doc.voucherNo, doc.header.transactionDate, doc.header.referenceNo || "", doc.header.preparedFor || "",
      doc.header.description || "", doc.header.remarks || "", currencyResult.baseTotalDebit, currencyResult.baseTotalCredit,
      user.id, currencyResult.currencyId]
  );
  const jvId = h.insertId;
  await TxBranch.assign(conn, "jv_headers", jvId, branchId);
  for (const line of currencyResult.lines) {
    await conn.execute(
      `INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, gen_ref, gen_name, debit, credit, foreign_debit, foreign_credit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [jvId, line.accountId, line.accountCode || "", line.accountTitle || "", line.particulars || "", line.genRef || "", line.genName || "",
        line.baseDebit, line.baseCredit, line.foreignDebit, line.foreignCredit]
    );
  }
  await TransactionCurrencyService.saveSnapshot(conn, {
    companyId, transactionType: "JV", transactionId: jvId,
    currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
    baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
    rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
    userId: user.id, lockNow: false,
  });
  await PostingControl.recordCreated(conn, "JV", jvId, user);
  await logAudit(conn, {
    module: "JV", entityType: "JV", entityId: jvId, companyId, action: "CREATE",
    description: `JV ${doc.voucherNo} created (Draft) by import batch #${batchId}`,
    afterData: {
      voucherNo: doc.voucherNo, transactionDate: doc.header.transactionDate, status: "Draft", importBatchId: batchId,
      totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit, currencyCode: currencyResult.currencyCode,
    },
    user, ...(meta || {}),
  });
  return { id: jvId };
}

module.exports = Engine.createImporter({
  documentType: "JV",
  label: "Journal Voucher",
  labelPlural: "Journal Vouchers",
  short: "JV",
  filePrefix: "jv",
  headerTable: "jv_headers",
  columns: COLUMNS,
  headerFields: ["transactionDate", "referenceNo", "preparedFor", "description", "remarks", "branchCode", "currencyCode"],
  dateFields: ["transactionDate"],
  exampleRows: [
    ["EXAMPLE-JV-0001", "2026-01-31", "REF-001", "Accounting", "Accrual of January rent", "", "EXAMPLE-EXPENSE", "Rent Expense", "January rent", "", 15000, "", "", ""],
    ["EXAMPLE-JV-0001", "", "", "", "", "", "EXAMPLE-PAYABLE", "Accrued Expenses", "January rent", "", "", 15000, "", ""],
  ],
  createDocument: createJournalVoucher,
});
