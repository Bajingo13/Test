// Test Case 1 - Phase B2: the owner's General Libraries workspace.
// Helpers (pages/FILESETUP/genlibWorkspace.mjs) + source guards on GenLib.jsx.
// The behaviour (add / edit / delete / bulk / import / template / print,
// company selection, permissions, branch isolation, responsive, keyboard) is
// exercised by the Phase B2 browser UAT against the real API.
const fs = require("fs");
const path = require("path");

let W;
beforeAll(async () => {
  W = await import("../../pages/FILESETUP/genlibWorkspace.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const gl = src("pages", "FILESETUP", "GenLib.jsx");
const css = src("pages", "FILESETUP", "GenLib.css");
const server = src("backend", "server.js");

describe("party types and counts (genlibWorkspace.mjs)", () => {
  test("the six type tabs are exactly the server's GENLIB_PARTY_TYPES, in order", () => {
    const m = server.match(/GENLIB_PARTY_TYPES\s*=\s*(?:new Set\()?\[([^\]]+)\]/);
    expect(m).toBeTruthy();
    const serverTypes = m[1].match(/"([A-Z_]+)"|'([A-Z_]+)'/g).map((s) => s.replace(/["']/g, ""));
    expect(W.PARTY_TYPE_TABS.map((t) => t.key)).toEqual(serverTypes);
  });

  test("typeLabel singular / plural; unknown types pass through", () => {
    expect(W.typeLabel("customer")).toBe("Customer");
    expect(W.typeLabel("OTHER", { plural: true })).toBe("Other Parties");
    expect(W.typeLabel("WEIRD")).toBe("WEIRD");
    expect(W.typeLabel(null)).toBe("");
  });

  test("typeCounts counts only what was loaded; unknown types only in the total", () => {
    const c = W.typeCounts([{ type: "CUSTOMER" }, { type: "customer" }, { type: "SUPPLIER" }, { type: "X" }, {}]);
    expect(c).toEqual({ total: 5, CUSTOMER: 2, SUPPLIER: 1, EMPLOYEE: 0, AFFILIATE: 0, BRANCH: 0, OTHER: 0 });
    expect(W.typeCounts(null).total).toBe(0);
  });

  test("initials: two words, one word, else the code", () => {
    expect(W.initialsOf("Acme Trading Corp")).toBe("AT");
    expect(W.initialsOf("Globex")).toBe("GL");
    expect(W.initialsOf("", "C001")).toBe("C0");
    expect(W.initialsOf("")).toBe("?");
  });
});

describe("balances, company, messages", () => {
  test("ledger follows ASTREABLUE's current rule: CUSTOMER -> AR, SUPPLIER -> AP, others none", () => {
    expect(W.ledgerForType("CUSTOMER")).toBe("AR");
    expect(W.ledgerForType("supplier")).toBe("AP");
    for (const t of ["EMPLOYEE", "AFFILIATE", "BRANCH", "OTHER", ""]) expect(W.ledgerForType(t)).toBeNull();
  });

  test("open balance read from the aging response; open documents counted; no totals -> null", () => {
    const b = W.openBalanceFromAging({ bucketTotals: { base: { total: 1234.567 } }, rows: [{ baseBalance: 1000 }, { baseBalance: 234.57 }, { baseBalance: 0 }] });
    expect(b).toEqual({ total: 1234.57, documents: 2 });
    expect(W.openBalanceFromAging({})).toBeNull();
    expect(W.openBalanceFromAging(null)).toBeNull();
  });

  test("company: remembered when still allowed, else the first; none -> empty", () => {
    const list = [{ id: 3 }, { id: 7 }];
    expect(W.chooseCompany(list, "7")).toBe("7");
    expect(W.chooseCompany(list, "99")).toBe("3");
    expect(W.chooseCompany(list, null)).toBe("3");
    expect(W.chooseCompany([], "3")).toBe("");
  });

  test("save refusals routed to the field they concern", () => {
    expect(W.saveErrorField("Code already exists")).toBe("code");
    expect(W.saveErrorField("Duplicate code C001")).toBe("code");
    expect(W.saveErrorField("Name is required")).toBe("name");
    expect(W.saveErrorField("Server error")).toBeNull();
  });

  test("in-use refusal names the documents and says nothing was deleted", () => {
    const t = W.deleteRefusalText({ message: "This record is in use.", references: { invoice_headers: 2, "jv_lines.party_id": 1, zero_table: 0 } }, { code: "C001", name: "Acme" });
    expect(t).toBe("C001 - Acme: This record is in use. In use by: 2 invoices, 1 journal voucher lines. Nothing was deleted.");
    expect(W.deleteRefusalText({}, null)).toBe("This record: The record could not be deleted. Nothing was deleted.");
  });

  test("bulk result: counts plus one line per record not deleted", () => {
    const n = W.bulkResultText({ summary: { requested: 2, deleted: 1, blocked: 1 }, results: [{ id: 1, status: "deleted" }, { id: 2, status: "blocked", label: "C002", reason: "In use.", references: { or_headers: 1 } }] });
    expect(n).toEqual({ tone: "error", text: "Deleted 1 of 2. Blocked (in use): 1.", items: ["C002 (blocked): In use. In use by: 1 official receipts."] });
    expect(W.bulkResultText({ error: "x" })).toEqual({ tone: "error", text: "x" });
    expect(W.bulkResultText({ summary: { requested: 1, deleted: 1 }, results: [] }).tone).toBe("ok");
  });
});

describe("summary, trend and quick actions from real statement rows (visual correction)", () => {
  const T = "2026-12-04";
  test("monthKeys: the 12 months ending with today's month, oldest first; the 12 before them with an offset", () => {
    const k = W.monthKeys(T, 12);
    expect(k[0]).toBe("2026-01");
    expect(k[11]).toBe("2026-12");
    expect(W.monthKeys(T, 12, 12)[0]).toBe("2025-01");
    expect(W.monthKeys("2026-02-10", 3)).toEqual(["2025-12", "2026-01", "2026-02"]);
  });

  test("one statement request covers 24 months (last 12 + prior 12)", () => {
    expect(W.statementWindow(T)).toEqual({ from: "2025-01-01", to: T });
  });

  test("AR: billings = invoices + AR beginning (the AR Billings & Collections rule), collections = ORs, memos are 'other'; nothing invented", () => {
    const body = { rows: [
      { transactionDate: "2025-03-10", sourceType: "INV", debit: 100, credit: 0 },
      { transactionDate: "2026-01-05", sourceType: "INV", debit: 1000, credit: 0 },
      { transactionDate: "2026-01-20", sourceType: "OR", debit: 0, credit: 400 },
      { transactionDate: "2026-02-01", sourceType: "AR BEGINNING", debit: 50, credit: 0 },
      { transactionDate: "2026-03-01", sourceType: "CREDIT MEMO", debit: 0, credit: 30 },
      { transactionDate: "2026-03-02", sourceType: "CREDIT MEMO REVERSAL", debit: 30, credit: 0 },
      { transactionDate: "2026-12-04", sourceType: "INV", debit: 200.25, credit: 0 },
    ] };
    const s = W.statementSummary(body, { kind: "AR", today: T });
    expect(s.ytd).toEqual({ billed: 1250.25, settled: 400, other: 0, net: 850.25 });
    expect(s.months.find((m) => m.key === "2026-01").total).toBe(1000);
    expect(s.months.find((m) => m.key === "2026-12")).toEqual({ key: "2026-12", label: "Dec", year: "2026", total: 200.25 });
    expect(s.last12).toBe(1250.25);
    expect(s.prior12).toBe(100);
    expect(s.changePct).toBe(1150);
    expect(s.avgMonthly).toBe(104.19);
  });

  test("AP: payables = APVs (credit side), payments = CVs; no prior year -> no change % (never a made-up 0%)", () => {
    const s = W.statementSummary({ rows: [{ transactionDate: "2026-06-01", sourceType: "APV", debit: 0, credit: 500 }, { transactionDate: "2026-07-01", sourceType: "CV", debit: 200, credit: 0 }] }, { kind: "AP", today: T });
    expect(s.ytd).toEqual({ billed: 500, settled: 200, other: 0, net: 300 });
    expect(s.changePct).toBeNull();
    expect(W.statementSummary({}, { kind: "AR", today: T }).last12).toBe(0);
  });

  test("axis helpers", () => {
    expect(W.niceCeiling(46656)).toBe(50000);
    expect(W.niceCeiling(0)).toBe(0);
    expect(W.niceCeiling(2100)).toBe(2500);
    expect(W.compactAmount(50000)).toBe("50K");
    expect(W.compactAmount(1250000)).toBe("1.3M");
    expect(W.compactAmount(25000)).toBe("25K");
    expect(W.displayDate("2026-11-27 18:10:14")).toEqual({ date: "Nov 27, 2026", time: "18:10" });
    expect(W.displayDate("")).toEqual({ date: "-", time: "" });
  });

  test("quick actions: existing pages only, filtered by the user's permissions; none for other party types", () => {
    const all = () => true;
    // Phase C2.4e (owner-authorised): "View Transactions" replaces the plain
    // Statement of Account tile - it opens THIS party's statement (validated
    // deep link); its path is built per record, like AR / AP Aging (path null).
    expect(W.quickActionsFor("AR", all).map((a) => a.label)).toEqual(["Invoice List", "Quotation List", "AR Aging", "View Transactions"]);
    expect(W.quickActionsFor("AP", all).map((a) => a.path)).toEqual(["/transactions/apv", "/transactions/purchase-order", null, null]);
    expect(W.quickActionsFor("AR", (m) => m === "REPORTS.AR").map((a) => a.key)).toEqual(["aging", "transactions"]);
    expect(W.quickActionsFor("AP", (m) => m === "REPORTS.AP").map((a) => a.key)).toEqual(["aging", "transactions"]);
    expect(W.quickActionsFor(null, all)).toEqual([]);
    // no tile claims to create a document or send email (no backend support)
    for (const a of [...W.quickActionsFor("AR", all), ...W.quickActionsFor("AP", all)]) expect(a.label).not.toMatch(/^Create|Send Email/);
  });
});

describe("GenLib.jsx - the owner's workspace (TEST CASE 1 p.20), real data and real actions only", () => {
  test("breadcrumb, title, description; header actions in the reference order More / Delete / Print / Save (split)", () => {
    expect(gl).toMatch(/<nav className="gl-breadcrumb" aria-label="Breadcrumb">/);
    expect(gl).toMatch(/<h1>General Libraries<\/h1>/);
    const order = ['data-testid="gl-more"', 'onClick={handleDelete}', 'data-testid="gl-print"', 'data-testid="gl-save"', 'data-testid="gl-save-options"'].map((s) => gl.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const id of ["gl-template", "gl-import", "gl-cancel", "gl-save-new"]) expect(gl).toContain(`data-testid="${id}"`);
  });

  test("Save works on the real form: enabled only with unsaved changes, gated by CREATE (new) / EDIT (existing); fields editable only for users who may write", () => {
    // Phase C2.4a-F1 (owner-authorised): View -> Edit -> Save / Cancel. A selected
    // record is read-only until Edit; fields open only inside a session the user
    // may run (EDIT for an existing record, CREATE for a new one).
    expect(gl).toMatch(/const editState = recordEditState\(\{\s*mode,\s*canCreate,\s*canEdit: canEditPerm,/);
    expect(gl).toMatch(/const isEditing = editState\.fieldsEditable;/);
    // Save: enabled only with unsaved changes (a new record at once), never during a save
    expect(gl).toMatch(/changed: \(mode === "add" \|\| mode === "edit"\) && !sameRecordValues\(form, sessionSnapshot\),/);
    expect(gl).toMatch(/onClick=\{handleSave\} disabled=\{!editState\.canSave\}/);
    // typing never starts an edit any more (the in-place edit rule is gone)
    expect(gl).not.toMatch(/setMode\(\(m\) => \(m === "view" \? "edit" : m\)\)/);
    expect(gl).toMatch(/function updateField\(key, value\) \{\s*if \(!isEditing\) return;/);
    // unsaved changes are never silently dropped: Stay / Discard (non-blocking dialog)
    expect(gl).toMatch(/async function confirmDiscard\(message = DISCARD_MESSAGES\.cancel\) \{\s*if \(!hasChanges\) return true;\s*return discard\.ask\(message\);/);
    expect(gl).toMatch(/useActiveBranchDirtyGuard\("genlib-form", hasChanges\);/);
  });

  test("every request carries the selected company (multi-company users no longer get 400)", () => {
    expect(gl).toMatch(/const companyQuery = companyId \? `\?companyId=\$\{encodeURIComponent\(companyId\)\}` : "";/);
    expect(gl).toMatch(/`\$\{API_BASE\}\/api\/genlib\$\{companyQuery\}`/);
    expect(gl).toMatch(/body: JSON\.stringify\(\{ \.\.\.form, companyId \}\)/);
    expect(gl).toMatch(/postBulkDelete\("\/api\/genlib\/bulk-delete", ids, \{ companyId \}\)/);
    for (const p of ["template", "import/preview", "import"]) expect(gl).toContain(`/api/genlib/${p}\${companyQuery}`);
  });

  test("Option A: the compact record selector keeps company, search, type (with real counts), status, sort, list, bulk delete and Prev / Next", () => {
    expect(gl).toMatch(/const counts = useMemo\(\(\) => typeCounts\(records\), \[records\]\);/);
    expect(gl).toMatch(/\{t\.label\} \(\{counts\[t\.key\]\}\)/);
    for (const id of ["gl-finder-toggle", "gl-records", "gl-company", "gl-search", "gl-type-filter", "gl-status-filter", "genlib-sort", "gl-clear-filters", "gl-result-count", "gl-delete-selected", "gl-record-list", "gl-record"]) expect(gl).toContain(`data-testid="${id}"`);
    expect(gl).toMatch(/role="dialog" aria-label="Find a record"/);
  });

  test("full-width identity card; tab strip in the reference order; separate section cards incl. Tax + Credit side by side", () => {
    expect(gl.indexOf('data-testid="gl-identity"')).toBeLessThan(gl.indexOf('className="gl-ws-body"'));
    expect(gl).toMatch(/\["main", "Main Information"\],\s*\["additional", "Additional Information"\],\s*\["billing", "Billing & Tax"\],/);
    for (const t of ["Basic Information", "Address Information", "Contact Information", "Tax Information", "Credit Management"]) expect(gl).toContain(`title="${t}"`);
    expect(gl).toMatch(/<div className="gl-sec-pair">/);
  });

  test("right column in the reference order: Quick Actions, Summary, Billings Trend, Recent Activities", () => {
    const order = ['data-testid="gl-quick"', 'data-testid="gl-summary"', 'data-testid="gl-trend"', 'data-testid="gl-activity"'].map((s) => gl.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("figures only from permission-checked reports; billings labelled Billings / Payables, never Sales; one statement request", () => {
    expect(gl).toMatch(/can\("REPORTS\.AR", "VIEW"\)/);
    expect(gl).toMatch(/can\("REPORTS\.AP", "VIEW"\)/);
    expect(gl).toMatch(/-statement-of-accounts\?\$\{qs\}/);
    expect(gl).toMatch(/const billedWord = ledger === "AP" \? "Payables" : "Billings";/);
    expect(gl).not.toMatch(/Sales Trend|Total Sales|Credit Utili[sz]ation|Credit Limit:/);
    expect(gl).toMatch(/agingReportLink\(\{ kind: recordLedger/);
  });

  test("unsupported reference elements are shown as unavailable - never fabricated", () => {
    expect(gl).toMatch(/data-testid="gl-credit-unavailable"/);
    expect(gl).toMatch(/Not recorded yet: changes to party records are not written to the activity log/);
    expect(gl).not.toMatch(/Last Modified|by System|John Dela Cruz/);
  });

  test("feedback replaces native alerts; field errors are linked", () => {
    expect(gl).not.toMatch(/\balert\(/);
    expect(gl).toMatch(/role=\{notice\.tone === "error" \? "alert" : "status"\}/);
    expect(gl).toContain('"gl-code-error"');
    expect(gl).toContain('"gl-name-error"');
  });

  test("trend chart: one series (no legend), focusable named bars, a table view", () => {
    expect(gl).toMatch(/aria-label=\{`\$\{m\.label\} \$\{m\.year\}: \$\{money\(m\.total\)\}`\}/);
    // Phase C2.4c: the caption names the chosen range (6 / 12 / 24 months)
    expect(gl).toMatch(/<caption>\{label\} by month, last \{span\} months<\/caption>/);
  });

  test("styles: the workspace block is page-scoped, with dark mode, tablet / phone rules (bottom action bar, collapsible cards), sticky header and print", () => {
    const block = css.slice(css.indexOf("Test Case 1 Phase B2"));
    expect(block.length).toBeGreaterThan(100);
    expect(block).toMatch(/\[data-theme="dark"\] \.gl-page/);
    expect(block).toMatch(/@media \(max-width: 767px\) \{[\s\S]*?\.gl-page \.gl-ws-actions \{\s*position: fixed;/);
    expect(block).toMatch(/\.gl-page \.gl-ws-header \{\s*position: sticky;/);
    expect(block).toMatch(/@media print/);
    expect(gl).toMatch(/aria-expanded=\{open\}\s*aria-controls=\{`gl-sec-body-\$\{id\}`\}/);
  });
});

describe("company-scoped branches (Phase B2)", () => {
  const hook = src("hooks", "useAuthorizedBranches.js");
  test("GenLib asks for the branches of its selected company; other callers are unchanged (no argument -> same request)", () => {
    // Phase C2.2c: still its selected company, and no request before it is known
    expect(gl).toMatch(/const \{ branches \} = useAuthorizedBranches\(companyId, \{ skip: !companyId \}\);/);
    // Phase C1 added an opt-in { skip } option (default false) - callers that
    // pass nothing still send exactly the same request.
    expect(hook).toMatch(/export default function useAuthorizedBranches\(companyId, \{ skip = false \} = \{\}\)/);
    expect(hook).toMatch(/const query = companyId \? `\?companyId=\$\{encodeURIComponent\(companyId\)\}` : "";/);
    expect(hook).toMatch(/\}, \[companyId, skip\]\);/);
  });
});
