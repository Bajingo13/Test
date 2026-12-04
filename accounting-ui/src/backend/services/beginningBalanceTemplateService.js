const pool = require("../db");
const { coaByCodeSql } = require("./coaLookupService"); // one COA row per code (Phase B branch-reused codes)
const { buildMultiSheetXlsxTemplate } = require("./TemplateExportService");
const { TEMPLATE_VERSION, IMPORT_SHEET_NAME } = require("./beginningBalanceImportService");

// The example row is never on the import sheet: it is shown on a separate
// "Example" sheet (same columns) that the importer never reads. It keeps the
// fixed markers (GL-BEG-0001 / AR-BEG-0001 / AP-BEG-0001, 10,000.00), so a
// copy pasted into the import sheet is refused by the importer.
function exampleSheet(columns, sampleRow) {
  return { type: "reference", name: "Example", columns: columns.map(({ key, header, width }) => ({ key, header, width })), rows: [sampleRow] };
}
const EXAMPLE_INSTRUCTIONS = {
  heading: "Example Row",
  body: [
    `The '${IMPORT_SHEET_NAME}' sheet starts with headers only - enter your balances from row 2. Only that sheet is imported.`,
    "The 'Example' sheet shows one filled-in row for reference and is never imported.",
    "If a file made from an older template still contains its example row (reference / document number ending in BEG-0001 for 10,000.00), that row is refused with an error, never imported. Delete it - or, if it is a real balance, give it its own reference / document number.",
  ],
};
// Multi-Branch Phase C-3: a template is for one resolved branch.
const BBBranch = require("./beginningBalanceBranchService");
const PartyEligibility = require("./partyEligibility");

// Company-scoped (Checkpoint: Companies Contact/BIR Fields) - previously
// read the single global company_profile row (LIMIT 1, no companyId at
// all), so every tenant's exported Beginning Balance template was labeled
// with the same company name regardless of which company's data it held.
async function getCompanyName(companyId) {
  try {
    const [rows] = await pool.execute("SELECT name FROM companies WHERE id = ?", [companyId]);
    return (rows[0] && rows[0].name && rows[0].name.trim()) || "AstreaBlue Accounting System";
  } catch {
    return "AstreaBlue Accounting System";
  }
}

function generatedMeta(module, companyName, branch = null) {
  const now = new Date();
  return [
    `Company: ${companyName}`,
    ...(branch ? [`Branch: ${branch.code} - ${branch.name}`] : []),
    `Module: ${module.toUpperCase()}_BEGINNING_BALANCE`,
    `Template Version: ${TEMPLATE_VERSION}`,
    `Generated: ${now.toISOString().slice(0, 19).replace("T", " ")}`,
  ];
}

async function getCurrencies(companyId) {
  const [rows] = await pool.execute(
    "SELECT currency_code AS code, currency_name AS name, currency_symbol AS symbol, is_base_currency AS isBase, is_active AS isActive FROM currencies WHERE company_id = ? ORDER BY is_base_currency DESC, currency_code ASC",
    [companyId]
  );
  return rows.map((r) => ({ ...r, isBase: r.isBase ? "Base" : "Foreign", isActive: r.isActive ? "Active" : "Inactive" }));
}

const GL_COLUMNS = [
  { key: "accountCode", header: "Account Code" },
  { key: "accountTitle", header: "Account Title" },
  { key: "balanceDate", header: "Beginning Balance Date" },
  { key: "currencyCode", header: "Currency Code" },
  { key: "debit", header: "Foreign Debit" },
  { key: "credit", header: "Foreign Credit" },
  { key: "openingRate", header: "Opening Exchange Rate" },
  { key: "rateDate", header: "Rate Date" },
  { key: "referenceNo", header: "Reference Number" },
  { key: "description", header: "Description" },
  { key: "department", header: "Department" },
  { key: "project", header: "Project" },
  { key: "remarks", header: "Remarks" },
];

// Release safety: the CSV template is the import file itself, so it carries
// the header row ONLY - an example line here used to be importable as a real
// opening balance (the example lives on the .xlsx template's Example sheet).
function buildCsvTemplate(columns) {
  const rows = [columns.map((c) => c.header)];
  return rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
}

