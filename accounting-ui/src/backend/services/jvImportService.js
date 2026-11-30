// Phase 5A - Transaction Upload / Import, Journal Vouchers first.
//
// Two steps, the same shape as the Beginning Balance import (FS-01):
//   preview  parse + validate the file, group its rows into vouchers, and stage
//            the rows in transaction_import_batches / _rows, pinned to ONE
//            company + branch and to the uploading user. Nothing is created.
//   commit   only the batch id comes back from the browser. Under a row lock on
//            the batch (NOWAIT) every stored row is re-validated against LIVE
//            data, then every voucher is created as a DRAFT JV in ONE database
//            transaction - all or nothing - and the batch moves to COMMITTED
//            with a conditional update. A second / concurrent confirmation gets
//            409; a failure anywhere creates nothing.
//
// Rules that never bend (database-backed, never UI-only):
//   - imported JVs are always Draft (a Status / posting column is refused); the
//     importer is the maker (created_by / updated_by), so Maker-Checker refuses
//     their own posting exactly like a hand-entered Draft;
//   - every account is usable in the batch's branch (shared, or the branch's
//     own - TransactionBranchEnforcement.validateReferences re-checks at
//     commit), every General Library code belongs to the company and branch;
//   - each voucher balances, amounts are positive with at most 2 decimals and
//     one side per line; the transaction date's accounting period accepts a
//     Draft (AccountingPeriodService, operation CREATE - as the JV form);
//   - voucher numbers are unique per company (pre-check + the
//     uq_jv_company_voucher_no index) and within the file;
//   - base currency only in Phase 5A (a foreign currency is refused).
// Imported JVs are ordinary Drafts: source_module stays NULL (non-NULL marks a
// SYSTEM journal that can never be voided / reversed); the provenance is
// transaction_import_documents.
const crypto = require("crypto");
const path = require("path");
const ExcelJS = require("exceljs");
const { parse: parseCsv } = require("csv-parse/sync");
const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { logAudit } = require("../lib/audit");
const PostingControl = require("../lib/postingControl");
const CurrencyService = require("./currencyService");
const TransactionCurrencyService = require("./transactionCurrencyService");
const AccountingPeriodService = require("./accountingPeriodService");
const TxBranch = require("./transactionBranchEnforcement");
const { normalizeVoucherNo } = require("./voucherNumberService");
const FileSafety = require("./importFileSafety"); // Phase 5A.1

const DOCUMENT_TYPE = "JV";
const TEMPLATE_VERSION = "1.0";
const IMPORT_SHEET_NAME = "Import Template";
const AUDIT_MODULE = "TRANSACTION_IMPORT";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_VOUCHERS = 1000;
const MAX_AMOUNT = 9999999999999.99; // DECIMAL(15,2)
// Phase 5A.1: a preview that is not confirmed within this time expires - it
// can no longer be confirmed and its staged rows (the uploaded data) are
// removed; the batch record and its audit trail stay.
const BATCH_TTL_HOURS = 24;
const OPEN_STATUSES = ["PREVIEWED", "INVALID"];

// Template columns, in order. `key` is the field; aliases are matched
// case-insensitively, ignoring repeated spaces and a trailing "*" / ".".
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
// Columns that would let a file decide posting / approval - refused when filled.
const FORBIDDEN = [
  { key: "status", label: "Status", aliases: ["status", "document status"] },
  { key: "postedBy", label: "Posted By", aliases: ["posted by", "posted"] },
  { key: "postedAt", label: "Posted At", aliases: ["posted at", "posted date", "posting date", "post date"] },
  { key: "approvedBy", label: "Approved By", aliases: ["approved by", "approved", "approved at", "approval"] },
];
const HEADER_FIELDS = ["transactionDate", "referenceNo", "preparedFor", "description", "remarks", "branchCode", "currencyCode"];
const MAX_LEN = { voucherNo: 100, referenceNo: 100, preparedFor: 255, description: 2000, remarks: 2000, particulars: 2000, genRef: 100, accountCode: 50 };
const LABEL = Object.fromEntries(COLUMNS.map((c) => [c.key, c.header]));
const TEXT_FIELDS = new Set(["voucherNo", "referenceNo", "preparedFor", "description", "remarks", "accountCode", "accountTitle", "particulars", "genRef", "branchCode", "currencyCode"]);

const normHeader = (h) => String(h ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[*.:]+$/, "").trim();
const text = (v) => (v === null || v === undefined ? "" : String(v).trim());
const codeKey = (v) => text(v).toUpperCase();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

// ---- template ---------------------------------------------------------------
const EXAMPLE_ROWS = [
  ["EXAMPLE-JV-0001", "2026-01-31", "REF-001", "Accounting", "Accrual of January rent", "", "EXAMPLE-EXPENSE", "Rent Expense", "January rent", "", 15000, "", "", ""],
  ["EXAMPLE-JV-0001", "", "", "", "", "", "EXAMPLE-PAYABLE", "Accrued Expenses", "January rent", "", "", 15000, "", ""],
];

