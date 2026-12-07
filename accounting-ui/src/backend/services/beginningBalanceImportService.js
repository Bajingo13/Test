const path = require("path");
const pool = require("../db");
const { coaByCodeSql } = require("./coaLookupService"); // one COA row per code (Phase B branch-reused codes)
const { logAudit } = require("../lib/audit");
const { extractRowsFromXlsx, parseCsvRows } = require("./StatementImportService");
const ValidationService = require("./beginningBalanceValidationService");
const GLBeginningBalanceService = require("./GLBeginningBalanceService");
const CurrencyService = require("./currencyService");
const TransactionCurrencyService = require("./transactionCurrencyService");
const BeginningBalanceCurrencyService = require("./beginningBalanceCurrencyService");
const AccountingPeriodService = require("./accountingPeriodService");
// Multi-Branch Phase C-3: an import belongs to ONE resolved branch.
const BBBranch = require("./beginningBalanceBranchService");

const TEMPLATE_VERSION = "1.0";

// The designated import sheet of the Beginning Balance templates.
const IMPORT_SHEET_NAME = "Import Template";

// Release safety: templates generated before this change carried an example
// row on the import sheet, built from REAL master data (the first account /
// customer / supplier of the reference list, today's date, base currency,
// 10,000.00) - so a forgotten example passed every account / party check and
// could become a real opening balance. New templates keep the example on a
// separate "Example" sheet; an uploaded row that carries the example's FIXED
// markers is refused here with an error (never silently created, never
// silently dropped - a real balance that happens to look like it is fixed by
// changing its reference / document number). Markers (all must match):
//   GL    Reference Number GL-BEG-0001 + Description "Opening balance"
//         + Debit 10,000.00 + no Credit + Opening Rate blank or 1
//   AR/AP Document Number AR-BEG-0001 / AP-BEG-0001 + Original 10,000.00
//         + Paid blank or 0 + Balance blank or 10,000.00
// Account code, party, date and currency are deliberately NOT part of the
// match (they varied per template), and an amount or code alone never is.
const EXAMPLE_MARKERS = {
  gl: { referenceNo: "GL-BEG-0001", description: "opening balance", amount: 10000 },
  ar: { documentNumber: "AR-BEG-0001", amount: 10000 },
  ap: { documentNumber: "AP-BEG-0001", amount: 10000 },
};
const textKey = (v) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
function amountValue(v) {
  if (v === null || v === undefined || String(v).trim() === "") return 0;
  const n = Number(String(v).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}
function isLegacyExampleRow(module, raw) {
  const m = EXAMPLE_MARKERS[module];
  if (!m || !raw) return false;
  if (module === "gl") {
    const rate = amountValue(raw.openingRate);
    return textKey(raw.referenceNo) === textKey(m.referenceNo)
      && textKey(raw.description) === m.description
      && amountValue(raw.debit) === m.amount
      && amountValue(raw.credit) === 0
      && (rate === 0 || rate === 1);
  }
  const balance = amountValue(raw.balanceAmount);
  return textKey(raw.documentNumber) === textKey(m.documentNumber)
    && amountValue(raw.originalAmount) === m.amount
    && amountValue(raw.paidAmount) === 0
    && (balance === 0 || balance === m.amount);
}
function exampleRowErrors(module, raw) {
  if (!isLegacyExampleRow(module, raw)) return [];
  const m = EXAMPLE_MARKERS[module];
  const column = module === "gl" ? "Reference Number" : "Document Number";
  const value = module === "gl" ? m.referenceNo : m.documentNumber;
  return [{
    column,
    value,
    message: `This row is the example from the import template (${column} ${value}, 10,000.00), so it was not imported. Delete it - or, if it is a real opening balance, give it its own ${column}.`,
  }];
}

const GL_FIELD_ALIASES = {
  accountCode: ["account code", "acct code", "code"],
  accountTitle: ["account title", "account name", "title"],
  balanceDate: ["beginning balance date", "balance date", "date"],
  currencyCode: ["currency code", "currency"],
  debit: ["debit", "foreign debit"],
  credit: ["credit", "foreign credit"],
  openingRate: ["opening exchange rate", "opening rate", "exchange rate"],
  rateDate: ["rate date"],
  referenceNo: ["reference number", "reference no", "reference"],
  description: ["description", "particulars"],
  department: ["department", "dept"],
  project: ["project"],
  remarks: ["remarks", "notes"],
  branchCode: ["branch code", "branch"],
};

// AR and AP share the exact same column shape - the only difference is
// which party type / COA validation flag a row must resolve against
// (see MODULE_CONFIG below), so one alias table covers both.
const PARTY_FIELD_ALIASES = {
  partyCode: ["customer code", "supplier code", "party code", "code"],
  partyName: ["customer name", "supplier name", "party name", "name"],
  accountCode: ["account code", "acct code"],
  documentNumber: ["document number", "document no", "doc number", "doc no", "invoice no"],
  balanceDate: ["beginning balance date", "balance date"],
  documentDate: ["document date", "doc date"],
  dueDate: ["due date"],
  currencyCode: ["currency code", "currency"],
  originalAmount: ["original foreign amount", "original amount", "amount"],
  paidAmount: ["foreign paid amount", "paid amount"],
  balanceAmount: ["foreign balance amount", "balance amount"],
  openingRate: ["opening exchange rate", "opening rate", "exchange rate"],
  rateDate: ["rate date"],
  referenceNo: ["reference number", "reference no", "reference"],
  branchCode: ["branch code", "branch"],
};

function normalizeHeaderKey(header) {
  return String(header || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function resolveColumnMapping(headers, aliases) {
  const normalized = headers.map(normalizeHeaderKey);
  const mapping = {};

  for (const field of Object.keys(aliases)) {
    const idx = normalized.findIndex((h) => aliases[field].includes(h));
    if (idx !== -1) mapping[field] = idx;
  }

  return mapping;
}

async function extractRows(buffer, filename) {
  const ext = path.extname(filename || "").toLowerCase();

  if (ext === ".csv") {
    const records = parseCsvRows(buffer);
    return { headers: records[0] || [], dataRows: records.slice(1) };
  }

  return extractRowsFromXlsx(buffer, { preferredSheet: IMPORT_SHEET_NAME });
}

function rowValuesToObject(rowValues, mapping) {
  const obj = {};
  for (const field of Object.keys(mapping)) {
    obj[field] = rowValues[mapping[field]];
  }
  return obj;
}

// Shared by GL and AR/AP contexts - a currencies lookup plus the company's
// base currency, so validateCurrency() can check existence/active status
// and "must be 1 for base currency" without any DB access of its own.
async function buildCurrencyContext(companyId) {
  const [currencies] = await pool.execute(
    "SELECT id, currency_code AS currencyCode, is_active AS isActive, is_base_currency AS isBaseCurrency FROM currencies WHERE company_id = ?",
    [companyId]
  );
  const currenciesByCode = new Map();
  let baseCurrencyCode = "PHP";
  let baseCurrencyId = null;
  for (const c of currencies) {
    currenciesByCode.set(ValidationService.normalizeCode(c.currencyCode), { ...c, isActive: !!c.isActive });
    if (c.isBaseCurrency) {
      baseCurrencyCode = c.currencyCode;
      baseCurrencyId = c.id;
    }
  }
  return { currenciesByCode, baseCurrencyCode, baseCurrencyId };
}

// Phase C-3: accounts usable in the import's branch - shared accounts plus
// the branch's own (a code is unique within that set); a company without
// branches sees shared accounts only (never another company's branch-only
// accounts). Without a branch argument the original lookup is kept.
function branchAccountsSql(branchId) {
  if (branchId === undefined) return { sql: `${coaByCodeSql()}`, params: [] };
  return branchId === null
    ? { sql: "(SELECT * FROM chart_of_accounts WHERE branch_id IS NULL)", params: [] }
    : { sql: "(SELECT * FROM chart_of_accounts WHERE branch_id IS NULL OR branch_id = ?)", params: [branchId] };
}
function branchPartySql(branchId) {
  if (branchId === undefined) return { sql: "", params: [] };
  return branchId === null ? { sql: " AND branch_id IS NULL", params: [] } : { sql: " AND (branch_id IS NULL OR branch_id = ?)", params: [branchId] };
}

async function buildGLContext(companyId, branchId) {
  const coa = branchAccountsSql(branchId);
  const [accounts] = await pool.execute(`SELECT id, code, title FROM ${coa.sql} coa`, coa.params);
  const accountsByCode = new Map();
  for (const a of accounts) {
    accountsByCode.set(ValidationService.normalizeCode(a.code), a);
  }
  const currencyContext = await buildCurrencyContext(companyId);
  return { accountsByCode, ...currencyContext };
}

// AR/AP context: parties from general_libraries (by party_type), accounts
// restricted to those carrying the AR CODE / AP CODE validation flag -
// the same flags already used elsewhere in this app (coa_validations),
// more precise than the manual entry page's "title contains receivable/
// payable" heuristic, which is left untouched for the manual page itself.
async function buildPartyContext(partyType, coaValidationFlag, companyId, branchId) {
  const partyScope = branchPartySql(branchId);
  const [parties] = await pool.execute(
    `SELECT id, code, name FROM general_libraries WHERE party_type = ? AND company_id = ?${partyScope.sql}`,
    [partyType, companyId, ...partyScope.params]
  );
  const partiesByCode = new Map();
  for (const p of parties) {
    partiesByCode.set(ValidationService.normalizeCode(p.code), p);
  }

  const coa = branchAccountsSql(branchId);
  const [accounts] = await pool.execute(
    `SELECT ca.id, ca.code, ca.title
     FROM ${coa.sql} ca
     JOIN coa_validations cv ON cv.coa_id = ca.id
     WHERE cv.validation_name = ?`,
    [...coa.params, coaValidationFlag]
  );
  const accountsByCode = new Map();
  for (const a of accounts) {
    accountsByCode.set(ValidationService.normalizeCode(a.code), a);
  }

  const currencyContext = await buildCurrencyContext(companyId);
  return { partiesByCode, accountsByCode, ...currencyContext };
}

// Detects rows that would collide with an EXISTING (already-committed) DB
// record - distinct from findInFileDuplicates, which only looks within the
// uploaded file itself.
// Phase C-3: "already exists" = the same account + date in the SAME
// company and branch (Branch A and Branch B each keep their own opening
// balance for an account; another company's rows are never consulted).
// FS-01: at commit time this runs on the commit's own connection, inside its
// transaction and under the company lock (db = conn, locking = true): a
// locking read always sees the latest committed rows, and it needs no second
// pool connection while the lock is held (a pool-starvation stall otherwise).
async function findExistingGLDuplicates(resolvedRows, { companyId, branchId = null, db = pool, locking = false } = {}) {
  const [existing] = await db.execute(
    `SELECT l.account_code AS accountCode, DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS balanceDate
     FROM gl_beginning_balance_lines l
     JOIN gl_beginning_balance_headers h ON h.id = l.header_id
     WHERE h.company_id = ? AND h.branch_id <=> ?${locking ? " FOR SHARE" : ""}`,
    [companyId, branchId]
  );

  const existingKeys = new Set(
    existing.map((r) => `${ValidationService.normalizeCode(r.accountCode)}|${r.balanceDate}`)
  );

  return resolvedRows.map(
    (r) => r && existingKeys.has(`${ValidationService.normalizeCode(r.accountCode)}|${r.balanceDate}`)
  );
}

// AR/AP "already exists" = same Document Number already recorded under a
// header of the SAME balance type (AR numbers and AP numbers are separate
// numbering domains, matching normal accounting convention). Rows with no
// Document Number are never flagged as existing-duplicates - uniqueness
// only applies "where required" per the rule, i.e. when actually provided.
// Phase C-3: scoped to the company - a document number stays unique across
// the company's branches (never silently recorded twice in A and B).
async function findExistingARAPDuplicates(resolvedRows, balanceType, { companyId, db = pool, locking = false } = {}) {
  const [existing] = await db.execute(
    `SELECT l.invoice_no AS documentNumber
     FROM arap_beginning_balance_lines l
     JOIN arap_beginning_balance_headers h ON h.id = l.header_id
     WHERE h.balance_type = ? AND h.company_id = ? AND l.invoice_no IS NOT NULL AND l.invoice_no != ''${locking ? " FOR SHARE" : ""}`,
    [balanceType, companyId]
  );

  const existingDocNumbers = new Set(existing.map((r) => String(r.documentNumber).trim().toLowerCase()));

  return resolvedRows.map((r) => {
    if (!r || !r.documentNumber) return false;
    return existingDocNumbers.has(String(r.documentNumber).trim().toLowerCase());
  });
}

const MODULE_CONFIG = {
  gl: {
    fieldAliases: GL_FIELD_ALIASES,
    requiredColumns: ["accountCode", "balanceDate"],
    validate: ValidationService.validateGLRow,
    buildContext: buildGLContext,
    duplicateKeyFn: (r) => (r.accountCode && r.balanceDate ? `${r.accountCode}|${r.balanceDate}` : null),
    duplicateLabel: "Account Code / Date",
    duplicateExistingMessage: "A beginning balance for this Account Code and Date already exists in the system.",
    duplicateInFileMessage: "This Account Code and Date combination appears more than once in the uploaded file.",
    findExistingDuplicates: findExistingGLDuplicates,
    hasBalanceCheck: true,
    foreignTotalFields: ["debit", "credit"],
  },
  ar: {
    fieldAliases: PARTY_FIELD_ALIASES,
    requiredColumns: ["partyCode", "accountCode", "balanceDate", "dueDate", "originalAmount"],
    validate: ValidationService.validateARRow,
    buildContext: (companyId, branchId) => buildPartyContext("CUSTOMER", "AR CODE", companyId, branchId),
    duplicateKeyFn: (r) => (r.documentNumber ? r.documentNumber.toLowerCase() : null),
    duplicateLabel: "Document Number",
    duplicateExistingMessage: "An AR beginning balance with this Document Number already exists in the system.",
    duplicateInFileMessage: "This Document Number appears more than once in the uploaded file.",
    findExistingDuplicates: (rows, scope) => findExistingARAPDuplicates(rows, "AR", scope),
    hasBalanceCheck: false,
    foreignTotalFields: ["originalAmount"],
  },
  ap: {
    fieldAliases: PARTY_FIELD_ALIASES,
    requiredColumns: ["partyCode", "accountCode", "balanceDate", "dueDate", "originalAmount"],
    validate: ValidationService.validateAPRow,
    buildContext: (companyId, branchId) => buildPartyContext("SUPPLIER", "AP CODE", companyId, branchId),
    duplicateKeyFn: (r) => (r.documentNumber ? r.documentNumber.toLowerCase() : null),
    duplicateLabel: "Document Number",
    duplicateExistingMessage: "An AP beginning balance with this Document Number already exists in the system.",
    duplicateInFileMessage: "This Document Number appears more than once in the uploaded file.",
    findExistingDuplicates: (rows, scope) => findExistingARAPDuplicates(rows, "AP", scope),
    hasBalanceCheck: false,
    foreignTotalFields: ["originalAmount"],
  },
};

// Phase C-3: an optional Branch Code column must name the import's branch -
// a file row can never be filed under another branch than the one chosen.
function branchCodeErrors(raw, branch) {
  const code = String(raw?.branchCode ?? "").trim();
  if (!code) return [];
  if (branch && String(branch.code || "").trim().toUpperCase() === code.toUpperCase()) return [];
  return [{
    column: "Branch Code",
    value: code,
    message: branch
      ? `Branch Code "${code}" does not match the selected branch (${branch.code}). Import each branch's balances separately.`
      : `Branch Code "${code}" cannot be used: this company has no branches.`,
  }];
}

async function loadBranch(branchId) {
  if (branchId === null || branchId === undefined) return null;
  const [[b]] = await pool.execute("SELECT id, code, name FROM branches WHERE id = ?", [branchId]);
  return b || null;
}

async function validateAndScoreRows(module, dataRows, mapping, companyId, branch = null) {
  const cfg = MODULE_CONFIG[module];
  const branchId = branch ? Number(branch.id) : null;
  const context = await cfg.buildContext(companyId, branchId);

  const parsedRows = dataRows.map((rowValues) => rowValuesToObject(rowValues, mapping));

  const inFileDuplicateRowIdx = ValidationService.findInFileDuplicates(parsedRows, cfg.duplicateKeyFn);

  const results = parsedRows.map((row) => {
    const result = cfg.validate(row, context);
    return { ...result, errors: [...result.errors, ...branchCodeErrors(row, branch), ...exampleRowErrors(module, row)] };
  });
  const existingDuplicateFlags = await cfg.findExistingDuplicates(results.map((r) => r.resolved), { companyId, branchId });

  return results.map((result, idx) => {
    const errors = [...result.errors];
    const warnings = [...result.warnings];

    const isInFileDuplicate = inFileDuplicateRowIdx.has(idx);
    const isExistingDuplicate = existingDuplicateFlags[idx];

    let status = "VALID";
    if (errors.length > 0) {
      status = "INVALID";
    } else if (isInFileDuplicate || isExistingDuplicate) {
      status = "DUPLICATE";
      warnings.push({
        column: cfg.duplicateLabel,
        value: cfg.duplicateKeyFn(result.resolved) || "",
        message: isExistingDuplicate ? cfg.duplicateExistingMessage : cfg.duplicateInFileMessage,
      });
    } else if (warnings.length > 0) {
      status = "WARNING";
    }

    return {
      rowNumber: idx + 2, // +1 header row, +1 for 1-indexing
      status,
      errors,
      warnings,
      // Store the field-mapped object, not the raw positional cell array -
      // commit re-validates by feeding this back into the same validator.
      // __scope (Phase C-3): the company + branch this batch was previewed
      // for - commit refuses to file it anywhere else.
      raw: { ...parsedRows[idx], __scope: { companyId: Number(companyId), branchId } },
      resolved: result.resolved,
    };
  });
}

async function previewImport({ module, buffer, filename, duplicateMode, user, companyId: requestedCompanyId, branchId: requestedBranchId }) {
  const cfg = MODULE_CONFIG[module];
  if (!cfg) {
    throw Object.assign(new Error(`Unsupported module "${module}"`), { statusCode: 400 });
  }

  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);
  // Phase C-3: authorized, active branch of this company (or NULL for a
  // company without branches) - resolved before the file is even read.
  const branch = await loadBranch(await BBBranch.resolveBeginningBalanceBranch(pool, user, { companyId, requestedBranchId }));

  const { headers, dataRows } = await extractRows(buffer, filename);

  if (headers.length === 0) {
    throw Object.assign(new Error("The file appears to be empty"), { statusCode: 400 });
  }

  const mapping = resolveColumnMapping(headers, cfg.fieldAliases);

  const missingRequired = cfg.requiredColumns.filter((f) => mapping[f] === undefined);
  if (missingRequired.length > 0) {
    throw Object.assign(
      new Error(`Missing required column(s) in the uploaded file: ${missingRequired.join(", ")}`),
      { statusCode: 400, headers }
    );
  }

  const scoredRows = await validateAndScoreRows(module, dataRows, mapping, companyId, branch);

  const validRows = scoredRows.filter((r) => r.status === "VALID" || r.status === "WARNING");
  const balanceSummary = cfg.hasBalanceCheck
    ? ValidationService.validateGLBatchBalance(validRows.map((r) => r.resolved))
    : null;
  const foreignTotalsByCurrency = ValidationService.summarizeForeignTotalsByCurrency(
    validRows.map((r) => r.resolved),
    cfg.foreignTotalFields
  );

  const summary = {
    totalRows: scoredRows.length,
    validRows: scoredRows.filter((r) => r.status === "VALID").length,
    warningRows: scoredRows.filter((r) => r.status === "WARNING").length,
    invalidRows: scoredRows.filter((r) => r.status === "INVALID").length,
    duplicateRows: scoredRows.filter((r) => r.status === "DUPLICATE").length,
    ...(balanceSummary || {}),
    foreignTotalsByCurrency,
  };

  const conn = await pool.getConnection();
  let batchId;

  try {
    await conn.beginTransaction();

    const [batchResult] = await conn.execute(
      `INSERT INTO import_batches
        (module, template_version, file_name, status, total_rows, valid_rows, invalid_rows,
         warning_rows, total_debit, total_credit, duplicate_mode, created_by, created_by_username)
       VALUES (?, ?, ?, 'PREVIEWED', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        module.toUpperCase() + "_BEGINNING_BALANCE",
        TEMPLATE_VERSION,
        filename || null,
        summary.totalRows,
        summary.validRows,
        summary.invalidRows,
        summary.warningRows,
        summary.totalDebit || 0,
        summary.totalCredit || 0,
        duplicateMode || "REJECT",
        user?.id || null,
        user?.username || null,
      ]
    );

    batchId = batchResult.insertId;

    for (const row of scoredRows) {
      await conn.execute(
        `INSERT INTO import_batch_rows (batch_id, row_num, raw_data, resolved_data, status, errors)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          batchId,
          row.rowNumber,
          JSON.stringify(row.raw),
          JSON.stringify(row.resolved),
          row.status,
          JSON.stringify([...row.errors, ...row.warnings]),
        ]
      );
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  return {
    batchId,
    branch: branch ? { id: Number(branch.id), code: branch.code, name: branch.name } : null,
    summary,
    rows: scoredRows.map((r) => ({
      rowNumber: r.rowNumber,
      status: r.status,
      errors: r.errors,
      warnings: r.warnings,
      data: r.resolved,
    })),
  };
}

// AR/AP header-per-date lookup/creation, mirroring GLBeginningBalanceService
// .findOrCreateHeader but scoped by balance_type too. Lines insert with the
// exact same column set the existing manual POST /api/arap-beginning-balances
// handler uses, plus a matching arap_payment_schedules row (schedule dates
// beginning balances need one to appear consistently with manually-entered
// ones in reports/aging that join through it).
// Phase C-3: Company + Branch + type + date (+ the import's PHP header
// currency) - see beginningBalanceBranchService.findOrCreateARAPHeader.
async function findOrCreateARAPHeader(conn, { balanceType, balanceDate, companyId, branchId = null }) {
  return BBBranch.findOrCreateARAPHeader(conn, {
    companyId,
    branchId,
    balanceType,
    balanceDate,
    currencyCode: "PHP",
    currencyName: "PHILIPPINE PESO",
    remarks: `Imported ${new Date().toISOString().slice(0, 10)}`,
    status: "Posted",
  });
}

async function insertARAPLine(conn, headerId, row, isAR, { user, companyId, txnType }) {
  // debit/credit store the NET remaining amount (original - paid), matching
  // this import path's existing convention (unchanged from pre-3D) - the
  // NEW foreign_original/paid/balance columns separately preserve the true
  // original foreign amount for future OR/CV settlement and realized FX.
  const netAmount = row.originalAmount - row.paidAmount;

  const currencyResult = await BeginningBalanceCurrencyService.resolveLineCurrency({
    user,
    companyId,
    transactionType: txnType,
    transactionId: null,
    currencyPayload: row.currencyId ? { currencyId: row.currencyId, isManualRate: true, exchangeRate: row.openingRate, rateDate: row.rateDate, overrideReason: "Beginning balance import" } : null,
    rateDate: row.rateDate || row.balanceDate,
  });
  const rate = Number(currencyResult.rateInfo.exchangeRate) || 1;
  const baseNet = TransactionCurrencyService.roundMoney(netAmount * rate);
  const baseOriginal = TransactionCurrencyService.roundMoney(row.originalAmount * rate);
  const basePaid = TransactionCurrencyService.roundMoney((row.paidAmount || 0) * rate);

  const [lineResult] = await conn.execute(
    `INSERT INTO arap_beginning_balance_lines
      (header_id, party_id, party_code, party_name, account_id, account_code, account_title,
       reference_no, invoice_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status,
       currency_id, foreign_original_amount, foreign_paid_amount, foreign_balance_amount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      headerId,
      row.partyId,
      row.partyCode,
      row.partyName,
      row.accountId,
      row.accountCode,
      row.accountTitle,
      row.referenceNo,
      row.documentNumber,
      row.documentDate,
      row.dueDate,
      isAR ? baseNet : 0,
      isAR ? 0 : baseNet,
      baseNet,
      basePaid,
      row.paidAmount > 0 ? "Partially Paid" : "Unpaid",
      currencyResult.currencyId,
      baseOriginal,
      basePaid,
      baseNet,
    ]
  );

  const lineId = lineResult.insertId;

  await TransactionCurrencyService.saveSnapshot(conn, {
    companyId,
    transactionType: txnType,
    transactionId: lineId,
    currencyId: currencyResult.currencyId,
    currencyCode: currencyResult.currencyCode,
    baseCurrencyId: currencyResult.baseCurrency.id,
    baseCurrencyCode: currencyResult.baseCurrency.currencyCode,
    rateInfo: currencyResult.rateInfo,
    foreignTotals: { foreignSubtotal: 0, foreignTax: 0, foreignEwt: 0, foreignTotal: row.originalAmount },
    baseTotals: { baseSubtotal: 0, baseTax: 0, baseEwt: 0, baseTotal: baseOriginal },
    userId: user.id,
    lockNow: true,
  });

  await conn.execute(
    `INSERT INTO arap_payment_schedules
      (beginning_balance_line_id, schedule_date, amount, paid_amount, balance_amount, status)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      lineId,
      row.dueDate,
      baseNet,
      0,
      baseNet,
      "Unpaid",
    ]
  );
}

function alreadyCommittedError() {
  return Object.assign(new Error("This import batch has already been committed"), { statusCode: 409, code: "IMPORT_BATCH_ALREADY_COMMITTED" });
}
function commitInProgressError() {
  return Object.assign(new Error("This import batch is already being committed. Refresh to see the result."), { statusCode: 409, code: "IMPORT_BATCH_COMMIT_IN_PROGRESS" });
}

async function commitImport({ module, batchId, user, companyId: requestedCompanyId, branchId: requestedBranchId }) {
  const cfg = MODULE_CONFIG[module];
  if (!cfg) {
    throw Object.assign(new Error(`Unsupported module "${module}"`), { statusCode: 400 });
  }

  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);

  const [batchRows] = await pool.execute("SELECT * FROM import_batches WHERE id = ?", [batchId]);
  const batch = batchRows[0];

  // A batch is committed only through the module it was previewed for (an AR
  // batch id sent to the AP or GL endpoint answers like a missing batch).
  if (!batch || batch.module !== `${module.toUpperCase()}_BEGINNING_BALANCE`) {
    throw Object.assign(new Error("Import batch not found"), { statusCode: 404 });
  }
  // Phase C2.2d: ownership first (before its status / template version can be
  // disclosed). The owner comes from EVERY stored row's __scope; a batch whose
  // owner cannot be determined, or that belongs to another company, answers
  // like a missing one (fail closed - it used to be accepted when the first
  // row carried no scope).
  const owner = await batchOwnership(pool, batchId);
  if (!owner || owner.companyId !== Number(companyId)) {
    throw Object.assign(new Error("Import batch not found"), { statusCode: 404 });
  }
  // Fast path only - the authoritative check is repeated under the company
  // lock and a row lock on the batch inside the commit transaction (FS-01).
  if (batch.status === "COMMITTED") {
    throw alreadyCommittedError();
  }
  if (batch.template_version !== TEMPLATE_VERSION) {
    throw Object.assign(
      new Error(`This batch was created with template version ${batch.template_version}, which is no longer supported (current: ${TEMPLATE_VERSION}). Please re-download the template and re-upload.`),
      { statusCode: 409 }
    );
  }

  const [storedRows] = await pool.execute(
    "SELECT * FROM import_batch_rows WHERE batch_id = ? ORDER BY row_num ASC",
    [batchId]
  );

  // Phase C-3: the batch is filed only in the company + branch it was
  // previewed for. Another company's batch answers like a missing one; the
  // branch is re-resolved for THIS user (authority / ACTIVE re-checked).
  // Phase C2.2d: the verified owner (every row agrees) - checked above.
  const storedScope = owner;
  const scopeRequested = requestedBranchId !== undefined && requestedBranchId !== null && requestedBranchId !== ""
    ? requestedBranchId
    : storedScope?.branchId ?? undefined;
  const branchId = await BBBranch.resolveBeginningBalanceBranch(pool, user, { companyId, requestedBranchId: scopeRequested });
  if (storedScope && (storedScope.branchId ?? null) !== (branchId ?? null)) {
    throw Object.assign(new Error("This import was previewed for a different branch. Re-run Preview for the branch you want to import into."), { statusCode: 409, code: "IMPORT_BRANCH_MISMATCH" });
  }
  const branch = await loadBranch(branchId);

  // Re-validate against FRESH context - do not trust preview's stored
  // status, since master data (accounts/parties/currencies) may have
  // changed since.
  const context = await cfg.buildContext(companyId, branchId);

  const revalidated = storedRows.map((stored) => {
    const raw = stored.raw_data; // mysql2 already parses JSON columns
    const result = cfg.validate(raw, context);
    return { rowNum: stored.row_num, errors: [...result.errors, ...branchCodeErrors(raw, branch), ...exampleRowErrors(module, raw)], warnings: result.warnings, resolved: result.resolved };
  });

  const insertable = revalidated.filter((r) => r.errors.length === 0);
  const rejected = revalidated.filter((r) => r.errors.length > 0);

  // Re-check BOTH duplicate sources at commit time, same as preview - an
  // in-file duplicate pair would otherwise both pass "exists in DB?" (since
  // neither is in the DB yet) and both get inserted.
  const inFileDuplicateIdx = ValidationService.findInFileDuplicates(
    insertable.map((r) => r.resolved),
    cfg.duplicateKeyFn
  );

  // Splits the valid rows into insert / skip using the given "already in the
  // database" flags, and applies the strict-mode and GL balance rules. Run
  // once here (fast failure, no lock held) and again under the company lock
  // with freshly read flags, so a concurrent commit that inserted the same
  // documents first is seen (FS-01).
  const classify = (existingDuplicateFlags) => {
    const toInsert = [];
    const skippedDuplicates = [];
    const rejectedNow = [...rejected];

    insertable.forEach((r, idx) => {
      if (existingDuplicateFlags[idx] || inFileDuplicateIdx.has(idx)) {
        if (batch.duplicate_mode === "SKIP_EXISTING") {
          skippedDuplicates.push(r);
        } else {
          rejectedNow.push({ ...r, errors: [{ column: cfg.duplicateLabel, value: "", message: "Duplicate row (Reject mode)." }] });
        }
      } else {
        toInsert.push(r);
      }
    });

    if (rejectedNow.length > 0 && batch.duplicate_mode !== "SKIP_EXISTING") {
      // Strict mode: any invalid/rejected row blocks the whole commit rather
      // than silently skipping it - matches "do not silently skip invalid
      // rows unless the user explicitly chooses a valid-rows-only mode."
      throw Object.assign(
        new Error(`${rejectedNow.length} row(s) failed re-validation at commit time and blocked the import. Re-run Preview to see current errors.`),
        { statusCode: 422, rejectedCount: rejectedNow.length }
      );
    }

    if (cfg.hasBalanceCheck) {
      const balance = ValidationService.validateGLBatchBalance(toInsert.map((r) => r.resolved));
      if (!balance.balanced) {
        throw Object.assign(
          new Error(`Total Debit (${balance.totalDebit.toFixed(2)}) and Total Credit (${balance.totalCredit.toFixed(2)}) are not balanced - difference of ${balance.difference.toFixed(2)}.`),
          { statusCode: 422 }
        );
      }
    }
    return { toInsert, skippedDuplicates };
  };

  try {
    classify(await cfg.findExistingDuplicates(insertable.map((r) => r.resolved), { companyId, branchId }));
  } catch (err) {
    // A confirmation that raced a successful one sees that commit's rows as
    // duplicates - answer it as the conflict it is, not as invalid data.
    const [[now]] = await pool.query("SELECT status FROM import_batches WHERE id = ?", [batchId]);
    if (now && now.status === "COMMITTED") throw alreadyCommittedError();
    throw err;
  }

  const conn = await pool.getConnection();
  let imported = 0;
  let toInsert = [];
  let skippedDuplicates = [];
  const lockKind = module === "gl" ? "gl" : "arap";

  try {
    await conn.beginTransaction();

    // FS-01 step 1: claim THIS batch with a row lock, without waiting. A
    // second confirmation of the same batch while the first is running gets
    // 409 at once (and frees its connection instead of queueing behind the
    // company lock); one arriving after the first committed sees COMMITTED.
    // The row lock lasts until this transaction commits or rolls back, so a
    // failed commit can never leave it behind.
    let lockedBatch;
    try {
      [[lockedBatch]] = await conn.query("SELECT status FROM import_batches WHERE id = ? FOR UPDATE NOWAIT", [batchId]);
    } catch (err) {
      if (err && err.code === "ER_LOCK_NOWAIT") throw commitInProgressError();
      throw err;
    }
    if (!lockedBatch) {
      throw Object.assign(new Error("Import batch not found"), { statusCode: 404 });
    }
    if (lockedBatch.status === "COMMITTED") {
      throw alreadyCommittedError();
    }

    // FS-01 step 2: the company's beginning-balance lock (every commit and
    // manual save for this company and module family waits here; a previous
    // holder has committed before releasing it), then duplicates re-read
    // against what is in the ledger NOW.
    await BBBranch.acquireHeaderLock(conn, lockKind, companyId);
    ({ toInsert, skippedDuplicates } = classify(
      await cfg.findExistingDuplicates(insertable.map((r) => r.resolved), { companyId, branchId, db: conn, locking: true })
    ));

    // Checkpoint 5 section 26: validate EVERY distinct row date against
    // period lock before inserting anything - one closed-period row blocks
    // the whole batch atomically, same as an ordinary validation error
    // above never silently drops just that row.
    const distinctDates = [...new Set(toInsert.map((r) => r.resolved.balanceDate))];
    for (const dateKey of distinctDates) {
      await AccountingPeriodService.assertPeriodOpen({
        companyId, transactionDate: dateKey, operation: "IMPORT", user,
      }, conn);
    }

    if (module === "gl") {
      const headerCache = new Map();

      for (const row of toInsert) {
        const dateKey = row.resolved.balanceDate;
        if (!headerCache.has(dateKey)) {
          const headerId = await GLBeginningBalanceService.findOrCreateHeader(conn, {
            balanceDate: dateKey,
            title: `Imported ${new Date().toISOString().slice(0, 10)}`,
            companyId,
            branchId,
          });
          headerCache.set(dateKey, headerId);
        }

        await GLBeginningBalanceService.insertLine(
          conn,
          headerCache.get(dateKey),
          {
            accountId: row.resolved.accountId,
            accountCode: row.resolved.accountCode,
            accountTitle: row.resolved.accountTitle,
            projectCode: row.resolved.project,
            deptCode: row.resolved.department,
            debit: row.resolved.debit,
            credit: row.resolved.credit,
            referenceNo: row.resolved.referenceNo,
            remarks: row.resolved.remarks,
            currencyId: row.resolved.currencyId,
            isManualRate: !row.resolved.isBase,
            exchangeRate: row.resolved.openingRate,
            rateDate: row.resolved.rateDate,
          },
          { user, companyId, balanceDate: dateKey }
        );

        imported++;
      }
    } else {
      const balanceType = module.toUpperCase();
      const isAR = module === "ar";
      const txnType = isAR ? "AR_BEGINNING" : "AP_BEGINNING";
      const headerCache = new Map();

      for (const row of toInsert) {
        const dateKey = row.resolved.balanceDate;
        if (!headerCache.has(dateKey)) {
          const headerId = await findOrCreateARAPHeader(conn, { balanceType, balanceDate: dateKey, companyId, branchId });
          headerCache.set(dateKey, headerId);
        }

        await insertARAPLine(conn, headerCache.get(dateKey), row.resolved, isAR, { user, companyId, txnType });
        imported++;
      }
    }

    // Conditional transition: only an uncommitted batch becomes COMMITTED.
    // Anything else rolls the whole transaction back (no lines, no audit).
    const [statusResult] = await conn.execute(
      `UPDATE import_batches SET status = 'COMMITTED', committed_at = NOW() WHERE id = ? AND status <> 'COMMITTED'`,
      [batchId]
    );
    if (statusResult.affectedRows !== 1) {
      throw alreadyCommittedError();
    }

    await logAudit(conn, {
      module: "BEGINNING_BALANCE_IMPORT",
      entityType: "IMPORT_BATCH",
      entityId: batchId,
      companyId,
      action: "COMMIT",
      description: `${module.toUpperCase()} beginning balance import committed: ${imported} row(s) imported, ${skippedDuplicates.length} skipped as duplicates, from file "${batch.file_name || "unknown"}"`,
      afterData: { imported, skippedDuplicates: skippedDuplicates.length, templateVersion: TEMPLATE_VERSION, branchId },
      user,
    });

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    // A unique key (e.g. one GL line per account per header) is the last line
    // of defence; answer it as a clear conflict, never the raw SQL message.
    if (err && err.code === "ER_DUP_ENTRY") {
      throw Object.assign(
        new Error("These beginning balances already exist, so nothing was imported. Re-run Preview to see the current duplicates."),
        { statusCode: 409, code: "BEGINNING_BALANCE_DUPLICATE" }
      );
    }
    throw err;
  } finally {
    await BBBranch.releaseHeaderLock(conn, lockKind, companyId);
    conn.release();
  }

  return {
    success: true,
    batchId,
    branchId,
    imported,
    skippedDuplicates: skippedDuplicates.length,
  };
}

