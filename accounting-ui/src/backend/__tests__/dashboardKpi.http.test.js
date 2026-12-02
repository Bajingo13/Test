// Test Case 1 - Dashboard Phase A2 (DB-04 / DB-05): Revenue this month and
// year to date vs the prior equivalent periods, Gross Profit and Net Income -
// every figure equal to the Income Statement engine for the same dates,
// company and branch; period boundaries; zero prior; negative results;
// authorization; company and branch isolation; zero-branch company.
// Local test database only. Far-future dates (2092-2096) keep it apart.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const Kpi = require("../services/dashboardKpiService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(180000);

const P = "UAT-KPI-";
const co = {}, br = {}, acc = {}, tok = {};
const ids = { users: [] };

async function user(tag, roleCode, companies, branches = [], overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-KPI' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
async function account(key, cls, section) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2090-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  await pool.query("INSERT INTO account_group_codes (group_code, group_description, account_class, report_section, display_order, status) VALUES (?, ?, ?, ?, 10, 'ACTIVE')", [`${P}G${key}`, `${P}${key}`, cls, section]);
  await pool.query("INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)", [r.insertId, `${P}G${key}`, `${P}${key}`]);
}
let seq = 0;
async function jv(company, branchId, date, dr, cr, amount, status = "Posted") {
  const [h] = await pool.query(
    "INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, description, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'UAT-KPI', ?, ?, ?)",
    [company, branchId, `${P}JV-${++seq}`, date, amount, amount, status]
  );
  await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, 'x', 'x', ?, 0), (?, ?, ?, 'x', 'x', 0, ?)",
    [h.insertId, acc[dr].id, acc[dr].code, amount, h.insertId, acc[cr].id, acc[cr].code, amount]);
  return h.insertId;
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const round = (n) => Math.round(Number(n) * 100) / 100;
const AS_OF = "2093-03-20";
const summary = (who, company, extra = {}) =>
  request(app).get("/api/dashboard/summary").query({ companyId: String(company), from: "2093-03-01", to: AS_OF, ...extra }).set(as(who));
const incomeStatement = (who, company, from, to, extra = {}) =>
  request(app).get("/api/reports/income-statement")
    .query({ view: "structured", mode: "condensed", from, to, ytd: "0", comparePrev: "0", companyId: String(company), ...extra }).set(as(who));

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag}`]);
    co[tag] = c.insertId;
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
  }
  for (const b of ["A1", "A2"]) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${b}`, `${P}${b}`]))[0].insertId;
  await account("BANK", "ASSET", "CURRENT_ASSET");
  await account("REV", "INCOME", "REVENUE");
  await account("COS", "EXPENSE", "DIRECT_COST");
  await account("OPEX", "EXPENSE", "OPERATING_EXPENSE");
  // Company A, branch A1 / A2 (as of 2093-03-20)
  await jv(co.A, br.A1, "2092-01-15", "BANK", "REV", 100); // prior YTD
  await jv(co.A, br.A1, "2092-03-10", "BANK", "REV", 200); // prior YTD (and prior-year March trend)
  await jv(co.A, br.A1, "2092-03-25", "BANK", "REV", 50); // after the prior-YTD equivalent day: excluded
  await jv(co.A, br.A1, "2093-02-05", "BANK", "REV", 300); // prior month to date
  await jv(co.A, br.A1, "2093-02-25", "BANK", "REV", 70); // after the prior-month equivalent day; still YTD
  await jv(co.A, br.A1, "2093-03-01", "BANK", "REV", 400); // first day of the month: included
  await jv(co.A, br.A2, "2093-03-20", "BANK", "REV", 1000); // the as-of day itself: included
  await jv(co.A, br.A1, "2093-03-21", "BANK", "REV", 999); // after as of: excluded
  await jv(co.A, br.A1, "2093-03-05", "COS", "BANK", 150); // direct cost
  await jv(co.A, br.A1, "2093-03-06", "OPEX", "BANK", 600); // operating expense -> A1 net loss
  await jv(co.A, br.A1, "2093-03-07", "BANK", "REV", 8888, "Draft"); // not posted: excluded
  await jv(co.A, br.A1, "2093-03-08", "BANK", "REV", 7777, "Void"); // void: excluded
  // Company B (no branches)
  await jv(co.B, null, "2093-03-10", "BANK", "REV", 5000);
  await jv(co.B, null, "2093-02-10", "BANK", "REV", 5000);
  await user("admin", "ADMIN", [co.A, co.B], [br.A1, br.A2]);
  await user("acctA1", "ACCOUNTANT", [co.A], [br.A1]);
  await user("noFin", "ADMIN", [co.A], [br.A1, br.A2], [["REPORTS.FINANCIAL", "VIEW", 0]]);
  await user("onlyB", "ADMIN", [co.B]);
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

