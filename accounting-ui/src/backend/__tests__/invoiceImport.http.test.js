// Phase 5C.1 - Transaction Upload / Import: Sales Invoices with structured Output VAT.
//   per sales line: VAT Code (configured treatment + rate) and Amount Basis; the
//   server builds AR / revenue / Output VAT lines and OUTPUT_VAT entries with the
//   SAME calculation as the Output VAT pop-up (computeVatByMode); equivalence with
//   a form-created invoice; Output VAT report classification; serial range;
//   EWT / discount / fiscal-metadata refusals; Maker-Checker; isolation (zero /
//   one / multi branch); revalidation; exactly-once; rollback; expiry; hostile files.
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-SI-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const TransactionCurrencyService = require("../services/transactionCurrencyService");
const Vat = require("../services/vatCalculationService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-SI-";
const D = "2026-10-15";
const ids = { companies: [], users: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, cus = {};
let seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const round = (n) => Math.round(Number(n) * 100) / 100;
const VC = { STD: `${P}STD`, ZERO: `${P}ZERO`, EXEMPT: `${P}EXEMPT`, OFF: `${P}OFF`, INPUT: `${P}INPUT`, BAD: `${P}BAD` };
// invoice numbers inside company A's approved range SI-0001 .. SI-0900
let serial = 100;
const sno = () => `SI-${String(++serial).padStart(4, "0")}`;

async function permId(moduleKey, action) {
  return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [moduleKey, action])).id;
}
async function mkCompany(tag, { vat = 1, from = null, to = null } = {}) {
  const [c] = await pool.query("INSERT INTO companies (name, status, vat_registered, approved_serial_from, approved_serial_to) VALUES (?, 'Active', ?, ?, ?)", [`${P}${tag}`, vat, from, to]);
  co[tag] = c.insertId; ids.companies.push(c.insertId);
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
}
async function mkUser(tag, roleCode, companies, branches = [], { importGrant = false, invCreate = null } = {}) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  if (importGrant) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-SI explicit grant')", [u.insertId, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  if (invCreate !== null) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, ?, 'UAT-SI')", [u.insertId, await permId("TRANSACTIONS.INVOICE", "CREATE"), invCreate ? 1 : 0]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, { flag = null, branchId = null, title = null } = {}) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, title || `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}`, title: title || `${P}${key} title` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkCustomer(key, company, { type = "CUSTOMER", status = "ACTIVE", branchId = null, tin = "123-456-789-000", atc = null } = {}) {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status, branch_id, tin, address1, address2, atc_code) VALUES (?, ?, ?, ?, ?, ?, ?, 'Unit 1, Main St', 'Makati City', ?)", [co[company], `${P}${key}`, type, `${P}${key} name`, status, branchId, tin, atc]);
  cus[key] = { id: r.insertId, code: `${P}${key}`, name: `${P}${key} name`, tin, address: "Unit 1, Main St, Makati City" };
}

