// Phase C2.4c - General Libraries frontend completion (existing data only):
// type-aware header label, real outstanding / overdue balances (AR / AP aging),
// a read-only Documents tab (AR / AP statement rows) and a 6 / 12 / 24-month
// trend. Helpers in pages/FILESETUP/genlibWorkspace.mjs + source guards on
// GenLib.jsx. The behaviour is exercised by the C2.4c browser checks against
// the real API (local clone DB): every figure compared with a direct replay of
// the same endpoint and every document with the DB.
const fs = require("fs");
const path = require("path");

let W;
beforeAll(async () => {
  W = await import("../../pages/FILESETUP/genlibWorkspace.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const gl = src("pages", "FILESETUP", "GenLib.jsx");
const css = src("pages", "FILESETUP", "GenLib.css");

describe("helpers (genlibWorkspace.mjs)", () => {
  test("typeFieldLabel: the record's own type; Other / unknown -> Party Type", () => {
    expect(W.typeFieldLabel("CUSTOMER")).toBe("Customer Type");
    expect(W.typeFieldLabel("supplier")).toBe("Supplier Type");
    expect(W.typeFieldLabel("EMPLOYEE")).toBe("Employee Type");
    expect(W.typeFieldLabel("AFFILIATE")).toBe("Affiliate Type");
    expect(W.typeFieldLabel("BRANCH")).toBe("Branch Type");
    expect(W.typeFieldLabel("OTHER")).toBe("Party Type");
    expect(W.typeFieldLabel("")).toBe("Party Type");
  });

  test("agingBreakdown: overdue = every past-due bucket; current = not yet due; documents counted", () => {
    const body = {
      asOfDate: "2026-12-09",
      bucketTotals: { base: { current: 100, days1to30: 10, days31to60: 20.25, days61to90: 0, over90: 5, total: 135.25 } },
      rows: [{ baseBalance: 100, bucket: "current" }, { baseBalance: 10, bucket: "days1to30" }, { baseBalance: 25.25, bucket: "over90" }, { baseBalance: 0, bucket: "over90" }],
    };
    expect(W.agingBreakdown(body)).toEqual({ total: 135.25, current: 100, overdue: 35.25, documents: 3, overdueDocuments: 2, asOf: "2026-12-09" });
  });

  test("agingBreakdown: a failed / malformed reply is null - never a zero balance", () => {
    expect(W.agingBreakdown(null)).toBeNull();
    expect(W.agingBreakdown({})).toBeNull();
    expect(W.agingBreakdown({ message: "Failed" })).toBeNull();
    expect(W.agingBreakdown({ bucketTotals: { base: { total: "x" } } })).toBeNull();
  });

  const T = "2026-12-09";
  const rows = [
    { transactionDate: "2025-01-15", sourceType: "INV", debit: 100, credit: 0 },
    { transactionDate: "2025-12-01", sourceType: "INV", debit: 200, credit: 0 },
    { transactionDate: "2026-06-05", sourceType: "INV", debit: 300, credit: 0 },
    { transactionDate: "2026-07-01", sourceType: "OR", debit: 0, credit: 50 },
    { transactionDate: "2026-11-30", sourceType: "AR BEGINNING", debit: 40, credit: 0 },
  ];

  test("billingTrend: 6 / 12 / 24 months, billed rows only, prior period only inside the loaded 24 months", () => {
    const t6 = W.billingTrend({ rows }, { kind: "AR", today: T, span: 6 });
    expect(t6.months).toHaveLength(6);
    expect(t6.months[0].key).toBe("2026-07");
    expect(t6.total).toBe(40);
    expect(t6.priorTotal).toBe(300);
    expect(t6.changePct).toBe(-87);
    const t12 = W.billingTrend({ rows }, { kind: "AR", today: T, span: 12 });
    expect(t12.months).toHaveLength(12);
    expect(t12.total).toBe(340);
    expect(t12.priorTotal).toBe(300);
    expect(t12.avgMonthly).toBe(28.33);
    const t24 = W.billingTrend({ rows }, { kind: "AR", today: T, span: 24 });
    expect(t24.months).toHaveLength(24);
    expect(t24.total).toBe(640);
    expect(t24.priorTotal).toBeNull();
    expect(t24.changePct).toBeNull();
    // unknown span -> 12; AP counts APV / AP beginning credits
    expect(W.billingTrend({ rows }, { kind: "AR", today: T, span: 7 }).span).toBe(12);
    expect(W.billingTrend({ rows: [{ transactionDate: "2026-12-01", sourceType: "APV", debit: 0, credit: 70 }, { transactionDate: "2026-12-02", sourceType: "CV", debit: 70, credit: 0 }] }, { kind: "AP", today: T, span: 6 }).total).toBe(70);
    expect(W.billingTrend({}, { kind: "AR", today: T }).total).toBe(0);
    expect(W.TREND_RANGES).toEqual([6, 12, 24]);
    expect(W.STATEMENT_MONTHS).toBe(24);
  });

  test("statementDocuments: newest first, labelled, charge / settlement by ledger side, statement balance kept", () => {
    const docs = W.statementDocuments({ rows: [
      { transactionDate: "2026-06-05", sourceType: "INV", referenceNo: "SI-1", particulars: "Sale", dueDate: "2026-07-05", debit: 300, credit: 0, runningBalance: 300 },
      { transactionDate: "2026-07-01", sourceType: "OR", referenceNo: "OR-1", particulars: "", dueDate: null, debit: 0, credit: 50, runningBalance: 250 },
      { transactionDate: "2026-07-01", sourceType: "CREDIT MEMO", referenceNo: "CM-1", debit: 0, credit: 10, runningBalance: 240 },
    ] }, "AR");
    expect(docs.map((d) => d.reference)).toEqual(["CM-1", "OR-1", "SI-1"]);
    expect(docs.map((d) => d.type)).toEqual(["Credit Memo", "Official Receipt", "Invoice"]);
    expect(docs[2]).toMatchObject({ charge: 300, settlement: 0, balance: 300, dueDate: "2026-07-05" });
    expect(docs[1]).toMatchObject({ charge: 0, settlement: 50, balance: 250 });
    const ap = W.statementDocuments({ rows: [{ transactionDate: "2026-06-01", sourceType: "APV", referenceNo: "APV-1", debit: 0, credit: 500, runningBalance: 500 }, { transactionDate: "2026-07-01", sourceType: "CV", referenceNo: "CV-1", debit: 200, credit: 0, runningBalance: 300 }] }, "AP");
    expect(ap[1]).toMatchObject({ type: "AP Voucher", charge: 500, settlement: 0 });
    expect(ap[0]).toMatchObject({ type: "Check Voucher", charge: 0, settlement: 200, balance: 300 });
    expect(W.statementDocuments(null, "AR")).toEqual([]);
    expect(W.documentTypeLabel("AR BEGINNING")).toBe("AR Beginning Balance");
    expect(W.documentTypeLabel("DEBIT MEMO REVERSAL")).toBe("Debit Memo Reversal");
  });
});

describe("GenLib.jsx - C2.4c wiring", () => {
  test("header label follows the record's type; the type itself is unchanged", () => {
    expect(gl).toMatch(/<dt>\{typeFieldLabel\(form\.type\)\}<\/dt>\s*<dd>\{typeLabel\(form\.type\) \|\| "-"\}<\/dd>/);
    expect(css).toMatch(/\.gl-page \.gl-identity-meta dt \{\s*white-space: nowrap;/);
  });

  test("balances and documents reuse the two existing report reads - no new endpoint, same permission gate", () => {
    expect(gl).toMatch(/fetch\(`\$\{API_BASE\}\/api\/reports\/\$\{kind === "AR" \? "ar" : "ap"\}-aging\?\$\{qs\}`/);
    expect(gl).toMatch(/fetch\(`\$\{API_BASE\}\/api\/reports\/\$\{kind === "AR" \? "ar" : "ap"\}-statement-of-accounts\?\$\{qs\}`/);
    expect(gl).toMatch(/const canSeeBalance = ledger === "AR" \? can\("REPORTS\.AR", "VIEW"\) : ledger === "AP" \? can\("REPORTS\.AP", "VIEW"\) : false;/);
    expect(gl).toMatch(/if \(selectedRecord && ledger && canSeeBalance && companyId\) \{/);
    expect((gl.match(/\/api\/reports\//g) || []).length).toBe(2);
  });

  test("a reply for a record the user already left is dropped", () => {
    expect(gl).toMatch(/selectedIdRef\.current = selectedId;/);
    expect((gl.match(/if \(selectedIdRef\.current !== record\.id\) return;/g) || []).length).toBe(4);
  });

  test("Credit Management: real outstanding / overdue / not yet due; nothing invented; honest states", () => {
    expect(gl).toMatch(/const aging = agingBreakdown\(data\);\s*setBalance\(out && aging \?/);
    expect(gl).toMatch(/data-testid="gl-credit-outstanding"><dt>Outstanding Balance<\/dt><dd>\{money\(balance\.aging\.total\)\}/);
    expect(gl).toMatch(/data-testid="gl-credit-overdue"><dt>Overdue Balance<\/dt>/);
    expect(gl).toMatch(/Credit limit, available credit and risk rating are not recorded for parties\./);
    expect(gl).toMatch(/Needs access to the \{recordLedger\} reports\./);
    expect(gl).toMatch(/balance\.status === "error" \? `Unavailable: \$\{balance\.message\}` : "Loading\.\.\."/);
    expect(gl).not.toMatch(/Credit Limit<\/dt>|Risk Rating<\/dt>|Available Credit<\/dt>|Credit Utilization/);
  });

  test("Documents tab: accounting documents (not files), read-only, gated, honest states", () => {
    expect(gl).toMatch(/\["documents", "Documents"\],/);
    expect(gl).toMatch(/title="Accounting Documents" sub=\{recordLedger \? `Posted \$\{recordLedger\} documents for this \$\{partyNoun\} - transactions, not uploaded files\.`/);
    const panel = gl.slice(gl.indexOf('id="gl-panel-documents"'), gl.indexOf("{/* ---- right column"));
    expect(panel).not.toMatch(/<input|<select|<textarea|onClick=/);
    expect(panel).toMatch(/!canSeeBalance \? \(\s*<p className="gl-unavailable" data-testid="gl-docs-denied">/);
    expect(panel).toMatch(/statement\.status === "error" \? `Unavailable: \$\{statement\.message\}`/);
  });

  test("trend: 6 / 12 / 24 months from the loaded statement; prior shown as n/a outside the window", () => {
    expect(gl).toMatch(/const \[trendSpan, setTrendSpan\] = useState\(12\);/);
    expect(gl).toMatch(/billingTrend\(statement\.body, \{ kind: statement\.kind, today, span: trendSpan \}\)/);
    expect(gl).toMatch(/\{TREND_RANGES\.map\(\(n\) => <option key=\{n\} value=\{n\}>Last \{n\} months<\/option>\)\}/);
    expect(gl).toMatch(/trend\.priorTotal === null \? "n\/a"/);
    expect(css).toMatch(/\.gl-page \.gl-trend-chart\[data-span="24"\] \.gl-trend-bars \{\s*grid-template-columns: repeat\(24, minmax\(0, 1fr\)\);/);
  });

  // Phase C2.4e (owner-authorised): the Statement pages now accept a validated
  // ?companyId=&partyId= deep link, so View Transactions opens THIS party's
  // statement (statementLinksC24e.test.js covers the validation).
  test("View Transactions opens this party's statement (C2.4e deep link)", () => {
    expect(gl).toMatch(/<p className="gl-quick-note">View Transactions opens this \{recordLedger === "AR" \? "customer" : "supplier"\}'s statement\.<\/p>/);
    expect(gl).toMatch(/a\.key === "transactions" \? statementLink\(\{ kind: recordLedger, companyId, partyId: selectedRecord\?\.id \}\)/);
  });
});
