// Phase C2.2c - remaining File Set-Up company context + view-permission gating.
// Source guards; the behaviour (multi-company / single-company / branch-limited /
// no-view users, slow and failed permissions, company switching, late replies,
// request + audit counts) is exercised by the C2.2c browser probe. The server
// remains the authority for every company, branch and permission.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
const FS = (f) => read(`pages/FILESETUP/${f}`);

describe("Company Profile (Phase C2.2c)", () => {
  const src = FS("CompanyProfile.jsx");
  test("works in a resolved company: ?companyId= first, else the shared company scope (selector for several companies)", () => {
    expect(src).toMatch(/const urlCompanyId = new URLSearchParams\(window\.location\.search\)\.get\("companyId"\) \|\| "";/);
    expect(src).toMatch(/useTransactionCompanyScope\(canView && !urlCompanyId, \{ storageKey: "astrea_fs_company" \}\)/);
    expect(src).toMatch(/const companyId = urlCompanyId \|\| scope\.companyId \|\| "";/);
    expect(src).toMatch(/\{!urlCompanyId \? <TransactionCompanyPicker scope=\{\{ \.\.\.scope, choose: chooseCompany \}\} disabled=\{saving\} \/> : null\}/);
  });
  test("every load names the company; a late reply for another company is dropped; no blocking alert on load", () => {
    expect(src).toMatch(/\/api\/company-profile\?companyId=\$\{encodeURIComponent\(forCompany\)\}/);
    expect(src).toMatch(/if \(currentCompanyRef\.current !== forCompany\) return;/);
    const load = src.slice(src.indexOf("async function loadProfile"), src.indexOf("function updateField"));
    expect(load).not.toMatch(/alert\(/);
    expect(load).toMatch(/setLoadError\(/);
    expect(src).toMatch(/if \(canView && companyId\) loadProfile\(companyId\);/);
  });
  test("a switch with unsaved changes asks first; the branches panel shows the open company's branches", () => {
    expect(src).toMatch(/window\.confirm\("Discard your unsaved changes to this company's profile\?"\)/);
    expect(src).toMatch(/<CompanyBranchesPanel companyId=\{companyId \|\| undefined\} \/>/);
    const panel = FS("CompanyBranchesPanel.jsx");
    expect(panel).toMatch(/export default function CompanyBranchesPanel\(\{ companyId \} = \{\}\)/);
    expect(panel).toMatch(/\/api\/company-branches\$\{query\}/);
    expect(panel).toMatch(/\}, \[canView, companyId\]\);/);
  });
});

describe("Chart of Accounts / EWT / VAT view gating (Phase C2.2c)", () => {
  for (const [file, key, title] of [
    ["COA.jsx", "FILESETUP.COA", "the Chart of Accounts"],
    ["EWTLibrary.jsx", "FILESETUP.TAX_SETUP", "the EWT Library"],
    ["VatRateLibrary.jsx", "FILESETUP.TAX_SETUP", "the VAT Rate Library"],
  ]) {
    test(`${file}: list only with ${key} VIEW once known; loading / error-with-retry / denial`, () => {
      const src = FS(file);
      expect(src).toContain(`const canView = can("${key}", "VIEW");`);
      expect(src).toContain("const { can, loading: permsLoading, status: permStatus, error: permError, refetch: refetchPermissions } = usePermissions();");
      expect(src).toMatch(new RegExp(`if \\(permsLoading \\|\\| permStatus === "error"\\) \\{\\s*return <PermissionStatus layout="fs" status=\\{permStatus\\} title="${title}" error=\\{permError\\} onRetry=\\{refetchPermissions\\} />;\\s*\\}\\s*if \\(!canView\\) \\{`));
      expect(src).toContain(`You do not have permission to view ${title}.`);
    });
  }
  test("each list load waits for VIEW", () => {
    expect(FS("COA.jsx")).toMatch(/if \(canView\) loadAccounts\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(FS("EWTLibrary.jsx")).toMatch(/if \(canView\) loadEwtCodes\(\);[\s\S]{0,80}\}, \[canView\]\);/);
    expect(FS("VatRateLibrary.jsx")).toMatch(/if \(canView\) loadVatCodes\(\);[\s\S]{0,80}\}, \[canView\]\);/);
  });
});