// ---- files ----
const HEAD = ["Invoice No", "Invoice Date", "Due Date", "Terms", "Customer Code", "Customer Name", "Reference No", "Description", "Remarks", "AR Account Code", "Revenue Account Code", "Particulars", "VAT Code", "Amount Basis", "Amount", "Branch Code", "Currency"];
const IDX = Object.fromEntries(["v", "d", "due", "terms", "c", "cn", "ref", "desc", "rem", "ar", "a", "p", "vat", "basis", "amt", "b", "cur"].map((k, i) => [k, i]));
const toCells = (r) => { const c = new Array(HEAD.length).fill(""); for (const [k, v] of Object.entries(r)) if (k in IDX) c[IDX[k]] = v; return c; };
const csvCell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
function csv(rows, { extraHead = [], extra = () => [] } = {}) {
  return Buffer.from([[...HEAD, ...extraHead], ...rows.map((r) => [...toCells(r), ...extra(r)])].map((r) => r.map(csvCell).join(",")).join("\r\n"), "utf8");
}
async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Import Template");
  ws.addRow(HEAD);
  for (const r of rows) {
    const c = toCells(r);
    for (const k of ["d", "due"]) if (r[k]) c[IDX[k]] = new Date(`${r[k]}T00:00:00Z`);
    if (typeof r.amt === "number") c[IDX.amt] = r.amt;
    ws.addRow(c);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
// an invoice: first row carries the header; sales = [[accountKey, vatCodeKey, basis, amount]]
function inv(v, sales, { c = cus.CUS.code, d = D, header = {} } = {}) {
  return sales.map(([a, vat, basis, amt], i) => ({ v, ...(i === 0 ? { d, c, ref: "PO-1", desc: "UAT invoice import", ...header } : {}), a: acc[a].code, p: `${a} line`, vat: VC[vat] || vat, basis, amt }));
}

function previewReq(who, buf, name, fields = { branchId: br.A1 }) {
  let r = request(app).post("/api/transaction-import/invoice/preview").set(as(who)).attach("file", buf, name);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r;
}
const commitReq = (who, batchId) => request(app).post("/api/transaction-import/invoice/commit").set(as(who)).send({ batchId });
async function previewOk(who, buf, name, fields) {
  const r = await previewReq(who, buf, name, fields);
  if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function imported(rows, { who = "importer", fields } = {}) {
  const p = await previewOk(who, csv(rows), "inv.csv", fields);
  if (!p.canCommit) throw new Error(`not committable: ${JSON.stringify(p.documents.map((d) => [d.errors, (d.sales || []).map((s) => s.errors)]))}`);
  const c = await commitReq(who, p.batchId);
  if (c.status !== 200) throw new Error(`commit ${c.status} ${JSON.stringify(c.body)}`);
  return { preview: p, created: c.body.created };
}
const allErrors = (b) => b.documents.flatMap((d) => [...d.errors, ...(d.sales || []).flatMap((s) => s.errors)]);
const errText = (b) => allErrors(b).map((e) => e.message).join(" | ");
const invCount = async (company = "A") => Number((await one("SELECT COUNT(*) n FROM invoice_headers WHERE company_id = ?", [co[company]])).n);
const batchInvoices = async (batchId) => q("SELECT h.* FROM transaction_import_documents d JOIN invoice_headers h ON h.id = d.document_id WHERE d.batch_id = ? AND d.document_type = 'INV' ORDER BY h.id", [batchId]);
const linesOf = async (id) => (await q("SELECT account_id, ROUND(debit, 2) dr, ROUND(credit, 2) cr, particulars, gen_ref FROM invoice_lines WHERE invoice_id = ? ORDER BY id", [id])).map((l) => [l.account_id, Number(l.dr), Number(l.cr), l.particulars]);
const entriesOf = async (id) => (await q(
  `SELECT entry_type, ROUND(gross_amount, 2) g, ROUND(net_amount, 2) n, ROUND(vat_rate, 3) r, ROUND(vat_amount, 2) v, vat_code, vat_treatment, vat_entry_mode, party_id, party_name_snapshot, party_tin_snapshot, party_address_snapshot, account_id
     FROM transaction_tax_entries WHERE transaction_type = 'INV' AND transaction_id = ? ORDER BY id`, [id]))
  .map((e) => ({ type: e.entry_type, gross: Number(e.g), net: Number(e.n), rate: Number(e.r), vat: Number(e.v), code: e.vat_code, treatment: e.vat_treatment, mode: e.vat_entry_mode, partyId: e.party_id, name: e.party_name_snapshot, tin: e.party_tin_snapshot, address: e.party_address_snapshot, account: e.account_id }));
async function postBody(id, company = "A", who = "checker") {
  const r = await request(app).get(`/api/invoices/${id}?companyId=${co[company]}`).set(as(who));
  if (r.status !== 200) throw new Error(`get invoice ${r.status}`);
  const b = r.body;
  const te = new Map((b.taxEntries || []).map((t) => [Number(t.lineId), t]));
  return {
    voucherNo: b.voucherNo, customerId: b.customerId, customerName: b.customerName, transactionDate: b.transactionDate, dueDate: b.dueDate, terms: b.terms,
    referenceNo: b.referenceNo, description: b.description, remarks: b.remarks, totalDebit: Number(b.totalDebit), totalCredit: Number(b.totalCredit), invoiceType: b.invoiceType,
    lines: b.lines.map((l) => ({ accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, genName: l.genName,
      debit: Number(l.foreignDebit ?? l.debit), credit: Number(l.foreignCredit ?? l.credit), ...(te.has(Number(l.id)) ? { taxEntry: te.get(Number(l.id)) } : {}) })),
    currency: { companyId: co[company] }, branchId: b.branchId, status: "Posted",
  };
}

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", { from: "SI-0001", to: "SI-0900" }); // multi-branch, VAT-registered
  await mkCompany("Z", { from: "1000", to: "1999" }); // NO branches
  await mkCompany("O", { from: "INV-1", to: "INV-999" }); // one branch, unpadded range
  await mkCompany("N", { vat: 0, from: "1", to: "999" }); // not VAT-registered
  for (const [code, c] of [["A1", "A"], ["A2", "A"], ["O1", "O"], ["N1", "N"]]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${P}${code}`, `${P}${code}`]))[0].insertId;
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2026, 10, '2026-10-01', '2026-10-31', 'OPEN'), (?, 2025, 12, '2025-12-01', '2025-12-31', 'CLOSED')", [co.A, co.A]);
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importer2", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importerA2", "ACCOUNTANT", [co.A], [br.A2], { importGrant: true });
  await mkUser("noImport", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("noInvCreate", "ACCOUNTANT", [co.A], [br.A1], { importGrant: true, invCreate: false });
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("importerZ", "ACCOUNTANT", [co.Z], [], { importGrant: true });
  await mkUser("checkerZ", "ADMIN", [co.Z]);
  await mkUser("importerO", "ACCOUNTANT", [co.O], [br.O1], { importGrant: true });
  await mkUser("importerN", "ACCOUNTANT", [co.N], [br.N1], { importGrant: true });
  await mkAccount("AR", "ASSET", { flag: "AR CODE" });
  await mkAccount("SALES", "INCOME");
  await mkAccount("SALES2", "INCOME");
  await mkAccount("OVAT", "LIABILITY", { flag: "OUTPUT VAT", title: "Output VAT Payable" });
  await mkAccount("IVAT", "ASSET", { flag: "INPUT VAT" });
  await mkAccount("A2ONLY", "INCOME", { branchId: br.A2 });
  for (const [k, applies, treatment, rate, status] of [["STD", "BOTH", "STANDARD", 12, "ACTIVE"], ["ZERO", "OUTPUT", "ZERO_RATED", 0, "ACTIVE"], ["EXEMPT", "BOTH", "EXEMPT", 0, "ACTIVE"], ["OFF", "BOTH", "STANDARD", 12, "INACTIVE"], ["INPUT", "INPUT", "STANDARD", 12, "ACTIVE"], ["BAD", "BOTH", "EXEMPT", 12, "ACTIVE"]]) { // BAD: exempt with a rate - inconsistent per isTreatmentRateConsistent
    await pool.query("INSERT INTO vat_rate_codes (code, description, applies_to, treatment, rate, status) VALUES (?, 'UAT-SI', ?, ?, ?, ?)", [VC[k], applies, treatment, rate, status]);
  }
  await mkCustomer("CUS", "A");
  await mkCustomer("CUS2", "A", { tin: "999-888-777-000" });
  await mkCustomer("CUSA2", "A", { branchId: br.A2 });
  await mkCustomer("SUPP", "A", { type: "SUPPLIER" });
  await mkCustomer("INACT", "A", { status: "INACTIVE" });
  await mkCustomer("CWT", "A", { atc: "WC160" });
  await mkCustomer("CUSZ", "Z");
  await mkCustomer("CUSO", "O");
  await mkCustomer("CUSN", "N");
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM transaction_tax_entries WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM invoice_lines l JOIN invoice_headers h ON h.id = l.invoice_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM invoice_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_currency_snapshots", "audit_logs", "general_libraries", "accounting_periods"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM vat_rate_codes WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    for (const t of ["user_permissions", "user_branches", "user_companies"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("permissions and template", () => {
  test("SI-1 no import grant or no Invoice Create -> 403; the import permission stays granted to no role", async () => {
    for (const who of ["noImport", "noInvCreate"]) {
      expect((await request(app).get("/api/transaction-import/invoice/template").set(as(who))).status).toBe(403);
      expect((await previewReq(who, csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]])), "a.csv")).status).toBe(403);
      expect((await commitReq(who, 1)).status).toBe(403);
    }
    expect(Number((await one("SELECT COALESCE(SUM(granted), 0) g FROM role_permissions WHERE permission_id = ?", [await permId("TRANSACTIONS.IMPORT", "CREATE")])).g)).toBe(0);
  });

  test("SI-2 template: sales-line import sheet, instructions on VAT / serials / exclusions, separate example; CSV header; a filled template imports", async () => {
    const t = await request(app).get("/api/transaction-import/invoice/template?format=xlsx").set(as("importer")).buffer(true).parse((res, cb) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => cb(null, Buffer.concat(c))); });
    expect(t.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Import Template", "Instructions", "Example"]);
    const sheet = wb.getWorksheet("Import Template");
    expect(sheet.getRow(1).values.slice(1)).toEqual(HEAD.map((h) => (["Invoice No", "Invoice Date", "Customer Code", "Revenue Account Code", "VAT Code", "Amount Basis", "Amount"].includes(h) ? `${h} *` : h)));
    const text = []; wb.getWorksheet("Instructions").eachRow((r) => text.push(r.values.slice(1).join(" ")));
    expect(text.join("\n")).toMatch(/A blank VAT Code is never treated as exempt/);
    expect(text.join("\n")).toMatch(/approved serial range/);
    expect(wb.getWorksheet("Example").getRow(2).values[1]).toBe("EXAMPLE-INV-0001");
    expect((await request(app).get("/api/transaction-import/invoice/template?format=csv").set(as("importer"))).text.trim()).toBe(HEAD.join(","));
    const v = sno();
    sheet.addRow(toCells({ v, d: new Date(`${D}T00:00:00Z`), c: cus.CUS.code, a: acc.SALES.code, vat: VC.STD, basis: "EXCLUSIVE", amt: 100 }));
    const p = await previewOk("importer", Buffer.from(await wb.xlsx.writeBuffer()), "filled.xlsx");
    expect([p.canCommit, p.documents[0].vatSummary]).toEqual([true, { vatable: 100, zeroRated: 0, exempt: 0, vat: 12, gross: 112 }]);
  });
});

describe("structured Output VAT - each treatment, mixed lines, rounding", () => {
  test("SI-3 VAT-exclusive standard-rated: net 10,000 + VAT 1,200 = 11,200; Draft by the importer; AR / revenue / Output VAT lines; OUTPUT_VAT entry with the customer snapshot; server-minted verification", async () => {
    const v = sno();
    const { preview, created } = await imported(inv(v, [["SALES", "STD", "EXCLUSIVE", 10000]], { header: { terms: "30 days", due: "2026-11-14", rem: "rm" } }));
    expect(preview.documents[0].vatSummary).toEqual({ vatable: 10000, zeroRated: 0, exempt: 0, vat: 1200, gross: 11200 });
    const [h] = await batchInvoices(preview.batchId);
    expect([h.id, h.status, h.created_by, h.updated_by, h.posted_by, h.branch_id, h.customer_id, h.terms, h.atc_code, round(h.total_debit), round(h.balance_amount), h.payment_status, h.invoice_type])
      .toEqual([created[0].id, "Draft", usr.importer.id, usr.importer.id, null, br.A1, cus.CUS.id, "30 days", null, 11200, 11200, "Unpaid", "Standard"]);
    expect(await linesOf(h.id)).toEqual([[acc.AR.id, 11200, 0, "Accounts receivable"], [acc.SALES.id, 0, 10000, "SALES line"], [acc.OVAT.id, 0, 1200, "Output VAT (12%)"]]);
    expect(await entriesOf(h.id)).toEqual([{ type: "OUTPUT_VAT", gross: 11200, net: 10000, rate: 12, vat: 1200, code: VC.STD, treatment: "STANDARD", mode: "EXCLUSIVE", partyId: cus.CUS.id, name: cus.CUS.name, tin: cus.CUS.tin, address: cus.CUS.address, account: acc.OVAT.id }]);
    expect(h.verification_token).toBeTruthy();
    expect(h.verification_signature).toBeTruthy();
    const audits = await q("SELECT entity_type, action, description FROM audit_logs WHERE (entity_type = 'IMPORT_BATCH' AND entity_id = ?) OR (entity_type = 'INV' AND entity_id = ?) ORDER BY id", [preview.batchId, h.id]);
    expect(audits.map((a) => [a.entity_type, a.action])).toEqual([["IMPORT_BATCH", "PREVIEW"], ["INV", "CREATE"], ["IMPORT_BATCH", "COMMIT"]]);
    expect(audits[1].description).toBe(`Invoice ${v} created (DRAFT) by import batch #${preview.batchId}`.replace("(DRAFT)", "(Draft)"));
  });

  test("SI-4 VAT-inclusive 11,200 -> net 10,000 / VAT 1,200; zero-rated 5,000 and exempt 3,000 -> VAT 0, base recorded, classified", async () => {
    const vI = sno(), vZ = sno(), vE = sno();
    const { preview } = await imported([...inv(vI, [["SALES", "STD", "INCLUSIVE", 11200]]), ...inv(vZ, [["SALES", "ZERO", "EXCLUSIVE", 5000]]), ...inv(vE, [["SALES", "EXEMPT", "INCLUSIVE", 3000]])]);
    const byV = Object.fromEntries((await batchInvoices(preview.batchId)).map((h) => [h.voucher_no, h]));
    expect((await entriesOf(byV[vI].id)).map((e) => [e.gross, e.net, e.vat, e.treatment, e.mode])).toEqual([[11200, 10000, 1200, "STANDARD", "INCLUSIVE"]]);
    expect(await linesOf(byV[vZ].id)).toEqual([[acc.AR.id, 5000, 0, "Accounts receivable"], [acc.SALES.id, 0, 5000, "SALES line"], [acc.OVAT.id, 0, 0, "Zero-Rated Sales"]]);
    expect((await entriesOf(byV[vZ].id)).map((e) => [e.gross, e.net, e.rate, e.vat, e.treatment])).toEqual([[5000, 5000, 0, 0, "ZERO_RATED"]]);
    expect(await linesOf(byV[vE].id)).toEqual([[acc.AR.id, 3000, 0, "Accounts receivable"], [acc.SALES.id, 0, 3000, "SALES line"], [acc.OVAT.id, 0, 0, "VAT-Exempt Sales"]]);
    expect((await entriesOf(byV[vE].id)).map((e) => [e.gross, e.net, e.vat, e.treatment])).toEqual([[3000, 3000, 0, "EXEMPT"]]);
  });

  test("SI-5 mixed lines and different VAT codes in one invoice; per-line rounding equals the pop-up's computeVatByMode; totals reconcile and balance", async () => {
    const v = sno();
    const sales = [["SALES", "STD", "EXCLUSIVE", 1000.01], ["SALES2", "STD", "INCLUSIVE", 999.99], ["SALES", "ZERO", "EXCLUSIVE", 300], ["SALES2", "EXEMPT", "EXCLUSIVE", 200.5], ["SALES", "STD", "EXCLUSIVE", 0.04]];
    const expected = sales.map(([, k, basis, amt]) => {
      const t = { STD: "STANDARD", ZERO: "ZERO_RATED", EXEMPT: "EXEMPT" }[k];
      return Vat.computeVatByMode({ amount: amt, vatRatePercent: t === "STANDARD" ? 12 : 0, treatment: t, mode: basis });
    });
    const p = await previewOk("importer", csv(inv(v, sales)), "mix.csv");
    expect(p.canCommit).toBe(true);
    expect(p.documents[0].sales.map((s) => [s.netAmount, s.vatAmount, s.grossAmount])).toEqual(expected.map((e) => [e.netAmount, e.vatAmount, e.grossAmount]));
    expect(expected.map((e) => e.vatAmount)).toEqual([120, 107.14, 0, 0, 0]); // 0.04 x 12% rounds to 0.00
    const gross = round(expected.reduce((t, e) => t + e.grossAmount, 0));
    expect(p.documents[0].vatSummary).toEqual({ vatable: round(1000.01 + 892.85 + 0.04), zeroRated: 300, exempt: 200.5, vat: 227.14, gross });
    expect((await commitReq("importer", p.batchId)).status).toBe(200);
    const [h] = await batchInvoices(p.batchId);
    const t = await one("SELECT ROUND(SUM(debit), 2) d, ROUND(SUM(credit), 2) c FROM invoice_lines WHERE invoice_id = ?", [h.id]);
    expect([Number(t.d), Number(t.c), round(h.total_debit), round(h.balance_amount)]).toEqual([gross, gross, gross, gross]);
    const e = await entriesOf(h.id);
    expect(e.map((x) => [x.code, x.treatment, x.vat])).toEqual([[VC.STD, "STANDARD", 120], [VC.STD, "STANDARD", 107.14], [VC.ZERO, "ZERO_RATED", 0], [VC.EXEMPT, "EXEMPT", 0], [VC.STD, "STANDARD", 0]]);
  });

  test("SI-6 equivalence: the same invoice entered through the Invoice form (Output VAT pop-up payload) stores identical lines, entries, totals and receivable", async () => {
    const sales = [["SALES", "STD", "EXCLUSIVE", 2500], ["SALES2", "ZERO", "EXCLUSIVE", 400]];
    const { preview } = await imported(inv(sno(), sales));
    const [imp] = await batchInvoices(preview.batchId);
    // the form: AR + revenue + VAT line built by handleVatEntryConfirm from the pop-up's computeVatByMode
    const s1 = Vat.computeVatByMode({ amount: 2500, vatRatePercent: 12, treatment: "STANDARD", mode: "EXCLUSIVE" });
    const s2 = Vat.computeVatByMode({ amount: 400, vatRatePercent: 0, treatment: "ZERO_RATED", mode: "EXCLUSIVE" });
    const entry = (s, code, treatment, rate, mode) => ({ entryType: "OUTPUT_VAT", accountId: acc.OVAT.id, partyId: cus.CUS.id, partyName: cus.CUS.name, partyTin: cus.CUS.tin, partyAddress: cus.CUS.address, transactionDate: D,
      grossAmount: s.grossAmount, netAmount: s.netAmount, vatRate: rate, vatAmount: s.vatAmount, vatCode: code, vatTreatment: treatment, vatEntryMode: mode, purchaseClassification: null });
    const gross = round(s1.grossAmount + s2.grossAmount);
    const L = (key, debit, credit, extra = {}) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].title, particulars: extra.p, genRef: extra.g || "", genName: extra.n || "", debit, credit, ...(extra.taxEntry ? { taxEntry: extra.taxEntry } : {}) });
    const form = await request(app).post("/api/invoices").set(as("importer")).send({
      voucherNo: sno(), customerId: cus.CUS.id, customerName: cus.CUS.name, transactionDate: D, referenceNo: "PO-1", description: "UAT invoice import", status: "Draft",
      currency: { companyId: co.A }, branchId: br.A1, totalDebit: gross, totalCredit: gross,
      lines: [
        L("AR", gross, 0, { p: "Accounts receivable", g: cus.CUS.code, n: cus.CUS.name }),
        L("SALES", 0, s1.netAmount, { p: "SALES line" }), L("OVAT", 0, s1.vatAmount, { p: "Output VAT (12%)", g: cus.CUS.code, n: cus.CUS.name, taxEntry: entry(s1, VC.STD, "STANDARD", 12, "EXCLUSIVE") }),
        L("SALES2", 0, s2.netAmount, { p: "SALES2 line" }), L("OVAT", 0, 0, { p: "Zero-Rated Sales", g: cus.CUS.code, n: cus.CUS.name, taxEntry: entry(s2, VC.ZERO, "ZERO_RATED", 0, "EXCLUSIVE") }),
      ],
    });
    expect(form.status).toBe(200);
    expect(await linesOf(form.body.id)).toEqual(await linesOf(imp.id));
    expect(await entriesOf(form.body.id)).toEqual(await entriesOf(imp.id));
    const f = await one("SELECT total_debit, total_credit, balance_amount, payment_status, status FROM invoice_headers WHERE id = ?", [form.body.id]);
    expect([round(f.total_debit), round(f.total_credit), round(f.balance_amount), f.payment_status]).toEqual([round(imp.total_debit), round(imp.total_credit), round(imp.balance_amount), imp.payment_status]);
  });
});

