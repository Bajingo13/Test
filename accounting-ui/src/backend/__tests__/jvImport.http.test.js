// Phase 5A - Transaction Upload / Import: Journal Vouchers.
//   template (xlsx / csv), preview (row-level errors, grouping, balancing,
//   accounts / parties / branch / company / period / duplicates / forbidden
//   posting columns / limits), commit (Draft only, maker = importer, atomic,
//   exactly once under repeated and concurrent confirmation, rollback on a
//   mid-commit failure), permissions (TRANSACTIONS.IMPORT + JV CREATE, granted
//   to no role), Maker-Checker on the imported Drafts, audit events.
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-JVI-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const ExcelJS = require("exceljs");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const TransactionCurrencyService = require("../services/transactionCurrencyService");
const JvImport = require("../services/jvImportService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-JVI-";
const D = "2026-10-15";
const ids = { companies: [], users: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, party = {};
let seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const vno = (tag) => `${P}${tag}-${++seq}`;

async function permId(moduleKey, action) {
  return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [moduleKey, action])).id;
}
async function mkUser(tag, roleCode, companies, branches = [], { importGrant = false, jvCreate = null } = {}) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  if (importGrant) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-JVI explicit grant')", [u.insertId, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  if (jvCreate !== null) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, ?, 'UAT-JVI')", [u.insertId, await permId("TRANSACTIONS.JV", "CREATE"), jvCreate ? 1 : 0]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, branchId = null) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
}

// ---- file builders ----
const HEAD = ["Voucher No", "Transaction Date", "Reference No", "Prepared For", "Description", "Remarks", "Account Code", "Account Title", "Particulars", "Gen Ref", "Debit", "Credit", "Branch Code", "Currency"];
// row: { v, d, ref, desc, a, p, g, dr, cr, b, cur, extra }
const toCells = (r) => [r.v ?? "", r.d ?? "", r.ref ?? "", r.pf ?? "", r.desc ?? "", r.rem ?? "", r.a ?? "", "", r.p ?? "", r.g ?? "", r.dr ?? "", r.cr ?? "", r.b ?? "", r.cur ?? ""];
const csvCell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
function csv(rows, { head = HEAD, extraHead = [], extra = () => [] } = {}) {
  return Buffer.from([[...head, ...extraHead], ...rows.map((r) => [...toCells(r), ...extra(r)])].map((r) => r.map(csvCell).join(",")).join("\r\n"), "utf8");
}
async function xlsx(rows, { excelDates = true } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Example").addRow(["Voucher No"]); // a sheet before the import sheet - never imported
  const ws = wb.addWorksheet("Import Template");
  ws.addRow(HEAD.map((h, i) => (i === 0 || i === 1 || i === 6 || i === 10 || i === 11 ? `${h} *` : h)));
  for (const r of rows) {
    const cells = toCells(r);
    if (excelDates && r.d) cells[1] = new Date(`${r.d}T00:00:00Z`);
    if (typeof r.dr === "number") cells[10] = r.dr;
    if (typeof r.cr === "number") cells[11] = r.cr;
    ws.addRow(cells);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const jv2 = (v, amount, extra = {}) => [
  { v, d: D, ref: "R-1", desc: "UAT import", a: acc.EXP.code, p: "dr", dr: amount, ...extra },
  { v, a: acc.CASH.code, p: "cr", cr: amount },
];

function previewReq(who, buf, name, fields = {}) {
  let r = request(app).post("/api/transaction-import/jv/preview").set(as(who)).attach("file", buf, name);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r;
}
const commitReq = (who, batchId, body = {}) => request(app).post("/api/transaction-import/jv/commit").set(as(who)).send({ batchId, ...body });
async function previewOk(who, buf, name, fields = { branchId: br.A1 }) {
  const r = await previewReq(who, buf, name, fields);
  if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const allErrors = (body) => body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors)]);
