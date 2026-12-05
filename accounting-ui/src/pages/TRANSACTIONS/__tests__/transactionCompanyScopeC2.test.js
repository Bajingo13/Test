// Phase C2.1 - multi-company transaction company context.
// Pure helpers (transactionCompany.mjs) + source guards: every company-scoped
// request on the transaction pages names the company the page works in, a
// reply for a previously selected company is dropped, the previous company's
// rows / branches are never shown, and page-loading failures are inline (no
// blocking alert). The behaviour is exercised end-to-end by the C2 browser
// probe (multi-company admin, single-company branch-limited accountant, Super
// Admin) against the real API; the server re-checks company access on every
// request - these guards only keep the frontend from silently dropping the company.
const fs = require("fs");
const path = require("path");

let C;
let W;
beforeAll(async () => {
  C = await import("../transactionCompany.mjs");
  W = await import("../jvWorkspace.mjs");
});

const dir = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const tfl = read("TransactionFormLayout.jsx");
const quotation = read("Quotation.jsx");
const recurring = read("RecurringTransactions.jsx");
const imports = read("TransactionImport.jsx");
const header = read("TransactionVoucherHeader.jsx");
const picker = read("TransactionCompanyPicker.jsx");
const scopeHook = read("useTransactionCompanyScope.js");
const components = path.join(dir, "..", "..", "components");
const recurringModal = fs.readFileSync(path.join(components, "RecurringTemplateModal.jsx"), "utf8");
const historyModal = fs.readFileSync(path.join(components, "RecurringHistoryModal.jsx"), "utf8");
const generateModal = fs.readFileSync(path.join(components, "RecurringGenerateNowModal.jsx"), "utf8");
const partyModal = fs.readFileSync(path.join(components, "PartyQuickAddModal.jsx"), "utf8");
const branchHook = fs.readFileSync(path.join(dir, "..", "..", "hooks", "useAuthorizedBranches.js"), "utf8");

// every fetch( call in a source file, with its first argument
const fetchCalls = (src) => [...src.matchAll(/fetch\(\s*([\s\S]{0,220}?)(?:,\s*\{|\)\s*;|\)\s*,)/g)].map((m) => m[1].replace(/\s+/g, " "));

describe("transactionCompany.mjs helpers", () => {
  test("chooseTransactionCompany: header company if allowed, then remembered, then first; none -> empty", () => {
    const companies = [{ id: 4 }, { id: 7 }];
    expect(C.chooseTransactionCompany({ companies, active: 7, remembered: 4 })).toBe("7");
    expect(C.chooseTransactionCompany({ companies, active: 99, remembered: 4 })).toBe("4");
    expect(C.chooseTransactionCompany({ companies, active: 99, remembered: 99 })).toBe("4");
    expect(C.chooseTransactionCompany({ companies, active: "", remembered: "" })).toBe("4");
    expect(C.chooseTransactionCompany({ companies: [] })).toBe("");
    expect(C.chooseTransactionCompany()).toBe("");
  });
  test("the JV keeps the same rule (chooseJvCompany delegates)", () => {
    const companies = [{ id: 1 }, { id: 2 }];
    for (const args of [{ companies, active: 2 }, { companies, remembered: 2 }, { companies }, { companies: [] }]) {
      expect(W.chooseJvCompany(args)).toBe(C.chooseTransactionCompany(args));
    }
  });
  test("withCompanyParam appends the company only when known", () => {
    expect(C.withCompanyParam("/api/apv", "5")).toBe("/api/apv?companyId=5");
    expect(C.withCompanyParam("/api/apv/unpaid?supplierId=3", 5)).toBe("/api/apv/unpaid?supplierId=3&companyId=5");
    expect(C.withCompanyParam("/api/apv", "")).toBe("/api/apv");
    expect(C.withCompanyParam("/api/apv", null)).toBe("/api/apv");
    expect(C.withCompanyParam("/api/apv", undefined)).toBe("/api/apv");
  });
  test("companyLabel only for users with several companies; isStaleForCompany", () => {
    expect(C.companyLabel([{ id: 1, name: "Solo" }], 1)).toBe("");
    expect(C.companyLabel([{ id: 1, name: "A" }, { id: 2, name: "B" }], "2")).toBe("B");
    expect(C.companyLabel(null, 1)).toBe("");
    expect(C.isStaleForCompany("5", 5)).toBe(false);
    expect(C.isStaleForCompany("5", "6")).toBe(true);
    expect(C.isStaleForCompany(null, null)).toBe(false);
    expect(C.isStaleForCompany(null, "6")).toBe(true);
  });
});

