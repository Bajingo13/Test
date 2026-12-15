// Test Case 1 - Phase A1: Dashboard global controls and navigation
// (DB-01 / DB-02 / DB-19 / DB-20). Helpers in utils/dashboardModel.mjs and
// source guards on the dashboard page; the real-browser behaviour is checked
// by the local headless-Chrome UAT.
const fs = require("fs");
const path = require("path");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");

const me = (user, permissions = []) => ({ user, permissions });

describe("A1 user and effective role (DB-02 / DB-20)", () => {
  test("the role is the server's own role name, never a hard-coded label", () => {
    expect(m.profileFromMe(me({ username: "r3.acct1", roleCode: "ACCOUNTANT", roleName: "Staff Accountant (Branch)" })))
      .toEqual({ username: "r3.acct1", roleName: "Staff Accountant (Branch)", roleCode: "ACCOUNTANT", customAccess: false });
    // a role without a name shows its code; no role at all shows nothing (the page says "No role assigned")
    expect(m.profileFromMe(me({ username: "x", roleCode: "CUSTOM_ROLE", roleName: null })).roleName).toBe("CUSTOM_ROLE");
    expect(m.profileFromMe(me({ username: "x" })).roleName).toBe("");
    expect(m.profileFromMe(null)).toEqual({ username: "", roleName: "", roleCode: "", customAccess: false });
  });

  test("individual permission overrides are disclosed (effective access differs from the role)", () => {
    const perms = [{ moduleKey: "A", action: "VIEW", granted: true, source: "role" }, { moduleKey: "B", action: "POST", granted: false, source: "override" }];
    expect(m.profileFromMe(me({ username: "u", roleName: "Accountant" }, perms)).customAccess).toBe(true);
    expect(m.profileFromMe(me({ username: "u", roleName: "Accountant" }, perms.slice(0, 1))).customAccess).toBe(false);
  });

  test("the page shows the server's username and role, with loading and error states", () => {
    expect(page).toMatch(/setProfile\(\{ status: "ready", \.\.\.profileFromMe\(me\) \}\);/);
    expect(page).toMatch(/Loading your profile\.\.\./);
    expect(page).toMatch(/Your profile could not be loaded\./);
    expect(page).toMatch(/Role: \{profile\.roleName \|\| "No role assigned"\}/);
    expect(page).not.toMatch(/"(Administrator|Accountant|Super Admin|Checker)"/); // no hard-coded role names
  });
});