const errText = (body) => allErrors(body).map((e) => e.message).join(" | ");
const jvCount = async (companyId = co.A) => Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ?", [companyId])).n);
const batchJvs = async (batchId) => q("SELECT h.* FROM transaction_import_documents d JOIN jv_headers h ON h.id = d.document_id WHERE d.batch_id = ? ORDER BY h.id", [batchId]);

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  for (const [code, c] of [["A1", "A"], ["A2", "A"], ["B1", "B"]]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${P}${code}`, `${P}${code}`]))[0].insertId;
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importer2", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importerA2", "ACCOUNTANT", [co.A], [br.A2], { importGrant: true });
  await mkUser("noImport", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("noJvCreate", "ACCOUNTANT", [co.A], [br.A1], { importGrant: true, jvCreate: false });
  await mkUser("adminImp", "ADMIN", [co.A], [], { importGrant: true });
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B], [], { importGrant: true });
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("CASH", "ASSET");
  await mkAccount("A2ONLY", "EXPENSE", br.A2);
  const [g] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co.A, `${P}SUP`, `${P}Supplier`]);
  party.SUP = { id: g.insertId, code: `${P}SUP` };
  const [gb] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co.B, `${P}SUPB`, `${P}SupplierB`]);
  party.SUPB = { id: gb.insertId, code: `${P}SUPB` };
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_currency_snapshots", "audit_logs", "general_libraries", "accounting_periods"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("permission model", () => {
  test("JVI-1 TRANSACTIONS.IMPORT is granted to no role; the old blanket grants cannot pick it up; templates deny it", async () => {
    const pid = await permId("TRANSACTIONS.IMPORT", "CREATE");
    const roles = await q("SELECT r.code, rp.granted FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE rp.permission_id = ? ORDER BY r.code", [pid]);
    expect(roles.map((r) => [r.code, Number(r.granted)])).toEqual([["ACCOUNTANT", 0], ["ADMIN", 0]]);
    // the blanket statements of user_access_control_migration.sql, replayed for this permission
    await pool.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id, granted) SELECT r.id, p.id, 1 FROM roles r
      JOIN permissions p ON p.module_key NOT IN ('ADMIN.ROLES_PERMISSIONS','ADMIN.ACCESS_RESTRICTIONS','ADMIN.AUDIT_LOGS','ADMIN.SYSTEM_CONFIGURATION') AND p.id = ? WHERE r.code = 'ADMIN'`, [pid]);
    await pool.query(`INSERT IGNORE INTO role_permissions (role_id, permission_id, granted) SELECT r.id, p.id, 1 FROM roles r
      JOIN permissions p ON p.module_key LIKE 'TRANSACTIONS.%' AND p.id = ? WHERE r.code = 'ACCOUNTANT'`, [pid]);
    const after = await q("SELECT SUM(granted) g FROM role_permissions WHERE permission_id = ?", [pid]);
    expect(Number(after[0].g)).toBe(0);
    const tpl = await one("SELECT COUNT(*) n, COALESCE(SUM(granted), 0) g FROM permission_template_items WHERE permission_id = ?", [pid]);
    expect(Number(tpl.n)).toBe(Number((await one("SELECT COUNT(*) n FROM permission_templates")).n));
    expect(Number(tpl.g)).toBe(0);
  });

  test("JVI-2 unauthorized users: no import grant / no JV Create -> 403 on template, preview and commit; nothing staged", async () => {
    const buf = csv(jv2(vno("U"), 100));
    for (const who of ["noImport", "noJvCreate"]) {
      expect((await request(app).get("/api/transaction-import/jv/template").set(as(who))).status).toBe(403);
      expect((await previewReq(who, buf, "a.csv", { branchId: br.A1 })).status).toBe(403);
      expect((await commitReq(who, 1)).status).toBe(403);
    }
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by IN (?, ?)", [usr.noImport.id, usr.noJvCreate.id])).n)).toBe(0);
  });
});

