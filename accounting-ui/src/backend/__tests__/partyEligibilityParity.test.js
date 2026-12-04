// ALAS hotfix: the AR / AP party-type rule exists twice - the server
// (services/partyEligibility.js, enforced on save) and the browser
// (utils/partyFilter.mjs, what the pickers list). They must never drift.
const Server = require("../services/partyEligibility");

let Browser;
beforeAll(async () => {
  Browser = await import("../../utils/partyFilter.mjs");
});

const TYPES = ["CUSTOMER", "SUPPLIER", "BRANCH", "OTHER", "EMPLOYEE", "AFFILIATE", "customer", " Branch ", "", null, undefined, "SOMETHING_NEW"];

test.each(["AR", "AP"])("%s: server and browser agree for every type", (ledger) => {
  for (const t of TYPES) {
    expect([t, Browser.partyAllowedForLedger(t, ledger)]).toEqual([t, Server.isPartyTypeAllowed(ledger, t)]);
  }
});

test("customers are AR only, suppliers AP only, every other type both", () => {
  expect(["AR", "AP"].map((l) => Server.isPartyTypeAllowed(l, "CUSTOMER"))).toEqual([true, false]);
  expect(["AR", "AP"].map((l) => Server.isPartyTypeAllowed(l, "SUPPLIER"))).toEqual([false, true]);
  for (const t of ["BRANCH", "OTHER", "EMPLOYEE", "AFFILIATE"]) expect(["AR", "AP"].map((l) => Server.isPartyTypeAllowed(l, t))).toEqual([true, true]);
});

test("the SQL form excludes exactly the other side's type", () => {
  expect(Server.partyTypeSql("AR")).toBe("(party_type IS NOT NULL AND TRIM(party_type) <> '' AND UPPER(party_type) <> 'SUPPLIER')");
  expect(Server.partyTypeSql("AP", "g.party_type")).toBe("(g.party_type IS NOT NULL AND TRIM(g.party_type) <> '' AND UPPER(g.party_type) <> 'CUSTOMER')");
});

test("no picker or service still hard-codes CUSTOMER-only / SUPPLIER-only party lists for AR / AP", () => {
  const fs = require("fs");
  const path = require("path");
  const src = (p) => fs.readFileSync(path.join(__dirname, "..", "..", p), "utf8");
  for (const f of ["pages/REPORTS/ARAging.jsx", "pages/REPORTS/APAging.jsx", "pages/REPORTS/ArStatementOfAccounts.jsx", "pages/REPORTS/ApStatementOfAccounts.jsx", "pages/REPORTS/ArBillingsAndCollections.jsx", "pages/REPORTS/ApListOfPayablesAndPayments.jsx", "pages/REPORTS/ArOverdueAccounts.jsx", "pages/REPORTS/ApOverdueAccounts.jsx", "pages/REPORTS/SubsidiaryLedger.jsx", "pages/TRANSACTIONS/Quotation.jsx", "pages/FILESETUP/ARAPBeginningBalance.jsx"]) {
    const s = src(f);
    expect([f, /type === "(CUSTOMER|SUPPLIER)"/.test(s)]).toEqual([f, false]);
    expect([f, /activePartiesForLedger\(/.test(s)]).toEqual([f, true]);
  }
  for (const f of ["backend/services/ArBillingsCollectionsService.js", "backend/services/ApListOfPayablesPaymentsService.js", "backend/services/rfpService.js", "backend/services/beginningBalanceImportService.js", "backend/services/beginningBalanceTemplateService.js"]) {
    const s = src(f);
    expect([f, /FROM general_libraries[^`"]*party_type\)? = '(CUSTOMER|SUPPLIER)'/.test(s)]).toEqual([f, false]);
    expect([f, /PartyEligibility\./.test(s)]).toEqual([f, true]);
  }
});
