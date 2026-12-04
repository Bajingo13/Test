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

describe("GenLib.jsx - the owner's workspace, real data and real actions only", () => {
  test("breadcrumb, title, description and header actions", () => {
    expect(gl).toMatch(/<nav className="gl-breadcrumb" aria-label="Breadcrumb">/);
    expect(gl).toMatch(/<h1>General Libraries<\/h1>/);
    for (const id of ["gl-print", "gl-template", "gl-import", "gl-save", "gl-cancel"]) expect(gl).toContain(`data-testid="${id}"`);
  });

  test("every request carries the selected company (multi-company users no longer get 400)", () => {
    expect(gl).toMatch(/const companyQuery = companyId \? `\?companyId=\$\{encodeURIComponent\(companyId\)\}` : "";/);
    expect(gl).toMatch(/`\$\{API_BASE\}\/api\/genlib\$\{companyQuery\}`/);
    expect(gl).toMatch(/body: JSON\.stringify\(\{ \.\.\.form, companyId \}\)/);
    expect(gl).toMatch(/postBulkDelete\("\/api\/genlib\/bulk-delete", ids, \{ companyId \}\)/);
    for (const p of ["template", "import/preview", "import"]) expect(gl).toContain(`/api/genlib/${p}\${companyQuery}`);
  });

  test("type navigation and summary come from loaded records only", () => {
    expect(gl).toMatch(/const counts = useMemo\(\(\) => typeCounts\(records\), \[records\]\);/);
    expect(gl).toMatch(/aria-pressed=/);
  });

  test("open balance only through the permission-checked aging report; no invented activity, trends or credit data", () => {
    expect(gl).toMatch(/can\("REPORTS\.AR", "VIEW"\)/);
    expect(gl).toMatch(/can\("REPORTS\.AP", "VIEW"\)/);
    expect(gl).toMatch(/agingReportLink\(\{ kind: ledger/);
    expect(gl).not.toMatch(/Recent Activit|Sales Trend|Credit Limit|Credit Management/);
  });

  test("feedback replaces native alerts; field errors are linked", () => {
    expect(gl).not.toMatch(/\balert\(/);
    expect(gl).toMatch(/role=\{notice\.tone === "error" \? "alert" : "status"\}/);
    expect(gl).toContain('"gl-code-error"');
    expect(gl).toContain('"gl-name-error"');
  });

  test("styles: the workspace block is page-scoped, with dark-mode, responsive and print rules", () => {
    const block = css.slice(css.indexOf("Test Case 1 Phase B2"));
    expect(block.length).toBeGreaterThan(100);
    expect(block).toMatch(/\[data-theme="dark"\] \.gl-page/);
    expect(block).toMatch(/@media \(max-width: 640px\)/);
    expect(block).toMatch(/@media print/);
  });
});

describe("company-scoped branches (Phase B2)", () => {
  const hook = src("hooks", "useAuthorizedBranches.js");
  test("GenLib asks for the branches of its selected company; other callers are unchanged (no argument -> same request)", () => {
    expect(gl).toMatch(/const \{ branches \} = useAuthorizedBranches\(companyId\);/);
    expect(hook).toMatch(/export default function useAuthorizedBranches\(companyId\)/);
    expect(hook).toMatch(/const query = companyId \? `\?companyId=\$\{encodeURIComponent\(companyId\)\}` : "";/);
    expect(hook).toMatch(/\}, \[companyId\]\);/);
  });
});
