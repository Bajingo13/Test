// ALAS hotfix - General Library party types on the AR and AP sides.
//
//   CUSTOMER  AR only           SUPPLIER  AP only
//   BRANCH / OTHER / EMPLOYEE / AFFILIATE  AR and AP
//   Debit / Credit Memo: CUSTOMER or SUPPLIER only (unchanged - the memo's
//   party type routes it to AR or AP)
//
// Every selection surface that decides this is exercised: transaction saves
// (Invoice, OR, Quotation, APV, Check Voucher, PO), Debit / Credit Memo, RFP
// (lookups + save), AR Billings & Collections and AP Payables & Payments,
// AR / AP beginning balance template and import preview. Inactive parties,
// another company's party and direct API calls are refused as before.
// Local test database only.
const bcrypt = require("bcryptjs");
const request = require("supertest");
const ExcelJS = require("exceljs");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const PartyEligibility = require("../services/partyEligibility");
const { getArBillingsAndCollections } = require("../services/ArBillingsCollectionsService");
const { getApPayablesAndPayments } = require("../services/ApListOfPayablesPaymentsService");

jest.setTimeout(240000);

const P = "alpe-";
const ACC = "ALPE-";
let A, B, token, userId, curA;
const party = {};
const acc = {};
let seq = 0;
const auth = () => ({ Authorization: `Bearer ${token}` });

const TYPES = { CUS: "CUSTOMER", SUP: "SUPPLIER", BRA: "BRANCH", OTH: "OTHER", EMP: "EMPLOYEE", AFF: "AFFILIATE" };
const AR_OK = ["CUS", "BRA", "OTH", "EMP", "AFF"];
const AP_OK = ["SUP", "BRA", "OTH", "EMP", "AFF"];

