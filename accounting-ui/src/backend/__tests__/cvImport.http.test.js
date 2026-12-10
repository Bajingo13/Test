// Phase 5B.2 - Transaction Upload / Import: Cash Vouchers (base currency).
//   template (LINE + APPLY rows), preview validation (supplier, payment details,
//   bank / cash credit, accounts, tax refused, allocations: APV / AP beginning
//   identity, supplier, branch, posted, open balance, caps, AP debit = allocations,
//   base currency), Draft creation through the CV form's own service (Commit B:
//   a Draft settles nothing), Maker-Checker (self-post refused, independent
//   checker posts, fingerprint), settlement on posting (partial, full, multi-APV,
//   competing Drafts, bulk), revalidation, exactly-once, rollback, expiry,
//   hostile files, AP aging / payables consistency, permissions.
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-CVI-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const TransactionCurrencyService = require("../services/transactionCurrencyService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-CVI-";
const D = "2026-10-15";
const ids = { companies: [], users: [], banks: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, sup = {}, bank = {};
let seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const vno = (tag) => `${P}${tag}-${++seq}`;
const round = (n) => Math.round(Number(n) * 100) / 100;

async function permId(moduleKey, action) {
  return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [moduleKey, action])).id;
}
async function mkUser(tag, roleCode, companies, branches = [], { importGrant = false, cvCreate = null } = {}) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  if (importGrant) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-CVI explicit grant')", [u.insertId, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  if (cvCreate !== null) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, ?, 'UAT-CVI')", [u.insertId, await permId("TRANSACTIONS.CV", "CREATE"), cvCreate ? 1 : 0]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, { flag = null, branchId = null } = {}) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkParty(key, company, { type = "SUPPLIER", status = "ACTIVE", branchId = null } = {}) {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status, branch_id) VALUES (?, ?, ?, ?, ?, ?)", [co[company], `${P}${key}`, type, `${P}${key} name`, status, branchId]);
  sup[key] = { id: r.insertId, code: `${P}${key}`, name: `${P}${key} name` };
}
async function mkBank(key, coaKey, status = "ACTIVE") {
  const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, '0001', ?, ?, ?, ?)", [co.A, `${P}${key}`, `${P}${key}`, `${P}${key}`, acc[coaKey].id, acc[coaKey].code, status]);
  bank[key] = { id: b.insertId, code: `${P}${key}` };
  ids.banks.push(b.insertId);
}

// ---- APVs / beginning balances to pay (real routes: maker drafts, checker posts) ----
async function postedApv(supKey, amount, { branchId = br.A1, date = D } = {}) {
  const v = vno("APV");
  const body = { voucherNo: v, transactionDate: date, dueDate: date, referenceNo: v, description: "UAT-CVI", status: "Draft",
    supplierId: sup[supKey].id, supplierName: sup[supKey].name, currency: { companyId: co.A }, branchId,
    lines: [{ accountId: acc.EXP.id, accountCode: acc.EXP.code, accountTitle: "x", particulars: "x", debit: amount, credit: 0 }, { accountId: acc.AP.id, accountCode: acc.AP.code, accountTitle: "x", particulars: "x", debit: 0, credit: amount }],
    totalDebit: amount, totalCredit: amount };
  const c = await request(app).post("/api/apv").set(as("apMaker")).send(body);
  if (c.status !== 200) throw new Error(`apv ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`/api/apv/${c.body.id}`).set(as("checker")).send({ ...body, status: "Posted" });
  if (p.status !== 200) throw new Error(`apv post ${p.status} ${JSON.stringify(p.body)}`);
  return { id: c.body.id, voucherNo: v };
}
async function beginning(supKey, amount, { ref = vno("BB"), branchId = br.A1 } = {}) {
  const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', '2026-01-01', 'PHP', 'PHILIPPINE PESO', 'UAT-CVI', 'Posted')", [co.A, branchId]);
  const [l] = await pool.query(
    `INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_code, party_name, account_id, account_code, account_title, reference_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01', '2026-01-31', 0, ?, ?, 0, 'Unpaid')`,
    [h.insertId, sup[supKey].id, sup[supKey].code, sup[supKey].name, acc.AP.id, acc.AP.code, acc.AP.code, ref, amount, amount]);
  return { id: l.insertId, ref };
}
const apvState = async (id) => {
  const h = await one("SELECT paid_amount, balance_amount, payment_status FROM apv_headers WHERE id = ?", [id]);
  return { paid: round(h.paid_amount), balance: round(h.balance_amount), status: h.payment_status };
};
const bbState = async (id) => {
  const l = await one("SELECT paid_amount, balance_amount, status FROM arap_beginning_balance_lines WHERE id = ?", [id]);
  return { paid: round(l.paid_amount), balance: round(l.balance_amount), status: l.status };
};

// ---- files: one row per LINE / APPLY ----
const HEAD = ["Row Type", "Voucher No", "Transaction Date", "Supplier Code", "Supplier Name", "Reference No", "Description", "Payment Method", "Bank Code", "Check No", "Check Date", "Transfer Reference", "Transfer Date", "Account Code", "Account Title", "Particulars", "Gen Ref", "Debit", "Credit", "Apply To", "Source Reference", "Amount Applied", "Branch Code", "Currency"];
const IDX = Object.fromEntries(["t", "v", "d", "s", "sn", "ref", "desc", "m", "bank", "chk", "chkd", "tref", "tdate", "a", "at", "p", "g", "dr", "cr", "to", "src", "amt", "b", "cur"].map((k, i) => [k, i]));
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
    for (const k of ["d", "chkd", "tdate"]) if (r[k]) c[IDX[k]] = new Date(`${r[k]}T00:00:00Z`);
    for (const k of ["dr", "cr", "amt"]) if (typeof r[k] === "number") c[IDX[k]] = r[k];
    ws.addRow(c);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
// a check CV paying APVs: Dr AP / Cr bank, plus one APPLY row per [type, ref, amount]
function cvRows(v, { s = sup.SUP.code, m = "Check", bankKey = "BANK1", chk = "000123", chkd = D, d = D, ap = null, credit = "BANKCOA", applies = [], extraLines = [], header = {} } = {}) {
  const total = ap !== null ? ap : round(applies.reduce((t, a) => t + a[2], 0));
  return [
    { t: "LINE", v, d, s, m, bank: bankKey ? bank[bankKey].code : "", chk: m === "Check" ? chk : "", chkd: m === "Check" ? chkd : "", ref: "R", desc: "UAT CV import", a: acc.AP.code, p: "payment", dr: total, ...header },
    ...extraLines,
    { t: "LINE", v, a: acc[credit].code, p: "payment", cr: round(total + extraLines.reduce((t, l) => t + (Number(l.dr) || 0) - (Number(l.cr) || 0), 0)) },
    ...applies.map(([to, src, amt]) => ({ t: "APPLY", v, to, src, amt })),
  ];
}

