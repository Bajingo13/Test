// Test Case 1 - Dashboard Phase A2: KPI display helpers (utils/dashboardModel.mjs),
// the Income Statement drill-down link (pages/REPORTS/statementModel.mjs) and
// source guards. The figures themselves: backend/__tests__/dashboardKpi.http.test.js.
const fs = require("fs");
const path = require("path");

let m;
let s;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
  s = await import("../../pages/REPORTS/statementModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const isPage = src("pages", "REPORTS", "IncomeStatement.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");
const PHP = { code: "PHP", symbol: "P" };

describe("variance display", () => {
  test("up / down / flat with sign, percent and an accessible sentence", () => {
    expect(m.varianceDisplay({ amount: 1100, percent: 366.67, direction: "up" }, PHP))
      .toEqual({ arrow: "▲", tone: "positive", amountText: "+P1,100.00", percentText: "+366.67%", label: "Up P1,100.00 (366.67%)" });
    expect(m.varianceDisplay({ amount: -200, percent: -50, direction: "down" }, PHP))
      .toEqual({ arrow: "▼", tone: "negative", amountText: "-P200.00", percentText: "-50.00%", label: "Down P200.00 (50.00%)" });
    expect(m.varianceDisplay({ amount: 0, percent: 0, direction: "flat" }, PHP).tone).toBe("neutral");
  });

  test("a zero prior shows n/a, never a made-up percentage", () => {
    const d = m.varianceDisplay({ amount: 1000, percent: null, direction: "up" }, PHP);
    expect(d.percentText).toBe("n/a");
    expect(d.label).toBe("Up P1,000.00 - no percentage, the prior period is zero");
  });

  test("missing data renders as 'No comparison'", () => {
    expect(m.varianceDisplay(null, PHP)).toMatchObject({ amountText: "-", label: "No comparison" });
  });
});

describe("Income Statement drill-down", () => {
  test("the link carries the KPI's dates and company; anything malformed is dropped", () => {
    expect(m.incomeStatementLink({ from: "2093-03-01", to: "2093-03-20", companyId: 7 })).toBe("/reports/income-statement?from=2093-03-01&to=2093-03-20&companyId=7");
    expect(m.incomeStatementLink({ from: "03/01/2093", to: "x", companyId: "0" })).toBe("/reports/income-statement");
    expect(m.PATH_PERMISSIONS["/reports/income-statement"]).toEqual(["REPORTS.FINANCIAL", "VIEW"]);
  });

  test("the Income Statement reads the parameters, validated (a reversed range is ignored)", () => {
    const q = (o) => new URLSearchParams(o);
    expect(s.incomeStatementDeepLink(q({ from: "2093-03-01", to: "2093-03-20", companyId: "7" }))).toEqual({ from: "2093-03-01", to: "2093-03-20", companyId: "7" });
    expect(s.incomeStatementDeepLink(q({ from: "2093-03-21", to: "2093-03-20" }))).toEqual({ from: "", to: "", companyId: "" });
    expect(s.incomeStatementDeepLink(q({ from: "2093-3-1", to: "2093-03-20", companyId: "1; DROP" }))).toEqual({ from: "", to: "", companyId: "" });
    expect(s.incomeStatementDeepLink(null)).toEqual({ from: "", to: "", companyId: "" });
  });

  test("the Income Statement opens on those dates, forwards the company and generates once", () => {
    expect(isPage).toMatch(/const deepLink = useMemo\(\(\) => incomeStatementDeepLink\(searchParams\), \[\]\);/);
    expect(isPage).toMatch(/defaultFrom: deepLink\.from \|\| "2026-01-01", defaultTo: deepLink\.to \|\| today/);
    expect(isPage).toMatch(/\.\.\.\(deepLink\.companyId \? \{ companyId: deepLink\.companyId \} : \{\}\)/);
    expect(isPage).toMatch(/if \(deepLink\.from && deepLink\.to\) generateReport\(\);/);
  });
});

describe("trend sparkline", () => {
  test("both series on one scale, evenly spread; empty trend draws nothing", () => {
    const pts = m.sparklinePoints([{ revenue: 0, priorRevenue: 100 }, { revenue: 370, priorRevenue: 0 }, { revenue: 1400, priorRevenue: 200 }], { width: 100, height: 34, pad: 2 });
    expect(pts.max).toBe(1400);
    expect(pts.current.split(" ")).toHaveLength(3);
    expect(pts.current.split(" ")[0]).toBe("2.00,32.00"); // 0 sits on the baseline
    expect(pts.current.split(" ")[2]).toBe("98.00,2.00"); // the maximum at the top
    expect(m.sparklinePoints([])).toEqual({ current: "", prior: "", max: 0 });
  });
});

describe("dashboard page", () => {
  test("Revenue and Net Profit read the server's kpis section; no client-side financial formula", () => {
    expect(page).toMatch(/<SectionGate state=\{st\("kpis"\)\} onRetry=\{retry\}>/);
    expect(page).toMatch(/variance=\{k\.mtd\.variance\.revenue\}/);
    expect(page).toMatch(/variance=\{k\.ytd\.variance\.revenue\}/);
    expect(page).not.toMatch(/\(current - prior\)|current \/ prior|prior \* 100/);
  });

  test("drill-down buttons only with the Income Statement permission", () => {
    expect(page).toMatch(/const canDrill = canOpen\(access, "\/reports\/income-statement"\);/);
    expect(page).toMatch(/\{canOpen\(access, "\/reports\/income-statement"\) \? \(/);
  });

  test("comparison failures are shown, never as zero; the sparkline has a text alternative", () => {
    expect(page).toMatch(/Month and year-to-date comparisons could not be loaded\./);
    expect(page).toMatch(/<table className="dash-sr-only">/);
    expect(css).toMatch(/\.dash-sr-only \{/);
    expect(css).toMatch(/\[data-theme="dark"\] \.kpi-compare \{/);
  });
});
