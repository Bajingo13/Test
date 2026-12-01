// Phase 5B.1 - the transaction-import ENGINE, shared by every importer
// (Journal Voucher - Phase 5A / 5A.1 - and Accounts Payable Voucher).
// Moved out of jvImportService.js unchanged in behaviour; a document type
// plugs in through a definition (createImporter(def)):
//
//   def.documentType / label / labelPlural / short / filePrefix
//   def.columns            template columns ({ key, header, required, aliases, width, note })
//   def.headerFields       one value per voucher (dates listed in def.dateFields)
//   def.extraForbidden     more refused columns ({ key, label, aliases, message })
//   def.headerTable        voucher-number uniqueness table (per company)
//   def.exampleRows / instructions
//   def.loadExtraContext(db, { companyId, branchId })   optional
//   def.validateDocument(doc, ctx, derr, info)          optional voucher rules (may be async;
//                                                       info: lineErrors, db, companyId, branchId, user, locking)
//   def.presentExtra(doc)                               optional preview fields
//   def.textFields                                      more formula-checked text fields
//   def.classifyRow(data) -> "LINE" | other kind | null optional typed rows (Phase 5B.2):
//   def.parseExtraRow({ row, kind, data, ctx, label })  a non-LINE row (e.g. a CV payment
//                                                       allocation) -> { row, kind, errors, ... },
//                                                       kept in doc.extraRows, never a journal line
//   def.presentExtraRow(extraRow)                       its preview shape (doc.allocations)
//   doc.warnings (Phase 5B.2A)                          non-blocking notes a definition may add
//   def.collectWarnings(documents) -> [string]          optional file-level warnings (preview only)
//   def.createDocument(conn, { doc, lines, companyId, branchId, user, batchId, meta }) -> { id }
//
// Two steps (FS-01 shape):
//   preview  parse (importFileSafety-hardened) + validate + group, stage in
//            transaction_import_batches / _rows pinned to ONE company + branch
//            and to the uploader. Nothing is created.
//   commit   only the batch id comes back. Under a NOWAIT row lock on the batch
//            every stored row is re-validated against LIVE data, every voucher
//            is created as a DRAFT by def.createDocument in ONE transaction - all
//            or nothing - and the batch moves PREVIEWED -> COMMITTED once.
// Unconfirmed previews expire after BATCH_TTL_HOURS (Phase 5A.1).
const crypto = require("crypto");
const path = require("path");
const ExcelJS = require("exceljs");
const { parse: parseCsv } = require("csv-parse/sync");
const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { logAudit } = require("../lib/audit");
const CurrencyService = require("./currencyService");
const AccountingPeriodService = require("./accountingPeriodService");
const TxBranch = require("./transactionBranchEnforcement");
const { normalizeVoucherNo } = require("./voucherNumberService");
const FileSafety = require("./importFileSafety");

const TEMPLATE_VERSION = "1.0";
const IMPORT_SHEET_NAME = "Import Template";
const AUDIT_MODULE = "TRANSACTION_IMPORT";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_VOUCHERS = 1000;
const MAX_AMOUNT = 9999999999999.99; // DECIMAL(15,2)
const BATCH_TTL_HOURS = 24;

// Columns that would let a file decide posting / approval - refused when filled (every type).
const BASE_FORBIDDEN = [
  { key: "status", label: "Status", aliases: ["status", "document status"] },
  { key: "postedBy", label: "Posted By", aliases: ["posted by", "posted"] },
  { key: "postedAt", label: "Posted At", aliases: ["posted at", "posted date", "posting date", "post date"] },
  { key: "approvedBy", label: "Approved By", aliases: ["approved by", "approved", "approved at", "approval"] },
];
const BASE_MAX_LEN = { voucherNo: 100, referenceNo: 100, preparedFor: 255, description: 2000, remarks: 2000, particulars: 2000, genRef: 100, accountCode: 50, supplierCode: 100 };
const BASE_TEXT_FIELDS = ["voucherNo", "referenceNo", "preparedFor", "description", "remarks", "accountCode", "accountTitle", "particulars", "genRef", "branchCode", "currencyCode", "supplierCode", "supplierName"];