// Accounts usable in the template's branch (shared + the branch's own; a
// company without branches: shared only). No branch argument: original list.
function scopedCoaSql(scope) {
  if (!scope) return { sql: coaByCodeSql(), params: [] };
  return scope.branch
    ? { sql: "(SELECT * FROM chart_of_accounts WHERE branch_id IS NULL OR branch_id = ?)", params: [scope.branch.id] }
    : { sql: "(SELECT * FROM chart_of_accounts WHERE branch_id IS NULL)", params: [] };
}

async function buildGLTemplate(format, companyId, scope = null) {
  const companyName = await getCompanyName(companyId);

  const [accounts] = await pool.execute(
    `SELECT code, title, account_class AS accountClass FROM ${scopedCoaSql(scope).sql} coa ORDER BY code ASC`, scopedCoaSql(scope).params
  );

  const currencies = await getCurrencies(companyId);
  const baseCurrency = currencies.find((c) => c.isBase === "Base");

  const sampleRow = {
    accountCode: accounts[0]?.code || "101001",
    accountTitle: accounts[0]?.title || "CASH ON HAND",
    balanceDate: new Date().toISOString().slice(0, 10),
    currencyCode: baseCurrency?.code || "PHP",
    debit: "10000.00",
    credit: "",
    openingRate: "1",
    rateDate: "",
    referenceNo: "GL-BEG-0001",
    description: "Opening balance",
    department: "",
    project: "",
    remarks: "",
  };

  if (format === "csv") {
    return buildCsvTemplate(GL_COLUMNS);
  }

  const importColumns = [
          { key: "accountCode", header: "Account Code", width: 16, required: true },
          { key: "accountTitle", header: "Account Title", width: 30, note: "Reference only - validated against Account Code, not used to look up the account." },
          { key: "balanceDate", header: "Beginning Balance Date", width: 20, required: true, note: "Format: YYYY-MM-DD" },
          { key: "currencyCode", header: "Currency Code", width: 14, note: `Leave blank or ${baseCurrency?.code || "PHP"} for the company base currency. See the Currency Reference sheet.` },
          { key: "debit", header: "Foreign Debit", width: 16, note: "In the row's own Currency Code. Leave blank or 0 if this row is a credit. A row cannot have both Debit and Credit." },
          { key: "credit", header: "Foreign Credit", width: 16, note: "In the row's own Currency Code. Leave blank or 0 if this row is a debit." },
          { key: "openingRate", header: "Opening Exchange Rate", width: 18, note: "Required for any non-base Currency Code - the historical rate in effect when this balance was opened. Must be 1 for the base currency. No automatic lookup is performed." },
          { key: "rateDate", header: "Rate Date", width: 16, note: "Optional - defaults to the Beginning Balance Date." },
          { key: "referenceNo", header: "Reference Number", width: 20 },
          { key: "description", header: "Description", width: 30 },
          { key: "department", header: "Department", width: 16 },
          { key: "project", header: "Project", width: 16 },
          { key: "remarks", header: "Remarks", width: 30 },
  ];

  const buffer = await buildMultiSheetXlsxTemplate({
    sheets: [
      {
        type: "import",
        name: IMPORT_SHEET_NAME,
        columns: importColumns,
      },
      {
        type: "instructions",
        name: "Instructions",
        title: "GL Beginning Balance Import - Instructions",
        meta: generatedMeta("gl", companyName, scope?.branch),
        sections: [
          EXAMPLE_INSTRUCTIONS,
          {
            heading: "Required Columns",
            body: [
              "Account Code - must exist in the Chart of Accounts (see the Account Reference sheet).",
              "Beginning Balance Date - format YYYY-MM-DD.",
            ],
          },
          {
            heading: "Debit / Credit Rules",
            body: [
              "Exactly one of Debit or Credit must have an amount greater than zero per row.",
              "A row cannot have both Debit and Credit filled in.",
              "A row cannot have both Debit and Credit blank/zero.",
              "Total Debit must equal Total Credit across the whole file before it can be imported - the preview screen shows the running difference.",
            ],
          },
          {
            heading: "Date and Numeric Format",
            body: [
              "Dates: YYYY-MM-DD (e.g. 2026-01-01). Excel date-formatted cells are also accepted.",
              "Amounts: plain numbers, e.g. 10000.00 or 10000. Currency symbols and thousands separators are stripped automatically.",
            ],
          },
          {
            heading: "Foreign Currency Beginning Balances",
            body: [
              "Each row may be in its own currency (see the Currency Reference sheet) - a single import can mix USD, EUR, and PHP rows.",
              "The whole file's Total Debit/Total Credit balance check is done in BASE currency after conversion - rows in different currencies are never summed against each other in their own foreign amounts.",
              "Opening Exchange Rate must be the HISTORICAL rate that applied when this balance was opened, never today's market rate. This importer does not look one up automatically - supply it directly.",
              "Once imported, the opening rate is locked and cannot be changed except through a proper correction workflow.",
            ],
          },
          {
            heading: "How Codes Are Resolved",
            body: [
              "Account Code is matched against the Chart of Accounts and resolved to the account internally - the account's internal ID is never something you need to know or enter.",
              "Account Title is reference only. If it doesn't match what's on file for that Account Code, you'll get a warning (not a blocking error) - the Account Code always wins.",
            ],
          },
          {
            heading: "Duplicate Handling",
            body: [
              "A row is flagged as a duplicate if another row in the same file has the same Account Code + Beginning Balance Date, or if a beginning balance already exists in the system for that Account Code + Date.",
              "By default, duplicates block the import (Reject mode). You can choose \"Skip Existing\" when importing to exclude duplicate rows and import everything else.",
            ],
          },
          {
            heading: "Import Process",
            body: [
              "1. Upload the file - it is parsed and every row validated, but nothing is saved yet.",
              "2. Review the preview: total/valid/invalid/warning rows, and the debit/credit totals.",
              "3. Download the error file if there are invalid rows, fix them, and re-upload if needed.",
              "4. Confirm the import - only then are records actually saved, inside a single transaction (all-or-nothing).",
            ],
          },
          {
            heading: "Common Validation Errors",
            body: [
              "\"Account Code ... does not exist in the Chart of Accounts\" - check spelling/spacing against the Account Reference sheet.",
              "\"Debit and Credit cannot both contain an amount\" - clear one of the two columns.",
              "\"Beginning Balance Date is not a valid date\" - use YYYY-MM-DD.",
              "\"Total Debit and Total Credit are not balanced\" - the whole file's debits and credits must sum to the same amount.",
            ],
          },
          {
            heading: "Limits",
            body: ["Maximum upload size: 10 MB.", "Accepted file types: .xlsx, .csv."],
          },
        ],
      },
      exampleSheet(importColumns, sampleRow),
      {
        type: "reference",
        name: "Account Reference",
        columns: [
          { key: "code", header: "Account Code", width: 16 },
          { key: "title", header: "Account Title", width: 34 },
          { key: "accountClass", header: "Class", width: 14 },
        ],
        rows: accounts,
      },
      {
        type: "reference",
        name: "Currency Reference",
        columns: [
          { key: "code", header: "Code", width: 12 },
          { key: "name", header: "Name", width: 26 },
          { key: "symbol", header: "Symbol", width: 10 },
          { key: "isBase", header: "Base/Foreign", width: 14 },
          { key: "isActive", header: "Status", width: 12 },
        ],
        rows: currencies,
      },
    ],
  });

  return buffer;
}

