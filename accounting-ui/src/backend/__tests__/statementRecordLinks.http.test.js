// Phase C2.4e - AR / AP Statement of Accounts rows carry the genuine record
// behind each row ({ documentModule, transactionId }) and the response carries
// the company's base currency (display metadata). Additive only: the statement
// queries, permissions, company / party checks and amounts are unchanged.
const bcrypt = require("bcryptjs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const { documentRef, DOCUMENT_MODULES } = require("../services/statementDocumentRef");

jest.setTimeout(120000);

const P = "SRL-"; // every fixture is tagged with this prefix
let coA, coB, adminId, adminToken;
let custA, suppA, custB;
const ids = {};
const bbHeaders = [];

async function login(username, password) {
  const res = await request(app).post("/api/login").send({ username, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return res.body.token;
}
const ins = async (sql, params) => (await pool.execute(sql, params))[0].insertId;
const party = (co, code, type) => ins("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')", [co, `${P}${code}`, type, `${P}${code} name`]);

beforeAll(async () => {
  assertNotProductionDatabase();
  coA = await ins("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}Co A`]);
  coB = await ins("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}Co B`]);
  // company A has a configured base currency; company B has none
  await pool.execute(
    `INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, symbol_position, space_after_symbol, decimal_places, decimal_separator, thousand_separator, is_base_currency, is_active)
     VALUES (?, 'SGD', 'Singapore Dollar', 'S$', 'BEFORE', 0, 2, '.', ',', 1, 1)`,
    [coA]
  );
  const hash = await bcrypt.hash("SrlPass!1", 10);
  adminId = await ins("INSERT INTO users (username, password, role_id, status) VALUES (?, ?, 2, 'ACTIVE')", [`${P}admin`.toLowerCase(), hash]);
  await pool.execute("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [adminId, coA]);
  adminToken = await login(`${P}admin`.toLowerCase(), "SrlPass!1");

  custA = await party(coA, "CUST-A", "CUSTOMER");
  suppA = await party(coA, "SUPP-A", "SUPPLIER");
  custB = await party(coB, "CUST-B", "CUSTOMER");

  // ---- AR (company A) ----
  ids.inv = await ins(
    `INSERT INTO invoice_headers (company_id, voucher_no, customer_id, customer_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
     VALUES (?, ?, ?, 'c', '2026-08-05', '2026-09-05', 500, 500, 0, 500, 'Unpaid', 'Posted')`,
    [coA, `${P}INV-1`, custA]
  );
  ids.or = await ins(
    "INSERT INTO or_headers (company_id, voucher_no, customer_id, customer_name, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, 'c', '2026-08-10', 200, 200, 'Posted')",
    [coA, `${P}OR-1`, custA]
  );
  const memo = (type, partyId, partyType, no, date) => ins(
    "INSERT INTO memo_headers (company_id, voucher_no, memo_type, party_id, party_name, party_type, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'p', ?, ?, 50, 50, 'Posted')",
    [coA, `${P}${no}`, type, partyId, partyType, date]
  );
  ids.dm = await memo("DEBIT", custA, "CUSTOMER", "DM-1", "2026-08-12");
  ids.cm = await memo("CREDIT", custA, "CUSTOMER", "CM-1", "2026-08-13");
  // a reversed credit memo: its reversal is a Posted JV (memoReversalSql)
  ids.cmRevJv = await ins(
    "INSERT INTO jv_headers (company_id, voucher_no, transaction_date, status, source_module, source_reference_id) VALUES (?, ?, '2026-08-20', 'Posted', 'MEMO_REVERSAL', ?)",
    [coA, `${P}JV-MREV`, ids.cm]
  );
  const bbAr = await ins("INSERT INTO arap_beginning_balance_headers (company_id, balance_type, balance_date, status) VALUES (?, 'AR', '2026-08-01', 'Posted')", [coA]);
  bbHeaders.push(bbAr);
  await pool.execute("INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_name, reference_no, debit, credit) VALUES (?, ?, 'c', ?, 100, 0)", [bbAr, custA, `${P}BB-AR`]);

  // ---- AP (company A) ----
  ids.apv = await ins(
    "INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, due_date, total_debit, total_credit, status) VALUES (?, ?, ?, 's', '2026-08-05', '2026-09-05', 300, 300, 'Posted')",
    [coA, `${P}APV-1`, suppA]
  );
  ids.cv = await ins(
    "INSERT INTO cv_headers (company_id, voucher_no, payee_id, payee_name, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, 's', '2026-08-08', 120, 120, 'Posted')",
    [coA, `${P}CV-1`, suppA]
  );
  ids.apvRevJv = await ins(
    "INSERT INTO jv_headers (company_id, voucher_no, transaction_date, status, source_module, source_reference_id) VALUES (?, ?, '2026-08-25', 'Posted', 'APV_REVERSAL', ?)",
    [coA, `${P}JV-APVREV`, ids.apv]
  );
  ids.apDm = await memo("DEBIT", suppA, "SUPPLIER", "APDM-1", "2026-08-14");
  const bbAp = await ins("INSERT INTO arap_beginning_balance_headers (company_id, balance_type, balance_date, status) VALUES (?, 'AP', '2026-08-01', 'Posted')", [coA]);
  bbHeaders.push(bbAp);
  await pool.execute("INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_name, reference_no, debit, credit) VALUES (?, ?, 's', ?, 0, 80)", [bbAp, suppA, `${P}BB-AP`]);

  // company B document (never visible to the company A user)
  ids.invB = await ins(
    `INSERT INTO invoice_headers (company_id, voucher_no, customer_id, customer_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
     VALUES (?, ?, ?, 'c', '2026-08-05', '2026-09-05', 900, 900, 0, 900, 'Unpaid', 'Posted')`,
    [coB, `${P}INV-B`, custB]
  );
});

afterAll(async () => {
  for (const t of ["invoice_headers", "or_headers", "memo_headers", "apv_headers", "cv_headers", "jv_headers"]) await pool.query(`DELETE FROM ${t} WHERE voucher_no LIKE ?`, [`${P}%`]);
  for (const h of bbHeaders) {
    await pool.query("DELETE FROM arap_beginning_balance_lines WHERE header_id = ?", [h]);
    await pool.query("DELETE FROM arap_beginning_balance_headers WHERE id = ?", [h]);
  }
  await pool.query("DELETE FROM general_libraries WHERE code LIKE ?", [`${P}%`]);
  await pool.query("DELETE FROM currencies WHERE company_id IN (?, ?)", [coA, coB]);
  await pool.query("DELETE FROM user_companies WHERE user_id = ?", [adminId]);
  await pool.query("DELETE FROM audit_logs WHERE user_id = ?", [adminId]);
  await pool.query("DELETE FROM users WHERE id = ?", [adminId]);
  await pool.query("DELETE FROM companies WHERE id IN (?, ?)", [coA, coB]);
  await pool.end();
});

const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const stmt = (kind, partyId, companyId) =>
  request(app).get(`/api/reports/${kind}-statement-of-accounts`).query({ partyId, companyId, from: "2026-08-01", to: "2026-08-31" }).set(auth());
const byRef = (rows) => Object.fromEntries(rows.map((r) => [r.referenceNo, r]));

describe("statementDocumentRef (unit)", () => {
  test("every UNION branch's source_type maps to its record type; beginning balances have none", () => {
    expect(DOCUMENT_MODULES).toEqual({ INV: "INV", OR: "OR", APV: "APV", CV: "CV", "DEBIT MEMO": "DM", "CREDIT MEMO": "CM", "DEBIT MEMO REVERSAL": "JV", "CREDIT MEMO REVERSAL": "JV", "APV REVERSAL": "JV", "CV REVERSAL": "JV" });
    expect(documentRef("INV", 7)).toEqual({ documentModule: "INV", transactionId: 7 });
    expect(documentRef("credit memo reversal", "12")).toEqual({ documentModule: "JV", transactionId: 12 });
    for (const bad of [["AR BEGINNING", 3], ["AP BEGINNING", null], ["INV", null], ["INV", 0], ["INV", -1], ["INV", "1.5"], ["UNKNOWN", 4]]) {
      expect(documentRef(...bad)).toEqual({ documentModule: null, transactionId: null });
    }
  });
});

describe("AR Statement of Accounts - record references and base currency", () => {
  test("each row carries the genuine id of the record it was read from", async () => {
    const res = await stmt("ar", custA, coA);
    expect(res.status).toBe(200);
    const r = byRef(res.body.rows);
    expect(r[`${P}INV-1`]).toMatchObject({ sourceType: "INV", documentModule: "INV", transactionId: ids.inv });
    expect(r[`${P}OR-1`]).toMatchObject({ sourceType: "OR", documentModule: "OR", transactionId: ids.or });
    expect(r[`${P}DM-1`]).toMatchObject({ sourceType: "DEBIT MEMO", documentModule: "DM", transactionId: ids.dm });
    expect(r[`${P}CM-1`]).toMatchObject({ sourceType: "CREDIT MEMO", documentModule: "CM", transactionId: ids.cm });
    // the reversal row opens the reversing JV, not the memo
    expect(r[`${P}JV-MREV`]).toMatchObject({ sourceType: "CREDIT MEMO REVERSAL", documentModule: "JV", transactionId: ids.cmRevJv });
    expect(r[`${P}BB-AR`]).toMatchObject({ sourceType: "AR BEGINNING", documentModule: null, transactionId: null });
  });

  test("amounts and balances are unchanged by the new fields", async () => {
    const res = await stmt("ar", custA, coA);
    const r = byRef(res.body.rows);
    expect(r[`${P}BB-AR`].debit).toBe(100);
    expect(r[`${P}OR-1`].credit).toBe(200);
    expect(typeof res.body.beginningBalance).toBe("number");
    expect(res.body.endingBalance).toBe(res.body.rows[res.body.rows.length - 1].runningBalance);
  });

  test("the company's configured base currency is returned with the amounts", async () => {
    const res = await stmt("ar", custA, coA);
    expect(res.body.baseCurrency).toEqual({ code: "SGD", symbol: "S$", symbolPosition: "BEFORE", spaceAfterSymbol: false, decimalPlaces: 2, decimalSeparator: ".", thousandSeparator: "," });
  });

  test("no other company's record is ever referenced; another company's party is still refused", async () => {
    const res = await stmt("ar", custA, coA);
    expect(res.body.rows.map((x) => x.transactionId)).not.toContain(ids.invB);
    // party of company B asked under company A -> 404 (unchanged ownership check)
    expect((await stmt("ar", custB, coA)).status).toBe(404);
    // company B itself is not this user's company -> refused with no data. The
    // existing route (server.js, protected, unchanged) answers its access refusal
    // as 500 rather than 403 (its catch does not pass statusCode through, unlike
    // the aging route) - pre-existing, recorded in the C2.4e report.
    const foreign = await stmt("ar", custB, coB);
    expect([403, 500]).toContain(foreign.status);
    expect(foreign.body.rows).toBeUndefined();
    expect(foreign.body.partyName).toBeUndefined();
  });
});

describe("AP Statement of Accounts - record references", () => {
  test("APV / CV / supplier memo / APV reversal JV carry their genuine ids; beginning balance none", async () => {
    const res = await stmt("ap", suppA, coA);
    expect(res.status).toBe(200);
    const r = byRef(res.body.rows);
    expect(r[`${P}APV-1`]).toMatchObject({ sourceType: "APV", documentModule: "APV", transactionId: ids.apv });
    expect(r[`${P}CV-1`]).toMatchObject({ sourceType: "CV", documentModule: "CV", transactionId: ids.cv });
    expect(r[`${P}APDM-1`]).toMatchObject({ sourceType: "DEBIT MEMO", documentModule: "DM", transactionId: ids.apDm });
    expect(r[`${P}JV-APVREV`]).toMatchObject({ sourceType: "APV REVERSAL", documentModule: "JV", transactionId: ids.apvRevJv });
    expect(r[`${P}BB-AP`]).toMatchObject({ sourceType: "AP BEGINNING", documentModule: null, transactionId: null });
    expect(res.body.baseCurrency.code).toBe("SGD");
  });
});

describe("company without a configured base currency", () => {
  test("baseCurrency is null - never a guessed currency", async () => {
    const { getReportBaseCurrency } = require("../services/reportBaseCurrency");
    expect(await getReportBaseCurrency(coB)).toBeNull();
    expect(await getReportBaseCurrency(null)).toBeNull();
    expect((await getReportBaseCurrency(coA)).code).toBe("SGD");
  });
});