// Phase C2.2d: who owns an import batch. import_batches has no company column
// (no migration in this phase); since Phase C-3 every stored row carries the
// company + branch it was previewed for in raw_data.__scope. A batch's owner is
// known only when it has rows and EVERY row names the same company + branch -
// otherwise (no rows, a legacy row without a scope, rows that disagree) it is
// null and the batch is treated as inaccessible (fail closed).
async function batchOwnership(db, batchId) {
  const [rows] = await db.query("SELECT JSON_EXTRACT(raw_data, '$.__scope') AS scope FROM import_batch_rows WHERE batch_id = ?", [batchId]);
  if (!rows.length) return null;
  let owner = null;
  for (const { scope } of rows) {
    let s = scope;
    if (typeof s === "string") {
      try { s = JSON.parse(s); } catch { return null; }
    }
    if (!s || s.companyId === undefined || s.companyId === null) return null;
    const key = { companyId: Number(s.companyId), branchId: s.branchId === undefined || s.branchId === null ? null : Number(s.branchId) };
    if (!Number.isFinite(key.companyId)) return null;
    if (!owner) owner = key;
    else if (owner.companyId !== key.companyId || owner.branchId !== key.branchId) return null;
  }
  return owner;
}

const batchNotFound = () => Object.assign(new Error("Import batch not found"), { statusCode: 404 });

