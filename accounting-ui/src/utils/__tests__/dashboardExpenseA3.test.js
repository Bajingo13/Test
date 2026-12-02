// Test Case 1 - Dashboard Phase A3 (DB-09): the Expenses Summary panel's
// controls. The figures: backend/__tests__/dashboardExpenseA3.http.test.js.
const fs = require("fs");
const path = require("path");

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");
const start = panels.indexOf("// Test Case 1 A3 (DB-09): expense analytics in the one Expenses Summary panel");
const panel = panels.slice(start, panels.indexOf("// AR / AP", start));

describe("one expense analytics widget", () => {
  test("the existing Expenses Summary widget is extended, not duplicated", () => {
    expect((page.match(/id: "expenseSummary"/g) || []).length).toBe(1);
    expect(page).not.toMatch(/id: "expense(Analytics|Trend|Breakdown)"/);
    expect(page).toMatch(/case "expenseSummary":\s*return <ExpenseSummaryPanel \{\.\.\.props\} \/>;/);
  });
});

describe("controls are real and filter the panel", () => {
  test("period switch: This Month / Year to Date (pressed state)", () => {
    expect(panel).toMatch(/\["mtd", "This Month", "last month to date"\]/);
    expect(panel).toMatch(/\["ytd", "Year to Date", "last year to date"\]/);
    expect(panel).toMatch(/aria-pressed=\{period === id\} onClick=\{\(\) => \{ setPeriod\(id\); setFocus\(null\); \}\}/);
    expect(panel).toMatch(/const block = e\[period\]/);
  });

  test("classification: by Income Statement section or by account group", () => {
    expect(panel).toMatch(/\["sections", "By section"\]/);
    expect(panel).toMatch(/\["groups", "By account group"\]/);
    expect(panel).toMatch(/const items = block\[view\] \|\| \[\];/);
  });

  test("category filter: legend buttons toggle the filter; total, donut and trend follow it; Show all clears it", () => {
    expect(panel).toMatch(/aria-pressed=\{selected === r\.key\} onClick=\{\(\) => setFocus\(selected === r\.key \? null : r\.key\)\}/);
    expect(panel).toMatch(/formatMoney\(chosen \? chosen\.amount : block\.total, currency\)/);
    expect(panel).toMatch(/activeKey=\{selected\}/);
    expect(panel).toMatch(/<ExpenseTrend rows=\{trendRows\} selected=\{selected\} currency=\{currency\} \/>/);
    expect(panels).toMatch(/const value = \(r\) => \(selected \? r\.by\?\.\[selected\] \|\| 0 : r\.total\);/);
    expect(panel).toMatch(/onClick=\{\(\) => setFocus\(null\)\} data-testid="dx-expense-clear">Show all/);
  });

  test("credit adjustments are reported (not hidden, not charted as negative slices)", () => {
    expect(panel).toMatch(/const credits = items\.filter\(\(i\) => i\.amount < 0\);/);
    expect(panel).toMatch(/Credit adjustments \(net credits, not in the chart\)/);
  });

  test("drill-down to the Income Statement for the chosen period, with permission", () => {
    expect(panel).toMatch(/canOpen\(access, "\/reports\/income-statement"\) \?/);
    expect(panel).toMatch(/incomeStatementLink\(\{ \.\.\.range, companyId: summary\?\.meta\?\.companyId \}\)/);
    expect(panel).toMatch(/const range = k\.periods\[period\];/);
  });

  test("no invented budget: Budget vs actual is stated as unavailable", () => {
    expect(panel).toMatch(/Budget vs actual: not available - no budgets are configured\./);
    expect(panel).not.toMatch(/budget(Amount|Total)|Budget: /);
  });

  test("accessible: chart has a text table, controls keep a focus ring, cost increases shown as unfavourable", () => {
    expect(panels).toMatch(/<caption>Monthly expenses \{year\} and \{prevYear\}<\/caption>/);
    expect(css).toMatch(/\.dx-legend-button:focus-visible/);
    expect(panel).toMatch(/invertTone\(varianceDisplay\(block\.variance, currency\)\)/);
  });

  test("the second dashboard row still fills 12 columns (5 + 3 + 4)", () => {
    const span = (id) => Number(page.match(new RegExp(`id: "${id}"[^\\n]*span: (\\d+)`))[1]);
    expect([span("revenueTrend"), span("revenueBreakdown"), span("expenseSummary")]).toEqual([5, 3, 4]);
  });

  test("the mobile logo clipping fix is a narrow sidebar rule for the collapsed rail on phones", () => {
    const sb = src("components", "sidebar", "Sidebar.css");
    expect(sb).toMatch(/@media \(max-width: 640px\) \{\s*\.sidebar\.collapsed \.sidebar-logo-image \{\s*width: 46px;\s*\}\s*\}\s*$/);
  });
});