const normHeader = (h) => String(h ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[*.:]+$/, "").trim();
const text = (v) => (v === null || v === undefined ? "" : String(v).trim());
const codeKey = (v) => text(v).toUpperCase();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

// ---- cell / file reading (Phase 5A.1 hardened) --------------------------------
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

// -> { headers, rows: [{ rowNumber, values }] } with the file's REAL row numbers.
async function readFile(buffer, filename) {
  const ext = path.extname(filename || "").toLowerCase();
  if (ext === ".csv") {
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

// ---- value parsing --------------------------------------------------------------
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

// ---- shared master data -----------------------------------------------------------
async function loadBaseContext(db, { companyId, branchId }) {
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

// ---- expiry (shared by every document type) ----------------------------------------
async function expireLockedBatch(conn, { id, companyId, user = null, reason }) {
  const [u] = await conn.execute(
    `UPDATE transaction_import_batches SET status = 'EXPIRED', expired_at = NOW() WHERE id = ? AND status IN ('PREVIEWED', 'INVALID')`,
    [id]
  );
  if (u.affectedRows !== 1) return false;
  const [[b]] = await conn.query("SELECT document_type FROM transaction_import_batches WHERE id = ?", [id]);
  const [del] = await conn.execute("DELETE FROM transaction_import_rows WHERE batch_id = ?", [id]);
  await logAudit(conn, {
    module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: id, companyId, action: "EXPIRE",
    description: `${b ? b.document_type : ""} import preview #${id} expired (${reason}); ${del.affectedRows} staged row(s) removed, nothing was imported`,
    afterData: { documentType: b ? b.document_type : null, stagedRowsRemoved: del.affectedRows, ttlHours: BATCH_TTL_HOURS },
    user,
  });
  return true;
}

// Every type at once: a batch being confirmed holds its row lock and is skipped.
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

const alreadyCommitted = () => new HttpError(409, "This import has already been confirmed. Nothing was imported twice.", "IMPORT_BATCH_ALREADY_COMMITTED");
const inProgress = () => new HttpError(409, "This import is already being confirmed. Refresh to see the result.", "IMPORT_BATCH_COMMIT_IN_PROGRESS");
const notFound = () => new HttpError(404, "Import batch not found.", "IMPORT_BATCH_NOT_FOUND");
const expired = () => new HttpError(410, `This preview expired (previews are kept for ${BATCH_TTL_HOURS} hours) and can no longer be confirmed. Upload the file again.`, "IMPORT_BATCH_EXPIRED");

async function resolveScope(db, user, { companyId: requestedCompanyId, branchId: requestedBranchId }) {
  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);
  const branchId = await TxBranch.resolveCreateBranch(db, user, { companyId, requestedBranchId: requestedBranchId === "" ? undefined : requestedBranchId });
  return { companyId: Number(companyId), branchId: branchId === null || branchId === undefined ? null : Number(branchId) };
}

// ---- importer factory ------------------------------------------------------------
function createImporter(def) {
  const COLUMNS = def.columns;
  const FORBIDDEN = [...BASE_FORBIDDEN, ...(def.extraForbidden || [])];
  const HEADER_FIELDS = def.headerFields;
  const DATE_FIELDS = new Set(def.dateFields || ["transactionDate"]);
  const MAX_LEN = { ...BASE_MAX_LEN, ...(def.maxLen || {}) };
  const LABEL = Object.fromEntries(COLUMNS.map((c) => [c.key, c.header]));
  const TEXT_FIELDS = new Set([...BASE_TEXT_FIELDS, ...(def.textFields || [])]);
  const DOCUMENT_TYPE = def.documentType;
  const draftMsg = `imported ${def.labelPlural} are always saved as Draft and posted by another authorized user.`;

  async function buildTemplate(format = "xlsx") {
    if (format === "csv") {
      return { buffer: Buffer.from(`${COLUMNS.map((c) => c.header).join(",")}\r\n`, "utf8"), contentType: "text/csv; charset=utf-8", filename: `${def.filePrefix}-import-template.csv` };
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = "AstreaBlue Accounting";
    const sheet = wb.addWorksheet(IMPORT_SHEET_NAME);
    sheet.columns = COLUMNS.map((c) => ({ header: c.required ? `${c.header} *` : c.header, key: c.key, width: c.width }));
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    for (const k of DATE_FIELDS) if (LABEL[k]) sheet.getColumn(k).numFmt = "yyyy-mm-dd";
    sheet.getColumn("debit").numFmt = "#,##0.00";
    sheet.getColumn("credit").numFmt = "#,##0.00";

    const info = wb.addWorksheet("Instructions");
    info.columns = [{ header: "Column", key: "c", width: 22 }, { header: "How to fill it", key: "n", width: 110 }];
    info.getRow(1).font = { bold: true };
    for (const c of COLUMNS) info.addRow({ c: c.required ? `${c.header} *` : c.header, n: c.note });
    info.addRow({});
    for (const line of [
      "Fill the \"Import Template\" sheet only. The \"Example\" sheet is never imported.",
      `Every imported ${def.label} is saved as a DRAFT. Another authorized user reviews and posts it; you cannot post your own import.`,
      "Do not add Status, Posted By, Posted At or Approved columns - a file that fills them is refused.",
      ...(def.instructions || []),
      "Preview shows every problem by row before anything is saved. Confirming imports ALL vouchers or none.",
      `Limits: ${MAX_ROWS} rows, ${MAX_VOUCHERS} vouchers, ${MAX_FILE_BYTES / 1024 / 1024} MB per file. Formats: .xlsx or .csv (UTF-8). A preview can be confirmed for ${BATCH_TTL_HOURS} hours.`,
    ]) info.addRow({ c: "", n: line });

    const ex = wb.addWorksheet("Example");
    ex.columns = COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
    ex.getRow(1).font = { bold: true };
    for (const r of def.exampleRows || []) ex.addRow(r);
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: `${def.filePrefix}-import-template.xlsx` };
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

  async function existingVoucherNos(db, companyId, voucherNos, { locking = false } = {}) {
    if (!voucherNos.length) return new Set();
    const [rows] = await db.query(
      `SELECT voucher_no FROM ${def.headerTable} WHERE company_id = ? AND voucher_no IN (?)${locking ? " FOR SHARE" : ""}`,
      [companyId, voucherNos]
    );
    return new Set(rows.map((r) => codeKey(r.voucher_no)));
  }

  async function validate(db, rows, { companyId, branchId, user, locking = false }) {
    const ctx = await loadBaseContext(db, { companyId, branchId });
    if (def.loadExtraContext) Object.assign(ctx, await def.loadExtraContext(db, { companyId, branchId }));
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
        err(f.label, f.message || (f.key === "status"
          ? `Status "${v}" is not allowed - ${draftMsg}`
          : `${f.label} cannot be imported - ${draftMsg.replace("are always saved as Draft and posted", "are saved as Draft and posted later")}`));
      }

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
        doc = { key: key || `#ROW-${r.rowNumber}`, voucherNo, firstRow: r.rowNumber, header: {}, headerRow: {}, lines: [], extraRows: [], errors: [], warnings: [], extra: {} };
        documents.push(doc);
        if (key) byKey.set(key, doc);
      }
      lastKey = key;

      for (const field of HEADER_FIELDS) {
        const raw = d[field];
        let value;
        if (DATE_FIELDS.has(field)) {
          const p = parseDate(raw);
          if (p.error) { err(LABEL[field], p.error); continue; }
          value = p.value;
        } else {
          value = text(raw);
        }
        if (!value) continue;
        if (MAX_LEN[field] && value.length > MAX_LEN[field]) { err(LABEL[field], `${LABEL[field]} is longer than ${MAX_LEN[field]} characters.`); continue; }
        const prev = doc.header[field];
        if (prev === undefined) { doc.header[field] = value; doc.headerRow[field] = r.rowNumber; }
        else if ((["branchCode", "currencyCode", "supplierCode"].includes(field) ? codeKey(prev) !== codeKey(value) : prev !== value)) {
          err(LABEL[field], `${LABEL[field]} "${value}" differs from "${prev}" on row ${doc.headerRow[field]} of the same voucher - a voucher has one ${LABEL[field]}.`);
        }
      }

      // Phase 5B.2: a typed non-LINE row (e.g. a CV payment allocation) is not a journal line
      if (def.classifyRow) {
        const kind = def.classifyRow(d);
        if (kind === null) {
          err(LABEL.rowType || "Row Type", `Row Type "${text(d.rowType)}" is not recognised.`);
          doc.extraRows.push({ row: r.rowNumber, kind: "INVALID", errors });
          continue;
        }
        if (kind !== "LINE") {
          const extra = def.parseExtraRow({ row: r.rowNumber, kind, data: d, ctx, label: LABEL });
          extra.errors = [...errors, ...(extra.errors || [])];
          doc.extraRows.push(extra);
          continue;
        }
      }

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
      const lineErrors = doc.lines.some((l) => l.errors.length) || doc.extraRows.some((x) => x.errors.length);
      if (!lineErrors) {
        if (totalDebit <= 0) derr(LABEL.debit, "The voucher has no amounts.");
        else if (Math.abs(totalDebit - totalCredit) > 0.005) derr(LABEL.debit, `Voucher ${doc.voucherNo} is not balanced: Debit ${totalDebit.toFixed(2)}, Credit ${totalCredit.toFixed(2)} (difference ${Math.abs(totalDebit - totalCredit).toFixed(2)}).`);
      }
      if (def.validateDocument) await def.validateDocument(doc, ctx, derr, { lineErrors, db, companyId, branchId, user, locking });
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
      data: Object.fromEntries(Object.entries(mapping).map(([k, i]) => [k, r.values[i] instanceof Date ? (parseDate(r.values[i]).value || null) : r.values[i] ?? null])),
      forbidden: Object.fromEntries(Object.entries(forbidden).map(([k, i]) => [k, r.values[i] ?? null])),
    }));
    return { rows, ignored };
  }

  const restoreRow = (raw) => ({ rowNumber: raw.rowNumber, data: { ...(raw.data || {}) }, forbidden: raw.forbidden || {} });

  function summarize(documents, totalRows) {
    const valid = documents.filter((d) => d.valid);
    return {
      totalRows,
      totalDocuments: documents.length,
      validDocuments: valid.length,
      invalidDocuments: documents.length - valid.length,
      errorCount: documents.reduce((s, d) => s + d.errors.length + d.lines.reduce((t, l) => t + l.errors.length, 0) + d.extraRows.reduce((t, x) => t + x.errors.length, 0), 0),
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
      ...(def.presentExtra ? def.presentExtra(d) : {}),
      totalDebit: d.totals.totalDebit,
      totalCredit: d.totals.totalCredit,
      status: d.valid ? "VALID" : "INVALID",
      errors: d.errors,
      warnings: d.warnings,
      lines: d.lines.map((l) => ({ row: l.row, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, debit: l.debit, credit: l.credit, errors: l.errors })),
      ...(def.presentExtraRow ? { allocations: d.extraRows.map(def.presentExtraRow) } : {}),
    }));
  }

  async function preview({ buffer, filename, user, companyId: requestedCompanyId, branchId: requestedBranchId, meta }) {
    if (!buffer || !buffer.length) throw new HttpError(400, "Choose a file to import.", "IMPORT_FILE_REQUIRED");
    if (buffer.length > MAX_FILE_BYTES) throw new HttpError(413, `The file is larger than the ${MAX_FILE_BYTES / 1024 / 1024} MB limit.`, "IMPORT_FILE_TOO_LARGE");
    const { companyId, branchId } = await resolveScope(pool, user, { companyId: requestedCompanyId, branchId: requestedBranchId });
    await expireStaleBatches({ companyId }).catch((e) => console.error("IMPORT EXPIRY SWEEP ERROR:", e && e.message));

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
    if (def.collectWarnings) warnings.push(...def.collectWarnings(documents));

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
        for (const l of [...d.lines, ...d.extraRows]) if (l.errors.length) errorsByRow.set(l.row, [...(errorsByRow.get(l.row) || []), ...l.errors]);
      }
      for (const r of rows) {
        await conn.execute(
          "INSERT INTO transaction_import_rows (batch_id, row_num, document_key, raw_data, errors) VALUES (?, ?, ?, ?, ?)",
          [batchId, r.rowNumber, codeKey(r.data.voucherNo).slice(0, 100) || null, JSON.stringify(r), errorsByRow.has(r.rowNumber) ? JSON.stringify(errorsByRow.get(r.rowNumber)) : null]
        );
      }
      await logAudit(conn, {
        module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: batchId, companyId, action: "PREVIEW",
        description: `${def.short} import preview: ${summary.totalDocuments} voucher(s), ${summary.invalidDocuments} with errors, from "${String(filename || "unknown").slice(0, 200)}"`,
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
      batchId, documentType: DOCUMENT_TYPE, status, canCommit: status === "PREVIEWED", expiresAt: stamp ? stamp.expiresAt : null, expiresInHours: BATCH_TTL_HOURS,
      branch: ctx.branch ? { id: Number(ctx.branch.id), code: ctx.branch.code, name: ctx.branch.name } : null,
      summary, warnings, documents: presentDocuments(documents),
    };
  }

  async function commit({ batchId, user, companyId: requestedCompanyId, meta }) {
    const id = Number(batchId);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const companyId = Number(await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId));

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
        await expireLockedBatch(conn, { id, companyId, user, reason: "confirmation after expiry" });
        await conn.commit();
        throw expired();
      }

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
        const made = await def.createDocument(conn, { doc, lines, companyId, branchId: storedBranch, user, batchId: id, meta });
        await conn.execute(
          "INSERT INTO transaction_import_documents (batch_id, document_type, document_id, voucher_no) VALUES (?, ?, ?, ?)",
          [id, DOCUMENT_TYPE, made.id, doc.voucherNo]
        );
        created.push({ id: made.id, voucherNo: doc.voucherNo, transactionDate: doc.header.transactionDate, totalDebit: doc.totals.totalDebit });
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
        description: `${def.short} import committed: ${created.length} Draft voucher(s) created from "${String(batch.file_name || "unknown").slice(0, 200)}"`,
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
        await logAudit(pool, {
          module: AUDIT_MODULE, entityType: "IMPORT_BATCH", entityId: id, companyId, action: "COMMIT_REJECTED",
          description: `${def.short} import confirmation refused: ${String(err.message).slice(0, 300)}`,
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
    return { csv: `﻿${lines.join("\r\n")}\r\n`, filename: `${def.filePrefix}-import-${id}-errors.csv` };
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

  return {
    DOCUMENT_TYPE, TEMPLATE_VERSION, IMPORT_SHEET_NAME, MAX_FILE_BYTES, MAX_ROWS, MAX_VOUCHERS, COLUMNS, BATCH_TTL_HOURS,
    buildTemplate, preview, commit, listBatches, errorReportCsv, expireStaleBatches,
    parseDate, parseAmount, mapColumns, readFile,
  };
}

module.exports = {
  createImporter, expireStaleBatches, readFile, parseDate, parseAmount,
  TEMPLATE_VERSION, IMPORT_SHEET_NAME, MAX_FILE_BYTES, MAX_ROWS, MAX_VOUCHERS, BATCH_TTL_HOURS, AUDIT_MODULE,
  text, codeKey, round2,
};