describe("period boundaries (pure, no clock / timezone involved)", () => {
  test("KPI-1 month to date, prior month to the same day, year to date, prior year to the same day", () => {
    expect(Kpi.kpiPeriods("2093-03-20")).toEqual({
      asOf: "2093-03-20",
      mtd: { from: "2093-03-01", to: "2093-03-20" },
      mtdPrior: { from: "2093-02-01", to: "2093-02-20" },
      ytd: { from: "2093-01-01", to: "2093-03-20" },
      ytdPrior: { from: "2092-01-01", to: "2092-03-20" },
    });
  });

  test("KPI-2 month ends and leap days clamp; January compares with the previous December", () => {
    expect(Kpi.kpiPeriods("2093-03-31").mtdPrior).toEqual({ from: "2093-02-01", to: "2093-02-28" });
    expect(Kpi.kpiPeriods("2096-03-31").mtdPrior).toEqual({ from: "2096-02-01", to: "2096-02-29" }); // leap year
    expect(Kpi.kpiPeriods("2096-02-29").ytdPrior).toEqual({ from: "2095-01-01", to: "2095-02-28" });
    expect(Kpi.kpiPeriods("2093-01-10").mtdPrior).toEqual({ from: "2092-12-01", to: "2092-12-10" });
    expect(Kpi.kpiPeriods("2093-01-10").ytd).toEqual({ from: "2093-01-01", to: "2093-01-10" });
    expect(Kpi.kpiPeriods("2093-12-31").ytdPrior).toEqual({ from: "2092-01-01", to: "2092-12-31" });
    expect(() => Kpi.kpiPeriods("2093-3-1")).toThrow();
  });

  test("KPI-3 trend: one window per month up to the as-of month, the last cut at the as-of day, prior year the same spans", () => {
    const t = Kpi.trendWindows("2096-02-29");
    expect(t.map((x) => [x.month, x.current.from, x.current.to, x.prior.from, x.prior.to])).toEqual([
      ["2096-01", "2096-01-01", "2096-01-31", "2095-01-01", "2095-01-31"],
      ["2096-02", "2096-02-01", "2096-02-29", "2095-02-01", "2095-02-28"],
    ]);
  });

  test("KPI-4 variance: amount, percent of |prior|, direction; no percent (never a division) when the prior is zero", () => {
    expect(Kpi.variance(1400, 300)).toEqual({ amount: 1100, percent: 366.67, direction: "up" });
    expect(Kpi.variance(200, 400)).toEqual({ amount: -200, percent: -50, direction: "down" });
    expect(Kpi.variance(1000, 0)).toEqual({ amount: 1000, percent: null, direction: "up" });
    expect(Kpi.variance(0, 0)).toEqual({ amount: 0, percent: null, direction: "flat" });
    expect(Kpi.variance(-100, -400)).toEqual({ amount: 300, percent: 75, direction: "up" }); // a smaller loss is an improvement
    expect(Kpi.variance(-500, 250)).toEqual({ amount: -750, percent: -300, direction: "down" });
  });
});