describe("A1 Settings shortcut (DB-02)", () => {
  test("opens the EXISTING User Settings page, under the same permission as its sidebar entry and API", () => {
    expect(m.SETTINGS_PATH).toBe("/admin/user-settings");
    expect(m.PATH_PERMISSIONS[m.SETTINGS_PATH]).toEqual(["ADMIN.USER_SETTINGS", "VIEW"]);
    expect(src("components", "sidebar", "pathPermissionMap.js")).toMatch(/"\/admin\/user-settings": \["ADMIN\.USER_SETTINGS", "VIEW"\]/);
    expect(src("App.jsx")).toMatch(/<Route path="\/admin\/user-settings" element=\{<UserSettings \/>\} \/>/);
    expect(src("backend", "routes", "users.routes.js")).toMatch(/router\.get\("\/", authenticateToken, authorizePermission\("ADMIN\.USER_SETTINGS", "VIEW"\)/);
  });

  test("shown only to users who may open it (fails closed until permissions load)", () => {
    const allowed = m.accessFromMe(me({ roleCode: "ADMIN" }, [{ moduleKey: "ADMIN.USER_SETTINGS", action: "VIEW", granted: true }]));
    const denied = m.accessFromMe(me({ roleCode: "ACCOUNTANT" }, [{ moduleKey: "ADMIN.USER_SETTINGS", action: "VIEW", granted: false }]));
    expect(m.canOpen(allowed, m.SETTINGS_PATH)).toBe(true);
    expect(m.canOpen(denied, m.SETTINGS_PATH)).toBe(false);
    expect(m.canOpen({ ready: false, granted: new Set() }, m.SETTINGS_PATH)).toBe(false);
    expect(m.canOpen(m.accessFromMe(me({ roleCode: "SUPER_ADMIN" })), m.SETTINGS_PATH)).toBe(true);
    expect(page).toMatch(/\{canOpen\(access, SETTINGS_PATH\) \? \(\s*<button type="button" onClick=\{\(\) => navigate\(SETTINGS_PATH\)\}/);
  });
});

describe("A1 company switching never shows another company's figures (DB-19)", () => {
  const data = { meta: { companyId: 7 }, sections: {} };
  test("summaryForCompany keeps only the selected company's summary", () => {
    expect(m.summaryForCompany(data, "7")).toBe(data);
    expect(m.summaryForCompany(data, 7)).toBe(data);
    expect(m.summaryForCompany(data, "8")).toBeNull();
    expect(m.summaryForCompany(data, "")).toBeNull();
    expect(m.summaryForCompany(null, "7")).toBeNull();
  });

  test("a company switch cancels in-flight responses and clears figures before the new branches load", () => {
    const effect = page.slice(page.indexOf("const setActiveCompany = activeBranch.setCompanyId;"), page.indexOf("// ---- summary"));
    expect(effect).toMatch(/guard\.current\.invalidate\(\);\s*setRequest\(\{ status: companyId \? "loading" : "idle", data: null, message: "" \}\);\s*if \(companyId\) writeUserCompany\(browserStorage\(\), userIdRef\.current, companyId\);\s*setActiveCompany\(companyId \|\| ""\);/);
  });

  test("the chosen company is remembered per user, and restored only while the server still allows it", () => {
    const store = new Map();
    const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
    expect(m.writeUserCompany(storage, "5", "12")).toBe(true);
    expect(m.readUserCompany(storage, "5")).toBe("12");
    expect(m.readUserCompany(storage, "6")).toBe(""); // another user's choice is never read
    expect(m.writeUserCompany(storage, "", "12")).toBe(false); // no confirmed user - nothing stored
    expect(m.writeUserCompany(storage, "5", "abc")).toBe(false);
    store.set(m.storageKeys("7").company, "\"x; drop\"");
    expect(m.readUserCompany(storage, "7")).toBe(""); // garbage is ignored
    expect(m.readUserCompany(null, "5")).toBe(""); // storage unavailable
    // restored only if still among the companies GET /api/companies returns
    expect(m.dashboardCompanyChoice({ companies: [{ id: 12 }, { id: 13 }], current: "12" })).toBe("12");
    expect(m.dashboardCompanyChoice({ companies: [{ id: 13 }, { id: 14 }], current: "12" })).toBe("");
    expect(page).toMatch(/dashboardCompanyChoice\(\{ companies: list, current: current \|\| headerCompanyRef\.current \|\| readUserCompany\(browserStorage\(\), confirmedId\) \}\)/);
  });

  test("every widget reads through the company-guarded request", () => {
    expect(page).toMatch(/const summary = summaryForCompany\(request\.data, companyId\);/);
    expect(page).toMatch(/const shownRequest = request\.data && !summary \? \{ \.\.\.request, status: "loading", data: null \} : request;/);
    expect(page).toMatch(/const st = \(key\) => sectionState\(shownRequest, key\);/);
    expect(page).toMatch(/request: shownRequest, access, signedInUsername/);
  });
});

describe("A1 no hidden, fake or dead controls (DB-02)", () => {
  // Test Case 1 Phase A: the developer-credits period is an OWNER-APPROVED
  // exception (restored from 3a3a76b^) - a real, labelled button with a real
  // function; it never opens by itself. Guarded in uiPhaseA.test.js.
  test("the only hidden control is the approved developer-credits period (never opened by itself)", () => {
    expect(page).toMatch(/const \[showCredits, setShowCredits\] = useState\(false\);/);
    expect(page).toMatch(/<CreditsPeriod onOpen=\{\(\) => setShowCredits\(true\)\}/);
    expect((page.match(/setShowCredits\(true\)/g) || []).length).toBe(1);
    expect(page).not.toMatch(/showDeveloperModal|Developer Info/);
  });

  test("no notification bell, unread counter or support action (no backend service exists)", () => {
    const jsx = page.slice(page.indexOf("return (\n    <div className=\"dashboard-page\">"))
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "") // JSX comments (explanations, not controls)
      .replace(/^\s*\/\/.*$/gm, "");
    expect(jsx).not.toMatch(/notification|bell|unread|support|ticket|help desk/i);
  });

  test("report links inside widgets are shown only with the target page's permission", () => {
    expect(page).toMatch(/canOpen\(access, "\/reports\/balance-sheet"\) \?/);
    // Test Case 1 A2.1: the AR / AP card moved to the design-reference panels
    // Test Case 1 A4: the permission check now also gates the bucket drill-downs
    expect(src("pages", "DASHBOARD", "DashboardPanels.jsx")).toMatch(/const canDrill = canOpen\(access, isAr \? "\/reports\/ar-aging" : "\/reports\/ap-aging"\);/);
  });

  test("header controls are keyboard-visible and the library toggle announces its state", () => {
    expect(css).toMatch(/\.dashboard-header-actions button:focus-visible/);
    expect(page).toMatch(/aria-expanded=\{showLibrary\}\s+aria-controls="dash-widget-library"/);
    expect(page).toMatch(/id="dash-widget-library"/);
  });
});