async function buildTemplate(format = "xlsx") {
  if (format === "csv") {
    return { buffer: Buffer.from(`${COLUMNS.map((c) => c.header).join(",")}\r\n`, "utf8"), contentType: "text/csv; charset=utf-8", filename: "jv-import-template.csv" };
  }
  const wb = new ExcelJS.Workbook();
  wb.creator = "AstreaBlue Accounting";
  const sheet = wb.addWorksheet(IMPORT_SHEET_NAME);
  sheet.columns = COLUMNS.map((c) => ({ header: c.required ? `${c.header} *` : c.header, key: c.key, width: c.width }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.getColumn("transactionDate").numFmt = "yyyy-mm-dd";
  sheet.getColumn("debit").numFmt = "#,##0.00";
  sheet.getColumn("credit").numFmt = "#,##0.00";

  const info = wb.addWorksheet("Instructions");
  info.columns = [{ header: "Column", key: "c", width: 22 }, { header: "How to fill it", key: "n", width: 110 }];
  info.getRow(1).font = { bold: true };
  for (const c of COLUMNS) info.addRow({ c: c.required ? `${c.header} *` : c.header, n: c.note });
  info.addRow({});
  for (const line of [
    "Fill the \"Import Template\" sheet only. The \"Example\" sheet is never imported.",
    "Every imported Journal Voucher is saved as a DRAFT. Another authorized user reviews and posts it; you cannot post your own import.",
    "Do not add Status, Posted By, Posted At or Approved columns - a file that fills them is refused.",
    "Preview shows every problem by row before anything is saved. Confirming imports ALL vouchers or none.",
    `Limits: ${MAX_ROWS} rows, ${MAX_VOUCHERS} vouchers, ${MAX_FILE_BYTES / 1024 / 1024} MB per file. Formats: .xlsx or .csv (UTF-8).`,
  ]) info.addRow({ c: "", n: line });

  const ex = wb.addWorksheet("Example");
  ex.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  ex.getRow(1).font = { bold: true };
  for (const r of EXAMPLE_ROWS) ex.addRow(r);

  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: "jv-import-template.xlsx" };
}

// ---- file reading -------------------------------------------------------------
// Phase 5A.1: a formula cell is read as its CALCULATED value (Excel stores
// it); a formula with no calculated value, or an Excel error (#REF!, #N/A),
// becomes a marker that validation reports on its row - never a blank.
const FORMULA_NO_VALUE = { __cell: "FORMULA_NO_VALUE" };
const cellError = (t) => ({ __cell: "ERROR", text: String(t).slice(0, 20) });
const isMarker = (v) => !!(v && typeof v === "object" && !(v instanceof Date) && v.__cell);
function cellValue(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
    if ("formula" in v || "sharedFormula" in v) {
      if (v.result === undefined || v.result === null) return FORMULA_NO_VALUE;
      if (typeof v.result === "object" && v.result && "error" in v.result) return cellError(v.result.error);
      return cellValue(v.result);
    }
    if ("error" in v) return cellError(v.error);
    if ("result" in v) return cellValue(v.result);
    if ("text" in v) return cellValue(v.text);
    return null;
  }
  return v;
}

// -> { headers: [...], rows: [{ rowNumber, values: [...] }] } with the file's
// REAL row numbers (blank rows are skipped but never renumber the rest).
async function readFile(buffer, filename) {
  const ext = path.extname(filename || "").toLowerCase();
  if (ext === ".csv") {
    // Phase 5A.1: UTF-8 text only, bounded lines / record size / columns / cells
    const csvText = FileSafety.inspectCsv(buffer, { maxLines: MAX_ROWS * 2 + 2 });
    let records;
    try {
      records = parseCsv(csvText, { columns: false, skip_empty_lines: false, relax_column_count: true, bom: true, info: true, max_record_size: FileSafety.LIMITS.maxCsvRecordChars });
    } catch (e) {
      const where = e && e.lines ? ` near line ${e.lines}` : "";
      throw new HttpError(400, `The CSV file could not be read${where}. Check for an unclosed quote or a very long line, or save it again as "CSV UTF-8".`, "IMPORT_FILE_UNREADABLE");
    }
    for (const r of records) FileSafety.assertRowShape(r.record, r.info.lines);
    const all = records.map((r) => ({ rowNumber: r.info.lines, values: r.record.map((x) => (x === "" ? null : x)) }));
    const nonEmpty = all.filter((r) => r.values.some((x) => text(x) !== ""));
    const [head, ...rows] = nonEmpty;
    return { headers: head ? head.values.map((h) => text(h)) : [], rows };
  }
  if (ext !== ".xlsx") throw new HttpError(415, "Only .xlsx or .csv files are supported.", "IMPORT_FILE_TYPE");
  // Phase 5A.1: the ZIP package is checked and every part inflated with a hard
  // cap BEFORE ExcelJS reads it (decompressed size, parts, sheets, macros...).
  FileSafety.inspectXlsx(buffer);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (e) {
    throw new HttpError(400, "The Excel file could not be read. Save it as .xlsx (Excel Workbook) and try again.", "IMPORT_FILE_UNREADABLE");
  }
  if (wb.worksheets.length > FileSafety.LIMITS.maxWorksheets) {
    throw new HttpError(400, `The workbook has ${wb.worksheets.length} sheets; the limit is ${FileSafety.LIMITS.maxWorksheets}.`, "IMPORT_FILE_TOO_COMPLEX");
  }
  const ws = wb.getWorksheet(IMPORT_SHEET_NAME) || wb.worksheets.find((w) => w.name !== "Instructions" && w.name !== "Example") || null;
  if (!ws) return { headers: [], rows: [] };
  if (ws.actualRowCount > MAX_ROWS * 2 + 1) {
    throw new HttpError(413, `The sheet has ${ws.actualRowCount} rows; the limit is ${MAX_ROWS}. Split it into smaller files.`, "IMPORT_TOO_MANY_ROWS");
  }
  const all = [];
  let shapeError = null;
  ws.eachRow({ includeEmpty: false }, (row) => {
    if (shapeError) return;
    const values = Array.from(row.values.slice(1), cellValue);
    try {
      FileSafety.assertRowShape(values, row.number);
    } catch (e) {
      shapeError = e;
      return;
    }
    if (values.some((x) => isMarker(x) || text(x instanceof Date ? "d" : x) !== "")) all.push({ rowNumber: row.number, values });
  });
  if (shapeError) throw shapeError;
  const [head, ...rows] = all;
  return { headers: head ? head.values.map((h) => text(h)) : [], rows };
}