describe("figures (GET /api/dashboard/summary -> sections.kpis)", () => {
  let k;
  beforeAll(async () => {
    const r = await summary("admin", co.A, { branch: "ALL" });
    expect(r.status).toBe(200);
    k = r.body.sections.kpis;
  });

  test("KPI-5 revenue this month vs prior month to date (posted only; boundaries; branch A1 + A2)", () => {
    expect(k.status).toBe("ok");
    expect(k.asOf).toBe(AS_OF);
    expect(k.mtd.current.revenue).toBe(1400); // 400 (Mar 1) + 1000 (Mar 20); not Mar 21, not Draft / Void
    expect(k.mtd.prior.revenue).toBe(300); // Feb 1 - Feb 20 only
    expect(k.mtd.variance.revenue).toEqual({ amount: 1100, percent: 366.67, direction: "up" });
  });

  test("KPI-6 revenue year to date vs the prior year to the same day", () => {
    expect(k.ytd.current.revenue).toBe(1770); // 300 + 70 + 400 + 1000
    expect(k.ytd.prior.revenue).toBe(300); // 100 + 200; Mar 25 2092 is after Mar 20
    expect(k.ytd.variance.revenue).toEqual({ amount: 1470, percent: 490, direction: "up" });
  });

  test("KPI-7 gross profit and net income this month and year to date", () => {
    expect(k.mtd.current).toEqual({ revenue: 1400, grossProfit: 1250, netIncome: 650 });
    expect(k.ytd.current).toEqual({ revenue: 1770, grossProfit: 1620, netIncome: 1020 });
    expect(k.ytd.prior).toEqual({ revenue: 300, grossProfit: 300, netIncome: 300 });
  });

  test("KPI-8 monthly trend of the year with the prior year's same spans", () => {
    expect(k.trend.map((t) => [t.month, t.revenue, t.priorRevenue])).toEqual([
      ["2093-01", 0, 100],
      ["2093-02", 370, 0],
      ["2093-03", 1400, 200],
    ]);
  });

  test("KPI-17 (A2.1) revenue breakdown = the Income Statement's REVENUE group lines for the year to date", async () => {
    expect(k.revenueBreakdown).toEqual({ period: "ytd", total: 1770, groups: [{ label: `${P}REV`, amount: 1770 }] });
    const is = await incomeStatement("admin", co.A, k.periods.ytd.from, k.periods.ytd.to, { branch: "ALL" });
    const lines = is.body.nodes.filter((n) => n.kind === "group-line" && n.section === "REVENUE").map((n) => [n.label, n.values.current]);
    expect(lines).toEqual([[`${P}REV`, 1770]]);
  });

  test("KPI-18 (A2.1) expense summary = the expense section subtotals this month, shown positive; zero prior -> no percent", async () => {
    expect(k.expenses).toMatchObject({
      period: "mtd",
      total: 750,
      priorTotal: 0,
      variance: { amount: 750, percent: null, direction: "up" },
      sections: [{ key: "DIRECT_COST", section: "DIRECT_COST", label: "Direct costs", amount: 150 }, { key: "OPERATING_EXPENSE", section: "OPERATING_EXPENSE", label: "Operating expenses", amount: 600 }],
    });
    const is = await incomeStatement("admin", co.A, k.periods.mtd.from, k.periods.mtd.to, { branch: "ALL" });
    expect([is.body.sectionSubtotals.DIRECT_COST.current, is.body.sectionSubtotals.OPERATING_EXPENSE.current]).toEqual([-150, -600]);
    // revenue - expenses = net income (no other income in this data)
    expect(round(k.mtd.current.revenue - k.expenses.total)).toBe(k.mtd.current.netIncome);
  });

  test("KPI-19 (A2.1) the monthly trend also carries each month's net income", () => {
    expect(k.trend.map((t) => [t.month, t.netIncome])).toEqual([["2093-01", 0], ["2093-02", 370], ["2093-03", 650]]);
  });

  test("KPI-9 every figure equals the Income Statement (structured) for the same dates and company", async () => {
    for (const [cmp, range] of [[k.mtd.current, k.periods.mtd], [k.mtd.prior, k.periods.mtdPrior], [k.ytd.current, k.periods.ytd], [k.ytd.prior, k.periods.ytdPrior]]) {
      const is = await incomeStatement("admin", co.A, range.from, range.to, { branch: "ALL" });
      expect(is.status).toBe(200);
      expect([range.from, cmp.revenue, cmp.grossProfit, cmp.netIncome])
        .toEqual([range.from, is.body.sectionSubtotals.REVENUE.current, is.body.computed.GROSS_PROFIT.current, is.body.computed.NET_INCOME.current]);
    }
  });
});