describe("template and file formats", () => {
  test("JVI-3 the Excel template has the import sheet (headers only), instructions and a separate example; CSV has the header row; a filled template imports", async () => {
    const t = await request(app).get("/api/transaction-import/jv/template?format=xlsx").set(as("importer")).buffer(true).parse((res, cb) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => cb(null, Buffer.concat(c))); });
    expect(t.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Import Template", "Instructions", "Example"]);
    const sheet = wb.getWorksheet("Import Template");
    expect(sheet.rowCount).toBe(1);
    expect(sheet.getRow(1).values.slice(1)).toEqual(["Voucher No *", "Transaction Date *", "Reference No", "Prepared For", "Description", "Remarks", "Account Code *", "Account Title", "Particulars", "Gen Ref", "Debit *", "Credit *", "Branch Code", "Currency"]);
    const c = await request(app).get("/api/transaction-import/jv/template?format=csv").set(as("importer"));
    expect(c.status).toBe(200);
    expect(c.text.trim()).toBe("Voucher No,Transaction Date,Reference No,Prepared For,Description,Remarks,Account Code,Account Title,Particulars,Gen Ref,Debit,Credit,Branch Code,Currency");
    // fill the downloaded template (the Example sheet stays and is ignored)
    const v = vno("TPL");
    sheet.addRow([v, new Date(`${D}T00:00:00Z`), "", "", "From template", "", acc.EXP.code, "", "x", "", 10, null]);
    sheet.addRow([v, null, "", "", "", "", acc.CASH.code, "", "x", "", null, 10]);
    const filled = Buffer.from(await wb.xlsx.writeBuffer());
    const p = await previewOk("importer", filled, "filled.xlsx");
    expect([p.canCommit, p.summary.totalDocuments, p.documents[0].voucherNo, p.documents[0].transactionDate]).toEqual([true, 1, v, D]);
  });

  test("JVI-4 file type, size, row-count, empty and missing-column limits", async () => {
    expect((await previewReq("importer", Buffer.from("x"), "a.xls", { branchId: br.A1 })).status).toBe(415);
    expect((await previewReq("importer", Buffer.from("x"), "a.txt", { branchId: br.A1 })).status).toBe(415);
    const big = Buffer.alloc(JvImport.MAX_FILE_BYTES + 10, 0x41);
    const tooBig = await previewReq("importer", big, "big.csv", { branchId: br.A1 });
    expect([tooBig.status, tooBig.body.code]).toEqual([413, "IMPORT_FILE_TOO_LARGE"]);
    const many = csv(Array.from({ length: JvImport.MAX_ROWS + 1 }, (_, i) => ({ v: `${P}M-${i}`, d: D, a: acc.EXP.code, dr: 1 })));
    const tooMany = await previewReq("importer", many, "many.csv", { branchId: br.A1 });
    expect([tooMany.status, tooMany.body.code]).toEqual([413, "IMPORT_TOO_MANY_ROWS"]);
    const empty = await previewReq("importer", Buffer.from(""), "e.csv", { branchId: br.A1 });
    expect(empty.status).toBe(400);
    const headOnly = await previewReq("importer", Buffer.from(HEAD.join(",")), "h.csv", { branchId: br.A1 });
    expect([headOnly.status, headOnly.body.code]).toEqual([400, "IMPORT_FILE_EMPTY"]);
    const missing = await previewReq("importer", Buffer.from("Voucher No,Debit\r\nX,1"), "m.csv", { branchId: br.A1 });
    expect([missing.status, missing.body.code]).toEqual([400, "IMPORT_MISSING_COLUMNS"]);
    expect(missing.body.message).toMatch(/Transaction Date, Account Code, Credit/);
  });

  test("JVI-5 CSV and Excel files give the same result; real row numbers are reported (blank rows are not renumbered)", async () => {
    const rows = [...jv2(vno("FMT"), 50), {}, { v: vno("FMT"), d: D, a: `${P}NOPE`, dr: 5 }, { v: `${P}FMT-${seq}`, a: acc.CASH.code, cr: 5 }];
    const fromCsv = await previewOk("importer", csv(rows), "f.csv");
    const fromXlsx = await previewOk("importer", await xlsx(rows.filter((r) => Object.keys(r).length)), "f.xlsx");
    expect(fromCsv.summary).toEqual({ ...fromXlsx.summary, totalRows: fromXlsx.summary.totalRows });
    const bad = fromCsv.documents.find((d) => d.status === "INVALID");
    expect(bad.lines[0].row).toBe(5); // header 1, two rows, a blank row 4, then row 5
    expect(bad.lines[0].errors[0].message).toMatch(/Account UAT-JVI-NOPE does not exist/);
  });
});