describe("Maker-Checker, posting and reports", () => {
  test("SI-7 the importer cannot post; an independent checker posts; the Output VAT report classifies vatable / zero-rated / exempt from the structured entries", async () => {
    const v = sno();
    const { created } = await imported(inv(v, [["SALES", "STD", "EXCLUSIVE", 1000], ["SALES", "ZERO", "EXCLUSIVE", 200], ["SALES2", "EXEMPT", "EXCLUSIVE", 50]]));
    const id = created[0].id;
    const self = await request(app).put(`/api/invoices/${id}`).set(as("importer")).send(await postBody(id));
    expect([self.status, self.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    const before = await request(app).get(`/api/reports/output-vat?from=2026-10-01&to=2026-10-31&companyId=${co.A}`).set(as("checker"));
    expect((before.body.rows || []).some((r) => r.docRef === v)).toBe(false); // a Draft is not reported
    const post = await request(app).put(`/api/invoices/${id}`).set(as("checker")).send(await postBody(id));
    expect(post.status).toBe(200);
    const h = await one("SELECT status, created_by, posted_by FROM invoice_headers WHERE id = ?", [id]);
    expect([h.status, h.created_by, h.posted_by]).toEqual(["Posted", usr.importer.id, usr.checker.id]);
    const rep = await request(app).get(`/api/reports/output-vat?from=2026-10-01&to=2026-10-31&companyId=${co.A}`).set(as("checker"));
    const row = rep.body.rows.find((r) => r.docRef === v);
    expect(row).toMatchObject({ source: "structured", vatableSales: 1000, zeroRatedSales: 200, exemptSales: 50, vatAmount: 120, grossAmount: 1370, customer: cus.CUS.name, tin: cus.CUS.tin });
  });
});

describe("refusals at preview (nothing created)", () => {
  test("SI-8 VAT codes: missing (never read as exempt), unknown, inactive, purchases-only, inconsistent; invalid basis / amount", async () => {
    const before = await invCount();
    const p = await previewOk("importer", csv([
      ...inv(sno(), [["SALES", "", "EXCLUSIVE", 100]]), ...inv(sno(), [["SALES", `${P}NOPE`, "EXCLUSIVE", 100]]), ...inv(sno(), [["SALES", "OFF", "EXCLUSIVE", 100]]),
      ...inv(sno(), [["SALES", "INPUT", "EXCLUSIVE", 100]]), ...inv(sno(), [["SALES", "BAD", "EXCLUSIVE", 100]]), ...inv(sno(), [["SALES", "STD", "GROSS", 100]]), ...inv(sno(), [["SALES", "STD", "EXCLUSIVE", -5]]),
    ]), "vat.csv");
    const msgs = p.documents.map((d) => d.sales.flatMap((s) => s.errors).map((e) => e.message).join(" | "));
    expect(msgs[0]).toMatch(/VAT Code is required on every sales line - a missing code is never read as exempt/);
    expect(msgs[1]).toMatch(/VAT code UAT-SI-NOPE does not exist/);
    expect(msgs[2]).toMatch(/is not active/);
    expect(msgs[3]).toMatch(/does not apply to sales/);
    expect(msgs[4]).toMatch(/inconsistent configuration/);
    expect(msgs[5]).toMatch(/Amount Basis "GROSS" must be INCLUSIVE or EXCLUSIVE/);
    expect(msgs[6]).toMatch(/Amount must be a positive amount/);
    expect(await invCount()).toBe(before);
  });

  test("SI-9 Output VAT account missing or ambiguous; AR account ambiguous / not AR; revenue line on a tax or AR account", async () => {
    await pool.query("DELETE FROM coa_validations WHERE coa_id = ? AND validation_name = 'OUTPUT VAT'", [acc.OVAT.id]);
    try {
      const p = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]])), "nov.csv");
      expect(errText(p)).toMatch(/No Output VAT account \(OUTPUT VAT\) is available/);
    } finally {
      await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'OUTPUT VAT')", [acc.OVAT.id]);
    }
    await mkAccount("OVAT2", "LIABILITY", { flag: "OUTPUT VAT" });
    try {
      const p = await previewOk("importer", csv(inv(sno(), [["SALES", "ZERO", "EXCLUSIVE", 100]])), "amb.csv");
      expect(errText(p)).toMatch(/There are 2 Output VAT accounts available - the Output VAT account is ambiguous/);
    } finally {
      await pool.query("DELETE FROM coa_validations WHERE coa_id = ?", [acc.OVAT2.id]);
    }
    const notAr = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]], { header: { ar: acc.SALES.code } })), "ar.csv");
    expect(errText(notAr)).toMatch(/AR Account UAT-SI-SALES is not an Accounts Receivable account/);
    const taxRev = await previewOk("importer", csv([...inv(sno(), [["IVAT", "STD", "EXCLUSIVE", 100]]), ...inv(sno(), [["AR", "STD", "EXCLUSIVE", 100]])]), "rev.csv");
    expect(errText(taxRev)).toMatch(/UAT-SI-IVAT is a tax-control account/);
    expect(errText(taxRev)).toMatch(/UAT-SI-AR is an Accounts Receivable account - use a revenue account/);
  });

  test("SI-10 customers: missing / unknown / other company / supplier / inactive / other branch / set up for withholding (RR 6-2026); a shared customer works in every branch", async () => {
    const cases = [["", /Customer Code is required/], [`${P}NOPE`, /does not exist in this company/], [cus.CUSZ.code, /does not exist in this company/], [cus.SUPP.code, /set up as SUPPLIER/], [cus.INACT.code, /is inactive/], [cus.CUSA2.code, /belongs to another branch/], [cus.CWT.code, /set up for withholding tax \(ATC WC160\).*RR No\. 6-2026/]];
    for (const [c, re] of cases) {
      const p = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]], { c })), "c.csv");
      expect([c, p.canCommit, errText(p)]).toEqual([c, false, expect.stringMatching(re)]);
    }
    const a2 = await previewOk("importer", csv([...inv(sno(), [["A2ONLY", "STD", "EXCLUSIVE", 100]], { c: cus.CUSA2.code }), ...inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]])]), "a2.csv", { branchId: br.A2 });
    expect(a2.canCommit).toBe(true);
  });

  test("SI-11 invoice numbers: duplicate (existing, any case) and repeated in the file; outside the approved range; wrong format; missing / ambiguous range", async () => {
    const done = await imported(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]]));
    const dupNo = done.created[0].voucherNo;
    const r1 = sno();
    const p = await previewOk("importer", csv([
      ...inv(dupNo.toLowerCase(), [["SALES", "STD", "EXCLUSIVE", 100]]),
      ...inv(r1, [["SALES", "STD", "EXCLUSIVE", 1]]), ...inv(sno(), [["SALES", "STD", "EXCLUSIVE", 1]]), { v: r1, a: acc.SALES.code, vat: VC.STD, basis: "EXCLUSIVE", amt: 1 },
      ...inv("SI-0901", [["SALES", "STD", "EXCLUSIVE", 1]]), ...inv("SI-901", [["SALES", "STD", "EXCLUSIVE", 1]]), ...inv("INV-0005", [["SALES", "STD", "EXCLUSIVE", 1]]),
    ]), "num.csv");
    const t = errText(p);
    expect(t).toMatch(new RegExp(`Voucher number ${dupNo.toLowerCase()} already exists for this company`, "i"));
    expect(t).toMatch(new RegExp(`Voucher ${r1} appears again after other vouchers`));
    expect(t).toMatch(/Invoice No SI-0901 is outside the approved serial range SI-0001 to SI-0900/);
    expect(t).toMatch(/Invoice No SI-901 does not follow the approved serial format/);
    expect(t).toMatch(/Invoice No INV-0005 does not follow the approved serial format/);
    for (const [from, to, re] of [[null, null, /approved invoice serial range is not configured/], ["A-0001", "B-0100", /cannot be interpreted/], ["0001", "100", /ambiguous/], ["0500", "0100", /From is greater than To/]]) {
      await pool.query("UPDATE companies SET approved_serial_from = ?, approved_serial_to = ? WHERE id = ?", [from, to, co.A]);
      try {
        const x = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 1]])), "rng.csv");
        expect([from, x.canCommit, errText(x)]).toEqual([from, false, expect.stringMatching(re)]);
      } finally {
        await pool.query("UPDATE companies SET approved_serial_from = 'SI-0001', approved_serial_to = 'SI-0900' WHERE id = ?", [co.A]);
      }
    }
  });

  test("SI-12 EWT / discount / calculated-amount / TIN / fiscal-metadata / posting columns are refused; closed period; foreign currency; a non-VAT-registered company", async () => {
    const extraHead = ["ATC Code", "Discount", "VAT Amount", "Customer TIN", "Verification Token", "Status"];
    const p = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]]).map((r) => ({ ...r, x: ["WC160", "10", "12", "1", "abc", "Posted"] })), { extraHead, extra: (r) => r.x }), "x.csv");
    expect(allErrors(p).map((e) => e.column).sort()).toEqual(["ATC Code", "Discount", "Status", "TIN", "VAT Amount", "Verification"].sort());
    expect(errText(p)).toMatch(/Withholding tax \(EWT \/ CWT\) cannot be imported/);
    expect(errText(p)).toMatch(/Discounts cannot be imported/);
    expect(errText(p)).toMatch(/calculated by the server/);
    expect(errText(p)).toMatch(/generated by the system/);
    const cl = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]], { d: "2025-12-15" })), "cl.csv");
    expect(errText(cl)).toMatch(/Accounting period .*2025.* is closed/i);
    const fx = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]], { header: { cur: "USD" } })), "fx.csv");
    expect(errText(fx)).toMatch(/only the base currency \(PHP\) can be imported/);
    const n = await previewOk("importerN", csv(inv("5", [["SALES", "STD", "EXCLUSIVE", 100]], { c: cus.CUSN.code })), "n.csv", { branchId: br.N1 });
    expect(errText(n)).toMatch(/not VAT-registered/);
  });
});

