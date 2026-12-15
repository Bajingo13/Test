// AB-RELEASE-04C: Company context - the company VISIBLY selected in the shared
// header travels as X-Active-Company and is the company of every company-less
// request; it is a request context, never an authorization grant.
//   - lib/activeCompanyContext (request side)
//   - CurrencyService.resolveCompanyIdForWrite (the shared resolver)
//   - utils/activeBranch.mjs addActiveCompanyHeader (browser side)
//   - source-level wiring (provider, fetch wrapper, App gate)
jest.mock("../db", () => ({ execute: jest.fn(), query: jest.fn() }));
jest.mock("../services/userAccessService", () => ({
  userHasCompanyAccess: jest.fn(),
  getAccessibleCompanyIds: jest.fn(),
}));

const fs = require("fs");
const path = require("path");
const pool = require("../db");
const UserAccessService = require("../services/userAccessService");
const ActiveCompany = require("../lib/activeCompanyContext");
const CurrencyService = require("../services/currencyService");

const SRC = path.join(__dirname, "../..");
const read = (f) => fs.readFileSync(path.join(SRC, f), "utf8").replace(/\r\n/g, "\n");

const SA = { id: 1, roleCode: "SUPER_ADMIN" };
const ADMIN = { id: 2, roleCode: "ADMIN" };

// Runs fn inside the request context the middleware builds for `header`.
function withHeader(header, fn) {
  return new Promise((resolve, reject) => {
    const req = { headers: header === undefined ? {} : { "x-active-company": header } };
    const res = {
      status(code) { this.code = code; return this; },
      json(body) { resolve({ rejected: { status: this.code, body } }); },
    };
    ActiveCompany.middleware(req, res, () => Promise.resolve().then(fn).then((v) => resolve({ value: v }), reject));
  });
}
const resolveWith = (header, user, explicit) =>
  withHeader(header, () => CurrencyService.resolveCompanyIdForWrite(user, explicit).then(
    (id) => ({ id }),
    (err) => ({ status: err.statusCode, code: err.code, message: err.message })
  )).then((r) => r.rejected || r.value);

beforeEach(() => {
  pool.execute.mockReset();
  UserAccessService.userHasCompanyAccess.mockReset();
  UserAccessService.getAccessibleCompanyIds.mockReset();
});

describe("request side (lib/activeCompanyContext)", () => {
  test("no header -> no active company", async () => {
    expect((await withHeader(undefined, () => ActiveCompany.activeCompanyId())).value).toBeNull();
    expect((await withHeader("  ", () => ActiveCompany.activeCompanyId())).value).toBeNull();
  });
  test("a valid header is the request's active company", async () => {
    expect((await withHeader("7", () => ActiveCompany.activeCompanyId())).value).toBe(7);
  });
  test.each(["0", "-1", "1.5", "abc", "1 OR 1=1", "01", "12345678901"])("a malformed header (%s) is refused, never ignored", async (bad) => {
    const r = await withHeader(bad, () => "ran");
    expect(r.rejected).toEqual({ status: 400, body: { message: "Invalid active company.", code: "ACTIVE_COMPANY_INVALID" } });
  });
  test("outside a request there is no active company", () => {
    expect(ActiveCompany.activeCompanyId()).toBeNull();
  });
});

