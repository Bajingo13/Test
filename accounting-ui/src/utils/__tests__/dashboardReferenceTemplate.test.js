// Test Case 1 - Dashboard visual correction: the owner's reference arrangement
// (TEST CASE 1.docx p.15, 1536x1024) as a render template for the SYSTEM
// DEFAULT layout only. Saved / customized layouts keep the 12-column flow and
// their stored data is never rewritten. The bank list fails closed (FS-10).
const fs = require("fs");
const path = require("path");

let M;
beforeAll(async () => {
  M = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");

// the system default (dashboard.jsx DEFAULT_WIDGETS with the library spans)
const DEFAULT = [
  ["revenueMtd", 3], ["revenueYtd", 3], ["netIncomeYtd", 3], ["cashPosition", 3],
  ["revenueTrend", 5], ["revenueBreakdown", 3], ["expenseSummary", 4],
  ["receivables", 4], ["payables", 4], ["bankAccounts", 4],
  ["cashFlowChart", 4], ["yearComparison", 4], ["recentActivity", 4],
].map(([id, span]) => ({ id, span }));
const LIBRARY = DEFAULT.map((x) => ({ id: x.id, span: x.span, kind: ["revenueMtd", "revenueYtd", "netIncomeYtd", "cashPosition"].includes(x.id) ? "kpi" : undefined }));

// the saved layout "Demo (no bank list)" exactly as stored in dashboard_layouts.layout_json
const SAVED_DEMO_JSON = '{"version": 3, "widgets": [{"id": "revenueMtd", "span": 3}, {"id": "revenueYtd", "span": 3}, {"id": "netIncomeYtd", "span": 3}, {"id": "cashPosition", "span": 3}, {"id": "revenueTrend", "span": 5}, {"id": "revenueBreakdown", "span": 3}, {"id": "expenseSummary", "span": 4}, {"id": "receivables", "span": 4}, {"id": "payables", "span": 4}, {"id": "cashFlowChart", "span": 4}, {"id": "yearComparison", "span": 4}, {"id": "recentActivity", "span": 4}]}';

describe("when the reference template is used", () => {
  test("system default on screen, no named layout, not customizing -> template", () => {
    expect(M.referenceTemplateActive({ layout: DEFAULT, defaults: DEFAULT, customizing: false, activeLayoutId: null })).toBe(true);
  });
  test("a named / saved layout never uses it - even one identical to the default", () => {
    expect(M.referenceTemplateActive({ layout: DEFAULT, defaults: DEFAULT, customizing: false, activeLayoutId: 33 })).toBe(false);
  });
  test("customizing always uses the 12-column flow (drag / resize work on spans)", () => {
    expect(M.referenceTemplateActive({ layout: DEFAULT, defaults: DEFAULT, customizing: true, activeLayoutId: null })).toBe(false);
  });
  test("any change to widgets, order or widths -> flow", () => {
    const resized = DEFAULT.map((x) => (x.id === "payables" ? { ...x, span: 6 } : x));
    const moved = [DEFAULT[1], DEFAULT[0], ...DEFAULT.slice(2)];
    for (const l of [resized, moved, DEFAULT.slice(1)]) expect(M.referenceTemplateActive({ layout: l, defaults: DEFAULT, customizing: false, activeLayoutId: null })).toBe(false);
  });
});

describe("template regions", () => {
  test("the 13 default widgets map to KPI / analytics / AR-AP / cash-flow-YoY / independent right column (Bank above Recent Activities)", () => {
    const r = M.referenceRegions(DEFAULT.map((x) => ({ widget: { id: x.id }, span: x.span })));
    expect(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.map((x) => x.widget.id)]))).toEqual({
      kpis: ["revenueMtd", "revenueYtd", "netIncomeYtd", "cashPosition"],
      analytics: ["revenueTrend", "revenueBreakdown", "expenseSummary"],
      lowerTop: ["receivables", "payables"],
      lowerBottom: ["cashFlowChart", "yearComparison"],
      right: ["bankAccounts", "recentActivity"],
    });
  });
  test("a missing or extra widget -> no template (flow)", () => {
    const base = DEFAULT.map((x) => ({ widget: { id: x.id }, span: x.span }));
    expect(M.referenceRegions(base.filter((x) => x.widget.id !== "bankAccounts"))).toBeNull();
    expect(M.referenceRegions([...base, { widget: { id: "topCustomers" }, span: 6 }])).toBeNull();
  });
});