describe("branch and company scope", () => {
  test("KPI-10 branch A1: its own figures, including a NEGATIVE net income, reconciled to the Income Statement for A1", async () => {
    const r = await summary("admin", co.A, { branch: String(br.A1) });
    const k = r.body.sections.kpis;
    expect(k.mtd.current).toEqual({ revenue: 400, grossProfit: 250, netIncome: -350 });
    expect(k.mtd.variance.netIncome.direction).toBe("down");
    const is = await incomeStatement("admin", co.A, k.periods.mtd.from, k.periods.mtd.to, { branch: String(br.A1) });
    expect([is.body.sectionSubtotals.REVENUE.current, is.body.computed.GROSS_PROFIT.current, is.body.computed.NET_INCOME.current]).toEqual([400, 250, -350]);
  });

  test("KPI-11 branch A2: no revenue last month -> variance has no percentage (zero denominator)", async () => {
    const k = (await summary("admin", co.A, { branch: String(br.A2) })).body.sections.kpis;
    expect(k.mtd.current.revenue).toBe(1000);
    expect(k.mtd.prior.revenue).toBe(0);
    expect(k.mtd.variance.revenue).toEqual({ amount: 1000, percent: null, direction: "up" });
  });

  test("KPI-12 a single-branch user gets only that branch, whatever branch is asked for", async () => {
    const own = await summary("acctA1", co.A);
    expect(own.status).toBe(200);
    expect(own.body.sections.kpis.mtd.current.revenue).toBe(400);
    const other = await summary("acctA1", co.A, { branch: String(br.A2) });
    expect(other.status).toBe(403);
  });

  test("KPI-13 zero-branch company B: its own figures only; Company A's never included", async () => {
    const k = (await summary("admin", co.B)).body.sections.kpis;
    expect(k.mtd.current.revenue).toBe(5000);
    expect(k.mtd.prior.revenue).toBe(5000);
    expect(k.mtd.variance.revenue).toEqual({ amount: 0, percent: 0, direction: "flat" });
    expect(k.ytd.current.revenue).toBe(10000);
  });

  test("KPI-14 company isolation: a user of Company B cannot read Company A", async () => {
    const r = await summary("onlyB", co.A);
    expect([400, 403]).toContain(r.status);
    expect(r.body.sections).toBeUndefined();
  });

  test("KPI-15 authorization: without the Income Statement permission the comparisons are withheld, never zero", async () => {
    const s = (await summary("noFin", co.A, { branch: "ALL" })).body.sections;
    expect(s.kpis).toEqual({ status: "forbidden" });
    expect(s.income).toEqual({ status: "forbidden" });
  });

  test("KPI-20 (A2.1, DB-17) Recent Activities include events logged under the real module names (JV, INV), company and branch scoped", async () => {
    const jvA1 = await jv(co.A, br.A1, "2093-03-11", "BANK", "REV", 1, "Draft");
    const jvA2 = await jv(co.A, br.A2, "2093-03-11", "BANK", "REV", 1, "Draft");
    const jvB = await jv(co.B, null, "2093-03-11", "BANK", "REV", 1, "Draft");
    const log = (company, module, entityType, id, text) =>
      pool.query("INSERT INTO audit_logs (module, entity_type, entity_id, action, description, company_id) VALUES (?, ?, ?, 'CREATE', ?, ?)", [module, entityType, id, text, company]);
    await log(co.A, "JV", "JV", jvA1, `${P}A1 JV created`);
    await log(co.A, "JV", "JV", jvA2, `${P}A2 JV created`);
    await log(co.B, "JV", "JV", jvB, `${P}B JV created`);
    const texts = async (company, branch) => {
      const r = await summary("admin", company, branch ? { branch } : {});
      return r.body.sections.activity.items.map((i) => i.description);
    };
    const all = await texts(co.A, "ALL");
    expect(all).toEqual(expect.arrayContaining([`${P}A1 JV created`, `${P}A2 JV created`]));
    expect(all).not.toContain(`${P}B JV created`);
    const a1 = await texts(co.A, String(br.A1));
    expect(a1).toContain(`${P}A1 JV created`);
    expect(a1).not.toContain(`${P}A2 JV created`);
    expect(await texts(co.B)).toContain(`${P}B JV created`);
  });

  test("KPI-16 the as-of date follows the selected period's end (date selection changes the KPIs)", async () => {
    const r = await request(app).get("/api/dashboard/summary").query({ companyId: String(co.A), from: "2093-02-01", to: "2093-02-28", branch: "ALL" }).set(as("admin"));
    const k = r.body.sections.kpis;
    expect(k.asOf).toBe("2093-02-28");
    expect(k.mtd.current.revenue).toBe(370);
    expect(k.periods.mtdPrior).toEqual({ from: "2093-01-01", to: "2093-01-28" });
    expect(k.mtd.prior.revenue).toBe(0);
  });
});