function mapColumns(headers) {
  const normalized = headers.map(normHeader);
  const mapping = {};
  const forbidden = {};
  const used = new Set();
  for (const c of COLUMNS) {
    const idx = normalized.findIndex((h, i) => !used.has(i) && c.aliases.includes(h));
    if (idx !== -1) { mapping[c.key] = idx; used.add(idx); }
  }
  for (const f of FORBIDDEN) {
    const idx = normalized.findIndex((h, i) => !used.has(i) && f.aliases.includes(h));
    if (idx !== -1) { forbidden[f.key] = idx; used.add(idx); }
  }
  const ignored = headers.filter((h, i) => !used.has(i) && text(h) !== "");
  return { mapping, forbidden, ignored };
}

// ---- value parsing ---------------------------------------------------------
function parseDate(v) {
  if (v === null || v === undefined || text(v) === "") return { value: null };
  if (v instanceof Date && !isNaN(v)) {
    return { value: `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, "0")}-${String(v.getUTCDate()).padStart(2, "0")}` };
  }
  const s = text(v);
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return { error: `"${s}" is not a date in YYYY-MM-DD format.` };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2999) return { error: `"${s}" is not a valid date.` };
  return { value: `${m[1]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}

function parseAmount(v) {
  if (v === null || v === undefined || text(v) === "") return { value: 0, blank: true };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { error: "is not a number." };
    if (Math.abs(round2(v) - v) > 1e-9) return { error: `${v} has more than 2 decimal places.` };
    return { value: round2(v) };
  }
  const s = text(v).replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { error: `"${text(v)}" is not an amount.` };
  if (/\.\d{3,}$/.test(s) && !/\.\d{2}0+$/.test(s)) return { error: `"${text(v)}" has more than 2 decimal places.` };
  return { value: round2(Number(s)) };
}

// ---- master data -------------------------------------------------------------
async function loadContext(db, { companyId, branchId }) {
  const [accounts] = await db.query(
    branchId === null
      ? "SELECT id, code, title FROM chart_of_accounts WHERE branch_id IS NULL"
      : "SELECT id, code, title FROM chart_of_accounts WHERE branch_id IS NULL OR branch_id = ?",
    branchId === null ? [] : [branchId]
  );
  const accountsByCode = new Map();
  for (const a of accounts) {
    const k = codeKey(a.code);
    if (!accountsByCode.has(k)) accountsByCode.set(k, []);
    accountsByCode.get(k).push(a);
  }
  const [parties] = await db.query(
    `SELECT id, code, name, branch_id FROM general_libraries WHERE company_id = ? AND ${branchId === null ? "branch_id IS NULL" : "(branch_id IS NULL OR branch_id = ?)"}`,
    branchId === null ? [companyId] : [companyId, branchId]
  );
  const partiesByCode = new Map();
  for (const p of parties) if (!partiesByCode.has(codeKey(p.code))) partiesByCode.set(codeKey(p.code), p);
  const [[base]] = await db.query("SELECT id, currency_code AS code FROM currencies WHERE company_id = ? AND is_base_currency = 1 ORDER BY id LIMIT 1", [companyId]);
  const [[branch]] = branchId === null ? [[null]] : await db.query("SELECT id, code, name FROM branches WHERE id = ?", [branchId]);
  return { accountsByCode, partiesByCode, baseCurrencyCode: base ? base.code : null, branch: branch || null };
}

async function existingVoucherNos(db, companyId, voucherNos, { locking = false } = {}) {
  if (!voucherNos.length) return new Set();
  const [rows] = await db.query(
    `SELECT voucher_no FROM jv_headers WHERE company_id = ? AND voucher_no IN (?)${locking ? " FOR SHARE" : ""}`,
    [companyId, voucherNos]
  );
  return new Set(rows.map((r) => codeKey(r.voucher_no)));
}

// ---- validation + grouping ---------------------------------------------------
// rows: [{ rowNumber, data: { field: rawValue }, forbidden: { key: rawValue } }]
// -> documents [{ key, voucherNo, header, lines, errors, totals }]
async function validate(db, rows, { companyId, branchId, user, locking = false }) {
  const ctx = await loadContext(db, { companyId, branchId });
  const documents = [];
  const byKey = new Map();
  let lastKey = null;

  for (const r of rows) {
    const d = { ...r.data };
    const errors = [];
    const err = (column, message) => errors.push({ row: r.rowNumber, column, message });

    for (const f of FORBIDDEN) {
      const v = isMarker(r.forbidden[f.key]) ? "(formula)" : text(r.forbidden[f.key]);
      if (!v) continue;
      if (f.key === "status" && v.toUpperCase() === "DRAFT") continue;
      err(f.label, f.key === "status"
        ? `Status "${v}" is not allowed - imported Journal Vouchers are always saved as Draft and posted by another authorized user.`
        : `${f.label} cannot be imported - imported Journal Vouchers are saved as Draft and posted later by another authorized user.`);
    }

    // Phase 5A.1: formula cells without a value / Excel errors, and text a
    // spreadsheet would run as a formula, are refused on their row.
    for (const [field, value] of Object.entries(d)) {
      if (isMarker(value)) {
        err(LABEL[field] || field, value.__cell === "ERROR"
          ? `The cell shows the Excel error ${value.text}. Correct it and save the file again.`
          : "The cell has a formula without a calculated value. Open the file in Excel, let it calculate (or paste the values), save it and upload again.");
        d[field] = null;
      } else if (TEXT_FIELDS.has(field) && FileSafety.isFormulaLike(typeof value === "string" ? value : "")) {
        err(LABEL[field] || field, `"${String(value).slice(0, 40)}" starts like a spreadsheet formula (=, +, -, @). Remove the leading character - formulas cannot be imported as text.`);
        d[field] = null;
      }
    }

    const voucherNo = normalizeVoucherNo(text(d.voucherNo)) || "";
    const key = codeKey(voucherNo);
    if (!voucherNo) err(LABEL.voucherNo, "Voucher No is required.");
    else if (voucherNo.length > MAX_LEN.voucherNo) err(LABEL.voucherNo, `Voucher No is longer than ${MAX_LEN.voucherNo} characters.`);
    else if (key.startsWith("EXAMPLE-")) err(LABEL.voucherNo, `${voucherNo} is the template's example - delete the example rows before importing.`);

    let doc = key ? byKey.get(key) : null;
    if (doc && lastKey !== key) {
      err(LABEL.voucherNo, `Voucher ${voucherNo} appears again after other vouchers (first at row ${doc.firstRow}). Keep all rows of one voucher together, or give the second voucher its own number.`);
    }
    if (!doc) {
      doc = { key: key || `#ROW-${r.rowNumber}`, voucherNo, firstRow: r.rowNumber, header: {}, headerRow: {}, lines: [], errors: [] };
      documents.push(doc);
      if (key) byKey.set(key, doc);
    }
    lastKey = key;

    // voucher-level fields: one value per voucher
    for (const field of HEADER_FIELDS) {
      const raw = d[field];
      let value;
      if (field === "transactionDate") {
        const p = parseDate(raw);
        if (p.error) { err(LABEL.transactionDate, p.error); continue; }
        value = p.value;
      } else {
        value = text(raw);
      }
      if (!value) continue;
      if (MAX_LEN[field] && value.length > MAX_LEN[field]) { err(LABEL[field], `${LABEL[field]} is longer than ${MAX_LEN[field]} characters.`); continue; }
      const prev = doc.header[field];
      if (prev === undefined) { doc.header[field] = value; doc.headerRow[field] = r.rowNumber; }
      else if ((field === "branchCode" || field === "currencyCode" ? codeKey(prev) !== codeKey(value) : prev !== value)) {
        err(LABEL[field], `${LABEL[field]} "${value}" differs from "${prev}" on row ${doc.headerRow[field]} of the same voucher - a voucher has one ${LABEL[field]}.`);
      }
    }

    // line
    const accountCode = text(d.accountCode);
    let account = null;
    if (!accountCode) err(LABEL.accountCode, "Account Code is required.");
    else {
      const matches = ctx.accountsByCode.get(codeKey(accountCode)) || [];
      if (!matches.length) err(LABEL.accountCode, `Account ${accountCode} does not exist or is not available in ${ctx.branch ? `branch ${ctx.branch.code}` : "this company"}.`);
      else if (matches.length > 1) err(LABEL.accountCode, `Account code ${accountCode} matches more than one account available here - fix the Chart of Accounts first.`);
      else account = matches[0];
    }
    const debit = parseAmount(d.debit);
    const credit = parseAmount(d.credit);
    if (debit.error) err(LABEL.debit, `Debit ${debit.error}`);
    if (credit.error) err(LABEL.credit, `Credit ${credit.error}`);
    if (!debit.error && !credit.error) {
      if (debit.value < 0 || credit.value < 0) err(debit.value < 0 ? LABEL.debit : LABEL.credit, "Amounts cannot be negative - enter the amount on the other side instead.");
      else if (debit.value > 0 && credit.value > 0) err(LABEL.debit, "A row has either a Debit or a Credit, not both.");
      else if (debit.value === 0 && credit.value === 0) err(LABEL.debit, "Enter a Debit or a Credit amount.");
      else if (debit.value > MAX_AMOUNT || credit.value > MAX_AMOUNT) err(LABEL.debit, "The amount is too large.");
    }
    const particulars = text(d.particulars);
    if (particulars.length > MAX_LEN.particulars) err(LABEL.particulars, `Particulars is longer than ${MAX_LEN.particulars} characters.`);
    const genRef = text(d.genRef);
    let party = null;
    if (genRef) {
      party = ctx.partiesByCode.get(codeKey(genRef)) || null;
      if (!party) err(LABEL.genRef, `General Library code ${genRef} does not exist in this company${ctx.branch ? ` or branch ${ctx.branch.code}` : ""}.`);
    }

    doc.lines.push({
      row: r.rowNumber,
      accountId: account ? Number(account.id) : null,
      accountCode: account ? account.code : accountCode,
      accountTitle: account ? account.title : text(d.accountTitle),
      particulars,
      genRef: party ? party.code : genRef,
      genName: party ? party.name : "",
      debit: debit.error ? 0 : Math.max(debit.value, 0),
      credit: credit.error ? 0 : Math.max(credit.value, 0),
      errors,
    });
  }

  // voucher-level rules
  const voucherNos = documents.filter((x) => x.voucherNo).map((x) => x.voucherNo);
  const existing = await existingVoucherNos(db, companyId, voucherNos, { locking });
  const dateOk = new Map();
  for (const doc of documents) {
    const derr = (column, message) => doc.errors.push({ row: doc.firstRow, column, message });
    if (doc.voucherNo && existing.has(codeKey(doc.voucherNo))) derr(LABEL.voucherNo, `Voucher number ${doc.voucherNo} already exists for this company.`);
    if (!doc.header.transactionDate) derr(LABEL.transactionDate, "Transaction Date is required on the voucher's first row.");
    if (doc.header.branchCode) {
      if (!ctx.branch) derr(LABEL.branchCode, `Branch ${doc.header.branchCode} - this company has no branches; leave Branch Code blank.`);
      else if (codeKey(doc.header.branchCode) !== codeKey(ctx.branch.code)) derr(LABEL.branchCode, `Branch ${doc.header.branchCode} is not the branch selected for this import (${ctx.branch.code}).`);
    }
    if (doc.header.currencyCode && codeKey(doc.header.currencyCode) !== codeKey(ctx.baseCurrencyCode)) {
      derr(LABEL.currencyCode, `Currency ${doc.header.currencyCode} - only the base currency${ctx.baseCurrencyCode ? ` (${ctx.baseCurrencyCode})` : ""} can be imported for now.`);
    }
    const totalDebit = round2(doc.lines.reduce((s, l) => s + l.debit, 0));
    const totalCredit = round2(doc.lines.reduce((s, l) => s + l.credit, 0));
    doc.totals = { totalDebit, totalCredit };
    const lineErrors = doc.lines.some((l) => l.errors.length);
    if (!lineErrors) {
      if (totalDebit <= 0) derr(LABEL.debit, "The voucher has no amounts.");
      else if (Math.abs(totalDebit - totalCredit) > 0.005) derr(LABEL.debit, `Voucher ${doc.voucherNo} is not balanced: Debit ${totalDebit.toFixed(2)}, Credit ${totalCredit.toFixed(2)} (difference ${Math.abs(totalDebit - totalCredit).toFixed(2)}).`);
    }
    if (doc.header.transactionDate) {
      const dk = doc.header.transactionDate;
      if (!dateOk.has(dk)) {
        try {
          await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: dk, operation: "CREATE", user }, db);
          dateOk.set(dk, null);
        } catch (e) {
          if (!e || !e.statusCode || e.statusCode >= 500) throw e;
          dateOk.set(dk, e.message);
        }
      }
      if (dateOk.get(dk)) derr(LABEL.transactionDate, dateOk.get(dk));
    }
    doc.valid = !doc.errors.length && !lineErrors;
  }
  return { documents, ctx };
}