describe("branches and isolation", () => {
  test("SI-13 zero-branch company: imported with no branch, its own serial format; one-branch company with an unpadded range", async () => {
    const z = await imported(inv("1500", [["SALES", "STD", "INCLUSIVE", 560]], { c: cus.CUSZ.code }), { who: "importerZ", fields: {} });
    const hz = await one("SELECT branch_id, status FROM invoice_headers WHERE id = ?", [z.created[0].id]);
    expect([hz.branch_id, hz.status]).toEqual([null, "Draft"]);
    const bad = await previewOk("importerZ", csv(inv("2500", [["SALES", "STD", "INCLUSIVE", 560]], { c: cus.CUSZ.code })), "z.csv", {});
    expect(errText(bad)).toMatch(/outside the approved serial range 1000 to 1999/);
    const o = await imported(inv("INV-42", [["SALES", "EXEMPT", "EXCLUSIVE", 10]], { c: cus.CUSO.code }), { who: "importerO", fields: {} });
    expect((await one("SELECT branch_id FROM invoice_headers WHERE id = ?", [o.created[0].id])).branch_id).toBe(br.O1);
  });

  test("SI-14 isolation: only the uploader confirms; another company cannot; another branch cannot read the error list", async () => {
    const p = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 100]])), "own.csv");
    expect((await commitReq("importer2", p.batchId)).body.code).toBe("IMPORT_BATCH_NOT_OWNER");
    expect((await commitReq("importerZ", p.batchId)).status).toBe(404);
    expect((await request(app).get(`/api/transaction-import/invoice/batches/${p.batchId}/errors.csv`).set(as("importerA2"))).status).toBe(404);
  });
});