describe("saved layouts are untouched (compatibility)", () => {
  test('"Demo (no bank list)": its stored widgets read back identically (ids, widths, order), it stays on the flow layout and gets no Bank Accounts', () => {
    const stored = JSON.parse(SAVED_DEMO_JSON);
    const read = M.sanitizeLayoutV3(stored.widgets, LIBRARY, DEFAULT);
    expect(JSON.stringify(read)).toBe(JSON.stringify(stored.widgets));
    expect(read.some((x) => x.id === "bankAccounts")).toBe(false);
    expect(M.referenceTemplateActive({ layout: read, defaults: DEFAULT, customizing: false, activeLayoutId: 33 })).toBe(false);
    expect(M.referenceTemplateActive({ layout: read, defaults: DEFAULT, customizing: false, activeLayoutId: null })).toBe(false);
  });
  test("the template is render-only: no layout is written, the default definition is unchanged", () => {
    const block = page.slice(page.indexOf("const refRegions ="), page.indexOf("const refRegions =") + 400);
    expect(block).not.toMatch(/setLayout|writeUserCompanyLayout|server\.(create|update|setDefault)/);
    expect(page).toMatch(/const DEFAULT_LAYOUT = defaultLayout\(WIDGET_LIBRARY, DEFAULT_WIDGETS\);/);
    expect(page).toMatch(/referenceTemplateActive\(\{ layout: shownLayout, defaults: DEFAULT_LAYOUT, customizing, activeLayoutId \}\)/);
    expect(page).toMatch(/data-layout-template="reference"/);
    expect(page).toMatch(/data-layout-template="flow"/);
    // the flow branch still renders every widget of the shown layout in order
    expect(page).toMatch(/\{activeWidgets\.map\(\(x\) => frame\(x, false\)\)\}/);
  });
});

describe("bank list fails closed (FS-10)", () => {
  test("no bank names, numbers or per-account balances while bank accounts are not isolated by company", () => {
    expect(panels).toMatch(/export const BANK_LIST_ISOLATED = false;/);
    const fn = panels.slice(panels.indexOf("export function BankAccountsPanel"), panels.indexOf("// Bank & Cash Movement"));
    const closed = fn.slice(fn.indexOf("if (!BANK_LIST_ISOLATED) {"), fn.indexOf("  return (\n    <SectionGate", fn.indexOf("if (!BANK_LIST_ISOLATED) {")));
    expect(closed).toContain('data-testid="dx-bank-withheld"');
    expect(closed).not.toMatch(/accounts\.map|bankName|accountNoLast4|coaCode|daily-cash-position/);
    expect(closed).toMatch(/formatMoney\(c\.endingBalance, currency\)/);
  });
});

describe("header and typography (reference)", () => {
  test("Customize Dashboard / Refresh / Add Widget in the header; saved layout, auto-refresh and export kept in More options", () => {
    const actions = page.slice(page.indexOf('<div className="dashboard-header-actions">'), page.indexOf("</section>", page.indexOf('<div className="dashboard-header-actions">')));
    const more = actions.slice(actions.indexOf('id="dash-more-panel"'), actions.indexOf('data-testid="dash-customize"'));
    for (const id of ["dash-layout-picker", "dash-autorefresh"]) expect(more).toContain(`data-testid="${id}"`);
    expect(more).toContain("<DashboardExportMenu exporter={exporter} disabled={!exportReady} />");
    expect(actions).toMatch(/data-testid="dash-more"/);
    expect(actions.indexOf('data-testid="dash-customize"')).toBeLessThan(actions.indexOf('data-testid="dash-refresh"'));
    expect(actions.indexOf('data-testid="dash-refresh"')).toBeLessThan(actions.indexOf('<Plus size={16} aria-hidden="true" /> Add Widget'));
  });
  test("the developer-credits period stays exactly where it was", () => {
    expect(page).toMatch(/Figures from your posted accounting records<CreditsPeriod onOpen=\{\(\) => setShowCredits\(true\)\} triggerRef=\{creditsTriggerRef\} \/>/);
  });
  test("CSS: 28px title, 16px widget titles, 28px KPI values; template geometry 130 / 230 / 190 / 278 / 240 / 228 and a 348px right column", () => {
    const block = css.slice(css.indexOf("Test Case 1 Dashboard visual correction"));
    expect(block).toMatch(/\.dashboard-page \.dx-welcome h1 \{\s*margin: 0;\s*font-size: 28px;/);
    expect(block).toMatch(/\.widget-title h3 \{\s*font-size: 16px;/);
    expect(block).toMatch(/\.dx-kpi-value \{\s*font-size: 28px;/);
    for (const rule of [/\.dx-ref-kpis > \.dx-ref-item \{ height: 130px; \}/, /\.dx-ref-analytics > \.dx-ref-item \{ height: 230px; \}/, /\.dx-ref-aging > \.dx-ref-item \{ height: 190px; \}/, /\.dx-ref-trends > \.dx-ref-item \{ height: 278px; \}/, /\.dx-ref-bankAccounts \{ height: 240px; \}/, /\.dx-ref-recentActivity \{ height: 228px; \}/]) expect(block).toMatch(rule);
    expect(block).toMatch(/grid-template-columns: minmax\(0, 1fr\) 348px;/);
    expect(block).toMatch(/grid-template-columns: minmax\(0, 554fr\) minmax\(0, 383fr\) minmax\(0, 313fr\);/);
  });
  test("scrolling inside a fixed-height card is a named, focusable region", () => {
    expect(page).toMatch(/tabIndex: 0, role: "region", "aria-label": `\$\{title\} \(scrolls\)`/);
  });
});
