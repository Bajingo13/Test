// Phase C2.5-1 - party identity isolation in reports + safe error answers.
//
// Rule (lib/reportPartyVisibility.js, the existing General Libraries setup
// visibility): a party must belong to the request's authorized company; a
// shared party (branch_id NULL) is visible to every user of that company; a
// branch-only party only to users AUTHORIZED for its branch. Anything else -
// unknown, malformed, another company's, hidden - is the SAME 404, so a hidden
// party can never be told apart from one that does not exist.
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(180000);

const P = "C251";
const ids = {};
const tok = {};
const users = [];

const ins = async (sql, params) => (await pool.execute(sql, params))[0].insertId;
async function login(username, password) {
  const res = await request(app).post("/api/login").send({ username, password });
  if (res.status !== 200) throw new Error(`login ${username}: ${res.status}`);
  return res.body.token;
}
async function makeUser(name, roleId, companies, branches = []) {
  const hash = await bcrypt.hash("C251Pass!1", 10);
  const id = await ins("INSERT INTO users (username, password, role_id, status) VALUES (?, ?, ?, 'ACTIVE')", [`${P.toLowerCase()}_${name}`, hash, roleId]);
  users.push(id);
  for (const c of companies) await pool.execute("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [id, c]);
  for (const b of branches) await pool.execute("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [id, b]);
  tok[name] = await login(`${P.toLowerCase()}_${name}`, "C251Pass!1");
  return id;
}
const party = (co, code, type, branchId) =>
  ins("INSERT INTO general_libraries (company_id, code, party_type, name, status, tin, address1, branch_id) VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)",
    [co, `${P}-${code}`, type, `${P} ${code} SECRET NAME`, `TIN-${code}`, `ADDR-${code}`, branchId]);

beforeAll(async () => {
  assertNotProductionDatabase();
  ids.coA = await ins("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P} Co A`]);
  ids.coB = await ins("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P} Co B`]);
  ids.brA1 = await ins("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'A1', 'ACTIVE')", [ids.coA, `${P}A1`]);
  ids.brA2 = await ins("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'A2', 'ACTIVE')", [ids.coA, `${P}A2`]);
  ids.brB1 = await ins("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'B1', 'ACTIVE')", [ids.coB, `${P}B1`]);

  ids.custShared = await party(ids.coA, "CUST-SHARED", "CUSTOMER", null);
  ids.custA2 = await party(ids.coA, "CUST-A2", "CUSTOMER", ids.brA2); // hidden from A1-only users
  ids.suppShared = await party(ids.coA, "SUPP-SHARED", "SUPPLIER", null);
  ids.suppA2 = await party(ids.coA, "SUPP-A2", "SUPPLIER", ids.brA2); // hidden from A1-only users
  ids.custB = await party(ids.coB, "CUST-B", "CUSTOMER", null);

  // posted documents so a leak of transaction data would be visible
  await pool.execute(
    `INSERT INTO invoice_headers (company_id, branch_id, voucher_no, customer_id, customer_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
     VALUES (?, ?, ?, ?, 'x', '2026-08-05', '2026-09-05', 700, 700, 0, 700, 'Unpaid', 'Posted')`, [ids.coA, ids.brA2, `${P}-INV-A2`, ids.custA2]);
  await pool.execute(
    "INSERT INTO apv_headers (company_id, branch_id, voucher_no, supplier_id, supplier_name, transaction_date, due_date, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'x', '2026-08-05', '2026-09-05', 400, 400, 'Posted')",
    [ids.coA, ids.brA2, `${P}-APV-A2`, ids.suppA2]);

  ids.admin = await makeUser("admin", 2, [ids.coA]); // every branch of company A
  ids.acct = await makeUser("acct", 3, [ids.coA], [ids.brA1]); // branch-limited: A1 only
  ids.multi = await makeUser("multi", 2, [ids.coA, ids.coB]); // two companies
  ids.sa = await makeUser("sa", 1, []); // SUPER_ADMIN
  ids.noReport = await makeUser("norep", 3, [ids.coA], [ids.brA1, ids.brA2]);
  // per-user denial of every report permission these routes use (no role change)
  for (const [m, a] of [["REPORTS.AR", "VIEW"], ["REPORTS.AP", "VIEW"], ["REPORTS.BIR_COMPLIANCE", "VIEW"], ["LEDGER.SUBSIDIARY_LEDGER", "VIEW"]]) {
    const [[perm]] = await pool.execute("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [m, a]);
    await pool.execute("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 0, 'C2.5-1 test')", [ids.noReport, perm.id]);
  }
  ids.noCompany = await makeUser("nocompany", 3, []);
});

afterAll(async () => {
  await pool.query("DELETE FROM invoice_headers WHERE voucher_no LIKE ?", [`${P}-%`]);
  await pool.query("DELETE FROM apv_headers WHERE voucher_no LIKE ?", [`${P}-%`]);
  await pool.query("DELETE FROM general_libraries WHERE code LIKE ?", [`${P}-%`]);
  if (users.length) {
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [users]);
  }
  await pool.query("DELETE FROM branches WHERE code LIKE ?", [`${P}%`]);
  await pool.query("DELETE FROM companies WHERE id IN (?, ?)", [ids.coA, ids.coB]);
  await pool.end();
});

// the six party reports: path, party parameter, extra query
const R = {
  arStatement: { path: "/api/reports/ar-statement-of-accounts", key: "partyId", q: { from: "2026-01-01", to: "2026-12-31" }, hidden: () => ids.custA2, shared: () => ids.custShared },
  apStatement: { path: "/api/reports/ap-statement-of-accounts", key: "partyId", q: { from: "2026-01-01", to: "2026-12-31" }, hidden: () => ids.suppA2, shared: () => ids.suppShared },
  bir2307: { path: "/api/reports/2307", key: "supplierId", q: { year: "2026", quarter: "3" }, hidden: () => ids.suppA2, shared: () => ids.suppShared },
  apPayables: { path: "/api/reports/ap-payables-and-payments", key: "partyId", q: { from: "2026-01-01", to: "2026-12-31" }, hidden: () => ids.suppA2, shared: () => ids.suppShared },
  subsidiary: { path: "/api/reports/subsidiary-ledger", key: "partyId", q: { type: "AR", from: "2026-01-01", to: "2026-12-31" }, hidden: () => ids.custA2, shared: () => ids.custShared },
  arBillings: { path: "/api/reports/ar-billings-and-collections", key: "partyId", q: { from: "2026-01-01", to: "2026-12-31" }, hidden: () => ids.custA2, shared: () => ids.custShared },
};
// the accountant works in branch A1 (the app sends its branch); consolidated users send none
// companyId: "OMIT" sends none (a JS default parameter would replace undefined)
const call = (r, who, partyValue, { companyId = ids.coA, branch = who === "acct" ? ids.brA1 : null, extra = {} } = {}) => {
  const req = request(app).get(r.path).query({ ...r.q, [r.key]: partyValue, ...(companyId === "OMIT" ? {} : { companyId }), ...extra }).set("Authorization", `Bearer ${tok[who]}`);
  return branch ? req.set("X-Active-Branch", String(branch)) : req;
};
const identityLeaked = (body) => JSON.stringify(body).match(/SECRET NAME|TIN-|ADDR-|C251-CUST-A2|C251-SUPP-A2|C251-INV-A2|C251-APV-A2/);

describe.each(Object.entries(R))("%s - party identity isolation", (name, r) => {
  test("hidden branch-only party (A1-only accountant) = non-existent party: same 404 body; no identity or transaction data", async () => {
    const hidden = await call(r, "acct", r.hidden());
    const missing = await call(r, "acct", 999999999);
    const malformed = await call(r, "acct", "12abc");
    const foreign = await call(r, "acct", ids.custB);
    expect(hidden.status).toBe(404);
    for (const other of [missing, malformed, foreign]) {
      expect(other.status).toBe(404);
      expect(other.body).toEqual(hidden.body);
    }
    expect(hidden.body).toEqual({ message: name === "bir2307" ? "Payee not found" : "Party not found", code: "PARTY_NOT_FOUND" });
    expect(identityLeaked(hidden.body)).toBeNull();
  });

  test("forging the branch does not help: the hidden party's own branch as X-Active-Branch / ?branch is not an authorization", async () => {
    const viaHeader = await call(r, "acct", r.hidden(), { branch: ids.brA2 });
    const viaQuery = await call(r, "acct", r.hidden(), { branch: null, extra: { branch: ids.brA2 } });
    for (const res of [viaHeader, viaQuery]) {
      expect([403, 404]).toContain(res.status);
      expect(identityLeaked(res.body)).toBeNull();
    }
  });

  test("permitted: shared party for the A1 accountant; branch-only party for users authorized for its branch (ADMIN, SUPER_ADMIN)", async () => {
    expect((await call(r, "acct", r.shared())).status).toBe(200);
    expect((await call(r, "admin", r.hidden())).status).toBe(200);
    expect((await call(r, "sa", r.hidden())).status).toBe(200);
  });

  test("company context: another company 403; multi-company user without companyId 400; user with no company 403; never 500", async () => {
    expect((await call(r, "admin", r.shared(), { companyId: ids.coB })).status).toBe(403);
    expect((await call(r, "multi", r.shared(), { companyId: "OMIT" })).status).toBe(400);
    expect((await call(r, "nocompany", r.shared(), { branch: null })).status).toBe(403);
  });

  test("no report permission: 403 before any party lookup, audit-logged ACCESS_DENIED", async () => {
    const before = (await pool.execute("SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'ACCESS_DENIED'", [ids.noReport]))[0][0].n;
    const res = await call(r, "norep", r.hidden(), { branch: ids.brA2 });
    expect(res.status).toBe(403);
    expect(identityLeaked(res.body)).toBeNull();
    const after = (await pool.execute("SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'ACCESS_DENIED'", [ids.noReport]))[0][0].n;
    expect(after - before).toBe(1);
  });
});

describe("permitted reports keep their legitimate content", () => {
  test("AR statement for the authorized ADMIN still returns the hidden-from-others party's code, name and posted invoice", async () => {
    const res = await call(R.arStatement, "admin", ids.custA2);
    expect(res.status).toBe(200);
    expect(res.body.partyCode).toBe(`${P}-CUST-A2`);
    expect(res.body.rows.map((x) => x.referenceNo)).toContain(`${P}-INV-A2`);
  });
  test("BIR 2307 for the authorized ADMIN still returns the payee's own TIN / address", async () => {
    const res = await call(R.bir2307, "admin", ids.suppA2);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toMatch(/TIN-SUPP-A2/);
  });
  test("optional-party reports without a party are unchanged (200)", async () => {
    for (const r of [R.apPayables, R.arBillings]) {
      const res = await request(app).get(r.path).query({ ...r.q, companyId: ids.coA }).set("Authorization", `Bearer ${tok.admin}`);
      expect(res.status).toBe(200);
    }
  });
});

// ---- safe error answers on the company-scoped routes -----------------------
const COMPANY_ROUTES = [
  ["/api/or", {}], ["/api/apv", {}], ["/api/cv", {}], ["/api/jv", {}], ["/api/petty-cash", {}],
  ["/api/purchase-orders", {}], ["/api/purchase-orders/open", {}],
  ["/api/arap-beginning-balances/AR", {}], ["/api/gl-beginning-balances", {}],
  ["/api/reports/cash-flow-statement", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/daily-cash-position", { date: "2026-08-05", asOf: "2026-08-05" }],
  ["/api/reports/books/income", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/cash-receipt", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/cash-disbursement", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/accounts-payable", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/petty-cash", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/debit-credit-memo", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/summary-totals", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/books/net-summary", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/output-vat", { from: "2026-01-01", to: "2026-12-31" }],
  ["/api/reports/aging", { type: "AR", asOf: "2026-12-31" }],
  ["/api/reports/ap-overdue-accounts", { asOf: "2026-12-31" }],
  ["/api/reports/ar-overdue-accounts", { asOf: "2026-12-31" }],
  ["/api/reports/alphalist", { taxType: "EWT", month: "2026-08" }],
  ["/api/reports/ewt-audit", { from: "2026-01-01", to: "2026-12-31" }],
];

describe("company-scoped routes: authorization answers keep their status (were 500)", () => {
  test.each(COMPANY_ROUTES)("%s - another company 403, missing company for a multi-company user 400, never 500", async (p, q) => {
    const foreign = await request(app).get(p).query({ ...q, companyId: ids.coB }).set("Authorization", `Bearer ${tok.admin}`);
    const missing = await request(app).get(p).query(q).set("Authorization", `Bearer ${tok.multi}`);
    expect(foreign.status).toBe(403);
    expect(foreign.body).toEqual({ message: "You do not have access to this company" });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/companyId is required/);
  });

  test("record views: another company's id answers 403 for a foreign companyId, not 500", async () => {
    for (const p of ["/api/or/1", "/api/cv/1", "/api/purchase-orders/1", "/api/petty-cash/1"]) {
      const res = await request(app).get(p).query({ companyId: ids.coB }).set("Authorization", `Bearer ${tok.admin}`);
      expect([403, 404]).toContain(res.status);
      expect(res.status).not.toBe(500);
    }
  });
});

describe("no internal error detail reaches a client", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  test("no route answers with err.message as an `error` field any more", () => {
    expect(src).not.toMatch(/error: err\.message/);
  });
  test("the 48 corrected routes answer through sendRouteError (4xx kept, generic 5xx, detail only in the server log)", () => {
    expect((src.match(/sendRouteError\(res, err, "[^"]+", "[^"]+"\); \/\/ C2\.5-1/g) || []).length).toBe(48);
  });
  test("a genuine server failure is a 500 with only the generic message (no SQL / stack / path)", async () => {
    // only the OR list query fails; authentication and permission lookups run normally
    const original = pool.execute.bind(pool);
    const spy = jest.spyOn(pool, "execute").mockImplementation((sql, ...rest) => {
      if (/FROM or_headers/.test(String(sql))) {
        return Promise.reject(Object.assign(new Error("ER_BAD_FIELD_ERROR: Unknown column 'x' in C:\\secret\\path"), { code: "ER_BAD_FIELD_ERROR", sqlMessage: "SELECT secret" }));
      }
      return original(sql, ...rest);
    });
    const res = await request(app).get("/api/or").query({ companyId: ids.coA }).set("Authorization", `Bearer ${tok.admin}`);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: "Failed to load OR records" });
    expect(JSON.stringify(res.body)).not.toMatch(/ER_BAD_FIELD|SELECT secret|secret\\\\path|Unknown column/);
  });
  test("the visibility helper's 404 is one shape for every failure", async () => {
    const { assertReportPartyVisible } = require("../lib/reportPartyVisibility");
    const user = { id: ids.acct, roleCode: "ACCOUNTANT" };
    const outcomes = [];
    for (const partyId of [ids.custA2, 999999999, "abc", "", null, "0", "-5", ids.custB]) {
      try { await assertReportPartyVisible(user, { partyId, companyId: ids.coA }); outcomes.push("visible"); } catch (e) { outcomes.push(`${e.statusCode}|${e.message}|${e.code}`); }
    }
    expect(new Set(outcomes)).toEqual(new Set(["404|Party not found|PARTY_NOT_FOUND"]));
    await expect(assertReportPartyVisible(user, { partyId: ids.custShared, companyId: ids.coA })).resolves.toMatchObject({ id: ids.custShared, branchId: null });
  });
});
