// Phase C2.4e - General Libraries "View Transactions" deep link, record links of
// statement rows, the Statement of Accounts company context and company-currency
// display. Helpers (utils/statementLinks.mjs) + source guards. The behaviour is
// exercised by the C2.4e browser checks (disposable clone, real restricted
// account) and backend/__tests__/statementRecordLinks.http.test.js.
const fs = require("fs");
const path = require("path");

let L;
beforeAll(async () => {
  L = await import("../statementLinks.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const gl = src("pages", "FILESETUP", "GenLib.jsx");
const ar = src("pages", "REPORTS", "ArStatementOfAccounts.jsx");
const ap = src("pages", "REPORTS", "ApStatementOfAccounts.jsx");
const hook = src("pages", "REPORTS", "useStatementCompanyParty.js");
const sp = (k) => new URLSearchParams(k);

describe("documentLink - genuine record ids, module VIEW only", () => {
  const all = () => true;
  test("each record type opens its own transaction page by id", () => {
    expect(L.documentLink({ documentModule: "INV", transactionId: 7 }, all)).toBe("/transactions/invoice?id=7");
    expect(L.documentLink({ documentModule: "OR", transactionId: 8 }, all)).toBe("/transactions/or?id=8");
    expect(L.documentLink({ documentModule: "APV", transactionId: 9 }, all)).toBe("/transactions/apv?id=9");
    expect(L.documentLink({ documentModule: "CV", transactionId: 10 }, all)).toBe("/transactions/cv?id=10");
    expect(L.documentLink({ documentModule: "DM", transactionId: 11 }, all)).toBe("/transactions/debit-memo?id=11");
    expect(L.documentLink({ documentModule: "CM", transactionId: 12 }, all)).toBe("/transactions/credit-memo?id=12");
    expect(L.documentLink({ documentModule: "JV", transactionId: 13 }, all)).toBe("/transactions/jv?id=13");
  });
  test("no link without a record, with a bad id, or without that module's VIEW", () => {
    expect(L.documentLink({ documentModule: null, transactionId: null }, all)).toBeNull(); // beginning balances
    for (const id of [0, -1, "7a", "1.5", "", null, undefined]) expect(L.documentLink({ documentModule: "INV", transactionId: id }, all)).toBeNull();
    expect(L.documentLink({ documentModule: "XYZ", transactionId: 3 }, all)).toBeNull();
    const onlyInvoice = (m, a) => m === "TRANSACTIONS.INVOICE" && a === "VIEW";
    expect(L.documentLink({ documentModule: "INV", transactionId: 3 }, onlyInvoice)).toBe("/transactions/invoice?id=3");
    expect(L.documentLink({ documentModule: "OR", transactionId: 3 }, onlyInvoice)).toBeNull();
    expect(L.documentLink({ documentModule: "INV", transactionId: 3 }, null)).toBeNull();
    // memo reversal / APV / CV reversal rows open the JV (needs JV VIEW, not memo VIEW)
    expect(L.DOCUMENT_PAGES.JV.perm).toEqual(["TRANSACTIONS.JV", "VIEW"]);
    expect(L.DOCUMENT_PAGES.DM.perm).toEqual(["TRANSACTIONS.DEBIT_CREDIT_MEMO", "VIEW"]);
  });
});

describe("statement deep link", () => {
  test("statementLink carries only the company and party ids", () => {
    expect(L.statementLink({ kind: "AR", companyId: 1, partyId: 12 })).toBe("/reports/ar-statement-of-accounts?companyId=1&partyId=12");
    expect(L.statementLink({ kind: "AP", companyId: "2", partyId: "15" })).toBe("/reports/ap-statement-of-accounts?companyId=2&partyId=15");
    expect(L.statementLink({ kind: "XX", companyId: 1, partyId: 1 })).toBeNull();
    expect(L.statementLink({ kind: "AR", companyId: "", partyId: 1 })).toBeNull();
  });
  test("parse: strict positive integers; any present parameter marks a request (malformed = rejected, never ignored)", () => {
    expect(L.parseStatementDeepLink(sp(""))).toEqual({ requested: false, companyId: "", partyId: "", valid: false });
    expect(L.parseStatementDeepLink(sp("companyId=1&partyId=12"))).toEqual({ requested: true, companyId: "1", partyId: "12", valid: true });
    for (const q of ["companyId=1&partyId=12abc", "companyId=0&partyId=1", "partyId=5", "companyId=1", "companyId=-1&partyId=2", "companyId=1&partyId= "]) {
      const d = L.parseStatementDeepLink(sp(q));
      expect(d.requested).toBe(true);
      expect(d.valid).toBe(false);
    }
  });
  test("validate: party must be in the server's list, of the statement's type, ACTIVE - one generic null otherwise", () => {
    const parties = [
      { id: 12, type: "CUSTOMER", status: "ACTIVE" },
      { id: 15, type: "SUPPLIER", status: "ACTIVE" },
      { id: 16, type: "CUSTOMER", status: "INACTIVE" },
    ];
    expect(L.validateStatementParty({ parties, partyId: "12", kind: "AR" })).toEqual(parties[0]);
    expect(L.validateStatementParty({ parties, partyId: "15", kind: "AP" })).toEqual(parties[1]);
    expect(L.validateStatementParty({ parties, partyId: "15", kind: "AR" })).toBeNull(); // wrong type
    expect(L.validateStatementParty({ parties, partyId: "16", kind: "AR" })).toBeNull(); // inactive
    expect(L.validateStatementParty({ parties, partyId: "99", kind: "AR" })).toBeNull(); // not visible / unknown
    expect(L.validateStatementParty({ parties: null, partyId: "12", kind: "AR" })).toBeNull();
  });
});

describe("baseCurrencyConfig - the company's base currency, never guessed", () => {
  test("configured currency -> the shared formatter's config", () => {
    const c = L.baseCurrencyConfig({ code: "PHP", symbol: "₱", symbolPosition: "BEFORE", spaceAfterSymbol: false, decimalPlaces: 2, decimalSeparator: ".", thousandSeparator: "," });
    expect(c).toMatchObject({ known: true, code: "PHP", symbol: "₱" });
    expect(c.config).toEqual({ currencySymbol: "₱", symbolPosition: "BEFORE", spaceAfterSymbol: false, decimalPlaces: 2, decimalSeparator: ".", thousandSeparator: "," });
    expect(L.baseCurrencyConfig({ code: "PHP", symbol: "P", spaceAfterSymbol: true }).config).toMatchObject({ currencySymbol: "P", spaceAfterSymbol: true });
    expect(L.baseCurrencyConfig({ code: "EUR", symbol: "€", symbolPosition: "AFTER", decimalSeparator: ",", thousandSeparator: "." }).config).toMatchObject({ symbolPosition: "AFTER", decimalSeparator: ",", thousandSeparator: "." });
    // a currency without a symbol shows its code
    expect(L.baseCurrencyConfig({ code: "SGD", symbol: "" }).config).toMatchObject({ currencySymbol: "SGD", spaceAfterSymbol: true });
    // table cells: separators only, no symbol
    expect(L.baseCurrencyConfig({ code: "PHP", symbol: "₱" }, { symbol: false }).config.currencySymbol).toBe("");
  });
  test("unknown / missing currency -> no symbol at all (never PHP by default)", () => {
    for (const v of [null, undefined, {}, { symbol: "₱" }]) expect(L.baseCurrencyConfig(v)).toEqual({ known: false, code: "", symbol: "", config: { currencySymbol: "" } });
  });
});

describe("Statement of Accounts pages - company context, deep link, permission gate", () => {
  for (const [name, page, kind, noun] of [["AR", ar, "AR", "customer"], ["AP", ap, "AP", "supplier"]]) {
    test(`${name}: nothing is requested until REPORTS.${kind} VIEW is confirmed; the hook gets the gate`, () => {
      expect(page).toMatch(new RegExp(`const canReport = can\\("REPORTS\\.${kind}", "VIEW"\\);`));
      expect(page).toMatch(new RegExp(`useStatementCompanyParty\\("${kind}", \\{ enabled: canReport \\}\\)`));
      expect(page).toMatch(/async function generateReport\(forPartyId = partyId, forCompanyId = scope\.companyId\) \{\s*if \(!canReport\) return;/);
      expect(page).toMatch(/data-testid="statement-no-permission"/);
    });
    test(`${name}: every request names the selected company; a reply for a previous company / request is dropped`, () => {
      expect(page).toMatch(/new URLSearchParams\(\{ partyId: String\(forPartyId\), companyId: String\(forCompanyId\), \.\.\.applied\.params \}\)/);
      expect(page).toMatch(/if \(!reportGuard\.current\.isCurrent\(ticket\)\) return;/);
      expect(page).toMatch(/function changeCompany\(value\) \{\s*reportGuard\.current\.invalidate\(\);\s*scope\.changeCompany\(value\);\s*setPartyId\(""\);\s*setStatement\(null\);/);
      expect(page).not.toMatch(/fetch\(`\$\{API_URL\}\/api\/genlib`/); // the company-less party request is gone
    });
    test(`${name}: the deep link generates only after validation; invalid -> generic message, no request`, () => {
      expect(page).toMatch(/if \(!canReport \|\| scope\.deepLink\.status !== "valid" \|\| autoRanRef\.current\) return;/);
      expect(page).toMatch(new RegExp(`that ${noun} is not available to your account in the selected company`));
    });
    test(`${name}: amounts in the company base currency (statement's baseCurrency), record links only with module VIEW`, () => {
      expect(page).toMatch(/const currency = baseCurrencyConfig\(statement\?\.baseCurrency, \{ symbol: false \}\);/);
      expect(page).not.toMatch(/toLocaleString\("en-PH"/);
      expect(page).toMatch(/documentLink\(r, can\) \? \(\s*<Link to=\{documentLink\(r, can\)\}/);
    });
  }
  test("hook: authorized companies only; multi-company users (Super Admin included) must choose; deep link validated against the server's party list", () => {
    expect(hook).toMatch(/fetch\(`\$\{API_URL\}\/api\/companies`/);
    expect(hook).toMatch(/pickInitialCompany\(\{ companies, isSuperAdmin, current: "" \}\)/);
    expect(hook).toMatch(/fetch\(`\$\{API_URL\}\/api\/genlib\?companyId=\$\{encodeURIComponent\(companyId\)\}`/);
    expect(hook).toMatch(/if \(!partyGuard\.current\.isCurrent\(ticket\)\) return;/);
    expect(hook).toMatch(/validateStatementParty\(\{ parties: partyState\.list, partyId: deepLink\.partyId, kind \}\)/);
    expect(hook).toMatch(/if \(deepLink\.requested && !linkCompanyOk\) setLink\(\{ status: "invalid", party: null \}\);/);
  });
});

describe("General Libraries - View Transactions, record links, company currency", () => {
  test("View Transactions opens THIS party's statement (deep link), REPORTS.AR / AP gated like the other report tiles", () => {
    expect(gl).toMatch(/a\.key === "transactions" \? statementLink\(\{ kind: recordLedger, companyId, partyId: selectedRecord\?\.id \}\)/);
  });
  test("Documents references link to the genuine record only with that module's VIEW", () => {
    expect(gl).toMatch(/\{documentLink\(d, can\) \? <Link to=\{documentLink\(d, can\)\} className="gl-docs-link" data-testid="gl-doc-link">\{d\.reference\}<\/Link> : d\.reference\}/);
  });
  test("no hard-coded peso: amounts use the company base currency from the statement reply; unknown -> no symbol", () => {
    expect(gl).not.toMatch(/₱/);
    expect(gl).not.toMatch(/toLocaleString\("en-PH"/);
    expect(gl).toMatch(/const currency = baseCurrencyConfig\(stmtReady \? statement\.baseCurrency : null\);/);
    expect(gl).toMatch(/baseCurrency: data\.baseCurrency \|\| null/);
    expect(gl).toMatch(/const currencyText = currency\.known \? `\$\{currency\.code\} \(base currency\)` : "currency not identified";/);
  });
});
