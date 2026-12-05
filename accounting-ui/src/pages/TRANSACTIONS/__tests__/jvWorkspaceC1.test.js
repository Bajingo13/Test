// Test Case 1 - Phase C1: the owner's Journal Voucher List (image8) and Entry
// (image7) workspaces. Helpers (jvWorkspace.mjs) + source guards that keep the
// JV variant opt-in: only JV.jsx turns it on, every other TransactionFormLayout
// consumer (Invoice, OR, APV, CV, PO, PCV, DM, CM) renders exactly as before.
// The behaviour (list / filters / KPIs / selection panels / save / post /
// Maker-Checker / period lock / company + branch isolation / multi-company
// load) is exercised by the Phase C1 browser UAT against the real API.
const fs = require("fs");
const path = require("path");

let W;
beforeAll(async () => {
  W = await import("../jvWorkspace.mjs");
});

const dir = path.join(__dirname, "..");
const src = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const tfl = src("TransactionFormLayout.jsx");
const grid = src("AccountingEntriesGrid.jsx");
const css = src("JvWorkspace.css");
const hook = fs.readFileSync(path.join(dir, "..", "..", "hooks", "useAuthorizedBranches.js"), "utf8");

const row = (o) => ({ id: 1, referenceNo: "JV-1", date: "2026-12-04", status: "Draft", totalDebit: 100, totalCredit: 100, branchId: 1, party: "Finance", description: "Office", ...o });

describe("KPIs and balance (jvWorkspace.mjs)", () => {
  test("counts Draft / Posted / Void / unbalanced; This Month = posted JVs of the current month only", () => {
    const rows = [
      row({ id: 1, status: "Draft" }),
      row({ id: 2, status: "Posted", totalDebit: 250, totalCredit: 250 }),
      row({ id: 3, status: "Posted", date: "2026-11-30", totalDebit: 999, totalCredit: 999 }),
      row({ id: 4, status: "Void" }),
      row({ id: 5, status: "Draft", totalDebit: 100, totalCredit: 90 }),
    ];
    expect(W.jvKpis(rows, "2026-12-05")).toEqual({ total: 5, draft: 2, posted: 2, voided: 1, unbalanced: 1, monthTotal: 250, monthCount: 1 });
    expect(W.jvKpis(null, "2026-12-05").total).toBe(0);
  });

  test("balanceState and compact / full money", () => {
    expect(W.balanceState({ totalDebit: 100, totalCredit: 100 })).toMatchObject({ balanced: true, difference: 0 });
    expect(W.balanceState({ totalDebit: 150, totalCredit: 100 })).toMatchObject({ balanced: false, difference: 50 });
    expect(W.balanceState({ totalDebit: 0, totalCredit: 0 })).toMatchObject({ balanced: false, empty: true });
    expect(W.compactMoney(8500000)).toBe("₱8.5M");
    expect(W.compactMoney(265000)).toBe("₱265K");
    expect(W.compactMoney(950)).toBe("₱950.00");
    expect(W.money(-1234.5)).toBe("-₱1,234.50");
  });
});