function previewReq(who, buf, name, fields = { branchId: br.A1 }) {
  let r = request(app).post("/api/transaction-import/cv/preview").set(as(who)).attach("file", buf, name);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r;
}
const commitReq = (who, batchId) => request(app).post("/api/transaction-import/cv/commit").set(as(who)).send({ batchId });
async function previewOk(who, buf, name, fields) {
  const r = await previewReq(who, buf, name, fields);
  if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function imported(rows, name = "cv.csv") {
  const p = await previewOk("importer", csv(rows), name);
  if (!p.canCommit) throw new Error(`not committable: ${JSON.stringify(p.documents.map((d) => [d.errors, d.lines.map((l) => l.errors), (d.allocations || []).map((a) => a.errors)]))}`);
  const c = await commitReq("importer", p.batchId);
  if (c.status !== 200) throw new Error(`commit ${c.status} ${JSON.stringify(c.body)}`);
  return { preview: p, created: c.body.created };
}
const allErrors = (body) => body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors), ...(d.allocations || []).flatMap((a) => a.errors)]);
const errText = (body) => allErrors(body).map((e) => e.message).join(" | ");
const cvCount = async () => Number((await one("SELECT COUNT(*) n FROM cv_headers WHERE company_id = ?", [co.A])).n);
const batchCvs = async (batchId) => q("SELECT h.* FROM transaction_import_documents d JOIN cv_headers h ON h.id = d.document_id WHERE d.batch_id = ? AND d.document_type = 'CV' ORDER BY h.id", [batchId]);
// what the CV form re-sends to post a saved Draft
async function postBody(id, extra = {}) {
  const r = await request(app).get(`/api/cv/${id}?companyId=${co.A}`).set(as("checker"));
  if (r.status !== 200) throw new Error(`get cv ${r.status}`);
  const b = r.body;
  return {
    voucherNo: b.voucherNo, payeeId: b.payeeId, payeeName: b.payeeName, transactionDate: b.transactionDate, referenceNo: b.referenceNo, description: b.description,
    paymentMethod: b.paymentMethod, bankAccountId: b.bankAccountId, checkNo: b.checkNo, checkDate: b.checkDate, paymentReference: b.paymentReference, paymentDate: b.paymentDate,
    lines: b.lines.map((l) => ({ accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, genName: l.genName, debit: Number(l.foreignDebit ?? l.debit), credit: Number(l.foreignCredit ?? l.credit) })),
    apvApplications: (b.applications || []).map((a) => ({ sourceType: a.sourceType, sourceId: a.sourceId, amount: Number(a.foreignAmountApplied ?? a.amount), applicationDate: a.applicationDate })),
    totalDebit: Number(b.totalDebit), totalCredit: Number(b.totalCredit), currency: { companyId: co.A }, branchId: b.branchId, status: "Posted", ...extra,
  };
}
const post = async (id, who = "checker", extra = {}) => request(app).put(`/api/cv/${id}`).set(as(who)).send(await postBody(id, extra));

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  for (const [code, c] of [["A1", "A"], ["A2", "A"], ["B1", "B"]]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${P}${code}`, `${P}${code}`]))[0].insertId;
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2026, 10, '2026-10-01', '2026-10-31', 'OPEN'), (?, 2026, 1, '2026-01-01', '2026-01-31', 'OPEN'), (?, 2025, 12, '2025-12-01', '2025-12-31', 'CLOSED')", [co.A, co.A, co.A]);
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importer2", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importerA2", "ACCOUNTANT", [co.A], [br.A2], { importGrant: true });
  await mkUser("noImport", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("noCvCreate", "ACCOUNTANT", [co.A], [br.A1], { importGrant: true, cvCreate: false });
  await mkUser("apMaker", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B], [], { importGrant: true });
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("AP", "LIABILITY", { flag: "AP CODE" });
  await mkAccount("BANKCOA", "ASSET", { flag: "BANK / CASH" });
  await mkAccount("BANK2COA", "ASSET", { flag: "BANK / CASH" });
  await mkAccount("CASH", "ASSET", { flag: "BANK / CASH" });
  await mkAccount("PLAIN", "LIABILITY");
  await mkAccount("VAT", "ASSET", { flag: "INPUT VAT" });
  await mkAccount("EWT", "LIABILITY", { flag: "EXPANDED TAX" });
  await mkBank("BANK1", "BANKCOA");
  await mkBank("BANK2", "BANK2COA");
  await mkAccount("BANKOFFCOA", "ASSET", { flag: "BANK / CASH" });
  await mkBank("BANKOFF", "BANKOFFCOA", "INACTIVE");
  await mkParty("SUP", "A");
  await mkParty("SUP2", "A");
  await mkParty("SUPA2", "A", { branchId: br.A2 });
  await mkParty("CUST", "A", { type: "CUSTOMER" });
  await mkParty("INACT", "A", { status: "INACTIVE" });
  await mkParty("SUPB", "B");
  // Phase 5B.2A: company C has NO branches, company D has exactly one
  for (const tag of ["C", "D"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  br.D1 = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.D, `${P}D1`, `${P}D1`]))[0].insertId;
  // C2.5-2B (FS-10): bank configurations are company-owned. Companies C and D
  // import with the same bank codes, so each owns its own configuration of the
  // same code on the same GL account (company B deliberately has none: its
  // import of company A's bank code is refused - see "bank codes stay in their company").
  for (const tag of ["C", "D"]) {
    for (const key of Object.keys(bank)) {
      const [t] = await pool.query(
        "INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) SELECT ?, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status FROM bank_codes WHERE id = ?",
        [co[tag], bank[key].id]);
      ids.banks.push(t.insertId);
    }
  }
  await mkUser("importerC", "ACCOUNTANT", [co.C], [], { importGrant: true });
  await mkUser("checkerC", "ADMIN", [co.C]);
  await mkUser("importerD", "ACCOUNTANT", [co.D], [br.D1], { importGrant: true });
  await mkUser("checkerD", "ADMIN", [co.D]);
  await mkParty("SUPC", "C");
  await mkParty("SUPC2", "C");
  await mkParty("SUPD", "D");
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM transaction_application_history WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE ta FROM transaction_applications ta JOIN cv_headers h ON h.id = ta.applied_id AND ta.applied_type = 'CV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["cv_lines", "cv_id", "cv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["jv_lines", "jv_id", "jv_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]);
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]);
    }
    await pool.query("DELETE l FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM arap_beginning_balance_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_tax_entries", "transaction_currency_snapshots", "audit_logs", "general_libraries", "accounting_periods"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks.concat(0)]);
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
  test("CVI-1 no import grant or no CV Create -> 403 on every route; the import permission is still granted to no role", async () => {
    for (const who of ["noImport", "noCvCreate"]) {
      expect((await request(app).get("/api/transaction-import/cv/template").set(as(who))).status).toBe(403);
      expect((await previewReq(who, csv(cvRows(vno("U"), { ap: 10 })), "a.csv")).status).toBe(403);
      expect((await commitReq(who, 1)).status).toBe(403);
      expect((await request(app).get("/api/transaction-import/cv/batches").set(as(who))).status).toBe(403);
    }
    expect(Number((await one("SELECT COALESCE(SUM(granted), 0) g FROM role_permissions WHERE permission_id = ?", [await permId("TRANSACTIONS.IMPORT", "CREATE")])).g)).toBe(0);
  });

  test("CVI-2 template: import sheet (headers only), instructions, a separate LINE + APPLY example; CSV header; a filled template imports", async () => {
    const t = await request(app).get("/api/transaction-import/cv/template?format=xlsx").set(as("importer")).buffer(true).parse((res, cb) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => cb(null, Buffer.concat(c))); });
    expect(t.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Import Template", "Instructions", "Example"]);
    const sheet = wb.getWorksheet("Import Template");
    expect(sheet.rowCount).toBe(1);
    expect(sheet.getRow(1).values.slice(1)).toEqual(HEAD.map((h) => (["Voucher No", "Transaction Date", "Supplier Code", "Payment Method", "Account Code", "Debit", "Credit"].includes(h) ? `${h} *` : h)));
    const ex = wb.getWorksheet("Example");
    expect([ex.getRow(2).values[1], ex.getRow(3).values[1], ex.getRow(4).values[1], ex.getRow(4).values[20], ex.getRow(4).values[21]]).toEqual(["LINE", "LINE", "APPLY", "APV", "EXAMPLE-APV-0001"]);
    expect((await request(app).get("/api/transaction-import/cv/template?format=csv").set(as("importer"))).text.trim()).toBe(HEAD.join(","));
    const apv = await postedApv("SUP", 75);
    const v = vno("TPL");
    for (const r of cvRows(v, { applies: [["APV", apv.voucherNo, 75]] })) sheet.addRow(toCells({ ...r, d: r.d ? new Date(`${r.d}T00:00:00Z`) : "", chkd: r.chkd ? new Date(`${r.chkd}T00:00:00Z`) : "" }));
    const p = await previewOk("importer", Buffer.from(await wb.xlsx.writeBuffer()), "filled.xlsx");
    expect([p.canCommit, p.documents[0].voucherNo, p.documents[0].allocations.map((a) => [a.applyTo, a.sourceRef, a.amount, a.openAmount])]).toEqual([true, v, [["APV", apv.voucherNo, 75, 75]]]);
  });
});

describe("Draft creation - nothing is settled before posting", () => {
  test("CVI-3 a check CV paying one APV is a DRAFT by the importer; its allocation is stored but the APV stays Unpaid; audit trail", async () => {
    const apv = await postedApv("SUP", 100);
    const v = vno("C1");
    const { preview, created } = await imported(cvRows(v, { applies: [["APV", apv.voucherNo, 100]] }));
    expect(preview.documents[0]).toMatchObject({ supplierCode: sup.SUP.code, paymentMethod: "Check", bankCode: bank.BANK1.code, allocated: 100 });
    const [h] = await batchCvs(preview.batchId);
    expect([h.id, h.status, h.created_by, h.updated_by, h.posted_by, h.branch_id, h.payee_id, h.payment_method, h.bank_account_id, h.check_no, h.atc_code])
      .toEqual([created[0].id, "Draft", usr.importer.id, usr.importer.id, null, br.A1, sup.SUP.id, "Check", bank.BANK1.id, "000123", null]);
    const apps = await q("SELECT source_type, source_id, ROUND(amount, 2) a FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [h.id]);
    expect(apps.map((x) => [x.source_type, x.source_id, Number(x.a)])).toEqual([["APV", apv.id, 100]]);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" }); // Commit B: a Draft settles nothing
    const audits = await q("SELECT module, entity_type, action, description FROM audit_logs WHERE (entity_type = 'IMPORT_BATCH' AND entity_id = ?) OR (entity_type = 'CV' AND entity_id = ?) ORDER BY id", [preview.batchId, h.id]);
    expect(audits.map((a) => [a.entity_type, a.action])).toEqual([["IMPORT_BATCH", "PREVIEW"], ["CV", "PAYMENT_APPLIED"], ["CV", "CREATE"], ["IMPORT_BATCH", "COMMIT"]]);
    expect(audits[2].description).toBe(`CV ${v} created (Draft) by import batch #${preview.batchId}`);
  });

  test("CVI-4 one Excel file: a CV paying two APVs, a CV paying an AP beginning balance, a cash expense CV without allocations, a bank transfer", async () => {
    const a1 = await postedApv("SUP", 40), a2 = await postedApv("SUP", 60), bb = await beginning("SUP2", 500);
    const vs = [vno("MX"), vno("MX"), vno("MX"), vno("MX")];
    const rows = [
      ...cvRows(vs[0], { applies: [["APV", a1.voucherNo, 40], ["APV", a2.voucherNo, 60]] }),
      ...cvRows(vs[1], { s: sup.SUP2.code, m: "Bank Transfer", bankKey: "BANK2", credit: "BANK2COA", header: { tref: "TRX-9", tdate: D }, applies: [["AP BEGINNING", bb.ref, 200]] }),
      { t: "LINE", v: vs[2], d: D, s: sup.SUP.code, m: "Cash", bank: "", a: acc.EXP.code, dr: 15.5 }, { t: "LINE", v: vs[2], a: acc.CASH.code, cr: 15.5 },
      ...cvRows(vs[3], { m: "Bank Transfer", header: { tref: "TRX-10", tdate: D }, applies: [["APV", a1.voucherNo, 10]] }),
    ];
    const p = await previewOk("importer", await xlsx(rows), "multi.xlsx");
    expect([p.canCommit, p.summary.totalDocuments]).toEqual([true, 4]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.createdCount]).toEqual([200, 4]);
    const cvs = await batchCvs(p.batchId);
    expect(cvs.map((x) => [x.voucher_no, x.status, x.payment_method])).toEqual([[vs[0], "Draft", "Check"], [vs[1], "Draft", "Bank Transfer"], [vs[2], "Draft", "Cash"], [vs[3], "Draft", "Bank Transfer"]]);
    expect(await apvState(a1.id)).toEqual({ paid: 0, balance: 40, status: "Unpaid" });
    expect(await bbState(bb.id)).toEqual({ paid: 0, balance: 500, status: "Unpaid" });
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [cvs[0].id])).n)).toBe(2);
  });
});