describe("company-less branch requests (Phase C2.2c)", () => {
  test("COA asks for the branches of the header's company, and only once it is known", () => {
    const src = FS("COA.jsx");
    expect(src).toMatch(/const branchCompanyId = activeBranch\.companyId \|\| "";/);
    expect(src).toMatch(/useAuthorizedBranches\(branchCompanyId \|\| undefined, \{ skip: !branchCompanyId \}\)/);
  });
  test("General Libraries waits for its company, keeps the header on it, and drops the previous company's rows / selection", () => {
    const src = FS("GenLib.jsx");
    expect(src).toMatch(/useAuthorizedBranches\(companyId, \{ skip: !companyId \}\)/);
    expect(src).toMatch(/if \(companyId && String\(activeBranch\.companyId \|\| ""\) !== String\(companyId\)\) setActiveCompany\(companyId\);/);
    // Phase C2.4a-F1: the company stays fixed while a record is edited or created
    expect(src).toMatch(/function chooseCompanyId\(value\) \{\s*(\/\/[^\n]*\n\s*)?if \(inSession\) return;[\s\S]{0,400}setSelectedId\(null\);\s*setRecords\(\[\]\);/);
    expect(src).toMatch(/if \(recordsCompanyRef\.current !== forCompany\) return;/);
  });
});

describe("beginning balances (Phase C2.2c)", () => {
  for (const file of ["BeginningBalanceGL.jsx", "ARAPBeginningBalance.jsx"]) {
    test(`${file}: company scope, branches of that company, selector locked while entries are unsaved`, () => {
      const src = FS(file);
      expect(src).toMatch(/useTransactionCompanyScope\(true, \{ storageKey: "astrea_fs_company" \}\)/);
      expect(src).toMatch(/useAuthorizedBranches\(companyId \|\| undefined, \{ skip: !companyId \}\)/);
      expect(src).toMatch(/isStaleForCompany\(branchState\.forCompanyId, companyId\) \? \[\] : branchState\.branches/);
      expect(src).toMatch(/<TransactionCompanyPicker scope=\{scope\} disabled=\{/);
      expect(src).toMatch(/companyId=\{companyId \|\| undefined\}/); // import modal
      expect(src).toMatch(/withCompanyParam\(`\$\{API_BASE\}\/api\/currencies`, forCompany\)/);
    });
  }
  test("GL: save names the company in the header (the route reads header.companyId); template names it", () => {
    const src = FS("BeginningBalanceGL.jsx");
    expect(src).toMatch(/header: \{ \.\.\.header, branchId: branchId \? Number\(branchId\) : undefined, \.\.\.\(companyId \? \{ companyId: Number\(companyId\) \} : \{\}\) \}/);
    expect(src).toMatch(/withCompanyParam\(`\$\{API_BASE\}\/api\/beginning-balances\/gl\/template\?format=xlsx\$\{branchQuery\}`, companyId\)/);
    expect(src).toMatch(/\}, \[companyId\]\);/);
  });
  test("AR / AP: list, parties, save, delete and template name the company; late replies dropped", () => {
    const src = FS("ARAPBeginningBalance.jsx");
    expect(src).toMatch(/withCompanyParam\(`\$\{API_BASE\}\/api\/genlib`, forCompany\)/);
    expect(src).toMatch(/withCompanyParam\(`\$\{API_BASE\}\/api\/arap-beginning-balances\/\$\{balanceType\}`, forCompany\)/);
    expect(src).toMatch(/\.\.\.\(companyId \? \{ companyId: Number\(companyId\) \} : \{\}\),/);
    expect(src).toMatch(/withCompanyParam\(`\$\{API_BASE\}\/api\/arap-beginning-balances\/\$\{id\}`, companyId\)/);
    expect((src.match(/if \(currentCompanyRef\.current !== forCompany\) return;/g) || []).length).toBe(3);
    expect(src).toMatch(/\}, \[balanceType, companyId\]\);/);
  });
  test("import modal: the template names the company (preview / commit are blocked server-side - controller does not forward it)", () => {
    const modal = read("components/BeginningBalanceImportModal.jsx");
    expect(modal).toMatch(/branchId = "", companyId \}\) \{/);
    expect(modal).toMatch(/template\?format=\$\{format\}\$\{companyId \? `&companyId=\$\{encodeURIComponent\(companyId\)\}` : ""\}/);
  });
});
