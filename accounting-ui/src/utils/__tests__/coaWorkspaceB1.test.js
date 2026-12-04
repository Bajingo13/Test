// Test Case 1 - Phase B1: the owner's Chart of Accounts workspace.
// Helpers (pages/FILESETUP/coaWorkspace.mjs) + source guards on COA.jsx.
// The behaviour (add / edit / delete / bulk / import / template / print,
// permissions, branch isolation, responsive, keyboard) is exercised by the
// Phase B1 browser UAT against the real API.
const fs = require("fs");
const path = require("path");

let W;
beforeAll(async () => {
  W = await import("../../pages/FILESETUP/coaWorkspace.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const coa = src("pages", "FILESETUP", "COA.jsx");
const css = src("pages", "FILESETUP", "COA.css");

const A = (id, code, accountClass, groups = []) => ({ id, code, title: `T${code}`, accountClass, groups });

describe("classification summary and tree (coaWorkspace.mjs)", () => {
  test("classCounts counts what was loaded - total and per class, unknown classes only in the total", () => {
    const c = W.classCounts([A(1, "1", "ASSET"), A(2, "2", "ASSET"), A(3, "3", "LIABILITY"), A(4, "4", "WEIRD")]);
    expect(c).toEqual({ total: 4, ASSET: 2, LIABILITY: 1, EQUITY: 0, INCOME: 0, EXPENSE: 0 });
    expect(W.classCounts(null).total).toBe(0);
  });

  test("by class: statement order, empty classes left out, order inside a group kept, no account dropped", () => {
    const rows = [A(1, "5000", "EXPENSE"), A(2, "1000", "ASSET"), A(3, "1010", "ASSET"), A(4, "9", "ODD")];
    const g = W.groupAccounts(rows, "class");
    expect(g.map((x) => x.label)).toEqual(["ASSETS", "EXPENSES", "OTHER"]);
    expect(g[0].rows.map((r) => r.id)).toEqual([2, 3]);
    expect(g.reduce((n, x) => n + x.rows.length, 0)).toBe(rows.length);
  });

  test("by group code: one group per code (natural order), an account under each of its codes, then 'No group code'", () => {
    const rows = [A(1, "1000", "ASSET", [{ code: "G10", description: "Ten" }, { code: "G2", description: "Two" }]), A(2, "2000", "LIABILITY", [{ code: "G2" }]), A(3, "3000", "EQUITY")];
    const g = W.groupAccounts(rows, "group");
    expect(g.map((x) => [x.code, x.rows.map((r) => r.id)])).toEqual([["G2", [1, 2]], ["G10", [1]], ["", [3]]]);
    expect(g[2].label).toBe("No group code");
  });

  test("header sort toggles ascending -> descending; another column starts ascending", () => {
    expect(W.toggleSortKey("code-asc", "code")).toBe("code-desc");
    expect(W.toggleSortKey("code-desc", "code")).toBe("code-asc");
    expect(W.toggleSortKey("code-desc", "title")).toBe("title-asc");
  });
});

describe("messages", () => {
  test("an in-use refusal names what uses the account and says nothing was deleted", () => {
    const t = W.deleteRefusalText({ code: "COA_IN_USE", message: "This account cannot be deleted because it is used.", references: { jv_lines: 3, "bank_codes": 1, "apv_lines.account_code": 2 } }, { code: "1010", title: "Cash" });
    expect(t).toBe("1010 - Cash: This account cannot be deleted because it is used. In use by: 3 journal voucher lines, 1 bank codes, 2 APV lines. Nothing was deleted.");
  });
  test("bulk delete result: counts plus one line per account not deleted; transport errors stay errors", () => {
    const n = W.bulkResultText({ summary: { requested: 2, deleted: 1, blocked: 1 }, results: [{ id: 1, status: "deleted", label: "2" }, { id: 2, status: "blocked", label: "1010", reason: "In use.", references: { bank_codes: 1 } }] });
    expect(n.tone).toBe("error");
    expect(n.text).toBe("Deleted 1 of 2. Blocked (in use): 1.");
    expect(n.items).toEqual(["1010 (blocked): In use. In use by: 1 bank codes."]);
    expect(W.bulkResultText({ error: "Delete failed. Nothing was deleted." })).toEqual({ tone: "error", text: "Delete failed. Nothing was deleted." });
    expect(W.bulkResultText({ summary: { requested: 1, deleted: 1 }, results: [] }).tone).toBe("ok");
  });
});

describe("COA.jsx - the owner's workspace, real data and real actions only", () => {
  test("breadcrumb, title, description and the four header actions", () => {
    expect(coa).toMatch(/<h1>Chart of Accounts<\/h1>/);
    expect(coa).toMatch(/Manage your account structure and classification\./);
    expect(coa).toMatch(/<nav className="coa-breadcrumb" aria-label="Breadcrumb">/);
    for (const id of ["coa-print", "coa-import", "coa-template"]) expect(coa).toContain(`data-testid="${id}"`);
    expect(coa).toMatch(/<Plus size=\{15\} aria-hidden="true" \/> Add Account/);
  });

  test("six classification cards from classCounts; a card filters the table (aria-pressed)", () => {
    expect(coa).toMatch(/const counts = useMemo\(\(\) => classCounts\(accounts\), \[accounts\]\);/);
    expect(coa).toMatch(/aria-pressed=\{active\}/);
    expect(coa).toMatch(/onClick=\{\(\) => setClassFilter\(c\.key === "ALL" \? "" : classFilter === c\.key \? "" : c\.key\)\}/);
  });

  test("table: real columns only (no invented account type / status / normal balance), sortable code + title headers", () => {
    expect(coa).toMatch(/\{ key: "branchName", label: "Branch" \}/);
    expect(coa).not.toMatch(/Account Type|Normal Balance|label: "Status"/);
    expect(coa).toMatch(/aria-sort=\{col\.sort \? sortDir\(col\.sort\) : undefined\}/);
    expect(coa).toMatch(/onClick=\{\(\) => setSortKey\(\(k\) => toggleSortKey\(k, col\.sort\)\)\}/);
  });

  test("hierarchy: group toggles are buttons with aria-expanded; Expand all / Collapse all", () => {
    expect(coa).toMatch(/className="coa-group-toggle" onClick=\{\(\) => toggleGroup\(group\.key\)\} aria-expanded=\{open\}/);
    expect(coa).toContain('data-testid="coa-expand-all"');
    expect(coa).toContain('data-testid="coa-collapse-all"');
  });

  test("filters: search (code / title / class), class, owning branch, sort, account date, Clear", () => {
    expect(coa).toMatch(/const matchesClass = !classFilter \|\| account\.accountClass === classFilter;/);
    expect(coa).toMatch(/const matchesOwner = !ownerFilter \|\| ownershipValue\(account\) === \(ownerFilter === "shared" \? "" : ownerFilter\);/);
    expect(coa).toContain('data-testid="coa-clear-filters"');
  });

  test("details panel: real fields, every validation rule with the account's own highlighted, no invented activity feed", () => {
    expect(coa).toMatch(/\{ label: "Created", value: account\.createdAt \}/);
    expect(coa).toMatch(/VALIDATION_OPTIONS\.map\(\(v\) => \{\s*const on = \(selectedAccount\.validations \|\| \[\]\)\.includes\(v\);/);
    expect(coa).not.toMatch(/Recent Activit/);
  });

  test("feedback replaces native alerts (only the group-code load keeps its existing guarded alert); field errors are linked", () => {
    expect((coa.match(/\balert\(/g) || []).length).toBe(1);
    expect(coa).toMatch(/aria-describedby=\{fieldErrors\.code \? "coa-code-error" : undefined\}/);
    expect(coa).toMatch(/role=\{notice\.tone === "error" \? "alert" : "status"\}/);
  });

  test("bulk delete only for DELETE users, through the existing server endpoint (per-record reference checks)", () => {
    expect(coa).toMatch(/const selectableRows = canDeletePerm && !isEditing;/);
    expect(coa).toMatch(/postBulkDelete\("\/api\/coa\/bulk-delete", ids\)/);
  });

  test("styles: the workspace block is page-scoped; dark-mode overrides exist; print hides the controls", () => {
    const block = css.slice(css.indexOf("Test Case 1 Phase B1"));
    expect(block).toMatch(/\[data-theme="dark"\] \.coa-page \.coa-notice/);
    expect(block).toMatch(/@media print \{\s*\.coa-page \.coa-ws-actions,/);
    expect(src("components", "layout", "GlobalHeader.css")).toMatch(/@media print \{\s*\.app-header,\s*\.sidebar,/);
  });
});