function rowsFromFile(headers, fileRows) {
  const { mapping, forbidden, ignored } = mapColumns(headers);
  const missing = COLUMNS.filter((c) => c.required && mapping[c.key] === undefined).map((c) => c.header);
  if (missing.length) {
    throw new HttpError(400, `The file is missing required column(s): ${missing.join(", ")}. Download the template and keep its header row.`, "IMPORT_MISSING_COLUMNS");
  }
  const rows = fileRows.map((r) => ({
    rowNumber: r.rowNumber,
    // An Excel date cell is stored as YYYY-MM-DD (read via UTC - exceljs anchors dates at UTC midnight).
    data: Object.fromEntries(Object.entries(mapping).map(([k, i]) => [k, r.values[i] instanceof Date ? (parseDate(r.values[i]).value || null) : r.values[i] ?? null])),
    forbidden: Object.fromEntries(Object.entries(forbidden).map(([k, i]) => [k, r.values[i] ?? null])),
  }));
  return { rows, ignored };
}

// A stored row re-validates exactly like the uploaded one (dates are already YYYY-MM-DD).
function restoreRow(raw) {
  return { rowNumber: raw.rowNumber, data: { ...(raw.data || {}) }, forbidden: raw.forbidden || {} };
}

function summarize(documents, totalRows) {
  const valid = documents.filter((d) => d.valid);
  return {
    totalRows,
    totalDocuments: documents.length,
    validDocuments: valid.length,
    invalidDocuments: documents.length - valid.length,
    errorCount: documents.reduce((s, d) => s + d.errors.length + d.lines.reduce((t, l) => t + l.errors.length, 0), 0),
    totalDebit: round2(valid.reduce((s, d) => s + d.totals.totalDebit, 0)),
    totalCredit: round2(valid.reduce((s, d) => s + d.totals.totalCredit, 0)),
  };
}

