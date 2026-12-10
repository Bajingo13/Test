// Test Case 1 - Dashboard Phase A9 (DB-10): Bank & Cash Movement. The dashboard
// panel's opening, inflows, outflows and ending (the cash section) must equal
// the Bank & Cash Movement report (GET /api/reports/cash-flow-statement) for the
// same company, branch scope and dates; opening + inflows - outflows = ending;
// the period filter, branch filter, company isolation and Draft exclusion hold;
// and the export carries the same figures. Local test database only. Dates in 2097.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(240000);

const P = "UAT-CSH-";
const co = {}, br = {}, acc = {}, tok = {};
const ids = { users: [], banks: [] };
const round2 = (n) => Math.round(Number(n) * 100) / 100;

async function user(tag, roleCode, companies, branches = [], overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-CSH' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
async function account(key, cls, section, bank) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2090-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  await pool.query("INSERT INTO account_group_codes (group_code, group_description, account_class, report_section, display_order, status) VALUES (?, ?, ?, ?, 10, 'ACTIVE')", [`${P}G${key}`, `${P}${key}`, cls, section]);
  await pool.query("INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)", [r.insertId, `${P}G${key}`, `${P}${key}`]);
  if (bank) {
    // C2.5-2B (FS-10): companies A and Z each own a configuration on the shared account
    for (const owner of [co.A, co.Z]) {
      const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_name, account_no, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, NULL, ?, ?, 'ACTIVE')", [owner, `${P}${key}`, `${P}${key}`, `${P}${key}`, r.insertId, `${P}${key}`]);
      ids.banks.push(b.insertId);
    }
  }
}
let seq = 0;
async function jv(company, branchId, date, dr, cr, amount, status = "Posted") {
  const [h] = await pool.query(
    "INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, description, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'UAT-CSH', ?, ?, ?)",
    [company, branchId, `${P}JV-${++seq}`, date, amount, amount, status]
  );
  await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, 'x', 'x', ?, 0), (?, ?, ?, 'x', 'x', 0, ?)",
    [h.insertId, acc[dr].id, acc[dr].code, amount, h.insertId, acc[cr].id, acc[cr].code, amount]);
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const dash = async (who, company, from, to, extra = {}) =>
  request(app).get("/api/dashboard/summary").query({ companyId: String(company), from, to, ...extra }).set(as(who));
const movement = async (who, company, from, to, extra = {}) =>
  request(app).get("/api/reports/cash-flow-statement").query({ companyId: String(company), from, to, ...extra }).set(as(who));

