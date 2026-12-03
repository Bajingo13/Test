// Test Case 1 - Dashboard Phase A4 (DB-06 / DB-07): the AR / AP cards and
// their bucket drill-downs. The dashboard's totals and buckets must equal the
// AR / AP Aging report the drill-down opens - same company, branch, as-of date
// and status (open documents) - and the report must refuse users without its
// permission. Local test database only. Dates in 2095.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(180000);

const P = "UAT-AGE-";
const AS_OF = "2095-06-30";
const co = {}, br = {}, tok = {};
const ids = { users: [] };

async function user(tag, roleCode, companies, branches = [], overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-AGE' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
let seq = 0;
const invoice = (company, branchId, date, due, amount, status = "Posted") =>
  pool.query(`INSERT INTO invoice_headers (company_id, branch_id, voucher_no, customer_id, customer_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
              VALUES (?, ?, ?, NULL, 'Age Customer', ?, ?, ?, ?, 0, ?, 'Unpaid', ?)`, [company, branchId, `${P}SI-${++seq}`, date, due, amount, amount, amount, status]);
const apv = (company, branchId, date, due, amount) =>
  pool.query(`INSERT INTO apv_headers (company_id, branch_id, voucher_no, supplier_id, supplier_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
              VALUES (?, ?, ?, NULL, 'Age Supplier', ?, ?, 0, ?, 0, ?, 'Unpaid', 'Posted')`, [company, branchId, `${P}APV-${++seq}`, date, due, amount, amount]);
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const dash = (who, company, extra = {}) => request(app).get("/api/dashboard/summary").query({ companyId: String(company), from: "2095-06-01", to: AS_OF, ...extra }).set(as(who));
const aging = (who, kind, company, extra = {}) => request(app).get(`/api/reports/${kind}-aging`).query({ asOf: AS_OF, status: "OPEN", companyId: String(company), ...extra }).set(as(who));
const BUCKETS = ["current", "days1to30", "days31to60", "days61to90", "over90", "total"];
const pick = (b) => Object.fromEntries(BUCKETS.map((k) => [k, b[k]]));

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "Z"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag}`]);
    co[tag] = c.insertId;
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
  }
  for (const b of ["A1", "A2"]) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${b}`, `${P}${b}`]))[0].insertId;
  // AR, company A: one document per bucket as of 2095-06-30, across two branches
  await invoice(co.A, br.A1, "2095-06-20", "2095-07-20", 100); // current
  await invoice(co.A, br.A1, "2095-05-20", "2095-06-15", 200); // 1-30
  await invoice(co.A, br.A2, "2095-04-20", "2095-05-15", 300); // 31-60
  await invoice(co.A, br.A2, "2095-03-20", "2095-04-15", 400); // 61-90
  await invoice(co.A, br.A1, "2095-01-20", "2095-02-15", 500); // over 90
  await invoice(co.A, br.A1, "2095-06-25", "2095-07-25", 9999, "Draft"); // not posted
  await invoice(co.A, br.A1, "2095-07-05", "2095-08-05", 7777); // after as of
  // AP, company A
  await apv(co.A, br.A1, "2095-06-10", "2095-07-10", 60); // current
  await apv(co.A, br.A2, "2095-04-01", "2095-04-30", 90); // 61-90
  // company Z (no branches)
  await invoice(co.Z, null, "2095-05-01", "2095-05-31", 1234); // 1-30
  await user("admin", "ADMIN", [co.A, co.Z], [br.A1, br.A2]);
  await user("noAr", "ADMIN", [co.A], [br.A1, br.A2], [["REPORTS.AR", "VIEW", 0]]);
  await user("onlyZ", "ADMIN", [co.Z]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co).concat(0);
    await pool.query("DELETE FROM invoice_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM apv_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    for (const t of ["audit_logs", "user_permissions", "user_branches", "user_companies"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("dashboard AR / AP = the Aging report the drill-down opens", () => {
  test("AGE-1 AR, all branches: total and every bucket equal AR Aging (open, as of the period end)", async () => {
    const d = (await dash("admin", co.A, { branch: "ALL" })).body.sections.receivables;
    expect(d.asOf).toBe(AS_OF);
    expect(pick(d.buckets)).toEqual({ current: 100, days1to30: 200, days31to60: 300, days61to90: 400, over90: 500, total: 1500 });
    const r = await aging("admin", "ar", co.A, { branch: "ALL" });
    expect(r.status).toBe(200);
    expect(pick(r.body.bucketTotals.base)).toEqual(pick(d.buckets));
    // the report's rows of one bucket add up to the card's bucket (what the bucket drill-down filters to)
    for (const k of BUCKETS.slice(0, 5)) {
      expect(Math.round(r.body.rows.filter((x) => x.bucket === k).reduce((s, x) => s + x.baseBalance, 0) * 100) / 100).toBe(d.buckets[k]);
    }
  });

  test("AGE-2 AP, all branches: equal AP Aging", async () => {
    const d = (await dash("admin", co.A, { branch: "ALL" })).body.sections.payables;
    expect(pick(d.buckets)).toEqual({ current: 60, days1to30: 0, days31to60: 0, days61to90: 90, over90: 0, total: 150 });
    const r = await aging("admin", "ap", co.A, { branch: "ALL" });
    expect(pick(r.body.bucketTotals.base)).toEqual(pick(d.buckets));
  });

  test("AGE-3 branch scope: each branch's card equals that branch's Aging report", async () => {
    for (const [b, total] of [[br.A1, 800], [br.A2, 700]]) {
      const d = (await dash("admin", co.A, { branch: String(b) })).body.sections.receivables;
      const r = await aging("admin", "ar", co.A, { branch: String(b) });
      expect([d.total, pick(r.body.bucketTotals.base)]).toEqual([total, pick(d.buckets)]);
    }
  });

  test("AGE-4 as-of date propagates: an earlier period end ages the same documents differently", async () => {
    const d = (await dash("admin", co.A, { from: "2095-05-01", to: "2095-05-31", branch: "ALL" })).body.sections.receivables;
    const r = await request(app).get("/api/reports/ar-aging").query({ asOf: "2095-05-31", status: "OPEN", companyId: String(co.A), branch: "ALL" }).set(as("admin"));
    expect(d.asOf).toBe("2095-05-31");
    expect(pick(r.body.bucketTotals.base)).toEqual(pick(d.buckets));
    expect(d.total).toBe(1400); // the 2095-06-20 invoice did not exist yet
  });

  test("AGE-5 zero-branch company Z: its own receivables only", async () => {
    const d = (await dash("admin", co.Z)).body.sections.receivables;
    const r = await aging("admin", "ar", co.Z);
    expect([d.total, pick(r.body.bucketTotals.base)]).toEqual([1234, pick(d.buckets)]);
  });

  test("AGE-6 authorization: without REPORTS.AR the card is withheld and the report refuses", async () => {
    const s = (await dash("noAr", co.A, { branch: "ALL" })).body.sections;
    expect(s.receivables).toEqual({ status: "forbidden" });
    expect(s.payables.status).toBe("ok"); // AP permission is separate
    expect((await aging("noAr", "ar", co.A, { branch: "ALL" })).status).toBe(403);
  });

  test("AGE-7 company isolation: a company Z user cannot open company A's Aging", async () => {
    const r = await aging("onlyZ", "ar", co.A);
    expect([400, 403]).toContain(r.status);
    expect(r.body.rows).toBeUndefined();
  });
});