function presentDocuments(documents) {
  return documents.map((d) => ({
    voucherNo: d.voucherNo,
    firstRow: d.firstRow,
    transactionDate: d.header.transactionDate || null,
    referenceNo: d.header.referenceNo || "",
    preparedFor: d.header.preparedFor || "",
    description: d.header.description || "",
    totalDebit: d.totals.totalDebit,
    totalCredit: d.totals.totalCredit,
    status: d.valid ? "VALID" : "INVALID",
    errors: d.errors,
    lines: d.lines.map((l) => ({ row: l.row, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, debit: l.debit, credit: l.credit, errors: l.errors })),
  }));
}

async function resolveScope(db, user, { companyId: requestedCompanyId, branchId: requestedBranchId }) {
  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);
  const branchId = await TxBranch.resolveCreateBranch(db, user, { companyId, requestedBranchId: requestedBranchId === "" ? undefined : requestedBranchId });
  return { companyId: Number(companyId), branchId: branchId === null || branchId === undefined ? null : Number(branchId) };
}

// ---- preview -------------------------------------------------------------------
async function preview({ buffer, filename, user, companyId: requestedCompanyId, branchId: requestedBranchId, meta }) {
  if (!buffer || !buffer.length) throw new HttpError(400, "Choose a file to import.", "IMPORT_FILE_REQUIRED");
  if (buffer.length > MAX_FILE_BYTES) throw new HttpError(413, `The file is larger than the ${MAX_FILE_BYTES / 1024 / 1024} MB limit.`, "IMPORT_FILE_TOO_LARGE");
  const { companyId, branchId } = await resolveScope(pool, user, { companyId: requestedCompanyId, branchId: requestedBranchId });
  // Phase 5A.1: housekeeping - this company's abandoned previews expire here
  // too (the hourly job covers every company); best effort, never blocks.
  await expireStaleBatches({ companyId }).catch((e) => console.error("JV IMPORT EXPIRY SWEEP ERROR:", e && e.message));

  const { headers, rows: fileRows } = await readFile(buffer, filename);
  if (!headers.length) throw new HttpError(400, "The file is empty.", "IMPORT_FILE_EMPTY");
  if (!fileRows.length) throw new HttpError(400, "The file has a header row but no voucher rows.", "IMPORT_FILE_EMPTY");
  if (fileRows.length > MAX_ROWS) throw new HttpError(413, `The file has ${fileRows.length} rows; the limit is ${MAX_ROWS}. Split it into smaller files.`, "IMPORT_TOO_MANY_ROWS");
  const { rows, ignored } = rowsFromFile(headers, fileRows);
  const voucherCount = new Set(rows.map((r) => codeKey(r.data.voucherNo)).filter(Boolean)).size;
  if (voucherCount > MAX_VOUCHERS) throw new HttpError(413, `The file has ${voucherCount} vouchers; the limit is ${MAX_VOUCHERS}. Split it into smaller files.`, "IMPORT_TOO_MANY_DOCUMENTS");

  const { documents, ctx } = await validate(pool, rows, { companyId, branchId, user });
  const summary = summarize(documents, rows.length);
  const sha = crypto.createHash("sha256").update(buffer).digest("hex");
  const status = summary.invalidDocuments === 0 ? "PREVIEWED" : "INVALID";

  const [[sameFile]] = await pool.query(
    "SELECT id FROM transaction_import_batches WHERE company_id = ? AND document_type = ? AND file_sha256 = ? AND status = 'COMMITTED' ORDER BY id DESC LIMIT 1",
    [companyId, DOCUMENT_TYPE, sha]
  );
  const warnings = [];
  if (ignored.length) warnings.push(`These columns are not part of the template and were ignored: ${ignored.join(", ")}.`);
  if (sameFile) warnings.push(`This exact file was already imported (batch #${sameFile.id}).`);

  const conn = await pool.getConnection();
  let batchId;
  try {
    await conn.beginTransaction();
    const [b] = await conn.execute(
      `INSERT INTO transaction_import_batches (company_id, branch_id, document_type, template_version, file_name, file_sha256, status,
         total_rows, total_documents, valid_documents, invalid_documents, total_debit, total_credit, created_by, created_by_username, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ${BATCH_TTL_HOURS} HOUR)`,
      [companyId, branchId, DOCUMENT_TYPE, TEMPLATE_VERSION, String(filename || "").slice(0, 255) || null, sha, status,
        summary.totalRows, summary.totalDocuments, summary.validDocuments, summary.invalidDocuments, summary.totalDebit, summary.totalCredit,
        user.id, user.username || null]
    );
    batchId = b.insertId;
    const errorsByRow = new Map();
    for (const d of documents) {
      for (const e of d.errors) errorsByRow.set(e.row, [...(errorsByRow.get(e.row) || []), e]);
      for (const l of d.lines) if (l.errors.length) errorsByRow.set(l.row, [...(errorsByRow.get(l.row) || []), ...l.errors]);
    }
    for (const r of rows) {
      await conn.execute(
        "INSERT INTO transaction_import_rows (batch_id, row_num, document_key, raw_data, errors) VALUES (?, ?, ?, ?, ?)",
        [batchId, r.rowNumber, codeKey(r.data.voucherNo).slice(0, 100) || null, JSON.stringify(r), errorsByRow.has(r.rowNumber) ? JSON.stringify(errorsByRow.get(r.rowNumber)) : null]
      );
    }
    await logAudit(conn, {
      module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: batchId, companyId, action: "PREVIEW",
      description: `JV import preview: ${summary.totalDocuments} voucher(s), ${summary.invalidDocuments} with errors, from "${String(filename || "unknown").slice(0, 200)}"`,
      afterData: { documentType: DOCUMENT_TYPE, branchId, fileSha256: sha, ...summary, status },
      user, ...(meta || {}),
    });
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  const [[stamp]] = await pool.query("SELECT expires_at AS expiresAt FROM transaction_import_batches WHERE id = ?", [batchId]);
  return {
    batchId, status, canCommit: status === "PREVIEWED", expiresAt: stamp ? stamp.expiresAt : null, expiresInHours: BATCH_TTL_HOURS,
    branch: ctx.branch ? { id: Number(ctx.branch.id), code: ctx.branch.code, name: ctx.branch.name } : null,
    summary, warnings, documents: presentDocuments(documents),
  };
}

// ---- commit ------------------------------------------------------------------
const alreadyCommitted = () => new HttpError(409, "This import has already been confirmed. Nothing was imported twice.", "IMPORT_BATCH_ALREADY_COMMITTED");
const inProgress = () => new HttpError(409, "This import is already being confirmed. Refresh to see the result.", "IMPORT_BATCH_COMMIT_IN_PROGRESS");
const notFound = () => new HttpError(404, "Import batch not found.", "IMPORT_BATCH_NOT_FOUND");
const expired = () => new HttpError(410, `This preview expired (previews are kept for ${BATCH_TTL_HOURS} hours) and can no longer be confirmed. Upload the file again.`, "IMPORT_BATCH_EXPIRED");

async function commit({ batchId, user, companyId: requestedCompanyId, meta }) {
  const id = Number(batchId);
  if (!Number.isInteger(id) || id <= 0) throw notFound();
  const companyId = Number(await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId));

  // fast path (authoritative checks repeat under the lock)
  const [[batch]] = await pool.query("SELECT * FROM transaction_import_batches WHERE id = ?", [id]);
  if (!batch || batch.document_type !== DOCUMENT_TYPE || Number(batch.company_id) !== companyId) throw notFound();
  if (Number(batch.created_by) !== Number(user.id)) {
    throw new HttpError(403, "Only the user who uploaded this file can confirm its import (they become the maker of its Draft vouchers).", "IMPORT_BATCH_NOT_OWNER");
  }
  if (batch.status === "COMMITTED") throw alreadyCommitted();
  if (batch.status === "EXPIRED") throw expired();
  if (batch.template_version !== TEMPLATE_VERSION) throw new HttpError(409, "This preview was made with an older template version. Download the template again and re-upload.", "IMPORT_TEMPLATE_OUTDATED");

  const conn = await pool.getConnection();
  let created = [];
  try {
    await conn.beginTransaction();
    let locked;
    try {
      [[locked]] = await conn.query("SELECT status, branch_id, (expires_at IS NULL OR expires_at <= NOW()) AS isExpired FROM transaction_import_batches WHERE id = ? FOR UPDATE NOWAIT", [id]);
    } catch (e) {
      if (e && e.code === "ER_LOCK_NOWAIT") throw inProgress();
      throw e;
    }
    if (!locked) throw notFound();
    if (locked.status === "COMMITTED") throw alreadyCommitted();
    if (locked.status === "EXPIRED") throw expired();
    if (Number(locked.isExpired)) {
      // expired while waiting: expire it now (kept), then refuse
      await expireLockedBatch(conn, { id, companyId, user, reason: "confirmation after expiry" });
      await conn.commit();
      throw expired();
    }

    // the branch is re-resolved for THIS user now (authority / ACTIVE re-checked)
    const storedBranch = locked.branch_id === null ? null : Number(locked.branch_id);
    const branchId = await TxBranch.resolveCreateBranch(conn, user, { companyId, requestedBranchId: storedBranch === null ? undefined : storedBranch });
    if ((branchId ?? null) !== storedBranch) {
      throw new HttpError(409, "This import was previewed for a different branch. Preview the file again.", "IMPORT_BRANCH_MISMATCH");
    }

    const [stored] = await conn.query("SELECT raw_data FROM transaction_import_rows WHERE batch_id = ? ORDER BY row_num", [id]);
    const rows = stored.map((s) => restoreRow(typeof s.raw_data === "string" ? JSON.parse(s.raw_data) : s.raw_data));
    const { documents } = await validate(conn, rows, { companyId, branchId: storedBranch, user, locking: true });
    const invalid = documents.filter((d) => !d.valid);
    if (!documents.length || invalid.length) {
      throw Object.assign(
        new HttpError(422, `${invalid.length} voucher(s) have errors now, so nothing was imported. Preview the file again to see them.`, "IMPORT_VALIDATION_FAILED"),
        { details: presentDocuments(invalid).slice(0, 50) }
      );
    }

    for (const doc of documents) {
      const lines = doc.lines.map((l) => ({
        accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars,
        genRef: l.genRef, genName: l.genName, debit: l.debit, credit: l.credit,
      }));
      PostingControl.assertDraftOnCreate("JV", "Draft");
      await TxBranch.validateReferences(conn, { companyId, branchId: storedBranch, lines }); // same check as the JV form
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
      await TxBranch.assign(conn, "jv_headers", jvId, storedBranch);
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
      await conn.execute(
        "INSERT INTO transaction_import_documents (batch_id, document_type, document_id, voucher_no) VALUES (?, ?, ?, ?)",
        [id, DOCUMENT_TYPE, jvId, doc.voucherNo]
      );
      await logAudit(conn, {
        module: "JV", entityType: "JV", entityId: jvId, companyId, action: "CREATE",
        description: `JV ${doc.voucherNo} created (Draft) by import batch #${id}`,
        afterData: {
          voucherNo: doc.voucherNo, transactionDate: doc.header.transactionDate, status: "Draft", importBatchId: id,
          totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit, currencyCode: currencyResult.currencyCode,
        },
        user, ...(meta || {}),
      });
      created.push({ id: jvId, voucherNo: doc.voucherNo, transactionDate: doc.header.transactionDate, totalDebit: doc.totals.totalDebit });
    }

    const [u] = await conn.execute(
      "UPDATE transaction_import_batches SET status = 'COMMITTED', committed_by = ?, committed_at = NOW(), created_count = ? WHERE id = ? AND status = 'PREVIEWED'",
      [user.id, created.length, id]
    );
    if (u.affectedRows !== 1) {
      const [[now]] = await conn.query("SELECT status FROM transaction_import_batches WHERE id = ?", [id]);
      throw now && now.status === "COMMITTED"
        ? alreadyCommitted()
        : new HttpError(422, "This preview has errors, so it cannot be imported. Fix the file and preview it again.", "IMPORT_VALIDATION_FAILED");
    }
    await logAudit(conn, {
      module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: id, companyId, action: "COMMIT",
      description: `JV import committed: ${created.length} Draft voucher(s) created from "${String(batch.file_name || "unknown").slice(0, 200)}"`,
      afterData: { documentType: DOCUMENT_TYPE, branchId: storedBranch, createdCount: created.length, vouchers: created.map((c) => ({ id: c.id, voucherNo: c.voucherNo })).slice(0, 200) },
      user, ...(meta || {}),
    });
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    created = [];
    const err = e && e.code === "ER_DUP_ENTRY"
      ? new HttpError(409, "A voucher number in this file was saved by someone else in the meantime, so nothing was imported. Preview the file again.", "DUPLICATE_VOUCHER_NO")
      : e && (e.code === "ER_LOCK_DEADLOCK" || e.code === "ER_LOCK_WAIT_TIMEOUT")
        ? new HttpError(409, "Another import or save of the same voucher numbers was running, so nothing was imported. Try again.", "IMPORT_CONFLICT_RETRY")
        : e;
    if (err && ((err.statusCode && err.statusCode !== 409) || err.code === "DUPLICATE_VOUCHER_NO")) {
      // a refused confirmation is recorded (outside the rolled-back transaction)
      await logAudit(pool, {
        module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: id, companyId, action: "COMMIT_REJECTED",
        description: `JV import confirmation refused: ${String(err.message).slice(0, 300)}`,
        afterData: { code: err.code || null, status: err.statusCode || 500 },
        user, ...(meta || {}),
      }).catch(() => {});
    }
    throw err;
  } finally {
    conn.release();
  }
  return { batchId: id, status: "COMMITTED", createdCount: created.length, created };
}

