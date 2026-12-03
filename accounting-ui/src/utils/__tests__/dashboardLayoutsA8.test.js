// Test Case 1 - Dashboard Phase A8 (DB-14): saved layouts on the page. The
// server catalog must equal the page's widget library; browser copies are
// marked by origin so a cached server copy is never offered for import; source
// guards on the page wiring. The API: backend/__tests__/dashboardLayoutsA8.http.test.js;
// the real browser: the A8 headless UAT.
const fs = require("fs");
const path = require("path");
const Catalog = require("../../backend/lib/dashboardWidgetCatalog");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const hook = src("pages", "DASHBOARD", "DashboardLayouts.jsx");
const store = () => {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v) };
};

// the page's WIDGET_LIBRARY entries: id, span, kind (panel when absent)
const pageLibrary = () => {
  const block = page.slice(page.indexOf("const WIDGET_LIBRARY = ["), page.indexOf("];", page.indexOf("const WIDGET_LIBRARY = [")));
  return [...block.matchAll(/\{ id: "([a-zA-Z]+)",[^\n]*?span: (\d+)(?:, kind: "([a-z]+)")?/g)].map((x) => ({ id: x[1], span: Number(x[2]), kind: x[3] || "panel" }));
};

describe("server catalog = page widget library", () => {
  test("same widgets, default widths and kinds, in the same order", () => {
    const lib = pageLibrary();
    expect(lib).toHaveLength(25);
    expect(Catalog.WIDGETS).toEqual(lib);
  });

  test("the server allows exactly the widths the page offers", () => {
    for (const w of pageLibrary()) expect(Catalog.widgetSizes(w)).toEqual(m.widgetSizes(w));
  });
});

describe("browser copies (cache and fallback)", () => {
  const LIB = pageLibrary();
  const DEF_IDS = ["revenueMtd", "revenueTrend"];
  const def = () => m.defaultLayout(LIB, DEF_IDS);
  test("a copy of a server layout is marked 'server' and never offered for import; the user's own is", () => {
    const s = store();
    m.writeUserCompanyLayout(s, "5", "12", [{ id: "payables", span: 12 }], LIB, "server");
    expect(JSON.parse(s.map.get("astrea_dashboard_layout_v3:user:5:company:12"))).toEqual({ version: 3, source: "server", widgets: [{ id: "payables", span: 12 }] });
    expect(m.importableBrowserLayout(m.readBrowserLayoutMeta(s, "5", "12", LIB), def())).toBeNull();
    m.writeUserCompanyLayout(s, "5", "12", [{ id: "payables", span: 12 }], LIB);
    expect(m.importableBrowserLayout(m.readBrowserLayoutMeta(s, "5", "12", LIB), def())).toEqual([{ id: "payables", span: 12 }]);
  });

  test("no import offer for the system default, an empty layout, nothing saved, or another user / company", () => {
    const s = store();
    expect(m.readBrowserLayoutMeta(s, "5", "12", LIB)).toBeNull();
    m.writeUserCompanyLayout(s, "5", "12", def(), LIB);
    expect(m.importableBrowserLayout(m.readBrowserLayoutMeta(s, "5", "12", LIB), def())).toBeNull();
    m.writeUserCompanyLayout(s, "5", "12", [], LIB);
    expect(m.importableBrowserLayout(m.readBrowserLayoutMeta(s, "5", "12", LIB), def())).toBeNull();
    m.writeUserCompanyLayout(s, "5", "12", [{ id: "payables", span: 12 }], LIB);
    expect(m.readBrowserLayoutMeta(s, "6", "12", LIB)).toBeNull();
    expect(m.readBrowserLayoutMeta(s, "5", "13", LIB)).toBeNull();
  });

  test("the earlier per-user layout (A1-A6) counts as the user's own (legacy)", () => {
    const s = store();
    s.map.set(m.storageKeys("5").layout, JSON.stringify(["payables", "revenueMtd"]));
    const meta = m.readBrowserLayoutMeta(s, "5", "12", LIB);
    expect(meta.source).toBe("legacy");
    expect(m.importableBrowserLayout(meta, def())).toEqual([{ id: "payables", span: 4 }, { id: "revenueMtd", span: 3 }]);
  });
});

describe("page wiring", () => {
  test("replies for a user / company no longer selected are dropped", () => {
    expect(hook).toMatch(/if \(current\.current !== myKey\) return null;/);
    expect(hook).toMatch(/if \(current\.current !== myKey\) return \{ ok: false, status: 0, dropped: true/);
  });

  test("the account's default is shown once per company load; with none, a browser layout is OFFERED, never imported silently", () => {
    expect(page).toMatch(/if \(!companyId \|\| server\.key !== key \|\| server\.status !== "ready" \|\| appliedKey\.current === key\) return;/);
    expect(page).toMatch(/setImportOffer\(importableBrowserLayout\(readBrowserLayoutMeta\(browserStorage\(\), userId, companyId, WIDGET_LIBRARY\), DEFAULT_LAYOUT\)\);/);
    expect(page).toMatch(/const r = await server\.create\(\{ source: "browser-import", widgets: importOffer \}\);/);
    expect(page).toMatch(/data-testid="dash-layout-import-save"/);
    expect(page).toMatch(/r\.code === "ALREADY_HAS_LAYOUTS"/);
  });

  test("Save updates the layout being edited with the version read; conflicts are shown with Load latest / Save as new", () => {
    expect(page).toMatch(/const r = await server\.update\(activeSaved\.id, \{ version: activeSaved\.version, widgets: draft \}\);/);
    expect(page).toMatch(/current: r\.code === "LAYOUT_STALE" \? r\.current : null/);
    expect(page).toMatch(/data-testid="dash-layout-loadlatest"/);
    expect(hook).toMatch(/LAYOUT_STALE/);
  });

  test("the browser stays the fallback when saved layouts cannot be reached - and says so", () => {
    expect(page).toMatch(/if \(!serverReady\) \{\s*saveToBrowserOnly\("Your account's saved layouts could not be reached - "\);/);
    expect(page).toMatch(/data-testid="dash-layout-sync"/);
    expect(page).toMatch(/Saved layouts are unavailable - changes are kept in this browser only\./);
  });

  test("named layout controls: picker, Save as new, Rename, Set as default, Delete, Restore system default", () => {
    for (const id of ["dash-layout-picker", "dash-layout-saveas", "dash-layout-rename", "dash-layout-default", "dash-layout-delete", "dash-layout-reset", "dash-layout-confirm"]) expect(page).toContain(`data-testid="${id}"`);
    expect(page).toMatch(/<option value="system">System default<\/option>/);
  });
});
