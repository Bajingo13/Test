// Phase 5B.1 - Transaction Upload / Import: Accounts Payable Vouchers.
//   template, preview validation (supplier ownership / type / status / branch,
//   accounts, AP control line, balance, period, voucher numbers, currency, tax
//   and posting columns refused), Draft creation through the APV form's own
//   service (maker = importer, branch, payable seeded), Maker-Checker, preview /
//   commit revalidation, exactly-once under concurrent confirmation, rollback,
//   expiry, hostile files, audit trail, permissions (TRANSACTIONS.IMPORT +
//   TRANSACTIONS.APV CREATE).
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-APVI-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const TransactionCurrencyService = require("../services/transactionCurrencyService");
const ApvImport = require("../services/apvImportService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-APVI-";
const D = "2026-10-15";
const ids = { companies: [], users: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, sup = {};
let seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const vno = (tag) => `${P}${tag}-${++seq}`;
const round = (n) => Math.round(Number(n) * 100) / 100;

async function permId(moduleKey, action) {
  return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [moduleKey, action])).id;
}
async function mkUser(tag, roleCode, companies, branches = [], { importGrant = false, apvCreate = null } = {}) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  if (importGrant) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-APVI explicit grant')", [u.insertId, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  if (apvCreate !== null) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, ?, 'UAT-APVI')", [u.insertId, await permId("TRANSACTIONS.APV", "CREATE"), apvCreate ? 1 : 0]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, { flag = null, branchId = null } = {}) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkParty(key, company, { type = "SUPPLIER", status = "ACTIVE", branchId = null, tin = null } = {}) {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status, branch_id, tin) VALUES (?, ?, ?, ?, ?, ?, ?)", [co[company], `${P}${key}`, type, `${P}${key} name`, status, branchId, tin]);
  sup[key] = { id: r.insertId, code: `${P}${key}`, name: `${P}${key} name` };
}

// ---- files ----
const HEAD = ["Voucher No", "Transaction Date", "Due Date", "Supplier Code", "Supplier Name", "Reference No", "Description", "Remarks", "Account Code", "Account Title", "Particulars", "Gen Ref", "Debit", "Credit", "Branch Code", "Currency"];
const toCells = (r) => [r.v ?? "", r.d ?? "", r.due ?? "", r.s ?? "", "", r.ref ?? "", r.desc ?? "", r.rem ?? "", r.a ?? "", "", r.p ?? "", r.g ?? "", r.dr ?? "", r.cr ?? "", r.b ?? "", r.cur ?? ""];
const csvCell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
function csv(rows, { extraHead = [], extra = () => [] } = {}) {
  return Buffer.from([[...HEAD, ...extraHead], ...rows.map((r) => [...toCells(r), ...extra(r)])].map((r) => r.map(csvCell).join(",")).join("\r\n"), "utf8");
}
async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Import Template");
  ws.addRow(HEAD);
  for (const r of rows) {
    const cells = toCells(r);
    if (r.d) cells[1] = new Date(`${r.d}T00:00:00Z`);
    if (r.due) cells[2] = new Date(`${r.due}T00:00:00Z`);
    if (typeof r.dr === "number") cells[12] = r.dr;
    if (typeof r.cr === "number") cells[13] = r.cr;
    ws.addRow(cells);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
// a standard APV: Dr expense / Cr AP
const apv2 = (v, amount, extra = {}) => [
  { v, d: D, s: sup.SUP.code, ref: "SI-1", desc: "UAT APV import", a: acc.EXP.code, p: "supplies", dr: amount, ...extra },
  { v, a: acc.AP.code, p: "payable", cr: amount },
];

function previewReq(who, buf, name, fields = { branchId: br.A1 }) {
  let r = request(app).post("/api/transaction-import/apv/preview").set(as(who)).attach("file", buf, name);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r;
}
const commitReq = (who, batchId) => request(app).post("/api/transaction-import/apv/commit").set(as(who)).send({ batchId });
async function previewOk(who, buf, name, fields) {
  const r = await previewReq(who, buf, name, fields);
  if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const allErrors = (body) => body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors)]);