// Recent imports: this company's batches in the branches the user may see
// (the same visibility rule as the transaction lists, Active Branch included).
// ---- expiry / cleanup (Phase 5A.1) ------------------------------------------
// An unconfirmed preview (PREVIEWED or INVALID) past expires_at becomes
// EXPIRED: its staged rows (the uploaded file data) are deleted, the batch
// record stays as history and an EXPIRE audit row is written. COMMITTED
// batches, their rows, their document links and the JVs are never touched.
// A batch being confirmed holds its row lock, so the sweep skips it (SKIP
// LOCKED) - it is never expired underneath a running confirmation. Idempotent:
// an expired batch is no longer a candidate.
async function expireLockedBatch(conn, { id, companyId, user = null, reason }) {
  const [u] = await conn.execute(
    `UPDATE transaction_import_batches SET status = 'EXPIRED', expired_at = NOW() WHERE id = ? AND status IN ('PREVIEWED', 'INVALID')`,
    [id]
  );
  if (u.affectedRows !== 1) return false;
  const [del] = await conn.execute("DELETE FROM transaction_import_rows WHERE batch_id = ?", [id]);
  await logAudit(conn, {
    module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: id, companyId, action: "EXPIRE",
    description: `JV import preview #${id} expired (${reason}); ${del.affectedRows} staged row(s) removed, nothing was imported`,
    afterData: { documentType: DOCUMENT_TYPE, stagedRowsRemoved: del.affectedRows, ttlHours: BATCH_TTL_HOURS },
    user,
  });
  return true;
}

