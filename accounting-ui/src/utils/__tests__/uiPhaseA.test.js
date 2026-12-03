// Test Case 1 - Phase A (owner's exact UI/UX design): global sidebar, the one
// shared header, Dashboard density and the restored developer-credits popup.
// Source guards (the browser UAT checks the behaviour; figures are covered by
// the A1-A9 suites, which this phase does not change).
const fs = require("fs");
const path = require("path");

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const app = src("App.jsx");
const sidebar = src("components", "sidebar", "sidebar.jsx");
const sidebarCss = src("components", "sidebar", "Sidebar.css");
const accounting = src("components", "sidebar", "accountingMenuConfig.js");
const header = src("components", "layout", "GlobalHeader.jsx");
const headerCss = src("components", "layout", "GlobalHeader.css");
const slots = src("components", "layout", "HeaderSlots.jsx");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");
const credits = src("pages", "DASHBOARD", "DeveloperCredits.jsx");

const routes = new Set([...app.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]));
const pathsIn = (text) => [...text.matchAll(/path: "([^"]+)"/g)].map((m) => m[1]);

describe("sidebar - existing routes only, compact owner design", () => {
  test("every navigation group is built from the existing menu configs", () => {
    for (const name of ["ACCOUNTING_MENU", "REPORTS_MENU", "FILE_SETUP_SECTION", "ADMINISTRATION_MENU"]) expect(sidebar).toContain(name);
    expect(accounting).toMatch(/\.\.\.TRANSACTIONS_MENU/);
    expect(accounting).toMatch(/FILE_SETUP_MENU\.find\(\(n\) => n\.id === "coa"\)/);
    expect(accounting).toMatch(/FILE_SETUP_MENU\.filter\(\(n\) => n\.id !== "coa"\)/);
  });

  test("no menu item points at a route that does not exist (no fake links)", () => {
    const menuFiles = ["accountingMenuConfig.js", "fileSetupMenuConfig.js", "transactionsMenuConfig.js", "reportsMenuConfig.js", "administrationMenuConfig.js"];
    const missing = [];
    for (const f of menuFiles) for (const p of pathsIn(src("components", "sidebar", f))) if (!routes.has(p)) missing.push(`${f}: ${p}`);
    expect(missing).toEqual([]);
    expect(accounting).toMatch(/path: "\/reports\/general-ledger"/); // the working GL report, not the /ledger placeholder
    expect(accounting).toMatch(/path: "\/posting"/);
  });

  test("permissions still filter every leaf and hide empty groups", () => {
    expect(sidebar).toMatch(/<NavTree nodes=\{g\.nodes\} namespace=\{g\.id\} canAccess=\{can\} \/>/);
    expect(sidebar).toMatch(/GROUPS\.filter\(\(g\) => anyVisible\(g\.nodes, can\)\)/);
    expect(sidebar).toMatch(/pathAllowed\(n\.path, can\)/);
  });

  test("groups are collapsible, remembered, and the active page's group opens", () => {
    expect(sidebar).toMatch(/aria-expanded=\{open\}/);
    expect(sidebar).toMatch(/localStorage\.setItem\(OPEN_KEY/);
    expect(sidebar).toMatch(/treeHasPath\(g\.nodes, location\.pathname\)/);
  });

  test("212px open / 64px rail, flat navy, no theme or branch control in the sidebar", () => {
    expect(sidebarCss).toMatch(/\.sidebar\.expanded \{\s*width: 212px;/);
    expect(sidebarCss).toMatch(/\.app-main--sidebar-open \{\s*margin-left: 212px;/);
    expect(sidebarCss).toMatch(/\.sidebar\.collapsed \{\s*width: 64px;/);
    expect(sidebarCss).toMatch(/background: #142946;/);
    expect(sidebar).not.toMatch(/ThemeToggle|ActiveBranchSelector/);
  });
});

describe("global header - one shared header, working controls only", () => {
  test("rendered once by the app shell for application pages (not login / print / verify)", () => {
    expect(app).toMatch(/\{isAppPage \? <GlobalHeader \/> : null\}/);
    expect(app).toMatch(/<HeaderSlotsProvider>\s*<AppLayout \/>\s*<\/HeaderSlotsProvider>/);
    expect(app).toMatch(/fontFamily: isAppPage \? "var\(--font-ui\)" : "Arial, sans-serif"/);
    expect(src("theme.css")).toMatch(/--font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI"/);
  });

  test("branch, theme, Settings and the signed-in user - no search, notification, support, task or approval control", () => {
    expect(header).toMatch(/<ActiveBranchSelector variant="header" \/>/);
    expect(header).toMatch(/<ThemeToggle className="app-header-theme" \/>/);
    expect(header).toMatch(/canOpen\(state\.access, SETTINGS_PATH\)/);
    const code = header.replace(/\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(code).not.toMatch(/search|notification|bell|support|ticket|approval|task/i);
  });

  test("the Dashboard places its OWN controls in the header slots (no duplicate company / branch control)", () => {
    expect(header).toMatch(/const PAGES_WITH_OWN_HEADER = new Set\(\["\/dashboard"\]\);/);
    expect(header).toMatch(/\{ownHeader \? null : <ActiveBranchSelector variant="header" \/>\}/);
    expect(page).toMatch(/const headerStart = headerPortal\("start", companyControl\);/);
    expect(page).toMatch(/const headerTools = headerPortal\("tools", <>\{branchControl\}\{periodControl\}<\/>\);/);
    expect(page).toMatch(/const headerUser = headerPortal\("user", userControls\);/);
    // outside the app shell the Dashboard keeps its own header
    expect(page).toMatch(/<header className="dx-topbar" aria-label="Dashboard header">/);
    expect(slots).toMatch(/createPortal\(children, el\)/);
  });

  test("slim: 56px bar edge to edge of the content area; phones wrap", () => {
    expect(headerCss).toMatch(/\.app-header \{[\s\S]*?min-height: 56px;[\s\S]*?margin: -24px -24px 18px;/);
    expect(headerCss).toMatch(/@media \(max-width: 640px\) \{\s*\.app-header \{\s*margin: -12px -12px 12px;/);
  });
});

describe("Dashboard - owner's two sentences and the developer-credits period", () => {
  test("the subtitle keeps both sentences; the final period of the second is the trigger", () => {
    expect(page).toMatch(/Here's what's happening with your business today\.\{" "\}/);
    expect(page).toMatch(/Figures from your posted accounting records<CreditsPeriod onOpen=\{\(\) => setShowCredits\(true\)\} triggerRef=\{creditsTriggerRef\} \/>/);
  });

  test("original text and visual treatment (3a3a76b^)", () => {
    expect(credits).toMatch(/export const DEVELOPER_CREDITS_TEXT = "Developed by JJ and DJ with JR ";/);
    expect(credits).toMatch(/className="simple-dev-modal"/);
    expect(credits).toMatch(/className="simple-dev-box"/);
    expect(credits).toMatch(/className="simple-dev-close"/);
    expect(css).toMatch(/\.simple-dev-modal \{\s*position: fixed;\s*inset: 0;\s*background: rgba\(0, 0, 0, 0\.18\);/);
    expect(css).toMatch(/\.simple-dev-box p \{\s*margin: 0;\s*font-size: 15px;\s*font-weight: 800;/);
  });

  test("a real labelled button (mouse + keyboard), a modal dialog, Escape / close / outside click, focus kept and returned", () => {
    expect(credits).toMatch(/<button\s+type="button"\s+ref=\{triggerRef\}\s+className="secret-period"/);
    expect(credits).toMatch(/aria-label="Developer credits"/);
    expect(credits).toMatch(/role="dialog"\s+aria-modal="true"/);
    expect(credits).toMatch(/aria-label="Close developer credits"/);
    expect(credits).toMatch(/if \(e\.key === "Escape"\)/);
    expect(credits).toMatch(/onClick=\{onClose\} data-testid="dash-credits-backdrop"/);
    expect(credits).toMatch(/trigger\?\.focus\(\);/);
    // looks exactly like the period it replaces
    expect(css).toMatch(/\.dashboard-page \.secret-period \{\s*all: unset;\s*color: inherit;\s*cursor: pointer;/);
  });

  test("it never opens by itself", () => {
    expect(page).toMatch(/useState\(false\);\n\s*const creditsTriggerRef/);
    expect((page.match(/setShowCredits\(true\)/g) || []).length).toBe(1);
    expect(page).toMatch(/\{showCredits \? <DeveloperCreditsDialog/);
  });
});

describe("Dashboard density - presentation only", () => {
  test("A1-A8 controls are all still rendered", () => {
    for (const id of ["dash-customize", "dash-refresh", "dash-autorefresh", "dash-layout-picker", "dash-identity", "dash-settings", "dash-freshness"]) expect(page).toContain(`data-testid="${id}"`);
    expect(page).toMatch(/<DashboardExportMenu exporter=\{exporter\}/);
  });

  test("the system-default widget order is unchanged (saved layouts are never rewritten)", () => {
    const catalog = src("backend", "lib", "dashboardWidgetCatalog.js");
    expect(catalog).toMatch(/\["revenueTrend", 5, "panel"\],\s*\["revenueBreakdown", 3, "panel"\],\s*\["expenseSummary", 4, "panel"\],\s*\["receivables", 4, "panel"\],\s*\["payables", 4, "panel"\],\s*\["bankAccounts", 4, "panel"\],\s*\["cashFlowChart", 4, "panel"\],\s*\["yearComparison", 4, "panel"\],\s*\["recentActivity", 4, "panel"\],/);
  });

  test("the leaked global button height no longer inflates the small dashboard buttons", () => {
    expect(css).toMatch(/\.dashboard-page \.dx-bucket-button,[\s\S]*?\.dashboard-page \.dx-kpi-link,[\s\S]*?\{\s*height: auto;\s*\}/);
  });
});