const PARTY_COLUMNS = [
  { key: "partyCode", header: "Code" },
  { key: "partyName", header: "Name" },
  { key: "accountCode", header: "Account Code" },
  { key: "documentNumber", header: "Document Number" },
  { key: "balanceDate", header: "Beginning Balance Date" },
  { key: "documentDate", header: "Document Date" },
  { key: "dueDate", header: "Due Date" },
  { key: "currencyCode", header: "Currency Code" },
  { key: "originalAmount", header: "Original Foreign Amount" },
  { key: "paidAmount", header: "Foreign Paid Amount" },
  { key: "balanceAmount", header: "Foreign Balance Amount" },
  { key: "openingRate", header: "Opening Exchange Rate" },
  { key: "rateDate", header: "Rate Date" },
  { key: "referenceNo", header: "Reference Number" },
];

// AR and AP templates are structurally identical - only the party type
// (Customer/Supplier), the COA validation flag (AR CODE/AP CODE), and
// labels differ, so one function builds both.
async function buildPartyTemplate(module, format, companyId, scope = null) {
  const isAR = module === "ar";
  const partyLabel = isAR ? "Customer" : "Supplier";
  // ALAS hotfix: every party eligible for the ledger (services/partyEligibility.js)
  const ledger = isAR ? "AR" : "AP";
  const coaFlag = isAR ? "AR CODE" : "AP CODE";
  const docPrefix = isAR ? "AR" : "AP";

  const companyName = await getCompanyName(companyId);

  const partyBranchSql = !scope ? "" : scope.branch ? " AND (branch_id IS NULL OR branch_id = ?)" : " AND branch_id IS NULL";
  const [parties] = await pool.execute(
    `SELECT code, name FROM general_libraries WHERE ${PartyEligibility.partyTypeSql(ledger)} AND company_id = ?${partyBranchSql} ORDER BY code ASC`,
    [companyId, ...(scope?.branch ? [scope.branch.id] : [])]
  );

  const coa = scopedCoaSql(scope);
  const [accounts] = await pool.execute(
    `SELECT ca.code, ca.title
     FROM ${coa.sql} ca
     JOIN coa_validations cv ON cv.coa_id = ca.id
     WHERE cv.validation_name = ?
     ORDER BY ca.code ASC`,
    [...coa.params, coaFlag]
  );

  const currencies = await getCurrencies(companyId);
  const baseCurrency = currencies.find((c) => c.isBase === "Base");

  const today = new Date().toISOString().slice(0, 10);
  const sampleRow = {
    partyCode: parties[0]?.code || `${docPrefix}0001`,
    partyName: parties[0]?.name || `Sample ${partyLabel}`,
    accountCode: accounts[0]?.code || "",
    documentNumber: `${docPrefix}-BEG-0001`,
    balanceDate: today,
    documentDate: today,
    dueDate: today,
    currencyCode: baseCurrency?.code || "PHP",
    originalAmount: "10000.00",
    paidAmount: "0.00",
    balanceAmount: "10000.00",
    openingRate: "1",
    rateDate: "",
  };

  const columnHeaderFor = (key) => {
    if (key === "partyCode") return `${partyLabel} Code`;
    if (key === "partyName") return `${partyLabel} Name`;
    return PARTY_COLUMNS.find((c) => c.key === key).header;
  };

  if (format === "csv") {
    const columns = PARTY_COLUMNS.map((c) => ({ key: c.key, header: columnHeaderFor(c.key) }));
    return buildCsvTemplate(columns);
  }

  const importColumns = [
          { key: "partyCode", header: columnHeaderFor("partyCode"), width: 16, required: true },
          { key: "partyName", header: columnHeaderFor("partyName"), width: 26, note: `Reference only - validated against ${partyLabel} Code, not used to look up the ${partyLabel.toLowerCase()}.` },
          { key: "accountCode", header: "Account Code", width: 16, required: true, note: `Must be flagged as a valid ${docPrefix === "AR" ? "Accounts Receivable" : "Accounts Payable"} account (see the Account Reference sheet).` },
          { key: "documentNumber", header: "Document Number", width: 20, note: "Optional, but must be unique if provided." },
          { key: "balanceDate", header: "Beginning Balance Date", width: 20, required: true, note: "Format: YYYY-MM-DD. Groups rows into the same beginning balance batch/header." },
          { key: "documentDate", header: "Document Date", width: 18, note: "Format: YYYY-MM-DD" },
          { key: "dueDate", header: "Due Date", width: 16, required: true, note: "Format: YYYY-MM-DD. Cannot be earlier than Document Date." },
          { key: "currencyCode", header: "Currency Code", width: 14, note: `Leave blank or ${baseCurrency?.code || "PHP"} for the company base currency. See the Currency Reference sheet.` },
          { key: "originalAmount", header: "Original Foreign Amount", width: 20, required: true, note: "In the row's own Currency Code." },
          { key: "paidAmount", header: "Foreign Paid Amount", width: 18, note: "Leave blank or 0 if unpaid. Cannot exceed Original Foreign Amount." },
          { key: "balanceAmount", header: "Foreign Balance Amount", width: 20, note: "Must equal Original Foreign Amount minus Foreign Paid Amount. Leave blank to have it calculated automatically." },
          { key: "openingRate", header: "Opening Exchange Rate", width: 18, note: "Required for any non-base Currency Code - the historical rate in effect when this balance was opened. Must be 1 for the base currency. No automatic lookup is performed." },
          { key: "rateDate", header: "Rate Date", width: 16, note: "Optional - defaults to the Beginning Balance Date." },
          { key: "referenceNo", header: "Reference Number", width: 20 },
  ];

  const buffer = await buildMultiSheetXlsxTemplate({
    sheets: [
      {
        type: "import",
        name: IMPORT_SHEET_NAME,
        columns: importColumns,
      },
      {
        type: "instructions",
        name: "Instructions",
        title: `${docPrefix} Beginning Balance Import - Instructions`,
        meta: generatedMeta(module, companyName, scope?.branch),
        sections: [
          EXAMPLE_INSTRUCTIONS,
          {
            heading: "Required Columns",
            body: [
              `${partyLabel} Code - must exist in General Libraries (see the ${partyLabel} Reference sheet). Never auto-created.`,
              `Account Code - must exist and be flagged as a valid ${docPrefix} account (see the Account Reference sheet).`,
              "Beginning Balance Date - format YYYY-MM-DD. All rows sharing the same date are grouped into one beginning balance batch, matching how a manual entry's header date works.",
              "Due Date - format YYYY-MM-DD, cannot be earlier than Document Date.",
              "Original Amount - required, cannot be negative.",
            ],
          },
          {
            heading: "Amounts",
            body: [
              "Paid Amount - optional, defaults to 0. Cannot exceed Original Amount.",
              "Balance Amount - optional; if provided it must equal Original Amount minus Paid Amount. If left blank, it is calculated automatically.",
            ],
          },
          {
            heading: "How Codes Are Resolved",
            body: [
              `${partyLabel} Code is matched against General Libraries and resolved internally - the internal ID is never something you need to know or enter.`,
              `${partyLabel} Name is reference only. If it doesn't match what's on file for that ${partyLabel} Code, you'll get a warning (not a blocking error) - the ${partyLabel} Code always wins.`,
              "Account Code is matched only against accounts flagged for this module in the Chart of Accounts validation settings.",
            ],
          },
          {
            heading: "Duplicate Handling",
            body: [
              "A row is flagged as a duplicate if another row in the same file has the same Document Number, or if that Document Number already exists in the system for this module.",
              "Rows without a Document Number are never flagged as duplicates.",
              "By default, duplicates block the import (Reject mode). You can choose \"Skip Existing\" when importing to exclude duplicate rows and import everything else.",
            ],
          },
          {
            heading: "Import Process",
            body: [
              "1. Upload the file - it is parsed and every row validated, but nothing is saved yet.",
              "2. Review the preview: total/valid/invalid/warning rows.",
              "3. Download the error file if there are invalid rows, fix them, and re-upload if needed.",
              "4. Confirm the import - only then are records actually saved, inside a single transaction (all-or-nothing).",
            ],
          },
          {
            heading: "Limits",
            body: ["Maximum upload size: 10 MB.", "Accepted file types: .xlsx, .csv."],
          },
        ],
      },
      exampleSheet(importColumns, sampleRow),
      {
        type: "reference",
        name: "Account Reference",
        columns: [
          { key: "code", header: "Account Code", width: 16 },
          { key: "title", header: "Account Title", width: 34 },
        ],
        rows: accounts,
      },
      {
        type: "reference",
        name: `${partyLabel} Reference`,
        columns: [
          { key: "code", header: `${partyLabel} Code`, width: 16 },
          { key: "name", header: `${partyLabel} Name`, width: 34 },
        ],
        rows: parties,
      },
      {
        type: "reference",
        name: "Currency Reference",
        columns: [
          { key: "code", header: "Code", width: 12 },
          { key: "name", header: "Name", width: 26 },
          { key: "symbol", header: "Symbol", width: 10 },
          { key: "isBase", header: "Base/Foreign", width: 14 },
          { key: "isActive", header: "Status", width: 12 },
        ],
        rows: currencies,
      },
    ],
  });

  return buffer;
}

// { user, requestedBranchId }: resolved exactly like a save (authority,
// company, ACTIVE; one authorized branch -> automatic; several -> required).
async function buildTemplate(module, format, companyId, { user = null, requestedBranchId } = {}) {
  let scope = null;
  if (user) {
    const branchId = await BBBranch.resolveBeginningBalanceBranch(pool, user, { companyId, requestedBranchId });
    const [[branch]] = branchId ? await pool.execute("SELECT id, code, name FROM branches WHERE id = ?", [branchId]) : [[null]];
    scope = { branch: branch || null };
  }
  if (module === "gl") return buildGLTemplate(format, companyId, scope);
  if (module === "ar" || module === "ap") return buildPartyTemplate(module, format, companyId, scope);
  throw Object.assign(new Error(`Template for module "${module}" is not available yet`), { statusCode: 400 });
}

module.exports = { buildTemplate };