async function mkAccount(key, cls, validations = []) {
  const [r] = await pool.execute("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, ?)", [`${ACC}${key}`, `ALPE ${key}`, cls]);
  for (const v of validations) await pool.execute("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, v]);
  acc[key] = { accountId: r.insertId, accountCode: `${ACC}${key}`, accountTitle: `ALPE ${key}` };
}
async function mkParty(key, companyId, type, status = "ACTIVE") {
  const [r] = await pool.execute("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, ?)", [companyId, `${P}${key}`, type, `ALPE ${key}`, status]);
  party[key] = { id: r.insertId, code: `${P}${key}`, name: `ALPE ${key}`, type };
}
const L = (key, debit, credit) => ({ ...acc[key], particulars: key, genRef: "", genName: "", debit, credit });
const MODULES = {
  INV: { side: "AR", path: "/api/invoices", table: "invoice_headers", col: "customer_id", lines: () => [L("BANK", 100, 0), L("REV", 0, 100)], extra: { invoiceType: "Standard" } },
  OR: { side: "AR", path: "/api/or", table: "or_headers", col: "customer_id", lines: () => [L("BANK", 100, 0), L("REV", 0, 100)], extra: { paymentMethod: "Cash" } },
  APV: { side: "AP", path: "/api/apv", table: "apv_headers", col: "supplier_id", lines: () => [L("EXP", 100, 0), L("BANK", 0, 100)] },
  CV: { side: "AP", path: "/api/cv", table: "cv_headers", col: "payee_id", lines: () => [L("EXP", 100, 0), L("BANK", 0, 100)], extra: { paymentMethod: "Cash" } },
  PO: { side: "AP", path: "/api/purchase-orders", table: "purchase_order_headers", col: "supplier_id", lines: () => [L("EXP", 100, 0), L("BANK", 0, 100)] },
};
function body(mod, partyKey) {
  const m = MODULES[mod];
  const p = partyKey ? party[partyKey] : null;
  return {
    voucherNo: `${P}${mod}-${++seq}`, transactionDate: "2097-06-10", dueDate: "2097-06-10", referenceNo: `${P}${mod}-${seq}`, description: "alpe", status: "Draft",
    ...(p ? { supplierId: p.id, supplierName: p.name, customerId: p.id, customerName: p.name, payeeId: p.id, payeeName: p.name, partyId: p.id, partyName: p.name, partyType: p.type } : {}),
    lines: m.lines(), totalDebit: 100, totalCredit: 100, currency: { companyId: A }, ...(m.extra || {}),
  };
}
const count = async (table) => (await pool.execute(`SELECT COUNT(*) n FROM ${table} WHERE company_id = ?`, [A]))[0][0].n;

beforeAll(async () => {
  assertNotProductionDatabase();
  A = (await pool.execute("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}A`]))[0].insertId;
  B = (await pool.execute("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}B`]))[0].insertId;
  curA = (await pool.execute("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [A]))[0].insertId;
  await mkAccount("BANK", "ASSET", ["BANK / CASH"]);
  await mkAccount("REV", "INCOME");
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("ARC", "ASSET", ["AR CODE"]);
  await mkAccount("APC", "LIABILITY", ["AP CODE"]);
  for (const [k, t] of Object.entries(TYPES)) await mkParty(k, A, t);
  await mkParty("OTH-OFF", A, "OTHER", "INACTIVE");
  await mkParty("BRA-OFF", A, "BRANCH", "INACTIVE");
  await mkParty("BRA-B", B, "BRANCH");
  await mkParty("OTH-B", B, "OTHER");
  const hash = await bcrypt.hash("AlpePass!1", 10);
  userId = (await pool.execute("INSERT INTO users (username, password, role_id, status) VALUES (?, ?, (SELECT id FROM roles WHERE code = 'ADMIN'), 'ACTIVE')", [`${P}admin`, hash]))[0].insertId;
  await pool.execute("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [userId, A]);
  const res = await request(app).post("/api/login").send({ username: `${P}admin`, password: "AlpePass!1" });
  token = res.body.token;
});

afterAll(async () => {
  try {
    for (const [lines, fk, hdr] of [["invoice_lines", "invoice_id", "invoice_headers"], ["or_lines", "or_id", "or_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"], ["purchase_order_lines", "po_id", "purchase_order_headers"], ["memo_lines", "memo_id", "memo_headers"], ["quotation_lines", "quotation_id", "quotation_headers"], ["rfp_lines", "rfp_id", "rfp_headers"]]) {
      await pool.query(`DELETE ln FROM ${lines} ln JOIN ${hdr} h ON h.id = ln.${fk} WHERE h.company_id IN (?)`, [[A, B]]).catch(() => {});
    }
    await pool.query("DELETE FROM invoice_verifications WHERE invoice_id IN (SELECT id FROM invoice_headers WHERE company_id IN (?))", [[A, B]]).catch(() => {});
    await pool.query("DELETE FROM rfp_status_history WHERE rfp_id IN (SELECT id FROM rfp_headers WHERE company_id IN (?))", [[A, B]]).catch(() => {});
    for (const t of ["invoice_headers", "or_headers", "apv_headers", "cv_headers", "purchase_order_headers", "memo_headers", "quotation_headers", "rfp_headers", "beginning_balance_import_batches", "transaction_tax_entries", "transaction_currency_snapshots", "audit_logs", "general_libraries", "currencies"]) {
      await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [[A, B]]).catch(() => {});
    }
    await pool.query("DELETE FROM audit_logs WHERE user_id = ?", [userId]);
    await pool.query("DELETE FROM user_companies WHERE user_id = ?", [userId]);
    await pool.query("DELETE FROM users WHERE id = ?", [userId]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [[A, B]]);
    await pool.query(`DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE '${ACC}%')`);
    await pool.query(`DELETE FROM chart_of_accounts WHERE code LIKE '${ACC}%'`);
  } finally {
    await pool.end();
  }
});

describe("the rule (services/partyEligibility.js)", () => {
  test.each([
    ["CUSTOMER", true, false], ["SUPPLIER", false, true], ["BRANCH", true, true], ["OTHER", true, true],
    ["EMPLOYEE", true, true], ["AFFILIATE", true, true], ["branch", true, true], ["", false, false], [null, false, false],
  ])("%s -> AR %s, AP %s", (type, ar, ap) => {
    expect(PartyEligibility.isPartyTypeAllowed("AR", type)).toBe(ar);
    expect(PartyEligibility.isPartyTypeAllowed("AP", type)).toBe(ap);
  });
  test("an unknown ledger is a programming error, never a silent allow", () => {
    expect(() => PartyEligibility.isPartyTypeAllowed("XX", "BRANCH")).toThrow();
    expect(() => PartyEligibility.partyTypeSql("AR", "x; DROP")).toThrow();
  });
});

describe.each(Object.keys(MODULES))("%s save - every General Library type", (mod) => {
  const m = MODULES[mod];
  const okKeys = m.side === "AR" ? AR_OK : AP_OK;
  test.each(Object.keys(TYPES))("%s", async (key) => {
    const before = await count(m.table);
    const res = await request(app).post(m.path).set(auth()).send(body(mod, key));
    if (okKeys.includes(key)) {
      expect(res.status).toBe(200);
      const [[row]] = await pool.execute(`SELECT ${m.col} AS pid FROM ${m.table} WHERE id = ?`, [res.body.id]);
      expect(row.pid).toBe(party[key].id);
    } else {
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PARTY_TYPE_NOT_ALLOWED");
      expect(await count(m.table)).toBe(before);
    }
  });
  test("inactive BRANCH / OTHER -> 400 PARTY_INACTIVE (existing rule), nothing saved", async () => {
    const before = await count(m.table);
    for (const key of ["OTH-OFF", "BRA-OFF"]) {
      const res = await request(app).post(m.path).set(auth()).send(body(mod, key));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PARTY_INACTIVE");
    }
    expect(await count(m.table)).toBe(before);
  });
  test("another company's BRANCH / OTHER party by direct API -> 400 PARTY_NOT_FOUND", async () => {
    for (const key of ["BRA-B", "OTH-B"]) {
      const res = await request(app).post(m.path).set(auth()).send(body(mod, key));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PARTY_NOT_FOUND");
    }
  });
});

describe("Quotation (AR)", () => {
  const q = (key) => request(app).post("/api/quotations").set(auth()).send({
    companyId: A, customerId: party[key].id, customerName: party[key].name, quotationDate: "2097-06-10", expirationDate: "2097-07-10",
    status: "Draft", lines: [{ lineType: "item", description: "Service", quantity: 1, unitPrice: 100, amount: 100 }],
  });
  test.each(Object.keys(TYPES))("%s", async (key) => {
    const res = await q(key);
    if (AR_OK.includes(key)) expect(res.status).toBe(200);
    else expect(res.body.code).toBe("PARTY_TYPE_NOT_ALLOWED");
  });
});

describe("Debit / Credit Memo - unchanged (CUSTOMER or SUPPLIER; the type routes the memo)", () => {
  const memo = (path, key) => request(app).post(path).set(auth()).send({
    voucherNo: `${P}M-${++seq}`, transactionDate: "2097-06-10", referenceNo: `${P}M-${seq}`, description: "alpe", status: "Draft",
    partyId: party[key].id, partyName: party[key].name, partyType: "CUSTOMER", lines: [L("BANK", 100, 0), L("REV", 0, 100)], totalDebit: 100, totalCredit: 100, currency: { companyId: A },
  });
  test.each([["/api/debit-memos"], ["/api/credit-memos"]])("%s", async (path) => {
    expect((await memo(path, "CUS")).status).toBe(200);
    expect((await memo(path, "SUP")).status).toBe(200);
    for (const key of ["BRA", "OTH", "EMP", "AFF"]) {
      const res = await memo(path, key);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("PARTY_TYPE_NOT_ALLOWED");
    }
  });
});

describe("Request for Payment (AP)", () => {
  const rfp = (key) => request(app).post("/api/rfp").set(auth()).send({
    companyId: A, rfpDate: "2097-06-10", supplierId: party[key].id, purpose: "alpe payment", requestedPaymentDate: "2097-06-20", currencyId: curA,
    lines: [{ description: "Fee", grossAmount: "100.00" }],
  });
  test("lookups list every AP-eligible active party of this company (no customer, no inactive, no other company)", async () => {
    const res = await request(app).get("/api/rfp/lookups").query({ companyId: A }).set(auth());
    expect(res.status).toBe(200);
    const codes = res.body.suppliers.map((s) => s.code).filter((c) => c.startsWith(P)).sort();
    expect(codes).toEqual(AP_OK.map((k) => `${P}${k}`).sort());
  });
  test.each(Object.keys(TYPES))("save with %s", async (key) => {
    const res = await rfp(key);
    if (AP_OK.includes(key)) expect([200, 201]).toContain(res.status);
    else expect(res.status).toBe(400);
  });
});

describe("AR Billings & Collections / AP Payables & Payments party scope", () => {
  test.each(Object.keys(TYPES))("%s requested explicitly", async (key) => {
    const ar = await getArBillingsAndCollections({ from: "2097-01-01", to: "2097-12-31", companyId: A, partyId: party[key].id });
    const ap = await getApPayablesAndPayments({ from: "2097-01-01", to: "2097-12-31", companyId: A, partyId: party[key].id });
    expect(ar.customers.length).toBe(AR_OK.includes(key) ? 1 : 0);
    expect(ap.suppliers.length).toBe(AP_OK.includes(key) ? 1 : 0);
  });
  test("another company's party is never in scope", async () => {
    const ar = await getArBillingsAndCollections({ from: "2097-01-01", to: "2097-12-31", companyId: A, partyId: party["BRA-B"].id });
    expect(ar.customers).toEqual([]);
  });
});

describe("AR / AP beginning balances", () => {
  async function templateCodes(module) {
    const res = await request(app).get(`/api/beginning-balances/${module}/template`).query({ format: "xlsx", companyId: A }).set(auth()).buffer(true)
      .parse((r, cb) => { const chunks = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks))); });
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    const found = new Set();
    wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => { const v = String(c.value ?? ""); if (v.startsWith(P)) found.add(v); })));
    return [...found].sort();
  }
  test("template party lists: AR = every non-supplier, AP = every non-customer (this company only)", async () => {
    const all = (keys) => keys.flatMap((k) => [`${P}${k}`]).concat(keys.includes("BRA") ? [`${P}BRA-OFF`] : []).concat(keys.includes("OTH") ? [`${P}OTH-OFF`] : []).sort();
    expect(await templateCodes("ar")).toEqual(all(AR_OK));
    expect(await templateCodes("ap")).toEqual(all(AP_OK));
  });
  async function preview(module, keys) {
    const flag = module === "ar" ? acc.ARC.accountCode : acc.APC.accountCode;
    const csv = ["Party Code,Account Code,Balance Date,Due Date,Original Amount,Document Number"]
      .concat(keys.map((k, i) => `${party[k].code},${flag},2097-01-01,2097-02-01,100.00,${P}${module}-${k}-${i}`)).join("\n");
    return request(app).post(`/api/beginning-balances/${module}/import/preview`).query({ companyId: A }).field("companyId", String(A)).set(auth())
      .attach("file", Buffer.from(csv), `${P}${module}.csv`);
  }
  test.each([["ar"], ["ap"]])("%s import preview resolves exactly the eligible party types (row by row)", async (module) => {
    const keys = Object.keys(TYPES).concat(["BRA-B"]);
    const res = await preview(module, keys);
    expect(res.status).toBe(200);
    const okKeys = module === "ar" ? AR_OK : AP_OK;
    const rows = res.body.rows;
    expect(rows).toHaveLength(keys.length);
    const partyMissing = (r) => (r.errors || []).some((e) => /does not exist in General Libraries/.test(JSON.stringify(e)));
    const verdicts = keys.map((k, i) => [k, partyMissing(rows[i]), rows[i].status]);
    for (const [k, missing] of verdicts) expect([k, missing]).toEqual([k, !okKeys.includes(k)]);
    // nothing written: a preview batch only
    const table = module === "ar" ? "ar_beginning_balances" : "ap_beginning_balances";
    const [[n]] = await pool.query(`SELECT COUNT(*) n FROM ${table} WHERE company_id = ?`, [A]).catch(() => [[{ n: 0 }]]);
    expect(n.n).toBe(0);
  });
});