async function expireStaleBatches({ companyId = null, limit = 200 } = {}) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [due] = await conn.query(
      `SELECT id, company_id AS companyId FROM transaction_import_batches
        WHERE status IN ('PREVIEWED', 'INVALID') AND expires_at IS NOT NULL AND expires_at <= NOW()${companyId === null ? "" : " AND company_id = ?"}
        ORDER BY id LIMIT ? FOR UPDATE SKIP LOCKED`,
      companyId === null ? [Number(limit)] : [Number(companyId), Number(limit)]
    );
    let count = 0;
    for (const b of due) if (await expireLockedBatch(conn, { id: Number(b.id), companyId: Number(b.companyId), reason: "not confirmed in time" })) count++;
    await conn.commit();
    return { expired: count };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

// Error report of a preview as CSV (formula-injection safe).
async function errorReportCsv({ batchId, user, companyId: requestedCompanyId }) {
  const id = Number(batchId);
  const companyId = Number(await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId));
  const [[batch]] = Number.isInteger(id) && id > 0 ? await pool.query("SELECT * FROM transaction_import_batches WHERE id = ?", [id]) : [[null]];
  if (!batch || batch.document_type !== DOCUMENT_TYPE || Number(batch.company_id) !== companyId) throw notFound();
  if (!(await TxBranch.canSee(user, companyId, batch.branch_id))) throw notFound();
  if (batch.status === "EXPIRED") throw expired();
  const [rows] = await pool.query("SELECT row_num, document_key, raw_data, errors FROM transaction_import_rows WHERE batch_id = ? AND errors IS NOT NULL ORDER BY row_num", [id]);
  const lines = [["Row", "Voucher No", "Column", "Message"].map(FileSafety.csvSafeCell).join(",")];
  for (const r of rows) {
    const raw = typeof r.raw_data === "string" ? JSON.parse(r.raw_data) : r.raw_data;
    const errors = typeof r.errors === "string" ? JSON.parse(r.errors) : r.errors;
    const voucherNo = raw && raw.data && typeof raw.data.voucherNo === "string" ? raw.data.voucherNo : "";
    for (const e of errors || []) lines.push([r.row_num, voucherNo, e.column, e.message].map(FileSafety.csvSafeCell).join(","));
  }
  return { csv: `\uFEFF${lines.join("\r\n")}\r\n`, filename: `jv-import-${id}-errors.csv` };
}