// the report's figures restricted to this test's bank accounts (the shared
// test database holds other suites' bank records too; their balances for this
// company are zero, and the dashboard sums the same account set)
function reportTotals(body) {
  const mine = (body.accounts || []).filter((a) => String(a.accountCode).startsWith(P));
  const others = (body.accounts || []).filter((a) => !String(a.accountCode).startsWith(P));
  return {
    opening: round2(mine.reduce((s, a) => s + Number(a.beginningBalance || 0), 0)),
    inflows: round2(mine.reduce((s, a) => s + a.rows.reduce((t, r) => t + Number(r.debit || 0), 0), 0)),
    outflows: round2(mine.reduce((s, a) => s + a.rows.reduce((t, r) => t + Number(r.credit || 0), 0), 0)),
    ending: round2(mine.reduce((s, a) => s + Number(a.endingBalance || 0), 0)),
    othersZero: others.every((a) => Math.abs(Number(a.beginningBalance || 0)) < 0.005 && !a.rows.length),
  };
}

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "Z"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag}`]);
    co[tag] = c.insertId;
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
  }
  for (const b of ["A1", "A2"]) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${b}`, `${P}${b}`]))[0].insertId;
  await account("BANK", "ASSET", "CURRENT_ASSET", true);
  await account("CASH", "ASSET", "CURRENT_ASSET", true);
  await account("REV", "INCOME", "REVENUE");
  await account("EXP", "EXPENSE", "OPERATING_EXPENSE");
  // company A: opening (before 2097-03-01), March movements, a transfer, April
  await jv(co.A, br.A1, "2097-02-10", "BANK", "REV", 10000); // opening
  await jv(co.A, br.A2, "2097-02-20", "CASH", "REV", 2000); // opening
  await jv(co.A, br.A1, "2097-03-05", "BANK", "REV", 4000); // inflow
  await jv(co.A, br.A2, "2097-03-09", "EXP", "CASH", 700); // outflow
  await jv(co.A, br.A1, "2097-03-12", "CASH", "BANK", 1500); // transfer: inflow and outflow
  await jv(co.A, br.A1, "2097-03-31", "EXP", "BANK", 300); // last day: included
  await jv(co.A, br.A1, "2097-03-15", "BANK", "REV", 99999, "Draft"); // not posted
  await jv(co.A, br.A2, "2097-04-02", "BANK", "REV", 800); // after March
  // company Z (no branches) on the same shared bank accounts
  await jv(co.Z, null, "2097-03-10", "BANK", "REV", 5555);
  await user("admin", "ADMIN", [co.A, co.Z], [br.A1, br.A2]);
  await user("noFin", "ADMIN", [co.A], [br.A1, br.A2], [["REPORTS.FINANCIAL", "VIEW", 0]]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co).concat(0);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    if (ids.banks.length) await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks]);
    for (const t of ["audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM coa_groups WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM account_group_codes WHERE group_code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    for (const t of ["audit_logs", "user_permissions", "user_branches", "user_companies"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("Bank & Cash Movement = the Bank & Cash Movement report", () => {
  test("CSH-1 all branches, March: opening, inflows, outflows, ending; transfers count both ways; Draft excluded", async () => {
    const c = (await dash("admin", co.A, "2097-03-01", "2097-03-31", { branch: "ALL" })).body.sections.cash;
    expect([c.openingBalance, c.inflows, c.outflows, c.endingBalance]).toEqual([12000, 5500, 2500, 15000]);
    const r = await movement("admin", co.A, "2097-03-01", "2097-03-31", { branch: "ALL" });
    expect(r.status).toBe(200);
    const t = reportTotals(r.body);
    expect(t.othersZero).toBe(true);
    expect([t.opening, t.inflows, t.outflows, t.ending]).toEqual([c.openingBalance, c.inflows, c.outflows, c.endingBalance]);
  });

  test("CSH-2 opening + inflows - outflows = ending, and the series covers the period exactly", async () => {
    for (const [from, to] of [["2097-03-01", "2097-03-31"], ["2097-01-01", "2097-04-30"], ["2097-03-10", "2097-03-12"]]) {
      const c = (await dash("admin", co.A, from, to, { branch: "ALL" })).body.sections.cash;
      expect(round2(c.openingBalance + c.inflows - c.outflows)).toBe(c.endingBalance);
      expect(round2(c.series.reduce((s, b) => s + b.inflows, 0))).toBe(c.inflows);
      expect(round2(c.series.reduce((s, b) => s + b.outflows, 0))).toBe(c.outflows);
      expect([c.series[0].from, c.series[c.series.length - 1].to]).toEqual([from, to]);
    }
  });

  test("CSH-3 the period filter moves the figures: April opens at March's ending", async () => {
    const mar = (await dash("admin", co.A, "2097-03-01", "2097-03-31", { branch: "ALL" })).body.sections.cash;
    const apr = (await dash("admin", co.A, "2097-04-01", "2097-04-30", { branch: "ALL" })).body.sections.cash;
    expect(apr.openingBalance).toBe(mar.endingBalance);
    expect([apr.inflows, apr.outflows, apr.endingBalance]).toEqual([800, 0, 15800]);
    const t = reportTotals((await movement("admin", co.A, "2097-04-01", "2097-04-30", { branch: "ALL" })).body);
    expect([t.opening, t.inflows, t.ending]).toEqual([apr.openingBalance, apr.inflows, apr.endingBalance]);
  });

  test("CSH-4 branch filter: each branch's movement equals the report for that branch, and the branches add up", async () => {
    const out = {};
    for (const b of ["A1", "A2"]) {
      const c = (await dash("admin", co.A, "2097-03-01", "2097-03-31", { branch: String(br[b]) })).body.sections.cash;
      const t = reportTotals((await movement("admin", co.A, "2097-03-01", "2097-03-31", { branch: String(br[b]) })).body);
      expect([t.opening, t.inflows, t.outflows, t.ending]).toEqual([c.openingBalance, c.inflows, c.outflows, c.endingBalance]);
      out[b] = c;
    }
    expect([out.A1.inflows, out.A1.outflows]).toEqual([5500, 1800]);
    expect([out.A2.inflows, out.A2.outflows]).toEqual([0, 700]);
    expect(round2(out.A1.endingBalance + out.A2.endingBalance)).toBe(15000);
  });

  test("CSH-5 company isolation: company Z sees only its own movement on the same shared accounts", async () => {
    const z = (await dash("admin", co.Z, "2097-03-01", "2097-03-31")).body.sections.cash;
    expect([z.openingBalance, z.inflows, z.outflows, z.endingBalance]).toEqual([0, 5555, 0, 5555]);
  });

  test("CSH-6 without REPORTS.FINANCIAL the movement is withheld on the dashboard and refused by the report", async () => {
    expect((await dash("noFin", co.A, "2097-03-01", "2097-03-31", { branch: "ALL" })).body.sections.cash).toEqual({ status: "forbidden" });
    expect((await movement("noFin", co.A, "2097-03-01", "2097-03-31", { branch: "ALL" })).status).toBe(403);
  });

  test("CSH-7 the export carries the same movement and states when the figures were read", async () => {
    const r = await request(app).get("/api/dashboard/export")
      .query({ companyId: String(co.A), from: "2097-03-01", to: "2097-03-31", branch: "ALL", format: "csv" }).set(as("admin"));
    expect(r.status).toBe(200);
    expect(Number.isNaN(Date.parse(r.headers["x-export-generated-at"]))).toBe(false);
    expect(r.headers["access-control-expose-headers"]).toMatch(/X-Export-Generated-At/);
    const csv = r.text;
    expect(csv).toContain('"Inflows (debits)","5500.00"');
    expect(csv).toContain('"Outflows (credits)","2500.00"');
    expect(csv).toContain('"Ending balance (2097-03-31)","15000.00"');
    expect(csv).toContain('"Bank & cash movement by week"');
    expect(csv).toMatch(/Not a cash flow statement/);
  });
});
