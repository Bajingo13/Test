// Test Case 1 - Dashboard Phase A4 (DB-06 / DB-07 / DB-11): chart interaction
// and AR / AP drill-down links. The reconciliation: backend/__tests__/
// dashboardAgingA4.http.test.js; the real browser: the A4 headless UAT.
const fs = require("fs");
const path = require("path");

let m;
let d;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
  d = await import("../../pages/REPORTS/agingDeepLink.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
const ar = src("pages", "REPORTS", "ARAging.jsx");
const ap = src("pages", "REPORTS", "APAging.jsx");

describe("AR / AP drill-down links", () => {
  test("the link carries company, as-of date and bucket; anything malformed is dropped", () => {
    expect(m.agingReportLink({ kind: "AR", asOf: "2095-06-30", bucket: "days61to90", companyId: 7 })).toBe("/reports/ar-aging?asOf=2095-06-30&bucket=days61to90&companyId=7");
    expect(m.agingReportLink({ kind: "AP", asOf: "2095-06-30", bucket: "", companyId: "7" })).toBe("/reports/ap-aging?asOf=2095-06-30&companyId=7");
    expect(m.agingReportLink({ kind: "AR", asOf: "06/30/2095", bucket: "everything", companyId: "x" })).toBe("/reports/ar-aging");
    expect(m.PATH_PERMISSIONS["/reports/ar-aging"]).toEqual(["REPORTS.AR", "VIEW"]);
    expect(m.PATH_PERMISSIONS["/reports/ap-aging"]).toEqual(["REPORTS.AP", "VIEW"]);
  });

  test("the Aging pages read the link, validated (impossible dates and unknown buckets ignored)", () => {
    const q = (o) => new URLSearchParams(o);
    expect(d.agingDeepLink(q({ asOf: "2095-06-30", bucket: "over90", companyId: "7" }))).toEqual({ asOf: "2095-06-30", bucket: "over90", companyId: "7" });
    expect(d.agingDeepLink(q({ asOf: "2095-02-30", bucket: "all", companyId: "0" }))).toEqual({ asOf: "", bucket: "", companyId: "" });
    expect(d.agingDeepLink(null)).toEqual({ asOf: "", bucket: "", companyId: "" });
    expect(d.AGING_BUCKET_KEYS).toEqual(m.AGING_BUCKETS);
  });

  test("both Aging pages: as-of date, bucket and company from the link; generated at once", () => {
    for (const page of [ar, ap]) {
      expect(page).toMatch(/const deepLink = useMemo\(\(\) => agingDeepLink\(searchParams\), \[\]\);/);
      expect(page).toMatch(/useReportPeriod\(\{ defaultMode: AS_OF, \.\.\.\(deepLink\.asOf \? \{ defaultTo: deepLink\.asOf \} : \{\}\) \}\)/);
      expect(page).toMatch(/useState\(deepLink\.bucket\)/);
      expect(page).toMatch(/if \(deepLink\.companyId\) params\.set\("companyId", deepLink\.companyId\);/);
      expect(page).toMatch(/if \(deepLink\.asOf\) generateReport\(\);/);
    }
  });

  test("bucket buttons only for users who may open the report; plain figures otherwise", () => {
    expect(panels).toMatch(/\{canDrill \? \(\s*<button type="button" className="dx-bucket-button" onClick=\{\(\) => navigate\(link\(key\)\)\}/);
    expect(panels).toMatch(/\) : body\}/);
    expect(panels).toMatch(/agingReportLink\(\{ kind, asOf: a\.asOf, bucket, companyId: summary\?\.meta\?\.companyId \}\)/);
  });
});

describe("chart interaction", () => {
  test("one tab stop per chart; arrows / Home / End move between points; Escape leaves", () => {
    expect(panels).toMatch(/tabIndex: \(active === null \? i === 0 : active === i\) \? 0 : -1,/);
    expect(panels).toMatch(/\{ ArrowRight: i \+ 1, ArrowDown: i \+ 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: count - 1 \}\[e\.key\]/);
    expect(panels).toMatch(/if \(e\.key === "Escape"\)/);
    // used by the revenue trend, expense trend, cash flow and year-to-year charts
    expect((panels.match(/\{\.\.\.nav\.bind\(i, (rows|bars)\.length\)\}/g) || []).length).toBe(4);
  });

  test("tooltips show the point's real values on hover and focus", () => {
    for (const id of ["dx-trend-tooltip", "dx-expense-tooltip", "dx-cashflow-tooltip", "dx-yoy-tooltip"]) expect(panels).toContain(`data-testid="${id}"`);
    expect(panels).toMatch(/onFocus: \(\) => setActive\(i\),/);
    expect(panels).toMatch(/onMouseEnter: \(\) => setActive\(i\),/);
  });

  test("legends are real toggles (aria-pressed) that hide / show a series", () => {
    expect(panels).toMatch(/aria-pressed=\{!hidden\.has\(x\.key\)\} onClick=\{\(\) => onToggle\(x\.key\)\}/);
    expect(panels).toMatch(/\{!hidden\.has\("priorRevenue"\) \? <polyline/);
    expect(panels).toMatch(/\{!hidden\.has\("revenue"\) \? <rect/);
  });

  test("revenue breakdown legend selects a group (amount and share shown, slice highlighted)", () => {
    expect(panels).toMatch(/data-testid="dx-breakdown-detail"/);
    expect(panels).toMatch(/activeKey=\{chosen \? chosen\.key : null\}/);
  });

  test("zero data is stated, never drawn as a flat chart", () => {
    expect((panels.match(/No revenue recorded in \{year\} or \{prevYear\} up to/g) || []).length).toBe(2);
  });
});