describe("posting settles - partial, full, beginning balance, Maker-Checker, fingerprint", () => {
  test("CVI-5 the importer cannot post their CV; a checker posts it (partial), a second imported CV completes it; AP aging and payables follow", async () => {
    const apv = await postedApv("SUP", 100);
    const first = await imported(cvRows(vno("PA"), { applies: [["APV", apv.voucherNo, 40]] }));
    const id1 = first.created[0].id;
    const self = await post(id1, "importer");
    expect([self.status, self.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect((await post(id1, "checker")).status).toBe(200);
    expect(await apvState(apv.id)).toEqual({ paid: 40, balance: 60, status: "Partially Paid" });
    const aging = await request(app).get(`/api/reports/ap-aging?asOf=2026-10-31&partyId=${sup.SUP.id}&companyId=${co.A}`).set(as("checker"));
    expect((aging.body.rows || []).filter((r) => r.referenceNo === apv.voucherNo).reduce((t, r) => t + Number(r.baseBalance), 0)).toBe(60);
    const second = await imported(cvRows(vno("PA"), { applies: [["APV", apv.voucherNo, 60]] }));
    expect((await post(second.created[0].id, "checker")).status).toBe(200);
    expect(await apvState(apv.id)).toEqual({ paid: 100, balance: 0, status: "Paid" });
  });

  test("CVI-6 an AP beginning balance is settled only when the imported CV is posted", async () => {
    const bb = await beginning("SUP", 300);
    const r = await imported(cvRows(vno("BB"), { applies: [["AP BEGINNING", bb.ref, 120]] }));
    expect(await bbState(bb.id)).toEqual({ paid: 0, balance: 300, status: "Unpaid" });
    expect((await post(r.created[0].id)).status).toBe(200);
    expect(await bbState(bb.id)).toEqual({ paid: 120, balance: 180, status: "Partially Paid" });
  });

  test("CVI-7 the content fingerprint holds: posting a different allocation than the importer drafted is refused", async () => {
    const apv = await postedApv("SUP", 100);
    const r = await imported(cvRows(vno("FP"), { applies: [["APV", apv.voucherNo, 50]] }));
    const id = r.created[0].id;
    const b = await postBody(id);
    const changed = { ...b, lines: b.lines.map((l) => (l.debit ? { ...l, debit: 60 } : { ...l, credit: 60 })), apvApplications: [{ ...b.apvApplications[0], amount: 60 }], totalDebit: 60, totalCredit: 60 };
    const res = await request(app).put(`/api/cv/${id}`).set(as("checker")).send(changed);
    expect([res.status, res.body.code]).toEqual([409, "POSTING_CONTENT_CHANGED"]);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
  });

  test("CVI-8 competing imported Drafts may both propose payment; the first posted settles, the second cannot overpay", async () => {
    const apv = await postedApv("SUP", 100);
    const vA = vno("CP"), vB = vno("CP");
    const r = await imported([...cvRows(vA, { applies: [["APV", apv.voucherNo, 100]] }), ...cvRows(vB, { applies: [["APV", apv.voucherNo, 100]] })]);
    expect(r.created).toHaveLength(2);
    expect((await post(r.created[0].id)).status).toBe(200);
    const second = await post(r.created[1].id);
    expect(second.status).toBe(400);
    expect(await apvState(apv.id)).toEqual({ paid: 100, balance: 0, status: "Paid" });
    expect((await one("SELECT status FROM cv_headers WHERE id = ?", [r.created[1].id])).status).toBe("Draft");
  });
});

describe("preview validation (nothing is created)", () => {
  test("CVI-9 suppliers and accounts: missing / unknown / other company / customer / inactive / other-branch supplier; unknown account; tax accounts; tax columns; foreign currency", async () => {
    const before = await cvCount();
    const rows = [
      ...cvRows(vno("S"), { s: "", ap: 10 }), ...cvRows(vno("S"), { s: `${P}NOPE`, ap: 10 }), ...cvRows(vno("S"), { s: sup.SUPB.code, ap: 10 }),
      ...cvRows(vno("S"), { s: sup.CUST.code, ap: 10 }), ...cvRows(vno("S"), { s: sup.INACT.code, ap: 10 }), ...cvRows(vno("S"), { s: sup.SUPA2.code, ap: 10 }),
    ];
    const p = await previewOk("importer", csv(rows), "s.csv");
    const msgs = p.documents.map((d) => d.errors.map((e) => e.message).join(" | "));
    expect(msgs[0]).toMatch(/Supplier Code is required/);
    expect(msgs[1]).toMatch(/Supplier UAT-CVI-NOPE does not exist in this company/);
    expect(msgs[2]).toMatch(/Supplier UAT-CVI-SUPB does not exist in this company/);
    expect(msgs[3]).toMatch(/set up as CUSTOMER .* a CV requires a SUPPLIER/);
    expect(msgs[4]).toMatch(/Supplier UAT-CVI-INACT is inactive/);
    expect(msgs[5]).toMatch(/Supplier UAT-CVI-SUPA2 belongs to another branch/);
    const v1 = vno("AC"), v2 = vno("AC");
    const acc1 = await previewOk("importer", csv([
      { t: "LINE", v: v1, d: D, s: sup.SUP.code, m: "Cash", a: `${P}MISSING`, dr: 10 }, { t: "LINE", v: v1, a: acc.CASH.code, cr: 10 },
      { t: "LINE", v: v2, d: D, s: sup.SUP.code, m: "Cash", a: acc.EXP.code, dr: 100 }, { t: "LINE", v: v2, a: acc.VAT.code, dr: 12 }, { t: "LINE", v: v2, a: acc.EWT.code, cr: 1 }, { t: "LINE", v: v2, a: acc.CASH.code, cr: 111 },
    ]), "ac.csv");
    const t = errText(acc1);
    expect(t).toMatch(/Account UAT-CVI-MISSING does not exist or is not available/);
    expect(t).toMatch(/UAT-CVI-VAT is a VAT account\. VAT and withholding tax \(EWT\) cannot be imported/);
    expect(t).toMatch(/UAT-CVI-EWT is a withholding tax \(Expanded \/ Final Tax\) account/);
    const tx = await previewOk("importer", csv(cvRows(vno("TX"), { ap: 10 }).map((r, i) => ({ ...r, x: i === 0 ? ["WC158", "1.00"] : ["", ""] })), { extraHead: ["ATC Code", "EWT Amount"], extra: (r) => r.x }), "tx.csv");
    expect(allErrors(tx).map((e) => e.column)).toEqual(["ATC Code", "EWT"]);
    const fx = await previewOk("importer", csv(cvRows(vno("FX"), { ap: 10, header: { cur: "USD" } })), "fx.csv");
    expect(errText(fx)).toMatch(/Currency USD - only the base currency \(PHP\) can be imported/);
    expect(await cvCount()).toBe(before);
  });

  test("CVI-10 allocations: unknown APV, another supplier's, another branch's, a Draft APV, fully paid, over-allocation, two rows over the balance, a malformed APPLY row, totals vs the AP debit, ambiguous / foreign beginning balance", async () => {
    const own = await postedApv("SUP", 100);
    const other = await postedApv("SUP2", 100);
    const otherBranch = await postedApv("SUP", 100, { branchId: br.A2 });
    const draftV = vno("DRAFTAPV");
    await pool.query("INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, total_debit, total_credit, status, branch_id) VALUES (?, ?, ?, '', ?, 100, 100, 'Draft', ?)", [co.A, draftV, sup.SUP.id, D, br.A1]);
    const paid = await postedApv("SUP", 10);
    const paidCv = await imported(cvRows(vno("PD"), { applies: [["APV", paid.voucherNo, 10]] }));
    expect((await post(paidCv.created[0].id)).status).toBe(200);
    const dupRef = vno("BBDUP");
    await beginning("SUP", 50, { ref: dupRef });
    await beginning("SUP", 50, { ref: dupRef });
    const cases = {
      unknown: cvRows(vno("AL"), { applies: [["APV", `${P}NOPE`, 10]] }),
      otherSup: cvRows(vno("AL"), { applies: [["APV", other.voucherNo, 10]] }),
      otherBranch: cvRows(vno("AL"), { applies: [["APV", otherBranch.voucherNo, 10]] }),
      draft: cvRows(vno("AL"), { applies: [["APV", draftV, 10]] }),
      fullyPaid: cvRows(vno("AL"), { applies: [["APV", paid.voucherNo, 5]] }),
      over: cvRows(vno("AL"), { applies: [["APV", own.voucherNo, 100.01]] }),
      twoRows: cvRows(vno("AL"), { applies: [["APV", own.voucherNo, 60], ["APV", own.voucherNo, 50]] }),
      malformed: [...cvRows(vno("AL"), { ap: 10 }).slice(0, 2), { t: "APPLY", v: `${P}AL-${seq}`, to: "INVOICE", src: own.voucherNo, amt: 10, a: acc.EXP.code }],
      totals: cvRows(vno("AL"), { ap: 90, applies: [["APV", own.voucherNo, 80]] }),
      ambiguous: cvRows(vno("AL"), { applies: [["AP BEGINNING", dupRef, 10]] }),
      badType: [{ t: "PAYMENT", v: vno("AL"), d: D, s: sup.SUP.code, m: "Cash", a: acc.EXP.code, dr: 1 }, { t: "LINE", v: `${P}AL-${seq}`, a: acc.CASH.code, cr: 1 }],
    };
    const expectations = {
      unknown: /APV UAT-CVI-NOPE does not exist in this company/,
      otherSup: /belongs to another party/,
      otherBranch: /belongs to another branch/,
      draft: /is Draft and cannot be paid/,
      fullyPaid: /already fully paid/,
      over: /exceeds the outstanding balance of 100\.00/,
      twoRows: /exceeds the outstanding balance of 100\.00/,
      malformed: /Apply To "INVOICE" must be APV or AP BEGINNING[\s\S]*leave Account Code blank|leave Account Code blank[\s\S]*Apply To "INVOICE"/,
      totals: /moves 90\.00 on the Accounts Payable control account but only 80\.00 is applied/,
      ambiguous: /matches 2 beginning balance lines - it is ambiguous/,
      badType: /Row Type "PAYMENT" is not recognised/,
    };
    for (const [name, rows] of Object.entries(cases)) {
      const p = await previewOk("importer", csv(rows), `${name}.csv`);
      expect([name, p.canCommit]).toEqual([name, false]);
      expect([name, errText(p)]).toEqual([name, expect.stringMatching(expectations[name])]);
    }
  });

  test("CVI-11 payment details: incomplete check, incomplete transfer, unknown / inactive bank, check fields on cash, no method (the bank / cash credit is a warning - CVR-6)", async () => {
    const apv = await postedApv("SUP", 100);
    const ap = [["APV", apv.voucherNo, 10]];
    const cases = {
      noCheckNo: [cvRows(vno("PM"), { applies: ap, chk: "" }), /needs its check number before it can be posted/],
      noTransfer: [cvRows(vno("PM"), { m: "Bank Transfer", applies: ap }), /needs its transfer reference, transfer date before it can be posted/],
      unknownBank: [cvRows(vno("PM"), { applies: ap }).map((r, i) => (i === 0 ? { ...r, bank: `${P}NOBANK` } : r)), /Bank code UAT-CVI-NOBANK does not exist/],
      inactiveBank: [cvRows(vno("PM"), { applies: ap, bankKey: "BANKOFF" }), /bank account is not active/],
      checkOnCash: [cvRows(vno("PM"), { m: "Cash", applies: ap, bankKey: null, credit: "CASH" }).map((r, i) => (i === 0 ? { ...r, chk: "123" } : r)), /A check number does not belong to a Cash payment/],
      noMethod: [cvRows(vno("PM"), { m: "", applies: ap, bankKey: null, credit: "CASH" }), /Payment Method is required/],
    };
    for (const [name, [rows, re]] of Object.entries(cases)) {
      const p = await previewOk("importer", csv(rows), `${name}.csv`);
      expect([name, p.canCommit, errText(p)]).toEqual([name, false, expect.stringMatching(re)]);
    }
  });

  test("CVI-12 closed period, duplicate voucher numbers, posting columns", async () => {
    const apv = await postedApv("SUP", 100);
    const cl = await previewOk("importer", csv(cvRows(vno("CL"), { d: "2025-12-15", chkd: "2025-12-15", applies: [["APV", apv.voucherNo, 10]] })), "cl.csv");
    expect(errText(cl)).toMatch(/Accounting period .*2025.* is closed/i);
    const done = await imported(cvRows(vno("DUP"), { applies: [["APV", apv.voucherNo, 10]] }));
    const dupNo = done.created[0].voucherNo;
    const r1 = vno("REP");
    const dup = await previewOk("importer", csv([...cvRows(dupNo.toLowerCase(), { applies: [["APV", apv.voucherNo, 10]] }), ...cvRows(r1, { ap: 5 }).slice(0, 1), ...cvRows(vno("REP"), { ap: 5 }), ...cvRows(r1, { ap: 5 }).slice(1)]), "dup.csv");
    expect(errText(dup)).toMatch(new RegExp(`Voucher number ${dupNo.toLowerCase()} already exists for this company`, "i"));
    expect(errText(dup)).toMatch(new RegExp(`Voucher ${r1} appears again after other vouchers`));
    const st = await previewOk("importer", csv(cvRows(vno("ST"), { applies: [["APV", apv.voucherNo, 10]] }).map((r, i) => ({ ...r, x: [i === 0 ? "Posted" : "", ""] })), { extraHead: ["Status", "Posted By"], extra: (r) => r.x }), "st.csv");
    expect(errText(st)).toMatch(/Status "Posted" is not allowed - imported CVs are always saved as Draft/);
  });
});

describe("commit safety", () => {
  test("CVI-13 data changed after preview: the APV is paid by another posted CV meanwhile; the supplier deactivated - 422, nothing created", async () => {
    const apv = await postedApv("SUP", 100);
    const p = await previewOk("importer", csv(cvRows(vno("RV"), { applies: [["APV", apv.voucherNo, 100]] })), "rv.csv");
    const other = await imported(cvRows(vno("RV"), { applies: [["APV", apv.voucherNo, 100]] }));
    expect((await post(other.created[0].id)).status).toBe(200);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(JSON.stringify(c.body.details)).toMatch(/already fully paid/);
    expect(await batchCvs(p.batchId)).toHaveLength(0);
    const apv2 = await postedApv("SUP2", 50);
    const p2 = await previewOk("importer", csv(cvRows(vno("RV"), { s: sup.SUP2.code, applies: [["APV", apv2.voucherNo, 50]] })), "rv2.csv");
    await pool.query("UPDATE general_libraries SET status = 'INACTIVE' WHERE id = ?", [sup.SUP2.id]);
    try {
      expect((await commitReq("importer", p2.batchId)).status).toBe(422);
    } finally {
      await pool.query("UPDATE general_libraries SET status = 'ACTIVE' WHERE id = ?", [sup.SUP2.id]);
    }
    expect(await batchCvs(p2.batchId)).toHaveLength(0);
  });

  test("CVI-14 ownership: only the uploader confirms, another company cannot, another branch cannot read the error list", async () => {
    const p = await previewOk("importer", csv(cvRows(vno("OWN"), { ap: 5 })), "own.csv");
    expect((await commitReq("importer2", p.batchId)).body.code).toBe("IMPORT_BATCH_NOT_OWNER");
    expect((await commitReq("adminB", p.batchId)).status).toBe(404);
    expect((await request(app).get(`/api/transaction-import/cv/batches/${p.batchId}/errors.csv`).set(as("importerA2"))).status).toBe(404);
    expect((await request(app).get(`/api/transaction-import/apv/batches/${p.batchId}/errors.csv`).set(as("importer"))).status).toBe(404); // a CV batch is not an APV batch
  });

  // C2.5-2B (FS-10): bank codes stay in their company - company B (which owns
  // no configuration with that code) cannot import a CV through company A's bank.
  test("CVI-14b bank codes stay in their company: another company's bank code is refused at preview", async () => {
    const r = await previewReq("adminB", csv(cvRows(vno("XB"), { s: sup.SUPB.code, ap: 5 })), "xb.csv", { branchId: br.B1 });
    expect(r.status).toBe(200);
    expect(r.body.canCommit).toBe(false);
    expect(allErrors(r.body).map((e) => e.message).join(" ")).toMatch(new RegExp(`Bank code ${bank.BANK1.code} does not exist`));
  });

  test.each([2, 5])("CVI-15 %i simultaneous confirmations: exactly one succeeds; CVs and their applications exist once", async (n) => {
    const apv = await postedApv("SUP", 100);
    const vs = [vno("CC"), vno("CC")];
    const p = await previewOk("importer", csv([...cvRows(vs[0], { applies: [["APV", apv.voucherNo, 30]] }), ...cvRows(vs[1], { applies: [["APV", apv.voucherNo, 20]] })]), "cc.csv");
    const before = await cvCount();
    const results = await Promise.all(Array.from({ length: n }, () => commitReq("importer", p.batchId)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect([r.status, ["IMPORT_BATCH_COMMIT_IN_PROGRESS", "IMPORT_BATCH_ALREADY_COMMITTED"].includes(r.body.code)]).toEqual([409, true]);
    expect(await cvCount()).toBe(before + 2);
    const ids2 = (await batchCvs(p.batchId)).map((c) => c.id);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_applications WHERE applied_type = 'CV' AND applied_id IN (?)", [ids2])).n)).toBe(2);
    expect((await commitReq("importer", p.batchId)).body.code).toBe("IMPORT_BATCH_ALREADY_COMMITTED");
  });

  test("CVI-16 a failure mid-batch leaves no CV, line, application or CV audit row; the batch can be confirmed afterwards", async () => {
    const apv = await postedApv("SUP", 100);
    const vs = [vno("RB"), vno("RB"), vno("RB")];
    const p = await previewOk("importer", csv(vs.flatMap((v) => cvRows(v, { applies: [["APV", apv.voucherNo, 10]] }))), "rb.csv");
    const before = await cvCount();
    const real = TransactionCurrencyService.saveSnapshot;
    let calls = 0;
    const spy = jest.spyOn(TransactionCurrencyService, "saveSnapshot").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated failure on the second CV");
      return real.apply(TransactionCurrencyService, args);
    });
    try {
      expect((await commitReq("importer", p.batchId)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(await cvCount()).toBe(before);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_applications WHERE applied_type = 'CV' AND source_type = 'APV' AND source_id = ?", [apv.id])).n)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'CV' AND description LIKE ?", [`%by import batch #${p.batchId}`])).n)).toBe(0);
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("PREVIEWED");
    expect((await commitReq("importer", p.batchId)).body.createdCount).toBe(3);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
  });

  test("CVI-17 an expired preview cannot be confirmed (410) and creates nothing; hostile files are refused before staging", async () => {
    const p = await previewOk("importer", csv(cvRows(vno("EX"), { ap: 5 })), "ex.csv");
    await pool.query("UPDATE transaction_import_batches SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?", [p.batchId]);
    expect((await commitReq("importer", p.batchId)).body.code).toBe("IMPORT_BATCH_EXPIRED");
    expect((await one("SELECT status FROM transaction_import_batches WHERE id = ?", [p.batchId])).status).toBe("EXPIRED");
    const staged = async () => Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by = ?", [usr.importer.id])).n);
    const before = await staged();
    const bomb = await (await JSZip.loadAsync(await xlsx(cvRows(vno("B"), { ap: 5 })))).file("xl/media/pad.bin", Buffer.alloc(60 * 1024 * 1024, 0)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    expect((await previewReq("importer", bomb, "bomb.xlsx")).body.code).toBe("IMPORT_FILE_TOO_LARGE_UNPACKED");
    expect(await staged()).toBe(before);
    const f = await previewOk("importer", csv(cvRows(vno("FX"), { ap: 5, header: { desc: "=HYPERLINK(\"x\")" } })), "f.csv");
    expect(errText(f)).toMatch(/starts like a spreadsheet formula/);
  });
});

describe("Phase 5B.2A - zero / one branch, competing allocations, bank / cash compatibility", () => {
  // an APV in company C / D through the real routes (importer drafts, checker posts)
  async function companyApv(company, supKey, amount, maker, checker, branchId) {
    const v = vno(`APV${company}`);
    const body = { voucherNo: v, transactionDate: D, dueDate: D, referenceNo: v, description: "UAT-CVI", status: "Draft",
      supplierId: sup[supKey].id, supplierName: sup[supKey].name, currency: { companyId: co[company] }, ...(branchId ? { branchId } : {}),
      lines: [{ accountId: acc.EXP.id, accountCode: acc.EXP.code, accountTitle: "x", particulars: "x", debit: amount, credit: 0 }, { accountId: acc.AP.id, accountCode: acc.AP.code, accountTitle: "x", particulars: "x", debit: 0, credit: amount }],
      totalDebit: amount, totalCredit: amount };
    const c = await request(app).post("/api/apv").set(as(maker)).send(body);
    if (c.status !== 200) throw new Error(`apv ${c.status} ${JSON.stringify(c.body)}`);
    const p = await request(app).put(`/api/apv/${c.body.id}`).set(as(checker)).send({ ...body, status: "Posted" });
    if (p.status !== 200) throw new Error(`apv post ${p.status} ${JSON.stringify(p.body)}`);
    return { id: c.body.id, voucherNo: v };
  }
  const previewAs = async (who, rows, fields = {}) => {
    const r = await previewReq(who, csv(rows), "z.csv", fields);
    if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  async function postAs(id, who, companyKey) {
    const r = await request(app).get(`/api/cv/${id}?companyId=${co[companyKey]}`).set(as(who));
    const b = r.body;
    return request(app).put(`/api/cv/${id}`).set(as(who)).send({
      voucherNo: b.voucherNo, payeeId: b.payeeId, payeeName: b.payeeName, transactionDate: b.transactionDate, referenceNo: b.referenceNo, description: b.description,
      paymentMethod: b.paymentMethod, bankAccountId: b.bankAccountId, checkNo: b.checkNo, checkDate: b.checkDate, paymentReference: b.paymentReference, paymentDate: b.paymentDate,
      lines: b.lines.map((l) => ({ accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, genName: l.genName, debit: Number(l.foreignDebit ?? l.debit), credit: Number(l.foreignCredit ?? l.credit) })),
      apvApplications: (b.applications || []).map((a) => ({ sourceType: a.sourceType, sourceId: a.sourceId, amount: Number(a.foreignAmountApplied ?? a.amount), applicationDate: a.applicationDate })),
      totalDebit: Number(b.totalDebit), totalCredit: Number(b.totalCredit), currency: { companyId: co[companyKey] }, status: "Posted",
    });
  }

  test("CVR-1 zero-branch company: valid allocations are PRE-CHECKED at preview (open amount shown), import as a Draft, settle only when posted", async () => {
    const apv = await companyApv("C", "SUPC", 100, "importerC", "checkerC");
    expect((await one("SELECT branch_id FROM apv_headers WHERE id = ?", [apv.id])).branch_id).toBeNull();
    const p = await previewAs("importerC", cvRows(vno("Z"), { s: sup.SUPC.code, applies: [["APV", apv.voucherNo, 60]] }));
    expect([p.canCommit, p.branch, p.documents[0].allocations[0].openAmount]).toEqual([true, null, 100]);
    const c = await commitReq("importerC", p.batchId);
    expect(c.status).toBe(200);
    const cv = await one("SELECT status, branch_id, created_by FROM cv_headers WHERE id = ?", [c.body.created[0].id]);
    expect([cv.status, cv.branch_id, cv.created_by]).toEqual(["Draft", null, usr.importerC.id]);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect((await postAs(c.body.created[0].id, "importerC", "C")).status).toBe(403); // the importer cannot post it
    expect((await postAs(c.body.created[0].id, "checkerC", "C")).status).toBe(200);
    expect(await apvState(apv.id)).toEqual({ paid: 60, balance: 40, status: "Partially Paid" });
  });

  test("CVR-2 zero-branch company: invalid allocations are refused AT PREVIEW - over the balance, another supplier's, a Draft APV, another company's, a branch-owned document", async () => {
    const apv = await companyApv("C", "SUPC", 100, "importerC", "checkerC");
    const other = await companyApv("C", "SUPC2", 100, "importerC", "checkerC");
    const draftV = vno("CDRAFT");
    await pool.query("INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, '', ?, 100, 100, 'Draft')", [co.C, draftV, sup.SUPC.id, D]);
    const branched = vno("CBRANCHED"); // a document carrying a branch in a company without branches (corrupt / foreign data)
    await pool.query("INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, total_debit, total_credit, status, payment_status, balance_amount, branch_id) VALUES (?, ?, ?, '', ?, 100, 100, 'Posted', 'Unpaid', 100, ?)", [co.C, branched, sup.SUPC.id, D, br.A1]);
    const companyA = await postedApv("SUP", 100);
    const cases = {
      over: [apv.voucherNo, 100.5, /exceeds the outstanding balance of 100\.00/],
      otherSupplier: [other.voucherNo, 10, /belongs to another party/],
      draft: [draftV, 10, /is Draft and cannot be paid/],
      otherCompany: [companyA.voucherNo, 10, /does not exist in this company/],
      branched: [branched, 10, /belongs to a branch, but this company-level payment has none/],
    };
    for (const [name, [ref, amt, re]] of Object.entries(cases)) {
      const p = await previewAs("importerC", cvRows(vno("ZI"), { s: sup.SUPC.code, applies: [["APV", ref, amt]] }));
      expect([name, p.canCommit, errText(p)]).toEqual([name, false, expect.stringMatching(re)]);
    }
  });

  test("CVR-3 zero-branch preview / commit consistency: the APV paid by another posted CV after the preview -> 422, nothing created", async () => {
    const apv = await companyApv("C", "SUPC", 50, "importerC", "checkerC");
    const p = await previewAs("importerC", cvRows(vno("ZR"), { s: sup.SUPC.code, applies: [["APV", apv.voucherNo, 50]] }));
    const other = await previewAs("importerC", cvRows(vno("ZR"), { s: sup.SUPC.code, applies: [["APV", apv.voucherNo, 50]] }));
    const oc = await commitReq("importerC", other.batchId);
    expect((await postAs(oc.body.created[0].id, "checkerC", "C")).status).toBe(200);
    const c = await commitReq("importerC", p.batchId);
    expect([c.status, c.body.code]).toEqual([422, "IMPORT_VALIDATION_FAILED"]);
    expect(await batchCvs(p.batchId)).toHaveLength(0);
  });

  test("CVR-4 one-branch company: the branch is resolved automatically and allocations are pre-checked in it", async () => {
    const apv = await companyApv("D", "SUPD", 80, "importerD", "checkerD", br.D1);
    const p = await previewAs("importerD", cvRows(vno("ONE"), { s: sup.SUPD.code, applies: [["APV", apv.voucherNo, 80]] }));
    expect([p.canCommit, p.branch && p.branch.id, p.documents[0].allocations[0].openAmount]).toEqual([true, br.D1, 80]);
    const c = await commitReq("importerD", p.batchId);
    expect((await one("SELECT branch_id FROM cv_headers WHERE id = ?", [c.body.created[0].id])).branch_id).toBe(br.D1);
  });

  test("CVR-5 competing CVs in one file: a warning names the document, the vouchers and the amounts; the Drafts are still importable; within the balance no warning", async () => {
    const apv = await postedApv("SUP", 100);
    const bb = await beginning("SUP", 50);
    const vA = vno("CW"), vB = vno("CW"), vC = vno("CW");
    const p = await previewOk("importer", csv([
      ...cvRows(vA, { applies: [["APV", apv.voucherNo, 70], ["AP BEGINNING", bb.ref, 30]] }),
      ...cvRows(vB, { applies: [["APV", apv.voucherNo, 60]] }),
      ...cvRows(vC, { applies: [["AP BEGINNING", bb.ref, 20]] }),
    ]), "cw.csv");
    expect(p.canCommit).toBe(true);
    const apvWarn = p.warnings.find((w) => w.includes(`APV ${apv.voucherNo}`));
    expect(apvWarn).toMatch(new RegExp(`CVs ${vA} \\(70\\.00\\), ${vB} \\(60\\.00\\) propose 130\\.00 together, but only 100\\.00 is open`));
    expect(apvWarn).toMatch(/only allocations that still fit when each CV is posted will settle/);
    expect(p.warnings.some((w) => w.includes(`AP beginning balance ${bb.ref}`))).toBe(false); // 30 + 20 = 50, fits
    const docA = p.documents.find((d) => d.voucherNo === vA);
    expect([docA.allocations.map((a) => a.competing), docA.warnings.length]).toEqual([[true, false], 1]);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.createdCount]).toEqual([200, 3]);
    expect(await apvState(apv.id)).toEqual({ paid: 0, balance: 100, status: "Unpaid" }); // a preview / Draft never settles
    expect((await post(c.body.created[0].id)).status).toBe(200); // A: 70 settles
    expect((await post(c.body.created[1].id)).status).toBe(400); // B: 60 no longer fits (30 open)
    expect(await apvState(apv.id)).toEqual({ paid: 70, balance: 30, status: "Partially Paid" });
    // competing on a beginning balance too
    const bb2 = await beginning("SUP", 40);
    const p2 = await previewOk("importer", csv([...cvRows(vno("CB"), { applies: [["AP BEGINNING", bb2.ref, 40]] }), ...cvRows(vno("CB"), { applies: [["AP BEGINNING", bb2.ref, 40]] })]), "cb.csv");
    expect([p2.canCommit, p2.warnings.some((w) => w.includes(`AP beginning balance ${bb2.ref}`) && /propose 80\.00 together, but only 40\.00 is open/.test(w))]).toEqual([true, true]);
  });

  test("CVR-6 bank / cash: the CV form and backend accept a CV that does not credit the bank's account - the import warns instead of refusing; a cash CV without a cash account likewise", async () => {
    const apv = await postedApv("SUP", 100);
    // the backend (CV form path) accepts it
    const formRes = await request(app).post("/api/cv").set(as("importer")).send({
      voucherNo: vno("FORM"), payeeId: sup.SUP.id, payeeName: sup.SUP.name, transactionDate: D, referenceNo: "R", description: "x", status: "Draft",
      paymentMethod: "Check", bankAccountId: bank.BANK1.id, checkNo: "1", checkDate: D, currency: { companyId: co.A }, branchId: br.A1,
      lines: [{ accountId: acc.AP.id, accountCode: acc.AP.code, accountTitle: "x", particulars: "x", debit: 10, credit: 0 }, { accountId: acc.PLAIN.id, accountCode: acc.PLAIN.code, accountTitle: "x", particulars: "x", debit: 0, credit: 10 }],
      apvApplications: [{ sourceType: "APV", sourceId: apv.id, amount: 10, applicationDate: D }], totalDebit: 10, totalCredit: 10,
    });
    expect(formRes.status).toBe(200);
    const wrongBank = await previewOk("importer", csv(cvRows(vno("BW"), { applies: [["APV", apv.voucherNo, 10]], credit: "BANK2COA" })), "bw.csv");
    expect([wrongBank.canCommit, wrongBank.documents[0].warnings.map((w) => w.message).join(" ")]).toEqual([true, expect.stringMatching(/does not credit bank UAT-CVI-BANK1's Chart of Accounts account/)]);
    const cashPlain = await previewOk("importer", csv(cvRows(vno("CP"), { m: "Cash", bankKey: null, applies: [["APV", apv.voucherNo, 10]], credit: "PLAIN" })), "cp.csv");
    expect([cashPlain.canCommit, cashPlain.documents[0].warnings.map((w) => w.message).join(" ")]).toEqual([true, expect.stringMatching(/credits no cash or bank account/)]);
    const fine = await previewOk("importer", csv(cvRows(vno("OK"), { applies: [["APV", apv.voucherNo, 10]] })), "ok.csv");
    expect([fine.canCommit, fine.documents[0].warnings]).toEqual([true, []]);
    expect((await commitReq("importer", wrongBank.batchId)).status).toBe(200);
  });
});

describe("bulk posting (last: it posts every eligible Draft of the company)", () => {
  test("CVI-18 bulk posting cannot bypass the safeguards: the importer's own CVs are skipped; for a checker, of two competing imported Drafts only one settles", async () => {
    const apv = await postedApv("SUP", 100);
    const r = await imported([...cvRows(vno("BK"), { applies: [["APV", apv.voucherNo, 100]] }), ...cvRows(vno("BK"), { applies: [["APV", apv.voucherNo, 100]] })]);
    const own = await request(app).post("/api/posting/post").set(as("importer")).send({ scope: "ap", companyId: co.A });
    expect(own.status).toBe(200);
    expect((await q("SELECT status FROM cv_headers WHERE id IN (?)", [r.created.map((c) => c.id)])).map((x) => x.status)).toEqual(["Draft", "Draft"]);
    const bulk = await request(app).post("/api/posting/post").set(as("checker")).send({ scope: "ap", companyId: co.A });
    expect(bulk.status).toBe(200);
    expect(bulk.body.settlementBlockedCount).toBeGreaterThanOrEqual(1);
    const statuses = (await q("SELECT status FROM cv_headers WHERE id IN (?) ORDER BY id", [r.created.map((c) => c.id)])).map((x) => x.status);
    expect(statuses).toEqual(["Posted", "Draft"]);
    expect(await apvState(apv.id)).toEqual({ paid: 100, balance: 0, status: "Paid" });
    const payables = await request(app).get(`/api/reports/ap-payables-and-payments?partyId=${sup.SUP.id}&from=2026-01-01&to=2026-12-31&companyId=${co.A}`).set(as("checker"));
    expect(payables.status).toBe(200);
  });
});