async function listBatches({ user, companyId: requestedCompanyId }) {
  const companyId = Number(await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId));
  const branchSql = await TxBranch.visibleSql(user, companyId, "b");
  const [rows] = await pool.query(
    `SELECT b.id, b.branch_id AS branchId, br.code AS branchCode, b.file_name AS fileName, b.status, b.total_rows AS totalRows,
            b.total_documents AS totalDocuments, b.invalid_documents AS invalidDocuments, b.created_count AS createdCount,
            b.total_debit AS totalDebit, b.created_by_username AS createdBy, b.created_at AS createdAt, b.committed_at AS committedAt,
            b.expires_at AS expiresAt, b.expired_at AS expiredAt
       FROM transaction_import_batches b LEFT JOIN branches br ON br.id = b.branch_id
      WHERE b.company_id = ? AND b.document_type = ? AND ${branchSql} ORDER BY b.id DESC LIMIT 50`,
    [companyId, DOCUMENT_TYPE]
  );
  return rows;
}

module.exports = {
  DOCUMENT_TYPE, TEMPLATE_VERSION, IMPORT_SHEET_NAME, MAX_FILE_BYTES, MAX_ROWS, MAX_VOUCHERS, COLUMNS,
  BATCH_TTL_HOURS, buildTemplate, preview, commit, listBatches, expireStaleBatches, errorReportCsv,
  // exported for unit tests
  parseDate, parseAmount, mapColumns, readFile,
};
