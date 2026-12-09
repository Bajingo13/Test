// Phase C2.4a - exact reference fidelity and usability corrections (frontend only).
// Helpers + source guards. The visual / responsive / functional behaviour (GenLib
// mobile action bar and tabs, JV list clipping, JV entry 1190px layout, COA tabs,
// dashboard axes and aging labels) is exercised by the C2.4a browser checks
// against the real API (see the C2.4a report).
const fs = require("fs");
const path = require("path");

let G;
let C;
let J;
beforeAll(async () => {
  G = await import("../../pages/FILESETUP/genlibWorkspace.mjs");
  C = await import("../../pages/FILESETUP/coaWorkspace.mjs");
  J = await import("../../pages/TRANSACTIONS/jvWorkspace.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");

describe("General Libraries (genlibWorkspace.mjs)", () => {
  test("name label follows the party type; Other / unknown read 'Party Name'", () => {
    expect(G.nameLabelFor("CUSTOMER")).toBe("Customer Name");
    expect(G.nameLabelFor("supplier")).toBe("Supplier Name");
    expect(G.nameLabelFor("EMPLOYEE")).toBe("Employee Name");
    expect(G.nameLabelFor("AFFILIATE")).toBe("Affiliate Name");
    expect(G.nameLabelFor("BRANCH")).toBe("Branch Name");
    expect(G.nameLabelFor("OTHER")).toBe("Party Name");
    expect(G.nameLabelFor("")).toBe("Party Name");
    expect(G.nameLabelFor("NOPE")).toBe("Party Name");
  });
  test("branch scope text: a branch, the aggregate, or nothing (never invented)", () => {
    expect(G.branchScopeText({ activeBranchId: 3, label: "Main (Makati)" })).toBe("Branch: Main (Makati)");
    expect(G.branchScopeText({ activeBranchId: null, label: "All Branches" })).toBe("Scope: All Branches");
    expect(G.branchScopeText({ activeBranchId: null, label: "" })).toBe("");
    expect(G.branchScopeText()).toBe("");
  });
  test("tab keys follow the WAI-ARIA tabs pattern (wrap, Home, End, other keys ignored)", () => {
    const keys = ["main", "additional", "billing"];
    expect(G.nextTabKey(keys, "main", "ArrowRight")).toBe("additional");
    expect(G.nextTabKey(keys, "billing", "ArrowRight")).toBe("main");
    expect(G.nextTabKey(keys, "main", "ArrowLeft")).toBe("billing");
    expect(G.nextTabKey(keys, "additional", "Home")).toBe("main");
    expect(G.nextTabKey(keys, "main", "End")).toBe("billing");
    expect(G.nextTabKey(keys, "main", "Enter")).toBeNull();
    expect(G.nextTabKey([], "main", "ArrowRight")).toBeNull();
  });
});

describe("General Libraries page (GenLib.jsx / GenLib.css source guards)", () => {
  const gl = src("pages", "FILESETUP", "GenLib.jsx");
  const css = src("pages", "FILESETUP", "GenLib.css");
  test("the name label, sub-titles and identity icon follow the record's party type", () => {
    expect(gl).toMatch(/\{nameLabelFor\(form\.type\)\} <span className="fs-required"/);
    expect(gl).toMatch(/sub=\{`Enter the basic details for this \$\{partyNoun\}\.`\}/);
    expect(gl).toMatch(/<PartyTypeIcon type=\{form\.type\}/);
    expect(gl).not.toMatch(/initialsOf\(form\.name/);
  });
  // Phase C2.4c (owner-authorised): Documents is a real tab - the party's posted
  // documents from the AR / AP statement the page already reads. Contacts,
  // Attachments and Activity History still have no backing data: never added.
  test("no fake tabs: exactly the four real record tabs", () => {
    const m = gl.match(/const RECORD_TABS = \[([\s\S]*?)\];/);
    expect(m).not.toBeNull();
    expect((m[1].match(/\["/g) || []).length).toBe(4);
    expect(m[1]).toMatch(/\["documents", "Documents"\]/);
    expect(gl).toMatch(/const documents = useMemo\(\(\) => \(stmtReady \? statementDocuments\(statement\.body, statement\.kind\) : \[\]\)/);
    expect(gl).not.toMatch(/"Contacts"|"Attachments"|"Activity History"/);
  });
  test("summary and trend state the branch scope of their report figures", () => {
    expect(gl).toMatch(/data-testid="gl-sum-scope"/);
    expect(gl).toMatch(/data-testid="gl-trend-scope"/);
    expect(gl).toMatch(/branchScopeText\(\{ activeBranchId: activeBranch\.activeBranchId, label: activeBranch\.label \}\)/);
  });
  test("the tab strip is one scrollable row; phones keep focused controls clear of the action bar", () => {
    expect(css).toMatch(/\.gl-page \.gl-tabstrip \{\s*flex-wrap: nowrap;/);
    expect(css).toMatch(/\.gl-page \.gl-tabstrip \.gl-tab \{\s*flex: 0 0 auto;/);
    expect(gl).toMatch(/document\.addEventListener\("focusin", onFocusIn\)/);
    expect(css).toMatch(/\.gl-page \.gl-identity \{\s*contain: inline-size;/);
  });
});

describe("Chart of Accounts (coaWorkspace.mjs)", () => {
  const groupCodes = [
    { groupCode: "CA", groupDescription: "Current Assets", reportSection: "CURRENT_ASSET" },
    { groupCode: "AD", groupDescription: "Accumulated Depreciation", reportSection: "NON_CURRENT_ASSET" },
    { groupCode: "NS", groupDescription: "No section", reportSection: null },
  ];
  const sections = [
    { code: "CURRENT_ASSET", name: "Current Assets", displayOrder: 1 },
    { code: "NON_CURRENT_ASSET", name: "Non-Current Assets", displayOrder: 2 },
  ];
  const rows = [
    { id: 1, code: "1010", accountClass: "ASSET", groups: [{ code: "CA", description: "Current Assets" }] },
    { id: 2, code: "1510", accountClass: "ASSET", groups: [{ code: "AD", description: "Accumulated Depreciation" }] },
    { id: 3, code: "1600", accountClass: "ASSET", groups: [{ code: "NS", description: "No section" }] },
    { id: 4, code: "1700", accountClass: "ASSET", groups: [] },
  ];
  test("tabs: All Accounts, By Class, By Account Type, By Report Section", () => {
    expect(C.COA_VIEW_TABS.map((t) => t.label)).toEqual(["All Accounts", "By Class", "By Account Type", "By Report Section"]);
    expect(C.COA_VIEW_TABS.map((t) => t.key)).toEqual(["all", "class", "group", "section"]);
  });
  test("'all' is one list in the given order (no invented hierarchy)", () => {
    const g = C.groupAccounts(rows, "all");
    expect(g).toHaveLength(1);
    expect(g[0].rows.map((r) => r.code)).toEqual(["1010", "1510", "1600", "1700"]);
    expect(C.groupAccounts([], "all")).toEqual([]);
  });
  test("report sections resolve ONLY through the stored Group Code catalog; none -> Unassigned", () => {
    const annotated = rows.map((a) => C.annotateReportSections(a, groupCodes, sections));
    expect(annotated.map((a) => a.reportSections.map((s) => s.name))).toEqual([["Current Assets"], ["Non-Current Assets"], [], []]);
    const g = C.groupAccounts(annotated, "section");
    expect(g.map((x) => `${x.label}:${x.rows.length}`)).toEqual(["Current Assets:1", "Non-Current Assets:1", "Unassigned (no report section):2"]);
    // no section names readable -> the stored code is shown, never a guess
    expect(C.annotateReportSections(rows[0], groupCodes, null).reportSections[0]).toMatchObject({ code: "CURRENT_ASSET", name: "CURRENT_ASSET" });
  });
  test("no Group Code catalog (no permission) -> sections unavailable, nothing derived from the class", () => {
    const annotated = rows.map((a) => C.annotateReportSections(a, null, sections));
    expect(annotated.every((a) => a.reportSectionsUnavailable && a.reportSections.length === 0)).toBe(true);
    const g = C.groupAccounts(annotated, "section");
    expect(g).toHaveLength(1);
    expect(g[0].label).toMatch(/unavailable/i);
    expect(g[0].rows).toHaveLength(4);
  });
  test("account type text is the Group Code description(s); empty when none", () => {
    expect(C.accountTypeText(rows[0])).toBe("Current Assets");
    expect(C.accountTypeText({ groups: [{ code: "X1", description: "" }, { code: "X2", description: "Two" }] })).toBe("X1, Two");
    expect(C.accountTypeText(rows[3])).toBe("");
  });
  test("existing class / group views unchanged", () => {
    expect(C.groupAccounts(rows, "class").map((g) => g.label)).toEqual(["ASSETS"]);
    expect(C.groupAccounts(rows, "group").map((g) => g.code)).toEqual(["AD", "CA", "NS", ""]);
  });
});

describe("Chart of Accounts page (COA.jsx source guards)", () => {
  const coa = src("pages", "FILESETUP", "COA.jsx");
  test("Normal Balance is never derived from the class - it reads 'Not configured'", () => {
    expect(coa).toMatch(/\{ label: "Normal Balance", value: "Not configured" \}/);
    expect(coa).not.toMatch(/normalBalance|DEBIT_CLASSES|=== "ASSET" \? "Debit"/);
  });
  test("no fabricated status / tax / currency columns", () => {
    const cols = coa.match(/const TABLE_COLUMNS = \[([\s\S]*?)\];/)[1];
    expect(cols).not.toMatch(/status|tax|currency/i);
    expect(cols).toMatch(/key: "accountType", label: "Account Type"/);
  });
  test("report section names are read only with REPORT_SECTIONS VIEW", () => {
    expect(coa).toMatch(/const canViewReportSections = can\("FILESETUP\.REPORT_SECTIONS", "VIEW"\);/);
    expect(coa).toMatch(/if \(!canViewReportSections\) return undefined;/);
  });
});

describe("Journal Voucher (jvWorkspace.mjs + workspace sources)", () => {
  test("an unsaved JV shows NO preparer identity - not even the signed-in user", () => {
    const steps = J.workflowSteps({ isNew: true, signedInUser: "someone" });
    expect(steps[0]).toMatchObject({ key: "prepared", label: "Prepared By", who: null, state: "current" });
    expect(JSON.stringify(steps)).not.toMatch(/someone|"You"/);
    expect(JSON.stringify(steps)).not.toMatch(/Review|Approv|Submit/i);
  });
  test("the list keeps the accurate 'Prepared For' (party) column - no invented preparer column", () => {
    const list = src("pages", "TRANSACTIONS", "JvListWorkspace.jsx");
    expect(list).toMatch(/sortable\("party", "Prepared For", "jv-col-party"\)/);
    expect(list).not.toMatch(/"Prepared By"/);
  });
  test("no fake Cost Center / Project controls or approval stages in the JV workspaces", () => {
    for (const f of ["JvListWorkspace.jsx", "JvEntryWorkspace.jsx", "JvWorkspaceParts.jsx"]) {
      const s = src("pages", "TRANSACTIONS", f);
      expect(s).not.toMatch(/Cost Center|Project|Pending Approval|Submit for Approval|Reviewed By|Approved By/);
    }
  });
  test("slogans are decorative and the ERP tag line is left out", () => {
    const parts = src("pages", "TRANSACTIONS", "JvWorkspaceParts.jsx");
    expect(parts).toMatch(/list: Object\.freeze\(\["Accurate Records", "Stronger Decisions"\]\)/);
    expect(parts).toMatch(/entry: Object\.freeze\(\["Turning Numbers", "Into Brighter Opportunities"\]\)/);
    expect(parts).toMatch(/className="jv-header-slogan" aria-hidden="true"/);
    const data = parts.match(/export const JV_SLOGANS = Object\.freeze\(\{([\s\S]*?)\}\);/)[1];
    expect(data).not.toMatch(/Growth Partner|ERP/);
  });
  test("the back button reuses the existing Back / Cancel handler", () => {
    expect(src("pages", "TRANSACTIONS", "JvEntryWorkspace.jsx")).toMatch(/onBack=\{actions\.onBack\}/);
  });
  test("JV stylesheet stays JV-scoped (no shared transaction-layout selectors)", () => {
    // every rule targets the JV workspace (directly, or a wrapper only while it
    // holds one via :has); the listed rules predate C2.4a (Phase C1)
    const postcss = require("postcss");
    const PRE_EXISTING = new Set(["button.jv-kpi", ".transaction-page:has(> .transaction-wrapper > .jv-ws)", ".transaction-wrapper:has(> .jv-ws)"]);
    const bad = [];
    postcss.parse(src("pages", "TRANSACTIONS", "JvWorkspace.css")).walkRules((rule) => {
      if (rule.parent?.type === "atrule" && /keyframes/i.test(rule.parent.name)) return;
      for (const sel of rule.selectors) {
        const s = sel.trim();
        if (!/^(\[data-theme="dark"\] )?\.jv-ws/.test(s) && !PRE_EXISTING.has(s)) bad.push(s);
      }
    });
    expect(bad).toEqual([]);
  });
});

describe("Dashboard (DashboardPanels.jsx / Dashboard.css source guards)", () => {
  const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
  const css = src("pages", "DASHBOARD", "Dashboard.css");
  test("currency axes use the company's base-currency symbol; values unchanged", () => {
    expect(panels).toMatch(/export function axisMoney\(amount, currency\) \{\s*return compactMoney\(amount, currency\)\.replace\(\/\\\.0\(\?=\[KB\]\$\)\/, ""\);/);
    expect((panels.match(/\{axisMoney\(t, currency\)\}/g) || []).length).toBe(2);
    expect(panels).not.toMatch(/className="dx-axis" textAnchor="end">\{formatCompact\(t\)\}/);
  });
  test("aging labels: same words, non-breaking, one line, full text kept for assistive tech", () => {
    // the visible labels hold a real en dash (U+2013) and no-break spaces (U+00A0)
    expect(panels).toMatch(/\["days1to30", "1 - 30 Days", "dx-b2", "1–30 Days"\]/);
    expect(panels).toMatch(/\["over90", "Over 90 Days", "dx-b5", "Over 90 Days"\]/);
    expect(panels).toMatch(/aria-label=\{`\$\{label\}: \$\{formatMoney/);
    expect(css).toMatch(/\.dashboard-page \.dx-buckets \.dx-bucket-label \{[^}]*white-space: nowrap;/);
  });
  test("no invented collection metrics, product revenue, budget or cash-flow classification", () => {
    expect(panels).not.toMatch(/Collection Rate|\bDSO\b|By Product|Operating Activities|Investing Activities|Financing Activities/);
    expect(panels).toMatch(/Budget vs actual: not available - no budgets are configured\./);
  });
  test("developer credits text unchanged", () => {
    expect(src("pages", "DASHBOARD", "DeveloperCredits.jsx")).toMatch(/Developed by JJ and DJ with JR/);
  });
});