describe("filters, paging, CSV (jvWorkspace.mjs)", () => {
  const rows = [
    row({ id: 1, referenceNo: "JV-1", description: "Payroll", status: "Draft", branchId: 1, totalDebit: 50, totalCredit: 50 }),
    row({ id: 2, referenceNo: "JV-2", description: "Rent", status: "Posted", branchId: 2, totalDebit: 500, totalCredit: 500, date: "2026-11-02" }),
    row({ id: 3, referenceNo: "JV-3", description: "Bank", status: "Posted", branchId: null, totalDebit: 70, totalCredit: 60, currencyCode: "USD" }),
  ];
  const ids = (f) => W.applyJvFilters(rows, { ...W.EMPTY_JV_FILTERS, ...f }, { baseCurrencyCode: "PHP" }).map((r) => r.id);
  test("search / status / branch (incl. no branch) / currency / date / amount / unbalanced", () => {
    expect(ids({ q: "rent" })).toEqual([2]);
    expect(ids({ status: "posted" })).toEqual([2, 3]);
    expect(ids({ branchId: "2" })).toEqual([2]);
    expect(ids({ branchId: "none" })).toEqual([3]);
    expect(ids({ currency: "PHP" })).toEqual([1, 2]);
    expect(ids({ from: "2026-12-01" })).toEqual([1, 3]);
    expect(ids({ min: "60", max: "100" })).toEqual([3]);
    expect(ids({ unbalanced: "1" })).toEqual([3]);
    expect(ids({})).toEqual([1, 2, 3]);
    expect(W.hasActiveFilters(W.EMPTY_JV_FILTERS)).toBe(false);
    expect(W.hasActiveFilters({ ...W.EMPTY_JV_FILTERS, q: "x" })).toBe(true);
  });
  test("pageOf clamps the page; pageWindow keeps at most 5 buttons", () => {
    const list = Array.from({ length: 23 }, (_, i) => i);
    expect(W.pageOf(list, 9, 10)).toMatchObject({ page: 3, pages: 3, from: 21, to: 23 });
    expect(W.pageOf([], 1, 10)).toMatchObject({ page: 1, pages: 1, from: 0, to: 0 });
    expect(W.pageWindow(1, 9)).toEqual([1, 2, 3, 4, 5]);
    expect(W.pageWindow(9, 9)).toEqual([5, 6, 7, 8, 9]);
    expect(W.pageWindow(2, 2)).toEqual([1, 2]);
  });
  test("CSV escapes quotes / commas and neutralises spreadsheet formulas", () => {
    const csv = W.jvListCsv([row({ referenceNo: "=HYPERLINK(1)", description: 'a "b", c' })], { branchLabel: () => "Main" });
    const [head, line] = csv.split("\r\n");
    expect(head).toBe("JV Number,Posting Date,Branch,Description,Total Debit,Total Credit,Currency,Status,Prepared For");
    expect(line.startsWith("'=HYPERLINK(1)")).toBe(true);
    expect(line).toContain('"a ""b"", c"');
    expect(line).toContain("100.00,100.00");
  });
});

describe("company choice, workflow, activity, related (jvWorkspace.mjs)", () => {
  test("chooseJvCompany: active company if allowed, then remembered, then first", () => {
    const companies = [{ id: 4 }, { id: 7 }];
    expect(W.chooseJvCompany({ companies, active: 7, remembered: 4 })).toBe("7");
    expect(W.chooseJvCompany({ companies, active: 99, remembered: 4 })).toBe("4");
    expect(W.chooseJvCompany({ companies, active: "", remembered: "" })).toBe("4");
    expect(W.chooseJvCompany({ companies: [] })).toBe("");
  });
  test("workflow is the real Maker-Checker chain - no invented approval stages", () => {
    const activity = W.activityFromAudit([
      { id: 2, action: "POST", username: "poster", createdAt: "2026-12-05T02:00:00Z" },
      { id: 1, action: "CREATE", username: "maker", createdAt: "2026-12-05T01:00:00Z" },
    ]);
    expect(activity.map((a) => a.label)).toEqual(["Created Journal", "Posted Journal"]);
    const steps = W.workflowSteps({ status: "Posted", eligibility: { maker: "maker", lastEditor: "maker", postedBy: "poster" }, activity });
    expect(steps.map((s) => s.label)).toEqual(["Prepared By", "Last Edited By", "Posted By"]);
    expect(steps.map((s) => s.who)).toEqual(["maker", null, "poster"]);
    const draft = W.workflowSteps({ status: "Draft", eligibility: { maker: "maker", lastEditor: "editor" }, activity: [] });
    expect(draft[1]).toMatchObject({ who: "editor", state: "done" });
    expect(draft[2]).toMatchObject({ state: "current", who: null });
    const all = JSON.stringify([steps, draft, W.workflowSteps({ isNew: true })]);
    expect(all).not.toMatch(/Review|Approv|Submit/i);
    expect(W.workflowSteps({ status: "Void", eligibility: { maker: "m", postedBy: "p" }, activity: [] }).map((s) => s.key)).toEqual(["prepared", "edited", "posted", "voided"]);
  });
  test("related transactions come only from the JV detail (reversal + origin)", () => {
    expect(W.relatedFromDetail(null)).toEqual([]);
    expect(W.relatedFromDetail({})).toEqual([]);
    const rel = W.relatedFromDetail({ reversal: { reversed: true, reversedByVoucher: "JV-REV-1", reversalJvId: 9 }, sourceModule: "APV_REVERSAL", sourceReferenceId: 5 });
    expect(rel.map((r) => r.label)).toEqual(["Reversed by", "Reversal of APV"]);
    expect(W.displayDate("2026-11-17")).toBe("11/17/2026");
  });
});

