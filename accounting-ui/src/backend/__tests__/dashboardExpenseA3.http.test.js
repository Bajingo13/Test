// Test Case 1 - Dashboard Phase A3 (DB-09): expense analytics. Total expenses
// this month and year to date vs the prior equivalent periods, by Income
// Statement section and by account group (Group Code), monthly trend with
// per-category values - every figure reconciled to the Income Statement for
// the same dates, company and branch. Posted only; unclassified expense
// accounts included (they are in Net Income); credit adjustments reported
// as negatives; zero activity; authorization; isolation.
// Local test database only. Dates 2093-2094 keep it apart.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(180000);

const P = "UAT-EXP-";
const co = {}, br = {}, acc = {}, tok = {};
const ids = { users: [] };
const round = (n) => Math.round(Number(n) * 100) / 100;

async function user(tag, roleCode, companies, branches = [], overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-EXP' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
// section null = an expense account with NO Group Code (unclassified)
async function account(key, cls, section, groupTitle) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2090-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (section) {
    await pool.query("INSERT INTO account_group_codes (group_code, group_description, account_class, report_section, display_order, status) VALUES (?, ?, ?, ?, 10, 'ACTIVE')", [`${P}G${key}`, groupTitle, cls, section]);
    await pool.query("INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)", [r.insertId, `${P}G${key}`, groupTitle]);
  }
}
let seq = 0;
async function jv(company, branchId, date, dr, cr, amount, status = "Posted") {
  const [h] = await pool.query(
    "INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, description, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'UAT-EXP', ?, ?, ?)",
    [company, branchId, `${P}JV-${++seq}`, date, amount, amount, status]
  );
  await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, 'x', 'x', ?, 0), (?, ?, ?, 'x', 'x', 0, ?)",
    [h.insertId, acc[dr].id, acc[dr].code, amount, h.insertId, acc[cr].id, acc[cr].code, amount]);
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const FROM = "2094-06-01", AS_OF = "2094-06-15";
const expensesOf = async (who, company, extra = {}) => {
  const r = await request(app).get("/api/dashboard/summary").query({ companyId: String(company), from: FROM, to: AS_OF, ...extra }).set(as(who));
  return { status: r.status, kpis: r.body.sections?.kpis };
};
const incomeStatement = (company, from, to, extra = {}) =>
  request(app).get("/api/reports/income-statement")
    .query({ view: "structured", mode: "condensed", from, to, ytd: "0", comparePrev: "0", companyId: String(company), ...extra }).set(as("admin"));