const errText = (body) => allErrors(body).map((e) => e.message).join(" | ");
const apvCount = async () => Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ?", [co.A])).n);
const batchApvs = async (batchId) => q("SELECT h.* FROM transaction_import_documents d JOIN apv_headers h ON h.id = d.document_id WHERE d.batch_id = ? AND d.document_type = 'APV' ORDER BY h.id", [batchId]);
async function postBody(id) {
  const r = await request(app).get(`/api/apv/${id}?companyId=${co.A}`).set(as("checker"));
  if (r.status !== 200) throw new Error(`get apv ${r.status}`);
  const b = r.body;
  return {
    voucherNo: b.voucherNo, supplierId: b.supplierId, supplierName: b.supplierName, transactionDate: b.transactionDate, dueDate: b.dueDate,
    referenceNo: b.referenceNo, description: b.description, remarks: b.remarks, totalDebit: b.totalDebit, totalCredit: b.totalCredit,
    lines: b.lines.map((l) => ({ accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, genName: l.genName, debit: Number(l.debit), credit: Number(l.credit) })),
    currency: { companyId: co.A }, branchId: b.branchId, status: "Posted",
  };
}

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  for (const [code, c] of [["A1", "A"], ["A2", "A"], ["B1", "B"]]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${P}${code}`, `${P}${code}`]))[0].insertId;
  // periods: October 2026 open (posting needs it configured), December 2025 closed
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2026, 10, '2026-10-01', '2026-10-31', 'OPEN'), (?, 2025, 12, '2025-12-01', '2025-12-31', 'CLOSED')", [co.A, co.A]);
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importer2", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importerA2", "ACCOUNTANT", [co.A], [br.A2], { importGrant: true });
  await mkUser("noImport", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("noApvCreate", "ACCOUNTANT", [co.A], [br.A1], { importGrant: true, apvCreate: false });
  await mkUser("adminImp", "ADMIN", [co.A], [], { importGrant: true });
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B], [], { importGrant: true });
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("EXP2", "EXPENSE");
  await mkAccount("AP", "LIABILITY", { flag: "AP CODE" });
  await mkAccount("ACCRUED", "LIABILITY"); // a liability that is NOT the AP control account
  await mkAccount("VAT", "ASSET", { flag: "INPUT VAT" });
  await mkAccount("A2ONLY", "EXPENSE", { branchId: br.A2 });
  // Phase 5B.1A: tax-control accounts (by COA validation only) and ordinary look-alikes
  await mkAccount("EWT", "LIABILITY", { flag: "EXPANDED TAX" });
  await mkAccount("FWT", "LIABILITY", { flag: "FINAL TAX" });
  await mkAccount("OUTVAT", "LIABILITY", { flag: "OUTPUT VAT" });
  await mkAccount("EWTLOWER", "LIABILITY", { flag: "  expanded tax " }); // stored with odd case / spaces
  await mkAccount("EWTA2", "LIABILITY", { flag: "EXPANDED TAX", branchId: br.A2 });
  await mkAccount("FLAGEXP", "EXPENSE", { flag: "EXPENSE" });
  await mkAccount("FLAGOTHER", "LIABILITY", { flag: "OTHER ACCOUNTS" });
  await mkAccount("FLAGPREPAY", "ASSET", { flag: "PREPAYMENT" });
  await mkAccount("LATER", "LIABILITY"); // gets a tax flag between preview and commit
  // titled like tax accounts, but with no tax validation -> ordinary
  { const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', 'Withholding Tax Payable - Expanded', 'LIABILITY')", [`${P}NAMEDEWT`]); acc.NAMEDEWT = { id: r.insertId, code: `${P}NAMEDEWT` }; }
  { const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', 'Input VAT', 'ASSET')", [`${P}NAMEDVAT`]); acc.NAMEDVAT = { id: r.insertId, code: `${P}NAMEDVAT` }; }
  await mkParty("SUP", "A", { tin: "123-456-789-000" });
  await mkParty("SUP2", "A");
  await mkParty("SUPA2", "A", { branchId: br.A2 });
  await mkParty("CUST", "A", { type: "CUSTOMER" });
  await mkParty("INACT", "A", { status: "INACTIVE" });
  await mkParty("SUPB", "B");
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN apv_headers h ON h.id = ta.source_id AND ta.source_type = 'APV' WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM apv_lines l JOIN apv_headers h ON h.id = l.apv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM apv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_tax_entries", "transaction_currency_snapshots", "audit_logs", "general_libraries", "accounting_periods"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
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

describe("permissions and template", () => {
  test("APVI-1 no Transaction Import grant, or no APV Create, -> 403 on every route; unknown import type -> 404; nothing staged", async () => {
    const buf = csv(apv2(vno("U"), 100));
    for (const who of ["noImport", "noApvCreate"]) {
      expect((await request(app).get("/api/transaction-import/apv/template").set(as(who))).status).toBe(403);
      expect((await previewReq(who, buf, "a.csv")).status).toBe(403);
      expect((await commitReq(who, 1)).status).toBe(403);
      expect((await request(app).get("/api/transaction-import/apv/batches").set(as(who))).status).toBe(403);
      expect((await request(app).get("/api/transaction-import/apv/batches/1/errors.csv").set(as(who))).status).toBe(403);
    }
    expect((await request(app).get("/api/transaction-import/or/template").set(as("importer"))).status).toBe(404); // Phase 5B.2: CV is an import type now
    expect((await request(app).get("/api/transaction-import/memo/template").set(as("importer"))).status).toBe(404); // Phase 5C.1: invoice is an import type now
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by IN (?, ?)", [usr.noImport.id, usr.noApvCreate.id])).n)).toBe(0);
    // the import permission is still granted to no role
    const g = await one("SELECT COALESCE(SUM(granted), 0) g FROM role_permissions WHERE permission_id = ?", [await permId("TRANSACTIONS.IMPORT", "CREATE")]);
    expect(Number(g.g)).toBe(0);
  });

  test("APVI-2 APV template: import sheet (headers only), instructions mentioning AP and tax, separate example; CSV header; a filled template imports", async () => {
    const t = await request(app).get("/api/transaction-import/apv/template?format=xlsx").set(as("importer")).buffer(true).parse((res, cb) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => cb(null, Buffer.concat(c))); });
    expect(t.status).toBe(200);
    expect(t.headers["content-disposition"]).toMatch(/apv-import-template\.xlsx/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Import Template", "Instructions", "Example"]);
    const sheet = wb.getWorksheet("Import Template");
    expect(sheet.rowCount).toBe(1);
    expect(sheet.getRow(1).values.slice(1)).toEqual(["Voucher No *", "Transaction Date *", "Due Date", "Supplier Code *", "Supplier Name", "Reference No", "Description", "Remarks", "Account Code *", "Account Title", "Particulars", "Gen Ref", "Debit *", "Credit *", "Branch Code", "Currency"]);
    const instructions = [];
    wb.getWorksheet("Instructions").eachRow((r) => instructions.push(r.values.slice(1).join(" ")));
    expect(instructions.join("\n")).toMatch(/Accounts Payable account \(AP CODE\)/);
    expect(instructions.join("\n")).toMatch(/VAT and withholding tax \(EWT\) are not imported yet/);
    expect(wb.getWorksheet("Example").getRow(2).values[1]).toBe("EXAMPLE-APV-0001");
    const c = await request(app).get("/api/transaction-import/apv/template?format=csv").set(as("importer"));
    expect(c.text.trim()).toBe(HEAD.join(","));
    const v = vno("TPL");
    sheet.addRow([v, new Date(`${D}T00:00:00Z`), null, sup.SUP.code, "", "", "From template", "", acc.EXP.code, "", "x", "", 10, null]);
    sheet.addRow([v, null, null, "", "", "", "", "", acc.AP.code, "", "x", "", null, 10]);
    const p = await previewOk("importer", Buffer.from(await wb.xlsx.writeBuffer()), "filled.xlsx");
    expect([p.canCommit, p.documents[0].voucherNo, p.documents[0].supplierCode, p.documents[0].dueDate, p.documents[0].payable]).toEqual([true, v, sup.SUP.code, D, 10]);
  });
});

describe("preview validation (nothing is created)", () => {
  test("APVI-3 suppliers: missing, unknown, another company's, a customer, inactive, another branch's - refused; a shared supplier works in every branch; a branch supplier in its own branch", async () => {
    const before = await apvCount();
    const rows = [
      ...apv2(vno("S"), 10, { s: "" }),
      ...apv2(vno("S"), 10, { s: `${P}NOPE` }),
      ...apv2(vno("S"), 10, { s: sup.SUPB.code }),
      ...apv2(vno("S"), 10, { s: sup.CUST.code }),
      ...apv2(vno("S"), 10, { s: sup.INACT.code }),
      ...apv2(vno("S"), 10, { s: sup.SUPA2.code }),
    ];
    const p = await previewOk("importer", csv(rows), "s.csv");
    expect(p.summary).toMatchObject({ totalDocuments: 6, invalidDocuments: 6 });
    const msgs = p.documents.map((d) => d.errors.map((e) => e.message).join(" | "));
    expect(msgs[0]).toMatch(/Supplier Code is required/);
    expect(msgs[1]).toMatch(/Supplier UAT-APVI-NOPE does not exist in this company/);
    expect(msgs[2]).toMatch(/Supplier UAT-APVI-SUPB does not exist in this company/);
    expect(msgs[3]).toMatch(/is set up as CUSTOMER in General Libraries; an APV requires a SUPPLIER/);
    expect(msgs[4]).toMatch(/Supplier UAT-APVI-INACT is inactive/);
    expect(msgs[5]).toMatch(/Supplier UAT-APVI-SUPA2 belongs to another branch and is not available in branch UAT-APVI-A1/);
    const a2 = await previewOk("importer", csv([...apv2(vno("S"), 10, { s: sup.SUPA2.code }), ...apv2(vno("S"), 10)]), "a2.csv", { branchId: br.A2 });
    expect([a2.canCommit, a2.documents.map((d) => d.supplierCode)]).toEqual([true, [sup.SUPA2.code, sup.SUP.code]]);
    expect(await apvCount()).toBe(before);
  });

  test("APVI-4 accounts: unknown / other branch / VAT account refused; an APV must credit the AP control account by a net credit", async () => {
    const v1 = vno("AC"), v2 = vno("AC"), v3 = vno("AC");
    const p = await previewOk("importer", csv([
      { v: v1, d: D, s: sup.SUP.code, a: `${P}MISSING`, dr: 10 }, { v: v1, a: acc.A2ONLY.code, dr: 10 }, { v: v1, a: acc.AP.code, cr: 20 },
      { v: v2, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v: v2, a: acc.VAT.code, dr: 12 }, { v: v2, a: acc.AP.code, cr: 112 },
      { v: v3, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 50 }, { v: v3, a: acc.ACCRUED.code, cr: 50 },
    ]), "ac.csv");
    const byV = Object.fromEntries(p.documents.map((d) => [d.voucherNo, d]));
    const t1 = allErrors({ documents: [byV[v1]] }).map((e) => e.message).join(" | ");
    expect(t1).toMatch(/Account UAT-APVI-MISSING does not exist or is not available in branch UAT-APVI-A1/);
    expect(t1).toMatch(/Account UAT-APVI-A2ONLY does not exist or is not available in branch UAT-APVI-A1/);
    expect(allErrors({ documents: [byV[v2]] }).map((e) => [e.row, e.message])).toEqual(expect.arrayContaining([[expect.any(Number), expect.stringMatching(/UAT-APVI-VAT is a VAT account \(Input \/ Output VAT\)\. VAT and withholding tax \(EWT\) cannot be imported yet/)]]));
    expect(allErrors({ documents: [byV[v3]] })[0].message).toMatch(/An APV must credit an Accounts Payable account \(an account flagged AP CODE/);
    const v4 = vno("AC");
    const debitAp = await previewOk("importer", csv([{ v: v4, d: D, s: sup.SUP.code, a: acc.AP.code, dr: 30 }, { v: v4, a: acc.ACCRUED.code, cr: 30 }]), "dap.csv");
    expect(errText(debitAp)).toMatch(/Accounts Payable lines of this APV must total a credit/);
  });

  test("APVI-5 unbalanced and invalid amounts; a closed period; posting fields; tax columns; foreign currency", async () => {
    const v = vno("UB");
    const ub = await previewOk("importer", csv([{ v, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v, a: acc.AP.code, cr: 99.5 }, { v: vno("AM"), d: D, s: sup.SUP.code, a: acc.EXP.code, dr: "1.005" }]), "ub.csv");
    expect(errText(ub)).toMatch(new RegExp(`Voucher ${v} is not balanced: Debit 100.00, Credit 99.50 \\(difference 0.50\\)`));
    expect(errText(ub)).toMatch(/more than 2 decimal places/);
    const cl = await previewOk("importer", csv(apv2(vno("CL"), 10, { d: "2025-12-15" })), "cl.csv");
    expect([cl.canCommit, errText(cl)]).toEqual([false, expect.stringMatching(/Accounting period .*2025.* is closed/i)]);
    const v1 = vno("ST"), v2 = vno("ST"), v3 = vno("ST");
    const st = await previewOk("importer", csv([
      { v: v1, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10, x: ["Posted", "", "", "", "", ""] }, { v: v1, a: acc.AP.code, cr: 10, x: ["", "", "", "", "", ""] },
      { v: v2, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10, x: ["", "admin", "yes", "", "", ""] }, { v: v2, a: acc.AP.code, cr: 10, x: ["", "", "", "", "", ""] },
      { v: v3, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10, x: ["Draft", "", "", "WC158", "1.00", "12%"] }, { v: v3, a: acc.AP.code, cr: 10, x: ["", "", "", "", "", ""] },
    ], { extraHead: ["Status", "Posted By", "Approved By", "ATC Code", "EWT Amount", "VAT Rate"], extra: (r) => r.x }), "st.csv");
    const byV = Object.fromEntries(st.documents.map((d) => [d.voucherNo, d]));
    expect(allErrors({ documents: [byV[v1]] })[0].message).toMatch(/Status "Posted" is not allowed - imported APVs are always saved as Draft/);
    expect(allErrors({ documents: [byV[v2]] }).map((e) => e.column)).toEqual(["Posted By", "Approved By"]);
    const tax = allErrors({ documents: [byV[v3]] });
    expect(tax.map((e) => e.column)).toEqual(["ATC Code", "EWT", "VAT"]);
    expect(tax[0].message).toMatch(/VAT and withholding tax \(EWT\) cannot be imported yet - enter tax-bearing APVs in the APV form/);
    const cur = await previewOk("importer", csv(apv2(vno("CU"), 10, { cur: "USD" })), "cu.csv");
    expect(errText(cur)).toMatch(/Currency USD - only the base currency \(PHP\) can be imported/);
  });

  test("APVI-6 voucher numbers: an existing APV of the company (any case), a repeat in the file - refused; a JV with the same number does not clash", async () => {
    const existing = vno("DUP");
    await pool.query("INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, '', ?, 0, 0, 'Draft', ?)", [co.A, existing, sup.SUP.id, D, br.A1]);
    const jvNo = vno("JVSAME");
    await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, 0, 0, 'Draft', ?)", [co.A, jvNo, D, br.A1]);
    const r1 = vno("REP"), r2 = vno("REP");
    const p = await previewOk("importer", csv([
      ...apv2(existing.toLowerCase(), 10),
      { v: r1, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10 }, ...apv2(r2, 5), { v: r1, a: acc.AP.code, cr: 10 },
      ...apv2(jvNo, 7),
    ]), "dup.csv");
    const t = errText(p);
    expect(t).toMatch(new RegExp(`Voucher number ${existing.toLowerCase()} already exists for this company`, "i"));
    expect(t).toMatch(new RegExp(`Voucher ${r1} appears again after other vouchers`));
    expect(p.documents.find((d) => d.voucherNo === jvNo).status).toBe("VALID");
  });
});

describe("commit", () => {
  test("APVI-7 a single APV is created as a DRAFT through the APV form's service: maker = importer, branch, supplier, due date, payable seeded, audit trail", async () => {
    const v = vno("C1");
    const p = await previewOk("importer", csv(apv2(v, 1250.75, { due: "2026-11-14", rem: "rm", g: sup.SUP2.code })), "c1.csv");
    expect(p.documents[0]).toMatchObject({ supplierCode: sup.SUP.code, supplierName: sup.SUP.name, dueDate: "2026-11-14", payable: 1250.75, status: "VALID" });
    const c = await commitReq("importer", p.batchId);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ status: "COMMITTED", createdCount: 1, created: [{ voucherNo: v }] });
    const [h] = await batchApvs(p.batchId);
    expect([h.status, h.created_by, h.updated_by, h.posted_by, h.branch_id, h.supplier_id, h.supplier_name, h.reference_no, h.remarks, h.atc_code, h.payee_tin])
      .toEqual(["Draft", usr.importer.id, usr.importer.id, null, br.A1, sup.SUP.id, sup.SUP.name, "SI-1", "rm", null, null]);
    expect((await one("SELECT DATE_FORMAT(due_date, '%Y-%m-%d') d FROM apv_headers WHERE id = ?", [h.id])).d).toBe("2026-11-14");
    expect([round(h.total_debit), round(h.total_credit), round(h.paid_amount), round(h.balance_amount), h.payment_status]).toEqual([1250.75, 1250.75, 0, 1250.75, "Unpaid"]);
    const lines = await q("SELECT account_id, debit, credit, gen_ref, gen_name FROM apv_lines WHERE apv_id = ? ORDER BY id", [h.id]);
    expect(lines.map((l) => [l.account_id, round(l.debit), round(l.credit), l.gen_ref, l.gen_name])).toEqual([[acc.EXP.id, 1250.75, 0, sup.SUP2.code, sup.SUP2.name], [acc.AP.id, 0, 1250.75, "", ""]]);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_tax_entries WHERE transaction_type = 'APV' AND transaction_id = ?", [h.id])).n)).toBe(0);
    const snap = await one("SELECT currency_code, rate_locked FROM transaction_currency_snapshots WHERE transaction_type = 'APV' AND transaction_id = ?", [h.id]);
    expect([snap.currency_code, Number(snap.rate_locked)]).toEqual(["PHP", 0]);
    const audits = await q("SELECT module, entity_type, action, description FROM audit_logs WHERE (entity_type = 'IMPORT_BATCH' AND entity_id = ?) OR (entity_type = 'APV' AND entity_id = ?) ORDER BY id", [p.batchId, h.id]);
    expect(audits.map((a) => [a.module, a.entity_type, a.action])).toEqual([
      ["TRANSACTION_IMPORT", "IMPORT_BATCH", "PREVIEW"], ["TRANSACTIONS", "APV", "CREATE"], ["TRANSACTION_IMPORT", "IMPORT_BATCH", "COMMIT"],
    ]);
    expect(audits[1].description).toBe(`APV ${v} created (Draft) by import batch #${p.batchId}`);
    expect(audits[0].description).toMatch(/^APV import preview: 1 voucher/);
    const doc = await one("SELECT document_type, voucher_no FROM transaction_import_documents WHERE batch_id = ?", [p.batchId]);
    expect([doc.document_type, doc.voucher_no]).toEqual(["APV", v]);
  });

  test("APVI-8 several APVs from one Excel file (different suppliers, due dates, multi-line) are all created as Drafts", async () => {
    const vs = [vno("MX"), vno("MX"), vno("MX")];
    const rows = [
      ...apv2(vs[0], 100),
      { v: vs[1], d: "2026-10-01", due: "2026-10-31", s: sup.SUP2.code, a: acc.EXP.code, dr: 60 }, { v: vs[1], a: acc.EXP2.code, dr: 40 }, { v: vs[1], a: acc.AP.code, cr: 100 },
      { v: vs[2], d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 0.01 }, { v: vs[2], a: acc.AP.code, cr: 0.01 },
    ];
    const p = await previewOk("importer", await xlsx(rows), "multi.xlsx");
    expect(p.summary).toMatchObject({ totalDocuments: 3, validDocuments: 3, totalDebit: 200.01 });
    expect((await commitReq("importer", p.batchId)).body.createdCount).toBe(3);
    const apvs = await batchApvs(p.batchId);
    expect(apvs.map((a) => [a.voucher_no, a.status, a.supplier_id, round(a.balance_amount)])).toEqual([[vs[0], "Draft", sup.SUP.id, 100], [vs[1], "Draft", sup.SUP2.id, 100], [vs[2], "Draft", sup.SUP.id, 0.01]]);
    expect(Number((await one("SELECT COUNT(*) n FROM apv_lines WHERE apv_id = ?", [apvs[1].id])).n)).toBe(3);
  });

  test("APVI-9 Maker-Checker: the importer cannot post their APV (directly or via bulk Posting); an independent checker posts it; then it is payable", async () => {
    const v = vno("MC");
    const p = await previewOk("adminImp", csv(apv2(v, 80)), "mc.csv");
    expect((await commitReq("adminImp", p.batchId)).status).toBe(200);
    const [h] = await batchApvs(p.batchId);
    const body = await postBody(h.id);
    const self = await request(app).put(`/api/apv/${h.id}`).set(as("adminImp")).send(body);
    expect([self.status, self.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    const bulk = await request(app).post("/api/posting/post").set(as("adminImp")).send({ scope: "ap", companyId: co.A });
    expect(bulk.status).toBe(200);
    expect((await one("SELECT status FROM apv_headers WHERE id = ?", [h.id])).status).toBe("Draft");
    const ok = await request(app).put(`/api/apv/${h.id}`).set(as("checker")).send(body);
    expect(ok.status).toBe(200);
    const after = await one("SELECT status, created_by, posted_by, balance_amount, payment_status FROM apv_headers WHERE id = ?", [h.id]);
    expect([after.status, after.created_by, after.posted_by, round(after.balance_amount), after.payment_status]).toEqual(["Posted", usr.adminImp.id, usr.checker.id, 80, "Unpaid"]);
    const unpaid = await request(app).get(`/api/apv/unpaid?supplierId=${sup.SUP.id}&companyId=${co.A}`).set(as("checker"));
    expect((Array.isArray(unpaid.body) ? unpaid.body : unpaid.body.rows || []).some((r) => Number(r.id) === h.id)).toBe(true);
    // an ACCOUNTANT importer has no posting authority at all
    const p2 = await previewOk("importer", csv(apv2(vno("MC"), 5)), "mc2.csv");
    expect((await commitReq("importer", p2.batchId)).status).toBe(200);
    const [h2] = await batchApvs(p2.batchId);
    expect((await request(app).put(`/api/apv/${h2.id}`).set(as("importer")).send(await postBody(h2.id))).status).toBe(403);
  });

  test("APVI-10 only the uploader confirms; another company's batch is not found; the error list follows branch visibility", async () => {
    const p = await previewOk("importer", csv(apv2(vno("OWN"), 10)), "own.csv");
    expect([(await commitReq("importer2", p.batchId)).body.code]).toEqual(["IMPORT_BATCH_NOT_OWNER"]);
    expect((await commitReq("adminB", p.batchId)).status).toBe(404);
    const bad = await previewOk("importer", csv([{ v: vno("ER"), d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 1 }]), "er.csv");
    const ok = await request(app).get(`/api/transaction-import/apv/batches/${bad.batchId}/errors.csv`).set(as("importer"));
    expect([ok.status, ok.text.replace(/^﻿/, "").split(/\r\n/)[0]]).toEqual([200, "Row,Voucher No,Column,Message"]);
    expect((await request(app).get(`/api/transaction-import/apv/batches/${bad.batchId}/errors.csv`).set(as("importerA2"))).status).toBe(404);
    // a JV batch id is not an APV batch
    expect((await request(app).get(`/api/transaction-import/jv/batches/${bad.batchId}/errors.csv`).set(as("importer"))).status).toBe(404); // an APV batch is not a JV batch
    expect((await commitReq("importer", p.batchId)).status).toBe(200);
  });

  test("APVI-11 data changed after preview is re-validated at commit: supplier deactivated, voucher number taken, period closed - 422, nothing created", async () => {
    const v1 = vno("RV"), v2 = vno("RV");
    const p = await previewOk("importer", csv([...apv2(v1, 10, { s: sup.SUP2.code }), ...apv2(v2, 10)]), "rv.csv");
    await pool.query("UPDATE general_libraries SET status = 'INACTIVE' WHERE id = ?", [sup.SUP2.id]);
    try {
      const c = await commitReq("importer", p.batchId);
      expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
      expect(JSON.stringify(c.body.details)).toMatch(/is inactive/);
      expect(await batchApvs(p.batchId)).toHaveLength(0);
      expect(Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ? AND voucher_no IN (?)", [co.A, [v1, v2]])).n)).toBe(0);
    } finally {
      await pool.query("UPDATE general_libraries SET status = 'ACTIVE' WHERE id = ?", [sup.SUP2.id]);
    }
    const p2 = await previewOk("importer", csv(apv2(vno("RV"), 10)), "rv2.csv");
    await pool.query("INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, '', ?, 0, 0, 'Draft', ?)", [co.A, p2.documents[0].voucherNo, sup.SUP.id, D, br.A1]);
    expect((await commitReq("importer", p2.batchId)).status).toBe(422);
    const p3 = await previewOk("importer", csv(apv2(vno("RV"), 10, { d: "2025-11-20" })), "rv3.csv");
    expect(p3.canCommit).toBe(true);
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2025, 11, '2025-11-01', '2025-11-30', 'CLOSED')", [co.A]);
    expect((await commitReq("importer", p3.batchId)).status).toBe(422);
    expect(await batchApvs(p3.batchId)).toHaveLength(0);
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'IMPORT_BATCH' AND entity_id IN (?) AND action = 'COMMIT_REJECTED'", [[p.batchId, p2.batchId, p3.batchId]])).n)).toBe(3);
  });

  test.each([2, 5])("APVI-12 %i simultaneous confirmations: exactly one succeeds; each APV exists once", async (n) => {
    const vs = [vno("CC"), vno("CC")];
    const p = await previewOk("importer", csv([...apv2(vs[0], 10), ...apv2(vs[1], 20)]), "cc.csv");
    const before = await apvCount();
    const results = await Promise.all(Array.from({ length: n }, () => commitReq("importer", p.batchId)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect([r.status, ["IMPORT_BATCH_COMMIT_IN_PROGRESS", "IMPORT_BATCH_ALREADY_COMMITTED"].includes(r.body.code)]).toEqual([409, true]);
    expect(await apvCount()).toBe(before + 2);
    expect(Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ? AND voucher_no IN (?)", [co.A, vs])).n)).toBe(2);
    expect((await commitReq("importer", p.batchId)).body.code).toBe("IMPORT_BATCH_ALREADY_COMMITTED");
  });

  test("APVI-13 a failure in the middle of the batch creates no APV at all (header, lines, snapshot, links); the batch can be confirmed afterwards", async () => {
    const vs = [vno("RB"), vno("RB"), vno("RB")];
    const p = await previewOk("importer", csv(vs.flatMap((v) => apv2(v, 10))), "rb.csv");
    const before = await apvCount();
    const real = TransactionCurrencyService.saveSnapshot;
    let calls = 0;
    const spy = jest.spyOn(TransactionCurrencyService, "saveSnapshot").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated failure on the second APV");
      return real.apply(TransactionCurrencyService, args);
    });
    try {
      expect((await commitReq("importer", p.batchId)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(await apvCount()).toBe(before);
    expect(Number((await one("SELECT COUNT(*) n FROM apv_lines l JOIN apv_headers h ON h.id = l.apv_id WHERE h.company_id = ? AND h.voucher_no IN (?)", [co.A, vs])).n)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_import_documents WHERE batch_id = ?", [p.batchId])).n)).toBe(0);
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("PREVIEWED");
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'APV' AND description LIKE ?", [`%by import batch #${p.batchId}`])).n)).toBe(0);
    expect((await commitReq("importer", p.batchId)).body.createdCount).toBe(3);
  });

  test("APVI-14 an expired preview cannot be confirmed (410), is kept as EXPIRED, its staged rows are removed and no APV is created", async () => {
    const v = vno("EX");
    const p = await previewOk("importer", csv(apv2(v, 10)), "ex.csv");
    await pool.query("UPDATE transaction_import_batches SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?", [p.batchId]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([410, "IMPORT_BATCH_EXPIRED"]);
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("EXPIRED");
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_import_rows WHERE batch_id = ?", [p.batchId])).n)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ? AND voucher_no = ?", [co.A, v])).n)).toBe(0);
    const hist = await request(app).get("/api/transaction-import/apv/batches").set(as("importer"));
    expect(hist.body.batches.find((b) => b.id === p.batchId).status).toBe("EXPIRED");
  });

  test("APVI-15 hostile files through the APV endpoint: decompression bomb, macros, formula-like text - refused, nothing staged or created", async () => {
    const staged = async () => Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by = ?", [usr.importer.id])).n);
    const before = await staged();
    const bomb = await (await JSZip.loadAsync(await xlsx(apv2(vno("B"), 10)))).file("xl/media/pad.bin", Buffer.alloc(60 * 1024 * 1024, 0)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const r = await previewReq("importer", bomb, "bomb.xlsx");
    expect([r.status, r.body.code]).toEqual([413, "IMPORT_FILE_TOO_LARGE_UNPACKED"]);
    const macro = await (await JSZip.loadAsync(await xlsx(apv2(vno("M"), 10)))).file("xl/vbaProject.bin", "vba").generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    expect((await previewReq("importer", macro, "macro.xlsx")).body.code).toBe("IMPORT_FILE_MACROS");
    expect(await staged()).toBe(before);
    const f = await previewOk("importer", csv(apv2(vno("FX"), 10, { desc: '=HYPERLINK("http://x.invalid")' })), "f.csv");
    expect(errText(f)).toMatch(/starts like a spreadsheet formula/);
  });

  test("APVI-16 history lists APV batches only (never JV batches), in the user's visible branches", async () => {
    const jvP = await request(app).post("/api/transaction-import/jv/preview").set(as("adminImp")).field("branchId", String(br.A1))
      .attach("file", Buffer.from(`Voucher No,Transaction Date,Account Code,Debit,Credit\r\n${vno("JV")},${D},${acc.EXP.code},1,\r\n${P}JV-${seq},,${acc.AP.code},,1\r\n`), "jv.csv");
    expect(jvP.status).toBe(200);
    const r = await request(app).get("/api/transaction-import/apv/batches").set(as("importer"));
    expect(r.status).toBe(200);
    expect(r.body.batches.some((b) => b.id === jvP.body.batchId)).toBe(false);
    const types = await q("SELECT DISTINCT document_type t FROM transaction_import_batches WHERE id IN (?)", [r.body.batches.map((b) => b.id)]);
    expect(types.map((x) => x.t)).toEqual(["APV"]);
    const a2 = await request(app).get("/api/transaction-import/apv/batches").set(as("importerA2"));
    expect(a2.body.batches.length).toBeGreaterThan(0);
    expect(a2.body.batches.every((b) => b.branchId === br.A2)).toBe(true);
  });
});

describe("Phase 5B.1A - tax-control accounts are refused (by COA validation, never by name)", () => {
  test("TAX-1 EXPANDED TAX, FINAL TAX, OUTPUT VAT and INPUT VAT lines are refused with row- and voucher-level messages pointing to the APV form", async () => {
    const before = await apvCount();
    const vE = vno("TX"), vF = vno("TX"), vO = vno("TX"), vM = vno("TX");
    const p = await previewOk("importer", csv([
      { v: vE, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v: vE, a: acc.EWT.code, cr: 2 }, { v: vE, a: acc.AP.code, cr: 98 },
      { v: vF, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v: vF, a: acc.FWT.code, cr: 20 }, { v: vF, a: acc.AP.code, cr: 80 },
      { v: vO, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v: vO, a: acc.OUTVAT.code, cr: 12 }, { v: vO, a: acc.AP.code, cr: 88 },
      { v: vM, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 100 }, { v: vM, a: acc.VAT.code, dr: 12 }, { v: vM, a: acc.EWT.code, cr: 1 }, { v: vM, a: acc.AP.code, cr: 111 },
    ]), "tax.csv");
    expect([p.canCommit, p.summary.invalidDocuments]).toEqual([false, 4]);
    const byV = Object.fromEntries(p.documents.map((d) => [d.voucherNo, d]));
    const rows = (v) => byV[v].errors.map((e) => [e.row, e.column, e.message]);
    expect(rows(vE)).toEqual(expect.arrayContaining([
      [3, "Account Code", expect.stringMatching(/UAT-APVI-EWT is a withholding tax account \(Expanded \/ Final Tax\)\. VAT and withholding tax \(EWT\) cannot be imported yet - enter tax-bearing APVs in the APV form/)],
      [2, "Voucher No", expect.stringMatching(new RegExp(`APV ${vE} has EWT line\\(s\\), so it cannot be imported - create it in the APV form`))],
    ]));
    expect(rows(vF).some(([, , m]) => /UAT-APVI-FWT is a withholding tax account/.test(m))).toBe(true);
    expect(rows(vO).some(([, , m]) => /UAT-APVI-OUTVAT is a VAT account/.test(m))).toBe(true);
    expect(rows(vM).some(([, , m]) => /has VAT and EWT line\(s\)/.test(m))).toBe(true);
    expect(rows(vM).filter(([, c]) => c === "Account Code")).toHaveLength(2);
    expect((await commitReq("importer", p.batchId)).status).toBe(422);
    expect(await apvCount()).toBe(before);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_tax_entries WHERE company_id = ?", [co.A])).n)).toBe(0);
  });

  test("TAX-2 a validation stored with different case / spaces is still recognised", async () => {
    const v = vno("TL");
    const p = await previewOk("importer", csv([{ v, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10 }, { v, a: acc.EWTLOWER.code, cr: 1 }, { v, a: acc.AP.code, cr: 9 }]), "tl.csv");
    expect(errText(p)).toMatch(/UAT-APVI-EWTLOWER is a withholding tax account/);
  });

  test("TAX-3 no false rejection: ordinary flagged accounts, and accounts merely TITLED like tax accounts, import normally", async () => {
    const v1 = vno("OK"), v2 = vno("OK");
    const p = await previewOk("importer", csv([
      { v: v1, d: D, s: sup.SUP.code, a: acc.FLAGEXP.code, dr: 60 }, { v: v1, a: acc.FLAGPREPAY.code, dr: 40 }, { v: v1, a: acc.FLAGOTHER.code, cr: 30 }, { v: v1, a: acc.AP.code, cr: 70 },
      { v: v2, d: D, s: sup.SUP.code, a: acc.NAMEDVAT.code, dr: 12 }, { v: v2, a: acc.NAMEDEWT.code, cr: 2 }, { v: v2, a: acc.AP.code, cr: 10 },
    ]), "ok.csv");
    expect([p.canCommit, errText(p)]).toEqual([true, ""]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.createdCount]).toEqual([200, 2]);
    const apvs = await batchApvs(p.batchId);
    expect(apvs.map((a) => [a.voucher_no, a.status, round(a.balance_amount)])).toEqual([[v1, "Draft", 70], [v2, "Draft", 10]]);
  });

  test("TAX-4 a tax flag added to an account between preview and commit blocks the commit (re-read from the database); nothing is created", async () => {
    const v = vno("LT");
    const p = await previewOk("importer", csv([{ v, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 50 }, { v, a: acc.LATER.code, cr: 5 }, { v, a: acc.AP.code, cr: 45 }]), "lt.csv");
    expect(p.canCommit).toBe(true);
    await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'EXPANDED TAX')", [acc.LATER.id]);
    try {
      const c = await commitReq("importer", p.batchId);
      expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
      expect(JSON.stringify(c.body.details)).toMatch(/UAT-APVI-LATER is a withholding tax account/);
      expect(await batchApvs(p.batchId)).toHaveLength(0);
      expect(Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ? AND voucher_no = ?", [co.A, v])).n)).toBe(0);
    } finally {
      await pool.query("DELETE FROM coa_validations WHERE coa_id = ? AND validation_name = 'EXPANDED TAX'", [acc.LATER.id]);
    }
  });

  test("TAX-5 a tampered staged batch (rows edited behind the preview) is re-validated at commit - the API cannot bypass the rule", async () => {
    const v = vno("TP");
    const p = await previewOk("importer", csv(apv2(v, 30)), "tp.csv");
    expect(p.canCommit).toBe(true);
    const [rows] = await pool.query("SELECT id, raw_data FROM transaction_import_rows WHERE batch_id = ? ORDER BY row_num", [p.batchId]);
    const first = typeof rows[0].raw_data === "string" ? JSON.parse(rows[0].raw_data) : rows[0].raw_data;
    first.data.accountCode = acc.EWT.code; // simulate a direct edit of the staged data
    await pool.query("UPDATE transaction_import_rows SET raw_data = ? WHERE id = ?", [JSON.stringify(first), rows[0].id]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(await batchApvs(p.batchId)).toHaveLength(0);
  });

  test("TAX-6 branch isolation: another branch's EWT account is simply unavailable; in its own branch it is refused as a tax account", async () => {
    const v1 = vno("BI"), v2 = vno("BI");
    const inA1 = await previewOk("importer", csv([{ v: v1, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10 }, { v: v1, a: acc.EWTA2.code, cr: 1 }, { v: v1, a: acc.AP.code, cr: 9 }]), "a1.csv");
    expect(errText(inA1)).toMatch(/Account UAT-APVI-EWTA2 does not exist or is not available in branch UAT-APVI-A1/);
    const inA2 = await previewOk("importer", csv([{ v: v2, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10 }, { v: v2, a: acc.EWTA2.code, cr: 1 }, { v: v2, a: acc.AP.code, cr: 9 }]), "a2.csv", { branchId: br.A2 });
    expect(errText(inA2)).toMatch(/UAT-APVI-EWTA2 is a withholding tax account/);
  });

  test("TAX-7 tax columns (ATC Code, EWT, VAT, Payee TIN / TIN) are refused when filled, ignored when blank", async () => {
    const v1 = vno("TC"), v2 = vno("TC");
    const p = await previewOk("importer", csv([
      { v: v1, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10, x: ["", "123-456-789-000"] }, { v: v1, a: acc.AP.code, cr: 10, x: ["", ""] },
      { v: v2, d: D, s: sup.SUP.code, a: acc.EXP.code, dr: 10, x: ["", ""] }, { v: v2, a: acc.AP.code, cr: 10, x: ["", ""] },
    ], { extraHead: ["ATC Code", "Payee TIN"], extra: (r) => r.x }), "tc.csv");
    const byV = Object.fromEntries(p.documents.map((d) => [d.voucherNo, d]));
    expect(allErrors({ documents: [byV[v1]] }).map((e) => e.column)).toEqual(["Payee TIN"]);
    expect(byV[v2].status).toBe("VALID");
  });
});