describe("shared transaction form (TransactionFormLayout) - every module", () => {
  const scopedEndpoints = [
    /\/api\/\$\{endpoint\}`/, // list
    /\/api\/\$\{endpoint\}\/\$\{transaction\.id\}`/, // detail
    /\/api\/\$\{endpoint\}\/\$\{selectedTransaction\.id\}`/, // delete
    /\/api\/genlib`/,
    /\/api\/currencies`/,
    /\/api\/apv\/unpaid\?/,
    /\/api\/invoices\/unpaid\?/,
    /\/api\/purchase-orders\/open`/,
    /\/api\/purchase-orders\/\$\{po\.id\}`/,
    /\/api\/purchase-orders\/\$\{data\.sourcePoId\}`/,
  ];
  test("every company-scoped GET / DELETE goes through withCompany()", () => {
    // the save (POST / PUT) names its company in currency.companyId instead - asserted below
    const calls = fetchCalls(tfl).filter((c) => !c.startsWith("isExisting ?"));
    for (const re of scopedEndpoints) {
      const hits = calls.filter((c) => re.test(c));
      expect({ re: String(re), hits: hits.length }).toEqual({ re: String(re), hits: expect.any(Number) });
      expect(hits.length).toBeGreaterThan(0);
      for (const h of hits) expect(h.startsWith("withCompany(")).toBe(true);
    }
  });
  test("save names the company in currency.companyId; cancel / void / reverse send it in the body", () => {
    expect(tfl).toMatch(/if \(companyScope\) payload\.currency = \{ \.\.\.\(payload\.currency \|\| \{\}\), companyId: Number\(companyScope\) \};/);
    expect(tfl).toMatch(/body: JSON\.stringify\(\{ reason, companyId: selectedTransaction\.companyId \?\? form\.companyId \?\? companyScope \?\? undefined \}\)/);
  });
  test("modals opened from the form receive the company (print, OR email, Make Recurring, party quick-add)", () => {
    expect(tfl).toMatch(/<TransactionPrintOptionsModal[\s\S]{0,300}companyId=\{companyScope \|\| undefined\}/);
    expect(tfl).toMatch(/<OrEmailModal[\s\S]{0,500}companyId=\{selectedTransaction\.companyId \?\? form\.companyId \?\? companyScope \?\? undefined\}/);
    expect(tfl).toMatch(/<RecurringTemplateModal[\s\S]{0,300}companyId=\{companyScope \|\| undefined\}/);
    expect((tfl.match(/<TransactionVoucherHeader\n\s+viewOnly=\{formMode === "view"\}\n\s+companyId=\{companyScope \|\| undefined\}/g) || []).length).toBe(2);
    expect(header).toMatch(/<PartyQuickAddModal[\s\S]{0,200}companyId=\{companyId\}/);
  });
  test("the page loads per company, a switch resets selection / branch / parties, and stale replies are dropped", () => {
    expect(tfl).toMatch(/useEffect\(\(\) => \{\n\s+if \(!companyScope\) return;\n\s+const switched = /);
    expect(tfl).toMatch(/if \(switched\) \{[\s\S]{0,200}setSelectedTransaction\(null\);[\s\S]{0,40}setBranchId\(""\);[\s\S]{0,40}setPartyOptions\(\[\]\);[\s\S]{0,40}setMode\("list"\);/);
    for (const fn of ["loadCurrencies", "loadParties", "loadTransactions"]) {
      const body = tfl.slice(tfl.indexOf(`async function ${fn}()`), tfl.indexOf(`async function ${fn}()`) + 900);
      expect(body).toMatch(/const forCompany = companyScope;/);
      expect(body).toMatch(/if \(!isCurrentCompany\(forCompany\)\) return/);
    }
  });
  test("rows and branches of a previously selected company are never shown", () => {
    expect(tfl).toMatch(/const rowsStale = isStaleForCompany\(rowsCompany, companyScope\);/);
    expect(tfl).toMatch(/const shownRows = rowsStale \? \[\] : transactions;/);
    expect(tfl).toMatch(/shownSortedRows\.map\(\(transaction\) =>/);
    expect(tfl).not.toMatch(/\n\s+sortedTransactions\.map\(\(transaction\) =>/);
    expect(tfl).toMatch(/isStaleForCompany\(branchState\.forCompanyId, companyScope\) \? \[\] : branchState\.branches/);
  });
  test("page-loading failures are inline with retry - no blocking alert in loadAccounts / loadParties", () => {
    for (const fn of ["loadAccounts", "loadParties"]) {
      const start = tfl.indexOf(`async function ${fn}()`);
      const end = tfl.indexOf("\n  }\n", start);
      const body = tfl.slice(start, end);
      expect(body).not.toMatch(/alert\(/);
      expect(body).toMatch(/setLoadError\(/);
    }
    expect(tfl).toMatch(/data-testid="tx-load-error"/);
    // consequential actions keep their confirmations / messages
    expect(tfl).toMatch(/alert\(data\.message \|\| "Failed to save transaction\."\)/);
  });
  test("the company selector is only rendered for users with several companies (single-company markup unchanged)", () => {
    expect(picker).toMatch(/scope\.companies\.length < 2\) return null;/);
    expect(tfl).toMatch(/\{txScope\.companies\.length > 1 \? \(/);
  });
  test("the JV audit trail is only requested once permissions are known", () => {
    expect(tfl).toMatch(/const jvCanAudit = !permissionsLoading && can\("ADMIN\.AUDIT_LOGS", "VIEW"\);/);
  });
});

describe("company scope hook", () => {
  test("reads GET /api/companies, picks with the shared rule, pushes the company to the header context", () => {
    expect(scopeHook).toMatch(/\/api\/companies/);
    expect(scopeHook).toMatch(/chooseTransactionCompany\(\{ companies, active: activeBranch\.companyId, remembered: readRemembered\(storageKey\) \}\)/);
    expect(scopeHook).toMatch(/setActiveCompany\(state\.companyId\)/);
    expect(scopeHook).toMatch(/s\.companies\.some\(\(c\) => String\(c\.id\) === String\(id\)\)/); // only a listed company can be chosen
  });
  test("useAuthorizedBranches reports which company its branches belong to (additive)", () => {
    expect(branchHook).toMatch(/export default function useAuthorizedBranches\(companyId, \{ skip = false \} = \{\}\)/);
    expect(branchHook).toMatch(/forCompanyId: companyId \?\? null/);
    expect(branchHook).toMatch(/\}, \[companyId, skip\]\);/);
  });
});

describe("standalone transaction pages", () => {
  test("Quotation: every request names the company; API failure is an error, not 'No quotations yet'", () => {
    expect(quotation).toMatch(/useTransactionCompanyScope\(true\)/);
    const calls = fetchCalls(quotation).filter((c) => /\/api\/(quotations|genlib)/.test(c));
    expect(calls.length).toBeGreaterThan(3);
    for (const c of calls) {
      const isSave = /isExisting \?/.test(c);
      const isConvert = /convert-to-invoice/.test(c);
      if (!isSave && !isConvert) expect(c.startsWith("withCompany(")).toBe(true);
    }
    expect(quotation).toMatch(/body: JSON\.stringify\(companyId \? \{ \.\.\.payload, companyId \} : payload\)/);
    expect(quotation).toMatch(/body: JSON\.stringify\(companyId \? \{ companyId \} : \{\}\)/);
    expect(quotation).toMatch(/shownListState\.status === "error" \?/);
    expect(quotation).toMatch(/if \(!isCurrentCompany\(forCompany\)\) return;/);
  });
  test("Recurring Transactions: list (query), actions and edit (body), modals receive the company", () => {
    expect(recurring).toMatch(/useTransactionCompanyScope\(true\)/);
    expect(recurring).toMatch(/withCompanyParam\(`\$\{API_URL\}\/api\/recurring-transactions`, forCompany\)/);
    expect(recurring).toMatch(/body: JSON\.stringify\(\{ \.\.\.\(options\.body \|\| \{\}\), \.\.\.\(companyId \? \{ companyId \} : \{\}\) \}\)/);
    expect(recurring).toMatch(/descriptionTemplate: editTarget\.descriptionTemplate, \.\.\.\(companyId \? \{ companyId \} : \{\}\)/);
    expect(recurring).toMatch(/<RecurringGenerateNowModal[\s\S]{0,80}companyId=\{companyId\}/);
    expect(recurring).toMatch(/<RecurringHistoryModal template=\{historyTarget\} companyId=\{companyId\}/);
    expect(historyModal).toMatch(/\/history\$\{companyQuery\}/);
    expect(historyModal).toMatch(/JSON\.stringify\(withCompanyBody\(body\)\)/);
    expect(generateModal).toMatch(/preview\?count=1\$\{companyId \?/);
    expect(generateModal).toMatch(/JSON\.stringify\(withCompanyBody\(body\)\)/);
  });
  test("Make Recurring: bootstrap + currencies (query) and the new template (body) name the company", () => {
    expect(recurringModal).toMatch(/from-transaction\/\$\{transactionType\}\/\$\{transactionId\}\$\{companyQuery\}/);
    expect(recurringModal).toMatch(/\/api\/currencies\$\{companyQuery\}/);
    expect(recurringModal).toMatch(/\.\.\.\(companyId \? \{ companyId \} : \{\}\),\n\s+moduleType: transactionType,/);
  });
  test("Party quick-add: the code lookup (query) and the new party (body) name the company", () => {
    expect(partyModal).toMatch(/\/api\/genlib\$\{companyQuery\}/);
    expect(partyModal).toMatch(/JSON\.stringify\(companyId \? \{ \.\.\.form, companyId \} : form\)/);
  });
  test("Imports: batches / error report (query), preview (form field), commit (body) name the company; a switch clears the preview", () => {
    expect(imports).toMatch(/useTransactionCompanyScope\(true\)/);
    expect(imports).toMatch(/withCompanyParam\(`\$\{API\}\/batches`, forCompany\)/);
    expect(imports).toMatch(/withCompanyParam\(`\$\{API\}\/batches\/\$\{batchId\}\/errors\.csv`, companyId\)/);
    expect(imports).toMatch(/if \(companyId\) form\.append\("companyId", companyId\);/);
    expect(imports).toMatch(/batchId: preview\.batchId, \.\.\.\(companyId \? \{ companyId \} : \{\}\)/);
    expect(imports).toMatch(/setPreview\(null\);\n\s+setResult\(null\);/);
  });
});