describe("opt-in variant guards (source)", () => {
  test("only JV.jsx passes variant=\"jv-reference\"", () => {
    const consumers = fs.readdirSync(dir).filter((f) => f.endsWith(".jsx") && /<TransactionFormLayout\b/.test(src(f)));
    expect(consumers).toEqual(expect.arrayContaining(["APV.jsx", "CV.jsx", "CreditMemo.jsx", "DebitMemo.jsx", "Invoice.jsx", "JV.jsx", "OR.jsx", "PettyCashVoucher.jsx", "PurchaseOrder.jsx"]));
    const users = consumers.filter((f) => /variant=["']jv-reference["']/.test(src(f)));
    expect(users).toEqual(["JV.jsx"]);
    expect(tfl).toMatch(/const jvRef = variant === "jv-reference" && code === "JV";/);
  });
  // Phase C2.1 (owner-authorised) generalised the C1 company scoping from the JV
  // to every TransactionFormLayout module; the JV keeps its own remembered
  // company (C1 storage key) and its C1 workspaces. Behaviour is covered by
  // transactionCompanyScopeC2.test.js and the C2 browser probe.
  test("company scoping (C1 JV, generalised in C2.1): one scope for every module, JV keeps its C1 storage key", () => {
    expect(tfl).toMatch(/useTransactionCompanyScope\(!moduleConfigError, \{ storageKey: jvRef \? JV_COMPANY_STORAGE : TX_COMPANY_STORAGE \}\)/);
    expect(tfl).toMatch(/const companyScope = txScope\.companyId \|\| null;/);
    expect(tfl).not.toMatch(/if \(!jvRef\) loadInitialData\(\);/);
    expect(tfl).toMatch(/useAuthorizedBranches\(companyScope \|\| undefined, \{ skip: !companyScope \}\)/);
    expect(tfl).toMatch(/if \(companyScope\) payload\.currency = /);
    expect(fs.readFileSync(path.join(dir, "useJvCompanyScope.js"), "utf8")).toMatch(/JV_COMPANY_STORAGE = "astrea_jv_company"/);
  });
  test("the original list / form stay for every other module; exactly one AccountingEntriesGrid", () => {
    expect(tfl).toMatch(/\{mode === "list" && !jvRef && \(/);
    expect(tfl).toMatch(/\{!jvRef && \(/);
    expect((tfl.match(/<AccountingEntriesGrid/g) || []).length).toBe(1);
  });
  test("AccountingEntriesGrid additions are opt-in with neutral defaults", () => {
    expect(grid).toMatch(/numbered = false/);
    expect(grid).toMatch(/particularsLabel = "Particulars"/);
    expect(grid).toMatch(/amountUnit = ""/);
    expect(grid).toMatch(/removeAsIcon = false/);
  });
  test("useAuthorizedBranches skip is opt-in (default false) and other callers are unchanged", () => {
    expect(hook).toMatch(/export default function useAuthorizedBranches\(companyId, \{ skip = false \} = \{\}\)/);
    expect(hook).toMatch(/if \(skip\) return undefined;/);
  });
  test("JV styles are scoped to the workspace", () => {
    const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/(^|\})\s*([^{}@]+)\{/g) || [];
    const bad = selectors
      .map((s) => s.replace(/^\}?\s*/, "").replace(/\{$/, "").trim())
      .filter((s) => s && !/^(from|to|\d+%)$/.test(s))
      .flatMap((s) => s.split(",").map((x) => x.trim()))
      .filter((s) => !/\.jv-ws|\.jv-|:has\(> \.jv-ws\)|:has\(> \.transaction-wrapper > \.jv-ws\)/.test(s));
    expect(bad).toEqual([]);
  });
  test("no hardcoded reference figures or names in the JV workspace", () => {
    const ui = ["JvListWorkspace.jsx", "JvEntryWorkspace.jsx", "JvRecordPanels.jsx", "JvWorkspaceParts.jsx"].map(src).join("\n");
    expect(ui).not.toMatch(/1,258|8\.5M|Juan Dela Cruz|Maria Santos|Carlos Lim|Pending Approval|Submit for Approval/);
  });
});
