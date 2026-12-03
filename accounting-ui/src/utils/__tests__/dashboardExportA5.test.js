// Test Case 1 - Dashboard Phase A5 (DB-16): the Export control. Helpers in
// utils/dashboardModel.mjs and source guards on the page; the files and the
// figures: backend/__tests__/dashboardExportA5.http.test.js; the real browser
// (downloads, keyboard, themes, widths): the A5 headless UAT.
const fs = require("fs");
const path = require("path");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const exp = src("pages", "DASHBOARD", "DashboardExport.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");

describe("export request and file name", () => {
  test("only the on-screen scope and a supported format are sent - never a figure", () => {
    expect(m.dashboardExportQuery({ companyId: 7, from: "2094-06-01", to: "2094-06-30", branch: "ALL", format: "csv" }))
      .toBe("companyId=7&from=2094-06-01&to=2094-06-30&branch=ALL&format=csv");
    expect(m.dashboardExportQuery({ companyId: 7, from: "2094-06-01", to: "2094-06-30", branch: "", format: "xlsx" }))
      .toBe("companyId=7&from=2094-06-01&to=2094-06-30&format=xlsx");
    expect(m.dashboardExportQuery({ companyId: 7, from: "a", to: "b", format: "pdf" })).toBe("");
    expect(m.EXPORT_FORMATS.map((f) => f.id)).toEqual(["csv", "xlsx"]); // no PDF / Power BI shown as working
  });

  test("the server's file name is used only when it is a plain .csv / .xlsx name", () => {
    expect(m.exportFilename('attachment; filename="Dashboard_A_All-Branches_2094-06-01_to_2094-06-30.xlsx"', "x.xlsx")).toBe("Dashboard_A_All-Branches_2094-06-01_to_2094-06-30.xlsx");
    expect(m.exportFilename('attachment; filename="../../evil.exe"', "fallback.csv")).toBe("fallback.csv");
    expect(m.exportFilename(null, "fallback.csv")).toBe("fallback.csv");
  });

  test("an export belongs to one company / branch / period; any change makes it stale", () => {
    const summary = { meta: { companyId: 7, from: "2094-06-01", to: "2094-06-30", requestedBranch: "12" } };
    const s = m.exportScope(summary);
    expect(s).toEqual({ companyId: "7", from: "2094-06-01", to: "2094-06-30", branch: "12" });
    expect(m.sameExportScope(s, { ...s })).toBe(true);
    for (const change of [{ companyId: "8" }, { branch: "ALL" }, { from: "2094-05-01" }, { to: "2094-06-29" }]) expect(m.sameExportScope(s, { ...s, ...change })).toBe(false);
    expect(m.sameExportScope(s, null)).toBe(false);
    expect(m.exportScope(null)).toBeNull();
  });
});

describe("page wiring", () => {
  test("one Export control inside the existing header actions (no second toolbar)", () => {
    const actions = page.slice(page.indexOf('<div className="dashboard-header-actions">'), page.indexOf("</section>", page.indexOf('<div className="dashboard-header-actions">')));
    expect(actions).toContain("<DashboardExportMenu exporter={exporter} disabled={!exportReady} />");
    expect((page.match(/<DashboardExportMenu /g) || []).length).toBe(1);
  });

  test("enabled only for the summary on screen while it is the selected company, branch and period", () => {
    expect(page).toMatch(/const shownScope = exportScope\(summary\);/);
    expect(page).toMatch(/const liveScope = companyId \? \{ companyId: String\(companyId\), from: period\.from, to: period\.to, branch: branchValue \} : null;/);
    expect(page).toMatch(/const exportFor = sameExportScope\(shownScope, liveScope\) \? shownScope : null;/);
    // Test Case 1 A6: a background refresh of the same scope does not interrupt Export
    expect(page).toMatch(/const exportReady = !!exportFor && \(request\.status === "ready" \|\| request\.status === "loading"\);/);
  });

  test("a scope change cancels the export in flight - never a stale file", () => {
    expect(exp).toMatch(/if \(j && !sameExportScope\(j\.scope, scope\)\) \{\s*job\.current = null;\s*j\.controller\.abort\(\);/);
    expect(exp).toMatch(/if \(job\.current !== mine\) return; \/\/ cancelled meanwhile\s*if \(!blob\.size\)/);
  });

  test("one export at a time; loading, failure with Retry, session expiry", () => {
    expect(exp).toMatch(/if \(!scope \|\| job\.current \|\| !EXPORT_FORMATS\.some/);
    expect(exp).toMatch(/Exporting \$\{LABEL\[exporter\.state\.format\]\}\.\.\./);
    // busy: aria-disabled, still focusable (keyboard focus is not lost); a click starts nothing
    expect(exp).toMatch(/disabled=\{disabled\}\s*aria-disabled=\{working \? "true" : undefined\}/);
    expect(exp).toMatch(/onClick=\{\(\) => \{\s*if \(!off\) setOpen\(\(v\) => !v\);/);
    expect(exp).toMatch(/Export failed: \{state\.message\}/);
    expect(exp).toMatch(/onClick=\{\(\) => run\(state\.format\)\} disabled=\{!canRetry\}>Retry<\/button>/);
    expect(exp).toMatch(/if \(handleAuthError\(res\.status\)\) return;/);
  });

  test("an accessible menu: aria-haspopup / expanded, arrow keys, Escape returns focus", () => {
    expect(exp).toMatch(/aria-haspopup="menu"/);
    expect(exp).toMatch(/aria-expanded=\{open\}/);
    expect(exp).toMatch(/role="menuitem"/);
    expect(exp).toMatch(/\{ ArrowDown: i \+ 1, ArrowUp: i - 1, Home: 0, End: items\.length - 1 \}\[e\.key\]/);
    expect(exp).toMatch(/e\.key === "Escape"\) \{\s*e\.preventDefault\(\);\s*close\(true\);/);
    expect(css).toMatch(/\.dx-export-menu \{[\s\S]*?background: var\(--bg-surface\);/);
  });

  test("layout preferences are not authorization: the export covers every permitted section, layout or not", () => {
    expect(exp).not.toMatch(/activeWidgetIds|readUserLayout/);
    expect(exp).toMatch(/including widgets hidden from your layout/);
  });
});
