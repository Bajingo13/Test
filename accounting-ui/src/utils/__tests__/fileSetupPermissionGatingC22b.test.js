// Phase C2.2b - File Set-Up pages request / show nothing until their permissions
// are known; Chart of Accounts reads Group Codes only with FILESETUP.GROUP_CODES VIEW.
// Source guards; the behaviour (slow / failed / denied / granted permissions,
// retry, direct URL, rapid navigation, request + audit counts) is exercised by
// the C2.2b browser probe. The server remains the authority.
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "..", "pages", "FILESETUP");
const read = (f) => fs.readFileSync(path.join(DIR, f), "utf8").replace(/\r\n/g, "\n");

const PAGES = [
  ["BranchManagement.jsx", "fs"],
  ["CompanyProfile.jsx", "group"],
  ["CurrencySetup.jsx", "fs"],
  ["FixedAssetSetup.jsx", "group"],
  ["GroupCodes.jsx", "group"],
  ["PrintTemplateList.jsx", "fs"],
  ["PrepaidAccountSetup.jsx", "group"],
  ["ReportSections.jsx", "group"],
];

describe("eight File Set-Up pages (Phase C2.2b)", () => {
  for (const [file, layout] of PAGES) {
    test(`${file}: VIEW only once known; loading / error-with-retry before the existing denial`, () => {
      const src = read(file);
      expect(src).not.toContain("permsLoading || can(");
      expect(src).toContain("const { can, loading: permsLoading, status: permStatus, error: permError, refetch: refetchPermissions } = usePermissions();");
      expect(src).toContain('import PermissionStatus from "./PermissionStatus";');
      expect(src).toMatch(new RegExp(`if \\(permsLoading \\|\\| permStatus === "error"\\) \\{\\s*return <PermissionStatus layout="${layout}"[^>]*status=\\{permStatus\\}[^>]*onRetry=\\{refetchPermissions\\} />;\\s*\\}\\s*if \\(!canView\\) \\{`));
    });
  }
  test("each page's data load waits for VIEW (and re-runs when it arrives)", () => {
    // Phase C2.2c: Company Profile also waits for its company
    expect(read("CompanyProfile.jsx")).toMatch(/if \(canView && companyId\) loadProfile\(companyId\);[\s\S]{0,80}\}, \[canView, companyId\]\);/);
    expect(read("CurrencySetup.jsx")).toMatch(/const viewAllowed = can\(MODULE_KEY, "VIEW"\);[\s\S]*if \(viewAllowed\) loadCurrencies\(\);[\s\S]{0,80}\}, \[viewAllowed\]\);/);
    expect(read("FixedAssetSetup.jsx")).toMatch(/if \(canView\) loadAssets\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(read("GroupCodes.jsx")).toMatch(/if \(canView\) loadGroupCodes\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(read("GroupCodes.jsx")).toMatch(/const canViewSections = can\("FILESETUP\.REPORT_SECTIONS", "VIEW"\);[\s\S]*if \(canView && canViewSections\) loadReportSections\(\);/);
    expect(read("PrintTemplateList.jsx")).toMatch(/if \(canView\) loadTemplates\(\);[\s\S]{0,80}\}, \[moduleType, canView\]\);/);
    expect(read("PrepaidAccountSetup.jsx")).toMatch(/if \(canView\) loadPrepaidAccounts\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(read("ReportSections.jsx")).toMatch(/if \(canView\) loadReportSections\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    // Branch Management already waited for VIEW (unchanged)
    expect(read("BranchManagement.jsx")).toMatch(/if \(permsLoading \|\| !can\(MODULE_KEY, "VIEW"\)\) \{ setLoading\(false\); return undefined; \}/);
  });
  test("PermissionStatus: 'checking' while loading, error + Retry on failure, existing layout classes only", () => {
    const src = read("PermissionStatus.jsx");
    expect(src).toMatch(/`Checking your access to \$\{title\}…`/);
    expect(src).toMatch(/onClick=\{onRetry\}/);
    expect(src).toMatch(/className=\{layout === "group" \? "group-btn" : "fs-btn"\}/);
    expect(src).toMatch(/className="group-card"/);
    expect(src).toMatch(/className="fs-card"/);
    expect(src).not.toMatch(/style=\{/);
  });
});

describe("Chart of Accounts Group Codes (Phase C2.2b)", () => {
  const coa = read("COA.jsx");
  test("requested only once permissions grant FILESETUP.GROUP_CODES VIEW; the account list loads as before", () => {
    expect(coa).toMatch(/const canViewGroupCodes = can\("FILESETUP\.GROUP_CODES", "VIEW"\);/);
    // Phase C2.2c: the account list itself now waits for FILESETUP.COA VIEW
    expect(coa).toMatch(/useEffect\(\(\) => \{\n\s+if \(canView\) loadAccounts\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(coa).toMatch(/if \(canViewGroupCodes\) loadGroupCodes\(\);[\s\S]{0,80}\}, \[canViewGroupCodes\]\);/);
    expect(coa).not.toMatch(/loadAccounts\(\);\n\s+loadGroupCodes\(\);/);
  });
});