// Phase C2.2d: the batch exists for this module, belongs to `companyId`, and its
// branch is one the user may see (the same rule as the beginning-balance lists).
// Anything else answers like a missing batch, so another company's (or branch's)
// batch ids, file names and errors are never disclosed.
async function assertBatchAccessible({ module, batchId, user, companyId }) {
  const [batchRows] = await pool.execute(
    "SELECT id FROM import_batches WHERE id = ? AND module = ?",
    [batchId, module.toUpperCase() + "_BEGINNING_BALANCE"]
  );
  if (batchRows.length === 0) throw batchNotFound();
  const owner = await batchOwnership(pool, batchId);
  if (!owner || owner.companyId !== Number(companyId)) throw batchNotFound();
  if (!(await BBBranch.canSeeHeader(user, companyId, owner.branchId))) throw batchNotFound();
  return owner;
}

// Phase C2.2d: only the batches of the resolved company (a multi-company user
// must name it; access is re-checked) in branches the user may see. Batches
// whose ownership cannot be determined are never listed. (It used to return
// the last 100 batches of every company.)
async function getImportHistory(module, { user, companyId: requestedCompanyId } = {}) {
  if (!user) throw Object.assign(new Error("Authentication required"), { statusCode: 401 });
  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);
  const [rows] = await pool.query(
    `SELECT b.id, b.module, b.template_version, b.file_name, b.status, b.total_rows, b.valid_rows,
            b.invalid_rows, b.warning_rows, b.total_debit, b.total_credit, b.duplicate_mode,
            b.created_by_username, b.created_at, b.committed_at
     FROM import_batches b
     WHERE b.module = ?
       AND EXISTS (
         SELECT 1 FROM import_batch_rows r
         WHERE r.batch_id = b.id
           AND CAST(JSON_UNQUOTE(JSON_EXTRACT(r.raw_data, '$.__scope.companyId')) AS UNSIGNED) = ?
       )
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT 300`,
    [module.toUpperCase() + "_BEGINNING_BALANCE", Number(companyId)]
  );
  const visibleByBranch = new Map();
  const out = [];
  for (const row of rows) {
    if (out.length >= 100) break;
    const owner = await batchOwnership(pool, row.id);
    if (!owner || owner.companyId !== Number(companyId)) continue;
    const key = owner.branchId === null ? "none" : String(owner.branchId);
    if (!visibleByBranch.has(key)) visibleByBranch.set(key, await BBBranch.canSeeHeader(user, companyId, owner.branchId));
    if (visibleByBranch.get(key)) out.push(row);
  }
  return out;
}