describe("commit safety", () => {
  test("SI-15 configuration changed after preview: VAT code deactivated, customer set up for withholding, serial range narrowed -> 422, nothing created", async () => {
    const cases = [
      ["UPDATE vat_rate_codes SET status = 'INACTIVE' WHERE code = ?", [VC.ZERO], "UPDATE vat_rate_codes SET status = 'ACTIVE' WHERE code = ?", [VC.ZERO], "ZERO", cus.CUS],
      ["UPDATE general_libraries SET atc_code = 'WC160' WHERE id = ?", [cus.CUS2.id], "UPDATE general_libraries SET atc_code = NULL WHERE id = ?", [cus.CUS2.id], "STD", cus.CUS2],
      ["UPDATE companies SET approved_serial_to = 'SI-0001' WHERE id = ?", [co.A], "UPDATE companies SET approved_serial_to = 'SI-0900' WHERE id = ?", [co.A], "STD", cus.CUS],
    ];
    for (const [change, cp, restore, rp, vat, customer] of cases) {
      const p = await previewOk("importer", csv(inv(sno(), [["SALES", vat, "EXCLUSIVE", 100]], { c: customer.code })), "chg.csv");
      expect(p.canCommit).toBe(true);
      await pool.query(change, cp);
      try {
        const c = await commitReq("importer", p.batchId);
        expect([change, c.status, c.body.code]).toEqual([change, 422, "IMPORT_VALIDATION_FAILED"]);
        expect(await batchInvoices(p.batchId)).toHaveLength(0);
      } finally {
        await pool.query(restore, rp);
      }
    }
  });

  test.each([2, 5])("SI-16 %i simultaneous confirmations: exactly one succeeds; each invoice, entry and verification exists once", async (n) => {
    const vs = [sno(), sno()];
    const p = await previewOk("importer", csv([...inv(vs[0], [["SALES", "STD", "EXCLUSIVE", 10]]), ...inv(vs[1], [["SALES", "ZERO", "EXCLUSIVE", 20]])]), "cc.csv");
    const before = await invCount();
    const results = await Promise.all(Array.from({ length: n }, () => commitReq("importer", p.batchId)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect([r.status, ["IMPORT_BATCH_COMMIT_IN_PROGRESS", "IMPORT_BATCH_ALREADY_COMMITTED"].includes(r.body.code)]).toEqual([409, true]);
    expect(await invCount()).toBe(before + 2);
    const invs = await batchInvoices(p.batchId);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_tax_entries WHERE transaction_type = 'INV' AND transaction_id IN (?)", [invs.map((x) => x.id)])).n)).toBe(2);
    expect(new Set(invs.map((x) => x.verification_token)).size).toBe(2);
  });

  test("SI-17 a failure mid-batch leaves no invoice, line, tax entry or invoice audit row; the batch can be confirmed afterwards", async () => {
    const vs = [sno(), sno(), sno()];
    const p = await previewOk("importer", csv(vs.flatMap((v) => inv(v, [["SALES", "STD", "EXCLUSIVE", 10]]))), "rb.csv");
    const before = await invCount();
    const real = TransactionCurrencyService.saveSnapshot;
    let calls = 0;
    const spy = jest.spyOn(TransactionCurrencyService, "saveSnapshot").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated failure on the second invoice");
      return real.apply(TransactionCurrencyService, args);
    });
    try {
      expect((await commitReq("importer", p.batchId)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(await invCount()).toBe(before);
    expect(Number((await one("SELECT COUNT(*) n FROM invoice_headers WHERE company_id = ? AND voucher_no IN (?)", [co.A, vs])).n)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'INV' AND description LIKE ?", [`%by import batch #${p.batchId}`])).n)).toBe(0);
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("PREVIEWED");
    expect((await commitReq("importer", p.batchId)).body.createdCount).toBe(3);
  });

  test("SI-18 an expired preview cannot be confirmed; hostile files are refused before staging; repeated confirmation is refused", async () => {
    const p = await previewOk("importer", csv(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 10]])), "ex.csv");
    await pool.query("UPDATE transaction_import_batches SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?", [p.batchId]);
    expect((await commitReq("importer", p.batchId)).body.code).toBe("IMPORT_BATCH_EXPIRED");
    const staged = async () => Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by = ?", [usr.importer.id])).n);
    const before = await staged();
    const bomb = await (await JSZip.loadAsync(await xlsx(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 10]])))).file("xl/media/pad.bin", Buffer.alloc(60 * 1024 * 1024, 0)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    expect((await previewReq("importer", bomb, "bomb.xlsx")).body.code).toBe("IMPORT_FILE_TOO_LARGE_UNPACKED");
    expect(await staged()).toBe(before);
    const ok = await imported(inv(sno(), [["SALES", "STD", "EXCLUSIVE", 10]]));
    expect((await commitReq("importer", ok.preview.batchId)).body.code).toBe("IMPORT_BATCH_ALREADY_COMMITTED");
  });
});