describe("preview validation (nothing is created)", () => {
  test("JVI-6 a valid single JV previews as ready, grouped and totalled - nothing created yet", async () => {
    const before = await jvCount();
    const p = await previewOk("importer", csv(jv2(vno("ONE"), 1234.5, { g: party.SUP.code })), "one.csv");
    expect(p).toMatchObject({ status: "PREVIEWED", canCommit: true, branch: { id: br.A1 } });
    expect(p.summary).toMatchObject({ totalRows: 2, totalDocuments: 1, validDocuments: 1, invalidDocuments: 0, totalDebit: 1234.5, totalCredit: 1234.5 });
    expect(p.documents[0].lines.map((l) => [l.accountCode, l.debit, l.credit, l.genRef])).toEqual([[acc.EXP.code, 1234.5, 0, party.SUP.code], [acc.CASH.code, 0, 1234.5, ""]]);
    expect(await jvCount()).toBe(before);
  });

  test("JVI-7 unbalanced, zero, negative, two-sided and over-precise amounts are refused with row-level messages", async () => {
    const v1 = vno("UNB"), v2 = vno("AMT");
    const p = await previewOk("importer", csv([
      { v: v1, d: D, a: acc.EXP.code, dr: 100 }, { v: v1, a: acc.CASH.code, cr: 90 },
      { v: v2, d: D, a: acc.EXP.code, dr: -5 }, { v: v2, a: acc.EXP.code, dr: 5, cr: 5 }, { v: v2, a: acc.EXP.code }, { v: v2, a: acc.CASH.code, cr: "1.234" }, { v: v2, a: acc.CASH.code, cr: "abc" },
    ]), "amt.csv");
    expect([p.canCommit, p.status, p.summary.invalidDocuments]).toEqual([false, "INVALID", 2]);
    const t = errText(p);
    expect(t).toMatch(new RegExp(`Voucher ${v1} is not balanced: Debit 100.00, Credit 90.00 \\(difference 10.00\\)`));
    expect(t).toMatch(/cannot be negative/);
    expect(t).toMatch(/either a Debit or a Credit, not both/);
    expect(t).toMatch(/Enter a Debit or a Credit amount/);
    expect(t).toMatch(/more than 2 decimal places/);
    expect(t).toMatch(/"abc" is not an amount/);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(await batchJvs(p.batchId)).toHaveLength(0);
  });

  test("JVI-8 missing / unknown / other-branch accounts and unknown or other-company General Library codes", async () => {
    const v = vno("ACC");
    const p = await previewOk("importer", csv([
      { v, d: D, a: "", dr: 10 }, { v, a: `${P}MISSING`, dr: 10 }, { v, a: acc.A2ONLY.code, dr: 10 },
      { v, a: acc.CASH.code, cr: 10, g: `${P}NOPARTY` }, { v, a: acc.CASH.code, cr: 20, g: party.SUPB.code },
    ]), "acc.csv");
    const t = errText(p);
    expect(t).toMatch(/Account Code is required/);
    expect(t).toMatch(/Account UAT-JVI-MISSING does not exist or is not available in branch UAT-JVI-A1/);
    expect(t).toMatch(/Account UAT-JVI-A2ONLY does not exist or is not available in branch UAT-JVI-A1/);
    expect(t).toMatch(/General Library code UAT-JVI-NOPARTY does not exist/);
    expect(t).toMatch(/General Library code UAT-JVI-SUPB does not exist/);
    // the same branch-only account IS usable when importing into its own branch
    const ok = await previewOk("importer", csv([{ v: vno("A2"), d: D, a: acc.A2ONLY.code, dr: 10 }, { v: `${P}A2-${seq}`, a: acc.CASH.code, cr: 10 }]), "a2.csv", { branchId: br.A2 });
    expect(ok.canCommit).toBe(true);
  });

  test("JVI-9 company and branch: another company / its branch are refused; a Branch Code that is not the selected branch is an error", async () => {
    const buf = csv(jv2(vno("CO"), 10));
    expect([403, 404]).toContain((await previewReq("importer", buf, "c.csv", { companyId: co.B, branchId: br.B1 })).status);
    expect((await previewReq("importer", buf, "c.csv", { branchId: br.B1 })).status).toBeGreaterThanOrEqual(400);
    expect((await previewReq("importer", buf, "c.csv")).body.code).toBe("BRANCH_REQUIRED"); // two branches, none chosen
    const p = await previewOk("importer", csv(jv2(vno("BR"), 10, { b: `${P}A2` })), "b.csv");
    expect(errText(p)).toMatch(/Branch UAT-JVI-A2 is not the branch selected for this import \(UAT-JVI-A1\)/);
    const same = await previewOk("importer", csv(jv2(vno("BR"), 10, { b: `${P}a1` })), "b.csv");
    expect(same.canCommit).toBe(true);
  });

  test("JVI-10 voucher numbers: already in the company, repeated after another voucher, the template example; a header field that differs inside a voucher", async () => {
    const existing = vno("DUP");
    await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, 0, 0, 'Draft', ?)", [co.A, existing, D, br.A1]);
    const r1 = vno("REP"), r2 = vno("REP");
    const p = await previewOk("importer", csv([
      ...jv2(existing.toLowerCase(), 10),
      { v: r1, d: D, a: acc.EXP.code, dr: 10 }, { v: r2, d: D, a: acc.EXP.code, dr: 5 }, { v: r2, a: acc.CASH.code, cr: 5 }, { v: r1, a: acc.CASH.code, cr: 10 },
      ...jv2("EXAMPLE-JV-0001", 10),
      { v: vno("HDR"), d: D, desc: "one", a: acc.EXP.code, dr: 10 }, { v: `${P}HDR-${seq}`, d: "2026-10-16", desc: "two", a: acc.CASH.code, cr: 10 },
    ]), "dup.csv");
    const t = errText(p);
    expect(t).toMatch(new RegExp(`Voucher number ${existing.toLowerCase()} already exists for this company`, "i"));
    expect(t).toMatch(new RegExp(`Voucher ${r1} appears again after other vouchers`));
    expect(t).toMatch(/EXAMPLE-JV-0001 is the template's example/);
    expect(t).toMatch(/Transaction Date "2026-10-16" differs from "2026-10-15"/);
    expect(t).toMatch(/Description "two" differs from "one"/);
  });

  test("JVI-11 Status / posting columns: Posted, Posted By, Approved are refused; Status Draft is accepted; dates must be real YYYY-MM-DD; foreign currency refused", async () => {
    const extraHead = ["Status", "Posted By", "Approved By"];
    const v1 = vno("ST"), v2 = vno("ST"), v3 = vno("ST");
    const rows = [
      { v: v1, d: D, a: acc.EXP.code, dr: 10, x: ["Posted", "", ""] }, { v: v1, a: acc.CASH.code, cr: 10, x: ["", "", ""] },
      { v: v2, d: D, a: acc.EXP.code, dr: 10, x: ["Draft", "admin", "yes"] }, { v: v2, a: acc.CASH.code, cr: 10, x: ["", "", ""] },
      { v: v3, d: D, a: acc.EXP.code, dr: 10, x: ["draft", "", ""] }, { v: v3, a: acc.CASH.code, cr: 10, x: ["", "", ""] },
    ];
    const p = await previewOk("importer", csv(rows, { extraHead, extra: (r) => r.x }), "st.csv");
    const byV = Object.fromEntries(p.documents.map((d) => [d.voucherNo, d]));
    expect(byV[v1].status).toBe("INVALID");
    expect(allErrors({ documents: [byV[v1]] })[0].message).toMatch(/Status "Posted" is not allowed - imported Journal Vouchers are always saved as Draft/);
    expect(allErrors({ documents: [byV[v2]] }).map((e) => e.column)).toEqual(["Posted By", "Approved By"]);
    expect(byV[v3].status).toBe("VALID");
    const d = await previewOk("importer", csv([{ v: vno("DT"), d: "10/15/2026", a: acc.EXP.code, dr: 1 }, { v: vno("DT"), d: "2026-02-30", a: acc.EXP.code, dr: 1 }, { v: vno("CUR"), d: D, a: acc.EXP.code, dr: 1, cur: "USD" }]), "dt.csv");
    const dt = errText(d);
    expect(dt).toMatch(/"10\/15\/2026" is not a date in YYYY-MM-DD format/);
    expect(dt).toMatch(/"2026-02-30" is not a valid date/);
    expect(dt).toMatch(/Currency USD - only the base currency \(PHP\) can be imported/);
  });

  test("JVI-12 a closed accounting period is refused at preview", async () => {
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2025, 12, '2025-12-01', '2025-12-31', 'CLOSED')", [co.A]);
    const p = await previewOk("importer", csv(jv2(vno("CL"), 10, { d: "2025-12-15" })), "cl.csv");
    expect([p.canCommit, errText(p)]).toEqual([false, expect.stringMatching(/Accounting period .*2025.* is closed/i)]);
  });
});