// total expenses as the Income Statement presents them: the four expense
// sections plus the unclassified-expense bucket, sign flipped
const isExpenses = (body) =>
  round(-["DIRECT_COST", "OPERATING_EXPENSE", "OTHER_EXPENSE", "TAX_EXPENSE"].reduce((s, c) => s + (body.sectionSubtotals[c]?.current || 0), 0) - (body.unclassified?.EXPENSE?.current || 0));

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["C", "D", "E"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag}`]);
    co[tag] = c.insertId;
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
  }
  for (const b of ["C1", "C2"]) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.C, `${P}${b}`, `${P}${b}`]))[0].insertId;
  await account("BANK", "ASSET", "CURRENT_ASSET", "Cash");
  await account("COS", "EXPENSE", "DIRECT_COST", "Cost of Sales");
  await account("PAY", "EXPENSE", "OPERATING_EXPENSE", "Payroll");
  await account("RENT", "EXPENSE", "OPERATING_EXPENSE", "Rent");
  await account("MKT", "EXPENSE", "OPERATING_EXPENSE", "Marketing");
  await account("INT", "EXPENSE", "OTHER_EXPENSE", "Interest");
  await account("TAX", "EXPENSE", "TAX_EXPENSE", "Income Tax");
  await account("UNC", "EXPENSE", null, null); // no Group Code -> UNCLASSIFIED — EXPENSE
  // this month (Jun 1 - 15, 2094)
  await jv(co.C, br.C1, "2094-06-01", "COS", "BANK", 300);
  await jv(co.C, br.C1, "2094-06-03", "PAY", "BANK", 1000);
  await jv(co.C, br.C2, "2094-06-05", "RENT", "BANK", 400);
  await jv(co.C, br.C1, "2094-06-08", "BANK", "MKT", 60); // credit only: Marketing nets NEGATIVE
  await jv(co.C, br.C1, "2094-06-10", "INT", "BANK", 50);
  await jv(co.C, br.C1, "2094-06-12", "TAX", "BANK", 120);
  await jv(co.C, br.C2, "2094-06-14", "UNC", "BANK", 70);
  await jv(co.C, br.C1, "2094-06-15", "BANK", "PAY", 200); // adjustment: Payroll 1000 -> 800
  await jv(co.C, br.C1, "2094-06-16", "PAY", "BANK", 999); // after as of: excluded
  await jv(co.C, br.C1, "2094-06-13", "RENT", "BANK", 5555, "Draft"); // not posted: excluded
  // prior month to the same day (May 1 - 15) and the rest of May
  await jv(co.C, br.C1, "2094-05-10", "PAY", "BANK", 900);
  await jv(co.C, br.C1, "2094-05-20", "PAY", "BANK", 111);
  // earlier this year; prior year
  await jv(co.C, br.C2, "2094-02-10", "RENT", "BANK", 600);
  await jv(co.C, br.C1, "2093-04-01", "COS", "BANK", 250);
  await jv(co.C, br.C1, "2093-07-01", "COS", "BANK", 777); // after the prior-YTD equivalent day
  // company E (no branches) - must never reach company C's figures
  await jv(co.E, null, "2094-06-02", "PAY", "BANK", 4444);
  await user("admin", "ADMIN", [co.C, co.D, co.E], [br.C1, br.C2]);
  await user("acctC1", "ACCOUNTANT", [co.C], [br.C1]);
  await user("noFin", "ADMIN", [co.C], [br.C1, br.C2], [["REPORTS.FINANCIAL", "VIEW", 0]]);
  await user("onlyE", "ADMIN", [co.E]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co).concat(0);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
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

describe("expense analytics (company C, all branches, as of 2094-06-15)", () => {
  let e;
  let periods;
  beforeAll(async () => {
    const r = await expensesOf("admin", co.C, { branch: "ALL" });
    expect(r.status).toBe(200);
    e = r.kpis.expenses;
    periods = r.kpis.periods;
  });

  test("EXP-1 this month: posted only, through the as-of day, credit adjustments netted; vs the prior month to the same day", () => {
    // 300 + (1000 - 200) + 400 - 60 + 50 + 120 + 70; not Jun 16, not the Draft
    expect(e.mtd.total).toBe(1680);
    expect(e.mtd.priorTotal).toBe(900); // May 1 - 15 only
    expect(e.mtd.variance).toEqual({ amount: 780, percent: 86.67, direction: "up" });
    // A2.1 fields are the month figures
    expect([e.period, e.total, e.priorTotal]).toEqual(["mtd", 1680, 900]);
  });

  test("EXP-2 by Income Statement section, including unclassified expense accounts", () => {
    expect(e.mtd.sections.map((s) => [s.key, s.amount])).toEqual([
      ["DIRECT_COST", 300], ["OPERATING_EXPENSE", 1140], ["OTHER_EXPENSE", 50], ["TAX_EXPENSE", 120], ["UNCLASSIFIED", 70],
    ]);
  });

  test("EXP-3 by account group: Group Code descriptions, the credit-only group reported as a negative (never hidden)", () => {
    expect(e.mtd.groups.map((g) => [g.label, g.section, g.amount])).toEqual([
      ["Payroll", "OPERATING_EXPENSE", 800],
      ["Rent", "OPERATING_EXPENSE", 400],
      ["Cost of Sales", "DIRECT_COST", 300],
      ["Income Tax", "TAX_EXPENSE", 120],
      ["(no group code)", "UNCLASSIFIED", 70], // the Income Statement's own label for it
      ["Interest", "OTHER_EXPENSE", 50],
      ["Marketing", "OPERATING_EXPENSE", -60],
    ]);
    expect(round(e.mtd.groups.reduce((s, g) => s + g.amount, 0))).toBe(e.mtd.total);
  });

  test("EXP-4 year to date vs the prior year to the same day", () => {
    expect(e.ytd.total).toBe(3291); // 1680 + 900 + 111 (May 20) + 600 (Feb)
    expect(e.ytd.priorTotal).toBe(250); // Apr 2093; Jul 2093 is after Jun 15
    expect(e.ytd.variance).toEqual({ amount: 3041, percent: 1216.4, direction: "up" });
  });

  test("EXP-5 monthly trend with each category's amount (for the category filter)", () => {
    expect(e.trend.map((t) => [t.month, t.total, t.priorTotal])).toEqual([
      ["2094-01", 0, 0], ["2094-02", 600, 0], ["2094-03", 0, 0], ["2094-04", 0, 250], ["2094-05", 1011, 0], ["2094-06", 1680, 0],
    ]);
    const jun = e.trend[5];
    expect(jun.by.OPERATING_EXPENSE).toBe(1140);
    expect(jun.by[e.mtd.groups.find((g) => g.label === "Payroll").key]).toBe(800);
    expect(e.trend[3].priorBy.DIRECT_COST).toBe(250);
  });

  test("EXP-6 totals equal the Income Statement (four expense sections + unclassified expenses) for every period", async () => {
    for (const [total, range] of [[e.mtd.total, periods.mtd], [e.mtd.priorTotal, periods.mtdPrior], [e.ytd.total, periods.ytd], [e.ytd.priorTotal, periods.ytdPrior]]) {
      const is = await incomeStatement(co.C, range.from, range.to, { branch: "ALL" });
      expect(is.status).toBe(200);
      expect([range.from, total]).toEqual([range.from, isExpenses(is.body)]);
    }
  });

  test("EXP-7 revenue - expenses = the Income Statement net income (nothing missing)", async () => {
    const is = await incomeStatement(co.C, periods.mtd.from, periods.mtd.to, { branch: "ALL" });
    expect(round(-e.mtd.total)).toBe(is.body.computed.NET_INCOME.current); // no revenue in this data
  });
});

describe("scope, zero activity and authorization", () => {
  test("EXP-8 branch C1 / C2: each branch's own expenses, reconciled to the Income Statement for that branch", async () => {
    const c1 = (await expensesOf("admin", co.C, { branch: String(br.C1) })).kpis.expenses;
    const c2 = (await expensesOf("admin", co.C, { branch: String(br.C2) })).kpis.expenses;
    expect([c1.mtd.total, c2.mtd.total]).toEqual([1210, 470]);
    const is1 = await incomeStatement(co.C, FROM, AS_OF, { branch: String(br.C1) });
    expect(isExpenses(is1.body)).toBe(1210);
    const own = await expensesOf("acctC1", co.C);
    expect(own.kpis.expenses.mtd.total).toBe(1210);
    expect((await expensesOf("acctC1", co.C, { branch: String(br.C2) })).status).toBe(403);
  });

  test("EXP-9 zero activity (company D): totals zero, no categories, no percentage", async () => {
    const d = (await expensesOf("admin", co.D)).kpis.expenses;
    expect(d.mtd).toEqual({ total: 0, priorTotal: 0, variance: { amount: 0, percent: null, direction: "flat" }, sections: [], groups: [] });
    expect(d.trend.every((t) => t.total === 0)).toBe(true);
  });

  test("EXP-10 company isolation: company E's expenses only; a company E user cannot read company C", async () => {
    const eCo = (await expensesOf("admin", co.E)).kpis.expenses;
    expect(eCo.mtd.total).toBe(4444);
    const cross = await expensesOf("onlyE", co.C);
    expect([400, 403]).toContain(cross.status);
    expect(cross.kpis).toBeUndefined();
  });

  test("EXP-11 without the Income Statement permission no expense figure is returned", async () => {
    const r = await expensesOf("noFin", co.C, { branch: "ALL" });
    expect(r.kpis).toEqual({ status: "forbidden" });
  });

  test("EXP-12 the period follows the dashboard dates (May as of May 31)", async () => {
    const r = await request(app).get("/api/dashboard/summary").query({ companyId: String(co.C), from: "2094-05-01", to: "2094-05-31", branch: "ALL" }).set(as("admin"));
    const may = r.body.sections.kpis.expenses;
    expect(may.mtd.total).toBe(1011);
    expect(may.mtd.priorTotal).toBe(0);
  });
});