describe("resolveCompanyIdForWrite - one company, never 'the first' of several", () => {
  test("multi-company user, no explicit company, header company assigned -> that company", async () => {
    UserAccessService.userHasCompanyAccess.mockResolvedValue(true);
    expect(await resolveWith("2", ADMIN)).toEqual({ id: 2 });
    expect(UserAccessService.userHasCompanyAccess).toHaveBeenCalledWith(2, 2);
  });
  test("an explicit companyId always wins over the header (and is authorized itself)", async () => {
    UserAccessService.userHasCompanyAccess.mockResolvedValue(true);
    expect(await resolveWith("2", ADMIN, "1")).toEqual({ id: 1 });
    expect(UserAccessService.userHasCompanyAccess).toHaveBeenCalledWith(2, 1);
  });
  test("a header company the user is NOT assigned to -> 403 (never a fallback)", async () => {
    UserAccessService.userHasCompanyAccess.mockResolvedValue(false);
    expect(await resolveWith("9", ADMIN)).toMatchObject({ status: 403 });
    expect(UserAccessService.getAccessibleCompanyIds).not.toHaveBeenCalled();
  });
  test("an unassigned explicit company -> 403 even with a valid header", async () => {
    UserAccessService.userHasCompanyAccess.mockImplementation(async (_u, c) => c === 2);
    expect(await resolveWith("2", ADMIN, "9")).toMatchObject({ status: 403 });
  });
  test.each(["abc", "-3", "0", "1.5"])("an invalid explicit companyId (%s) -> 400 COMPANY_INVALID", async (bad) => {
    expect(await resolveWith(undefined, ADMIN, bad)).toMatchObject({ status: 400, code: "COMPANY_INVALID" });
  });
  test("multi-company user, no company at all -> 400 COMPANY_REQUIRED (unchanged)", async () => {
    UserAccessService.getAccessibleCompanyIds.mockResolvedValue([1, 2]);
    expect(await resolveWith(undefined, ADMIN)).toMatchObject({ status: 400, code: "COMPANY_REQUIRED" });
  });
  test("single-company user, no company -> their company (unchanged)", async () => {
    UserAccessService.getAccessibleCompanyIds.mockResolvedValue([5]);
    expect(await resolveWith(undefined, ADMIN)).toEqual({ id: 5 });
  });
  test("user with no company -> 403", async () => {
    UserAccessService.getAccessibleCompanyIds.mockResolvedValue([]);
    expect(await resolveWith(undefined, ADMIN)).toMatchObject({ status: 403 });
  });
  test("user with no company sending a header company -> 403", async () => {
    UserAccessService.userHasCompanyAccess.mockResolvedValue(false);
    expect(await resolveWith("1", ADMIN)).toMatchObject({ status: 403 });
  });

  test("SUPER_ADMIN, several companies, no company -> 400 (no silent first company)", async () => {
    pool.execute.mockResolvedValue([[{ id: 1 }, { id: 2 }]]);
    expect(await resolveWith(undefined, SA)).toMatchObject({ status: 400, code: "COMPANY_REQUIRED" });
    expect(pool.execute.mock.calls[0][0]).toMatch(/LIMIT 2/);
  });
  test("SUPER_ADMIN, exactly one company, no company -> that company (unambiguous)", async () => {
    pool.execute.mockResolvedValue([[{ id: 4 }]]);
    expect(await resolveWith(undefined, SA)).toEqual({ id: 4 });
  });
  test("SUPER_ADMIN, no company exists -> 400", async () => {
    pool.execute.mockResolvedValue([[]]);
    expect(await resolveWith(undefined, SA)).toMatchObject({ status: 400 });
  });
  test("SUPER_ADMIN, header company -> that company, checked to exist", async () => {
    pool.execute.mockResolvedValue([[{ id: 2 }]]);
    expect(await resolveWith("2", SA)).toEqual({ id: 2 });
    expect(pool.execute).toHaveBeenCalledWith("SELECT id FROM companies WHERE id = ?", [2]);
  });
  test("SUPER_ADMIN, explicit company keeps its existing contract (the calling service validates it)", async () => {
    expect(await resolveWith(undefined, SA, "99")).toEqual({ id: 99 });
    expect(pool.execute).not.toHaveBeenCalled();
  });
  test("SUPER_ADMIN, header company that does not exist -> 404", async () => {
    pool.execute.mockResolvedValue([[]]);
    expect(await resolveWith("99", SA)).toMatchObject({ status: 404, code: "COMPANY_NOT_FOUND" });
  });
});

describe("browser side (utils/activeBranch.mjs addActiveCompanyHeader)", () => {
  let AB;
  beforeAll(async () => {
    AB = await import("../../utils/activeBranch.mjs");
  });
  const get = (args) => new Headers(args[1]?.headers).get("X-Active-Company");

  test("adds the company to this app's own API requests", () => {
    expect(get(AB.addActiveCompanyHeader(["/api/reports/balance-sheet", { headers: { Authorization: "Bearer t" } }], "3"))).toBe("3");
  });
  test("keeps the caller's other headers", () => {
    const [, init] = AB.addActiveCompanyHeader(["/api/coa", { headers: { Authorization: "Bearer t" } }], "3");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer t");
  });
  test("never overrides a header the caller set", () => {
    expect(get(AB.addActiveCompanyHeader(["/api/coa", { headers: { "X-Active-Company": "1" } }], "3"))).toBe("1");
  });
  test("never sent to another origin, nor to login", () => {
    const other = ["https://elsewhere.example/api/x", {}];
    expect(AB.addActiveCompanyHeader(other, "3", { origin: "https://app.example" })).toBe(other);
    const login = ["/api/login", { method: "POST" }];
    expect(AB.addActiveCompanyHeader(login, "3")).toBe(login);
  });
  test("nothing without a company", () => {
    const args = ["/api/coa", {}];
    expect(AB.addActiveCompanyHeader(args, null)).toBe(args);
  });
});