// Every stored row that carries at least one error or warning, flattened to
// one line per message - this is both what the "View Validation Errors"
// panel renders and what the downloadable error file contains.
// Phase C2.2d: only for a batch of the resolved company in a branch the user
// may see (it used to answer for any batch id).
async function getBatchErrorRows(module, batchId, { user, companyId: requestedCompanyId } = {}) {
  if (!user) throw Object.assign(new Error("Authentication required"), { statusCode: 401 });
  const companyId = await CurrencyService.resolveCompanyIdForWrite(user, requestedCompanyId);
  await assertBatchAccessible({ module, batchId, user, companyId });

  const [rows] = await pool.execute(
    "SELECT row_num, status, errors FROM import_batch_rows WHERE batch_id = ? AND status IN ('INVALID', 'DUPLICATE', 'WARNING') ORDER BY row_num ASC",
    [batchId]
  );

  const flattened = [];
  for (const row of rows) {
    const messages = row.errors || [];
    for (const m of messages) {
      flattened.push({
        rowNumber: row.row_num,
        status: row.status,
        column: m.column,
        value: m.value,
        message: m.message,
      });
    }
  }
  return flattened;
}

function buildErrorCsv(errorRows) {
  const columns = ["rowNumber", "status", "column", "value", "message"];
  const header = ["Row Number", "Status", "Column", "Value", "Message"];
  const lines = [header, ...errorRows.map((r) => columns.map((c) => r[c]))];
  return lines.map((row) => row.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
}

module.exports = {
  TEMPLATE_VERSION,
  IMPORT_SHEET_NAME,
  isLegacyExampleRow,
  GL_FIELD_ALIASES,
  PARTY_FIELD_ALIASES,
  previewImport,
  commitImport,
  getImportHistory,
  getBatchErrorRows,
  buildErrorCsv,
};
