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

  // Phase C2.4a (owner-authorised): "Account Type" is now shown from the
  // account's stored Group Code, and Normal Balance appears only as the literal
  // "Not configured" (never derived). Status / normal-balance values stay
  // uninvented - see utils/__tests__/uiFidelityC24a.test.js.
  test("table: real columns only (no invented status / normal balance), sortable code + title headers", () => {
    expect(coa).toMatch(/\{ key: "branchName", label: "Branch" \}/);
    expect(coa).not.toMatch(/label: "Status"/);
    expect(coa).toMatch(/\{ key: "accountType", label: "Account Type" \}/);
    expect((coa.match(/Normal Balance/g) || []).length).toBe((coa.match(/\{ label: "Normal Balance", value: "Not configured" \}/g) || []).length + (coa.match(/\/\/[^\n]*Normal Balance/g) || []).length);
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
    // COA visual correction: the reference's Recent Activity keeps its place
    // but is stated as not recorded - no entries, no data source, nothing invented
    const activity = coa.slice(coa.indexOf('data-testid="coa-activity"'), coa.indexOf('<div className="coa-panel-foot">'));
    expect(activity).toMatch(/Not recorded yet: account changes are not written to the activity log/);
    expect(activity).not.toMatch(/\.map\(|fetch\(|audit/i);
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

describe("COA visual correction (TEST CASE 1 p.19, 1476x955)", () => {
  const block = css.slice(css.indexOf("Test Case 1 COA visual correction"));
  test("header actions in the reference order: More (Print, Expand all, Collapse all) / Import / Generate Template / Add Account", () => {
    const actions = coa.slice(coa.indexOf('<div className="coa-toolbar coa-ws-actions">'), coa.indexOf("</header>"));
    const order = ['data-testid="coa-more"', 'onClick={triggerImport}', 'data-testid="coa-template"', "onClick={handleAdd}"].map((s) => actions.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const more = actions.slice(actions.indexOf('id="coa-more-menu"'), actions.indexOf("onClick={triggerImport}"));
    for (const id of ["coa-print", "coa-expand-all", "coa-collapse-all"]) expect(more).toContain(`data-testid="${id}"`);
  });
  test("row ⋯ menu: View / Edit (EDIT) / Delete (DELETE) through the existing handlers; Delete shares the panel's server call", () => {
    expect(coa).toMatch(/data-testid="coa-row-menu"/);
    // Phase C2.4a-F1: Edit opens the account's form with its saved values snapshotted (EDIT only)
    expect(coa).toMatch(/\{canEditPerm \? \(\s*<button type="button" className="btn btn-ghost" onClick=\{\(\) => editAccount\(account\)\} data-testid="coa-row-edit">/);
    expect(coa).toMatch(/function editAccount\(account\) \{\s*if \(!account\?\.id \|\| !canEditPerm \|\| isEditing\) return;[\s\S]{0,300}setSessionSnapshot\(snapshotRecord\(saved\)\);\s*setMode\("edit"\);\s*focusDetails\(\);/);
    expect(coa).toMatch(/\{canDeletePerm \? \(\s*<button type="button" className="btn btn-ghost coa-menu-danger" onClick=\{\(\) => deleteAccount\(account\)\} data-testid="coa-row-delete">/);
    expect(coa).toMatch(/async function handleDelete\(\) \{\s*if \(!form\.id\) return;\s*await deleteAccount\(form\);/);
  });
  // Phase C2.4a (owner-authorised): the reference's four tabs, each a real
  // grouping of stored data (class / Group Code / Group Code -> Report Section).
  test("no invented columns or tabs: no Status column; the four reference tabs come from stored data", () => {
    expect(coa).not.toMatch(/label: "Status"/);
    expect((coa.match(/role="tab"/g) || []).length).toBe(1); // one tab button, rendered per COA_VIEW_TABS entry
    expect(coa).toMatch(/\{COA_VIEW_TABS\.map\(\(t\) => \(/);
  });
  test("reference geometry: content-proportioned cards, 38px actions, 24px rows, 25px sticky header, 336px details filling the page", () => {
    expect(block).toMatch(/grid-template-columns: minmax\(0, 190fr\) minmax\(0, 171fr\) minmax\(0, 173fr\) minmax\(0, 194fr\) minmax\(0, 218fr\) minmax\(0, 208fr\);/);
    expect(block).toMatch(/height: 38px;/);
    expect(block).toMatch(/\.coa-page \.coa-tree thead th \{\s*position: sticky;/);
    expect(block).toMatch(/grid-template-columns: minmax\(0, 1fr\) 336px;/);
    expect(block).toMatch(/\.coa-page \.coa-tree td \{\s*height: 23px;/);
    expect(block).toMatch(/@media \(max-width: 767px\) \{[\s\S]*?height: 40px;/);
  });
});