describe("wiring (source level)", () => {
  test("the company header is bound to the session token and added by the global fetch wrapper", () => {
    const src = read("utils/activeBranchHeader.js");
    expect(src).toContain("companyOwner = currentCompany ? tokenNow() : null;");
    expect(src).toContain("return currentCompany && companyOwner && companyOwner === tokenNow() ? currentCompany : null;");
    expect(src).toMatch(/addActiveCompanyHeader\(addActiveBranchHeader\(args, getActiveBranchHeader\(\), opts\), getActiveCompanyHeader\(\), opts\)/);
  });
  test("the provider sets the visible header company during render; a company change remounts the page", () => {
    const src = read("context/ActiveBranchContext.jsx");
    expect(src).toMatch(/: !isPublic \? target \|\| state\.companyId \|\| null/);
    expect(src).toMatch(/: isPrintTab && userId \? readSaved\(companyKey\(userId\)\) \|\| null/);
    expect(src).toContain("companyResolving: !!token && !isPublic && !canLoad,");
  });
  test("App renders no page while the company is unknown or must still be chosen (the Dashboard has its own chooser)", () => {
    const app = read("App.jsx");
    expect(app).toMatch(/isAppPage && !COMPANY_FREE_PATHS\.has\(location\.pathname\) && activeBranch\.companyChoiceRequired \? \(/);
    expect(app).toMatch(/isAppPage && !COMPANY_FREE_PATHS\.has\(location\.pathname\) && activeBranch\.companyResolving \? \(/);
    // AB-RELEASE-04E: only the Dashboard (own chooser) and the SUPER_ADMIN Unassigned Records view are exempt
    expect(app).toContain('const COMPANY_FREE_PATHS = new Set(["/dashboard", "/admin/unassigned-records"]);');
    expect(app).toContain("Select a company in the header to continue.");
  });
  test("several companies: no automatic first company - the user chooses in the header", () => {
    const src = read("context/ActiveBranchContext.jsx");
    expect(src).toMatch(/if \(ids\.length > 1\) choice = true;/);
    expect(src).toContain("companyChoiceRequired: !!token && !isPublic && choiceRequired,");
    expect(src).not.toMatch(/companyId = String\(ids\[0\]\)/);
  });
  test("the shared header always shows the company (one: its name; several: a Company field)", () => {
    const header = read("components/layout/GlobalHeader.jsx");
    expect(header).toContain("{ownHeader ? null : <ActiveCompanySelector />}");
    const sel = read("components/ActiveCompanySelector.jsx");
    expect(sel).toContain('data-testid="active-company-name"');
    expect(sel).toContain('data-testid="active-company-select"');
    expect(sel).toContain('{current ? null : <option value="">Select a company</option>}');
    expect(sel).toMatch(/ab\.hasUnsavedChanges\(\) && !window\.confirm\(/);
    expect(sel).toContain("ab.setCompanyId(value);");
  });
  test("GenLib and the Dashboard start from the header company", () => {
    expect(read("pages/FILESETUP/GenLib.jsx")).toContain("chooseCompany(list, headerCompanyRef.current || remembered)");
    expect(read("pages/DASHBOARD/dashboard.jsx")).toContain("current: current || headerCompanyRef.current || readUserCompany(");
  });
  test("mounted once on /api, after the active-branch middleware", () => {
    const server = read("backend/server.js");
    const branch = server.indexOf('app.use("/api", require("./lib/activeBranchContext").middleware);');
    const company = server.indexOf('app.use("/api", require("./lib/activeCompanyContext").middleware);');
    expect(branch).toBeGreaterThan(-1);
    expect(company).toBeGreaterThan(branch);
  });
  test("no first-company default remains in the company resolvers", () => {
    for (const f of ["backend/services/currencyService.js", "backend/services/recurringTemplateService.js", "backend/services/recurringGenerationService.js"]) {
      expect(read(f)).not.toMatch(/FROM companies ORDER BY id LIMIT 1/);
    }
  });
});
