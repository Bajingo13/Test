// Test Case 1 - Dashboard Phase A2.1 (design alignment): display helpers for the
// redesigned panels (utils/dashboardModel.mjs) and source guards on the layout.
// The figures: backend/__tests__/dashboardKpi.http.test.js (KPI-17..19).
const fs = require("fs");
const path = require("path");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
const sidebar = src("components", "sidebar", "sidebar.jsx");

describe("display helpers", () => {
  test("changeFrom uses the server's variance rule (percent of |reference|, none when zero)", () => {
    expect(m.changeFrom(1250, 1000)).toEqual({ amount: 250, percent: 25, direction: "up" });
    expect(m.changeFrom(-50, 200)).toEqual({ amount: -250, percent: -125, direction: "down" });
    expect(m.changeFrom(10, 0)).toEqual({ amount: 10, percent: null, direction: "up" });
    expect(m.changeFrom(0, 0)).toEqual({ amount: 0, percent: null, direction: "flat" });
  });

  test("expenses: an increase is shown as unfavourable (red), a decrease favourable", () => {
    const up = m.varianceDisplay({ amount: 100, percent: 10, direction: "up" }, null);
    expect(m.invertTone(up).tone).toBe("negative");
    expect(m.invertTone({ ...up, tone: "negative" }).tone).toBe("positive");
    expect(m.invertTone({ ...up, tone: "neutral" }).tone).toBe("neutral");
  });

  test("running bank balance across chart buckets", () => {
    expect(m.runningBalances(100, [{ inflows: 50, outflows: 20 }, { inflows: 0, outflows: 200 }])).toEqual([130, -70]);
    expect(m.runningBalances(5, null)).toEqual([]);
  });

  test("donut shares: positives only, exactly 100 in total, arcs end-to-end", () => {
    const s = m.shares([{ label: "A", amount: 1 }, { label: "B", amount: 1 }, { label: "C", amount: 1 }, { label: "X", amount: -5 }, { label: "Z", amount: 0 }]);
    expect(s.total).toBe(3);
    expect(s.rows.map((r) => r.label)).toEqual(["A", "B", "C"]);
    expect(s.rows.reduce((t, r) => t + r.share, 0)).toBeCloseTo(100, 5);
    expect(m.shares([])).toEqual({ total: 0, rows: [] });
    const arcs = m.donutArcs([{ share: 50 }, { share: 50 }], 40);
    expect(arcs[0].offset).toBe("0.00");
    expect(Number(arcs[1].offset)).toBeCloseTo(-(Math.PI * 40), 1);
  });

  test("nice axis ticks and empty data", () => {
    expect(m.niceTicks(8500)).toEqual({ max: 10000, ticks: [0, 2500, 5000, 7500, 10000] });
    expect(m.niceTicks(0)).toEqual({ max: 1, ticks: [0] });
  });

  test("relative time and initials", () => {
    const now = new Date("2026-12-02T12:00:00Z");
    expect(m.relativeTime("2026-12-02T11:58:00Z", now)).toBe("2 minutes ago");
    expect(m.relativeTime("2026-12-02T10:00:00Z", now)).toBe("2 hours ago");
    expect(m.relativeTime("2026-11-30T12:00:00Z", now)).toBe("2 days ago");
    expect(m.relativeTime("bad", now)).toBe("");
    expect(m.initials("UAT-A2-admin")).toBe("UA");
    expect(m.initials("BDO")).toBe("BD");
    expect(m.initials("")).toBe("?");
  });
});

describe("layout follows the design reference", () => {
  test("default widgets: 4 KPI cards, trend / breakdown / expenses, AR / AP / banks, cash flow / year-to-year / activities", () => {
    const block = page.slice(page.indexOf("const DEFAULT_WIDGETS = ["), page.indexOf("];", page.indexOf("const DEFAULT_WIDGETS = [")));
    expect([...block.matchAll(/"([a-zA-Z]+)"/g)].map((x) => x[1])).toEqual([
      "revenueMtd", "revenueYtd", "netIncomeYtd", "cashPosition",
      "revenueTrend", "revenueBreakdown", "expenseSummary",
      "receivables", "payables", "bankAccounts",
      "cashFlowChart", "yearComparison", "recentActivity",
    ]);
  });

  test("column spans add up to full 12-column rows", () => {
    const span = (id) => Number(page.match(new RegExp(`id: "${id}"[^\\n]*span: (\\d+)`))[1]);
    expect(["revenueMtd", "revenueYtd", "netIncomeYtd", "cashPosition"].map(span).reduce((a, b) => a + b)).toBe(12);
    expect(["revenueTrend", "revenueBreakdown", "expenseSummary"].map(span).reduce((a, b) => a + b)).toBe(12);
    expect(["receivables", "payables", "bankAccounts"].map(span).reduce((a, b) => a + b)).toBe(12);
    expect(["cashFlowChart", "yearComparison", "recentActivity"].map(span).reduce((a, b) => a + b)).toBe(12);
  });

  test("Customize Dashboard is a real mode: the layout controls appear only while customizing", () => {
    // Test Case 1 A7: customizing edits a draft (Save / Cancel); Reset restores the default into the draft
    expect(page).toMatch(/onClick=\{startCustomizing\} aria-pressed=\{customizing\}/);
    expect(page).toMatch(/const controls = customizing \? \(/);
    expect(page).toMatch(/onClick=\{resetDraft\}>Reset Layout<\/button>/);
  });

  test("no global search, notification bell or other control without a backend", () => {
    const jsx = page.slice(page.indexOf('<div className="dashboard-page">')).replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(jsx).not.toMatch(/type="search"|placeholder="Search anything|notification|bell|unread/i);
    expect(panels).not.toMatch(/Real-Time|real-time|Customize|Budget:|Collection Rate|On-Time Payment/);
  });

  test("panels only lay out server figures and link with permission", () => {
    for (const s of ['st("kpis")', 'st("cash")', 'st(sectionKey)', 'st("activity")']) expect(panels).toContain(s);
    for (const p of ['"/reports/income-statement"', '"/reports/daily-cash-position"', '"/admin/audit-logs"']) expect(panels).toContain(`canOpen(access, ${p})`);
    expect(m.PATH_PERMISSIONS["/reports/daily-cash-position"]).toEqual(["REPORTS.FINANCIAL", "VIEW"]);
    expect(m.PATH_PERMISSIONS["/admin/audit-logs"]).toEqual(["ADMIN.AUDIT_LOGS", "VIEW"]);
    // the cash flow panel says what it is not
    expect(panels).toMatch(/Operating \/ investing \/ financing classification is not set up/);
  });

  test("charts have text alternatives", () => {
    expect((panels.match(/<table className="dash-sr-only">/g) || []).length).toBeGreaterThanOrEqual(2);
    // Test Case 1 A4: the trend chart is an interactive group of labelled points
    expect(panels).toMatch(/role="group" aria-label=\{`Monthly revenue/);
  });

  test("sidebar: icons on the top-level items, the shared branch control kept (Phase A: in the global header)", () => {
    expect(sidebar).toMatch(/<LayoutDashboard className="nav-icon" aria-hidden="true" \/>/);
    expect(src("components", "layout", "GlobalHeader.jsx")).toMatch(/<ActiveBranchSelector variant="header"/);
    expect(src("components", "sidebar", "Sidebar.css")).toMatch(/filter: brightness\(0\) invert\(1\);/);
  });
});