describe("commit", () => {
  test("JVI-13 a single JV is created as a DRAFT by the importer (maker), in the batch's branch, base currency, no system source; audit trail", async () => {
    const v = vno("C1");
    const p = await previewOk("importer", csv(jv2(v, 1234.5, { g: party.SUP.code, pf: "Finance", rem: "rm" })), "c1.csv");
    const c = await commitReq("importer", p.batchId);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ status: "COMMITTED", createdCount: 1, created: [{ voucherNo: v, transactionDate: D }] });
    const [h] = await batchJvs(p.batchId);
    expect([h.status, h.created_by, h.updated_by, h.posted_by, h.posted_at, h.branch_id, h.source_module, h.prepared_for, h.remarks]).toEqual(["Draft", usr.importer.id, usr.importer.id, null, null, br.A1, null, "Finance", "rm"]);
    expect([Number(h.total_debit), Number(h.total_credit)]).toEqual([1234.5, 1234.5]);
    const lines = await q("SELECT account_id, debit, credit, gen_ref, gen_name FROM jv_lines WHERE jv_id = ? ORDER BY id", [h.id]);
    expect(lines.map((l) => [l.account_id, Number(l.debit), Number(l.credit), l.gen_ref, l.gen_name])).toEqual([[acc.EXP.id, 1234.5, 0, party.SUP.code, `${P}Supplier`], [acc.CASH.id, 0, 1234.5, "", ""]]);
    const snap = await one("SELECT currency_code, exchange_rate, rate_locked FROM transaction_currency_snapshots WHERE transaction_type = 'JV' AND transaction_id = ?", [h.id]);
    expect([snap.currency_code, Number(snap.exchange_rate), Number(snap.rate_locked)]).toEqual(["PHP", 1, 0]);
    const audits = await q("SELECT module, entity_type, entity_id, action FROM audit_logs WHERE (entity_type = 'IMPORT_BATCH' AND entity_id = ?) OR (entity_type = 'JV' AND entity_id = ?) ORDER BY id", [p.batchId, h.id]);
    expect(audits.map((a) => [a.module, a.entity_type, a.action])).toEqual([
      ["TRANSACTION_IMPORT", "IMPORT_BATCH", "PREVIEW"], ["JV", "JV", "CREATE"], ["TRANSACTION_IMPORT", "IMPORT_BATCH", "COMMIT"],
    ]);
    const b = await one("SELECT status, committed_by, created_count FROM transaction_import_batches WHERE id = ?", [p.batchId]);
    expect([b.status, b.committed_by, b.created_count]).toEqual(["COMMITTED", usr.importer.id, 1]);
    // the JV list shows it like any Draft
    const list = await request(app).get(`/api/jv?companyId=${co.A}`).set(as("checker"));
    expect((Array.isArray(list.body) ? list.body : list.body.rows || []).some((r) => Number(r.id) === h.id)).toBe(true);
  });

  test("JVI-14 several JVs from one Excel file are all created as Drafts", async () => {
    const vs = [vno("MX"), vno("MX"), vno("MX")];
    const rows = [
      ...jv2(vs[0], 100),
      { v: vs[1], d: "2026-10-01", a: acc.EXP.code, dr: 60 }, { v: vs[1], a: acc.EXP.code, dr: 40 }, { v: vs[1], a: acc.CASH.code, cr: 100 },
      ...jv2(vs[2], 0.01),
    ];
    const p = await previewOk("importer", await xlsx(rows), "multi.xlsx");
    expect(p.summary).toMatchObject({ totalDocuments: 3, validDocuments: 3, totalDebit: 200.01 });
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.createdCount]).toEqual([200, 3]);
    const jvs = await batchJvs(p.batchId);
    expect(jvs.map((j) => [j.voucher_no, j.status, Number(j.total_debit)])).toEqual([[vs[0], "Draft", 100], [vs[1], "Draft", 100], [vs[2], "Draft", 0.01]]);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_lines WHERE jv_id = ?", [jvs[1].id])).n)).toBe(3);
  });

  test("JVI-15 Maker-Checker: the importer cannot post their own imported JV; bulk Posting never posts it (JVs are posted from the JV form); another authorized user posts it", async () => {
    // company A manages periods since JVI-12: posting needs the month configured (open)
    if (!(await one("SELECT id FROM accounting_periods WHERE company_id = ? AND year = 2026 AND period_month = 10", [co.A]))) {
      await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2026, 10, '2026-10-01', '2026-10-31', 'OPEN')", [co.A]);
    }
    const v = vno("MC");
    const p = await previewOk("adminImp", csv(jv2(v, 75)), "mc.csv");
    expect((await commitReq("adminImp", p.batchId)).status).toBe(200);
    const [h] = await batchJvs(p.batchId);
    const body = await request(app).get(`/api/jv/${h.id}?companyId=${co.A}`).set(as("checker"));
    const put = (who) => request(app).put(`/api/jv/${h.id}`).set(as(who)).send({ ...body.body, lines: body.body.lines, status: "Posted", currency: { companyId: co.A } });
    const self = await put("adminImp");
    expect([self.status, self.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    const bulk = await request(app).post("/api/posting/post").set(as("adminImp")).send({ scope: "all", companyId: co.A });
    expect(bulk.status).toBe(200);
    expect((await one("SELECT status FROM jv_headers WHERE id = ?", [h.id])).status).toBe("Draft");
    const ok = await put("checker");
    expect(ok.status).toBe(200);
    const after = await one("SELECT status, created_by, posted_by FROM jv_headers WHERE id = ?", [h.id]);
    expect([after.status, after.created_by, after.posted_by]).toEqual(["Posted", usr.adminImp.id, usr.checker.id]);
    // an importer without posting authority cannot post either
    const p2 = await previewOk("importer", csv(jv2(vno("MC"), 5)), "mc2.csv");
    expect((await commitReq("importer", p2.batchId)).status).toBe(200);
    const [h2] = await batchJvs(p2.batchId);
    const b2 = await request(app).get(`/api/jv/${h2.id}?companyId=${co.A}`).set(as("checker"));
    const r2 = await request(app).put(`/api/jv/${h2.id}`).set(as("importer")).send({ ...b2.body, status: "Posted", currency: { companyId: co.A } });
    expect(r2.status).toBe(403);
  });

  test("JVI-16 only the uploader confirms their batch; another company's batch answers as not found", async () => {
    const p = await previewOk("importer", csv(jv2(vno("OWN"), 10)), "own.csv");
    const other = await commitReq("importer2", p.batchId);
    expect([other.status, other.body.code]).toEqual([403, "IMPORT_BATCH_NOT_OWNER"]);
    const foreign = await commitReq("adminB", p.batchId);
    expect(foreign.status).toBe(404);
    expect(await batchJvs(p.batchId)).toHaveLength(0);
    expect((await commitReq("importer", p.batchId)).status).toBe(200);
  });

  test("JVI-17 a repeated confirmation is refused and creates nothing more", async () => {
    const p = await previewOk("importer", csv(jv2(vno("RPT"), 10)), "rpt.csv");
    expect((await commitReq("importer", p.batchId)).status).toBe(200);
    const again = await commitReq("importer", p.batchId);
    expect([again.status, again.body.code]).toEqual([409, "IMPORT_BATCH_ALREADY_COMMITTED"]);
    expect(await batchJvs(p.batchId)).toHaveLength(1);
  });

  test.each([2, 5])("JVI-18 %i simultaneous confirmations: exactly one succeeds, the JVs exist once", async (n) => {
    const vs = [vno("CC"), vno("CC")];
    const p = await previewOk("importer", csv([...jv2(vs[0], 10), ...jv2(vs[1], 20)]), "cc.csv");
    const before = await jvCount();
    const results = await Promise.all(Array.from({ length: n }, () => commitReq("importer", p.batchId)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(n - 1);
    for (const r of results.filter((x) => x.status === 409)) expect(["IMPORT_BATCH_COMMIT_IN_PROGRESS", "IMPORT_BATCH_ALREADY_COMMITTED"]).toContain(r.body.code);
    expect(await jvCount()).toBe(before + 2);
    expect(await batchJvs(p.batchId)).toHaveLength(2);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND voucher_no IN (?)", [co.A, vs])).n)).toBe(2);
  });

  test("JVI-19 a failure in the middle of the commit creates no documents at all; the batch can be confirmed afterwards", async () => {
    const vs = [vno("RB"), vno("RB"), vno("RB")];
    const p = await previewOk("importer", csv(vs.flatMap((v) => jv2(v, 10))), "rb.csv");
    const before = await jvCount();
    const real = TransactionCurrencyService.saveSnapshot;
    let calls = 0;
    const spy = jest.spyOn(TransactionCurrencyService, "saveSnapshot").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated failure on the second voucher");
      return real.apply(TransactionCurrencyService, args);
    });
    try {
      const c = await commitReq("importer", p.batchId);
      expect(c.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(await jvCount()).toBe(before);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_import_documents WHERE batch_id = ?", [p.batchId])).n)).toBe(0);
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("PREVIEWED");
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'JV' AND description LIKE ?", [`%import batch #${p.batchId}`])).n)).toBe(0);
    const retry = await commitReq("importer", p.batchId);
    expect([retry.status, retry.body.createdCount]).toEqual([200, 3]);
  });

  test("JVI-20 data changed after preview is re-validated at commit: a voucher number taken meanwhile, a period closed meanwhile - nothing created, refusal audited", async () => {
    const v1 = vno("RV"), v2 = vno("RV");
    const p = await previewOk("importer", csv([...jv2(v1, 10), ...jv2(v2, 10)]), "rv.csv");
    await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, 0, 0, 'Draft', ?)", [co.A, v2, D, br.A1]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(JSON.stringify(c.body.details)).toMatch(new RegExp(`Voucher number ${v2} already exists`));
    expect(await batchJvs(p.batchId)).toHaveLength(0);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND voucher_no = ?", [co.A, v1])).n)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'IMPORT_BATCH' AND entity_id = ? AND action = 'COMMIT_REJECTED'", [p.batchId])).n)).toBe(1);

    const p2 = await previewOk("importer", csv(jv2(vno("RV"), 10, { d: "2025-11-20" })), "rv2.csv");
    expect(p2.canCommit).toBe(true);
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2025, 11, '2025-11-01', '2025-11-30', 'CLOSED')", [co.A]);
    const c2 = await commitReq("importer", p2.batchId);
    expect([c2.status, c2.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(await batchJvs(p2.batchId)).toHaveLength(0);
  });

  test("JVI-21 a batch with errors can never be committed, and an unknown batch id is not found", async () => {
    const p = await previewOk("importer", csv([{ v: vno("BAD"), d: D, a: acc.EXP.code, dr: 1 }]), "bad.csv");
    expect(p.canCommit).toBe(false);
    expect((await commitReq("importer", p.batchId)).status).toBe(422);
    expect((await commitReq("importer", 999999999)).status).toBe(404);
    expect((await commitReq("importer", "abc")).status).toBe(404);
  });

  test("JVI-22 the import history lists this company's batches, in the branches the user may see", async () => {
    const r = await request(app).get("/api/transaction-import/jv/batches").set(as("importer"));
    expect(r.status).toBe(200);
    expect(r.body.batches.length).toBeGreaterThan(0);
    const companies = await q("SELECT DISTINCT company_id FROM transaction_import_batches WHERE id IN (?)", [r.body.batches.map((b) => b.id)]);
    expect(companies.map((c) => c.company_id)).toEqual([co.A]);
    const rb = await request(app).get("/api/transaction-import/jv/batches").set(as("adminB"));
    expect(rb.body.batches).toEqual([]);
    expect(r.body.batches.some((b) => b.branchId === br.A1) && r.body.batches.some((b) => b.branchId === br.A2)).toBe(true);
    const a2 = await request(app).get("/api/transaction-import/jv/batches").set(as("importerA2"));
    expect(a2.status).toBe(200);
    expect(a2.body.batches.length).toBeGreaterThan(0); // the branch A2 preview of JVI-8
    expect(a2.body.batches.every((b) => b.branchId === br.A2)).toBe(true);
  });
});
