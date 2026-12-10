// Phase C2.5-2E (FS-10) - C. banking readiness gate (fail closed).
//   company A: a legacy OR references an UNASSIGNED bank      -> not ready
//   company B: a legacy CV references company A's bank         -> not ready
//   company C: clean                                           -> ready
// Banking writes of A / B are refused (409 BANKING_NOT_READY) on every path;
// unrelated accounting and company C keep working; diagnostics are masked;
// the gate never assigns anything; fixing ownership restores banking.
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const { withFixtureParty, cleanupFixtureParties } = require("../lib/testFixtureParty");
const BankingReadiness = require("../services/bankingReadinessService");
const AgentActions = require("../services/BankReconAgentActions");

jest.setTimeout(300000);

const P = "C252R";
const PW = "C252rPass!1";
const DAY = "2097-08-06";
const RAW = { A: "6111222233334444", U: "7111222233334444", B: "8111222233334444", C: "9111222233334444" };
const co = {};
const cur = {};
const acct = {};
const bank = {};
const tok = {};
const users = [];
const ids = {};
const sessions = [];
let seq = 0;

const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
async function makeUser(tag, roleCode, companies = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const id = (await q("INSERT INTO users (username, password, role_id, status, email) VALUES (?, ?, ?, 'ACTIVE', ?)",
    [`${P.toLowerCase()}_${tag}`, await bcrypt.hash(PW, 10), role.id, `${P.toLowerCase()}_${tag}@example.test`])).insertId;
  users.push(id);
  ids[`user_${tag}`] = id;
  for (const c of companies) await q("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [id, c]);
  const res = await request(app).post("/api/login").send({ username: `${P.toLowerCase()}_${tag}`, password: PW });
  if (res.status !== 200) throw new Error(`login ${tag}: ${res.status}`);
  tok[tag] = res.body.token;
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const api = async (who, method, url, body) => {
  const r = request(app)[method](url).set(as(who));
  return body === undefined ? r : r.send(await withFixtureParty(pool, method, url, body));
};
const ln = (a, debit, credit) => ({ accountId: a.id, accountCode: a.code, accountTitle: a.title, particulars: "", debit, credit });
function docBody(kind, company, { bankId = null, method = "Cash", status = "Draft", amount = 100, gl = acct.BANK } = {}) {
  const isCv = kind === "cv";
  const no = `${P}-${kind.toUpperCase()}-${++seq}`;
  const b = {
    voucherNo: no, referenceNo: no, receiptNo: "", [isCv ? "payeeName" : "customerName"]: `${P} Party`,
    transactionDate: DAY, description: P, status, paymentMethod: method, bankAccountId: bankId,
    totalDebit: amount, totalCredit: amount,
    lines: isCv ? [ln(acct.EXP, amount, 0), ln(gl, 0, amount)] : [ln(gl, amount, 0), ln(acct.REV, 0, amount)],
    currency: { companyId: co[company], currencyId: cur[company], exchangeRate: 1, rateDate: DAY },
  };
  if (method === "Check") Object.assign(b, { checkNo: `CHK-${seq}`, checkDate: DAY });
  return b;
}
const leaks = (x) => Object.values(RAW).some((r) => JSON.stringify(x).includes(r));
const NOT_READY = (r) => r.status === 409 && r.body?.code === "BANKING_NOT_READY";
const fixtureBanks = async () => q("SELECT * FROM bank_codes WHERE bank_code LIKE ? ORDER BY id", [`${P}-%`]);

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const t of ["A", "B", "C"]) {
    co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P} Co ${t}`])).insertId;
    cur[t] = (await q("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [co[t]])).insertId;
  }
  for (const [k, title, cls] of [["BANK", "Cash in Bank", "ASSET"], ["BANK2", "Legacy Bank GL", "ASSET"], ["REV", "Revenue", "INCOME"], ["EXP", "Expense", "EXPENSE"]]) {
    acct[k] = { id: (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, ?)", [`${P}-${k}`, `${P} ${title}`, cls])).insertId, code: `${P}-${k}`, title: `${P} ${title}` };
  }
  await q("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'BANK / CASH')", [acct.BANK.id]);
  const mk = async (key, companyId, gl = acct.BANK) => {
    bank[key] = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, 'x', ?, ?, 'ACTIVE')",
      [companyId, `${P}-${key}`, `${P} ${key}`, RAW[key], gl.id, gl.code])).insertId;
  };
  await mk("A", co.A);
  await mk("U", null, acct.BANK2); // legacy, unassigned (its own GL account)
  await mk("B", co.B);
  await mk("C", co.C);
  await makeUser("adminA", "ADMIN", [co.A]);
  await makeUser("adminB", "ADMIN", [co.B]);
  await makeUser("adminC", "ADMIN", [co.C]);
  await makeUser("acctA", "ACCOUNTANT", [co.A]);
  await makeUser("sa", "SUPER_ADMIN", []);

  // while everything is still READY: a Draft CV of A on its own bank, and a reconciliation session of A
  ids.draftA = (await api("adminA", "post", "/api/cv", docBody("cv", "A", { bankId: bank.A, method: "Check" }))).body.id;
  ids.draftC = (await api("adminC", "post", "/api/cv", docBody("cv", "C", { bankId: bank.C, method: "Check" }))).body.id;
  const s = await api("adminA", "post", "/api/bank-recon/sessions", { companyId: co.A, bankAccountId: bank.A, periodStart: "2097-08-01", periodEnd: "2097-08-31", statementBeginningBalance: 0, statementEndingBalance: 0 });
  if (s.status !== 200) throw new Error(`session ${s.status} ${s.body.message}`);
  ids.sessionA = s.body.id;
  sessions.push(s.body.id);

  // legacy references (as pre-FS-10 data would have them)
  ids.legacyOrA = (await q(
    "INSERT INTO or_headers (company_id, voucher_no, customer_name, transaction_date, total_debit, total_credit, status, bank_account_id) VALUES (?, ?, 'legacy', ?, 10, 10, 'Posted', ?)",
    [co.A, `${P}-LEGACY-OR-A`, DAY, bank.U])).insertId;
  ids.legacyCvB = (await q(
    "INSERT INTO cv_headers (company_id, voucher_no, payee_name, transaction_date, total_debit, total_credit, status, bank_account_id) VALUES (?, ?, 'legacy', ?, 20, 20, 'Posted', ?)",
    [co.B, `${P}-LEGACY-CV-B`, DAY, bank.A])).insertId;
  ids.banksBefore = await fixtureBanks();
});

afterAll(async () => {
  try {
    const cos = Object.values(co);
    if (sessions.length) {
      for (const t of ["bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [sessions]);
      await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    }
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM deposit_slips WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM or_lines l JOIN or_headers h ON h.id = l.or_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM cv_lines l JOIN cv_headers h ON h.id = l.cv_id WHERE h.company_id IN (?)", [cos]);
    for (const t of ["or_headers", "cv_headers", "transaction_currency_snapshots", "audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]);
    await pool.query("DELETE FROM bank_codes WHERE bank_code LIKE ? OR company_id IN (?)", [`${P}-%`, cos]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [users]);
    await cleanupFixtureParties(pool, cos);
    await pool.query("DELETE v FROM coa_validations v JOIN chart_of_accounts c ON c.id = v.coa_id WHERE c.code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("C. readiness is computed per company", () => {
  test("A: unassigned bank referenced; B: another company's bank referenced; C: ready", async () => {
    const a = await BankingReadiness.companyReadiness(pool, co.A);
    const b = await BankingReadiness.companyReadiness(pool, co.B);
    const c = await BankingReadiness.companyReadiness(pool, co.C);
    expect([a.ready, a.reason, a.blockers.map((x) => x.type)]).toEqual([false, "OWNERSHIP_INCOMPLETE", ["UNASSIGNED_BANK_REFERENCED"]]);
    expect([b.ready, b.blockers.map((x) => x.type)]).toEqual([false, ["FOREIGN_BANK_REFERENCED"]]);
    expect(c).toEqual({ ready: true, reason: null, blockers: [] });
  });
});

describe("C. banking writes are refused for a not-ready company, on every path", () => {
  test("OR / CV that use a bank -> 409 BANKING_NOT_READY (even the company's own bank)", async () => {
    expect(NOT_READY(await api("adminA", "post", "/api/or", docBody("or", "A", { bankId: bank.A, method: "Check" })))).toBe(true);
    expect(NOT_READY(await api("adminA", "post", "/api/cv", docBody("cv", "A", { bankId: bank.A, method: "Check" })))).toBe(true);
    expect(NOT_READY(await api("adminB", "post", "/api/cv", docBody("cv", "B", { bankId: bank.B, method: "Check" })))).toBe(true);
  });

  test("unrelated accounting keeps working: a cash OR with no bank, and a JV", async () => {
    expect((await api("adminA", "post", "/api/or", docBody("or", "A"))).status).toBe(200);
    const jv = await api("adminA", "post", "/api/jv", {
      voucherNo: `${P}-JV-1`, referenceNo: "x", transactionDate: DAY, description: P, status: "Draft", totalDebit: 5, totalCredit: 5,
      lines: [ln(acct.EXP, 5, 0), ln(acct.REV, 0, 5)], currency: { companyId: co.A, currencyId: cur.A, exchangeRate: 1, rateDate: DAY },
    });
    expect(jv.status).toBe(200);
  });

  test("bulk posting skips the not-ready company's bank-linked drafts; another company's post normally", async () => {
    const a = await api("sa", "post", "/api/posting/post", { scope: "ap", companyId: co.A });
    expect(a.status).toBe(200);
    expect(a.body.paymentBlockedCount).toBeGreaterThanOrEqual(1);
    expect((await one("SELECT status FROM cv_headers WHERE id = ?", [ids.draftA])).status).toBe("Draft");
    const c = await api("sa", "post", "/api/posting/post", { scope: "ap", companyId: co.C });
    expect(c.status).toBe(200);
    expect((await one("SELECT status FROM cv_headers WHERE id = ?", [ids.draftC])).status).toBe("Posted");
  });

  test("deposit slips, new reconciliation sessions and reconciliation writes -> 409; reads still answer", async () => {
    expect(NOT_READY(await api("adminA", "post", "/api/bank-recon/deposit-slips", { companyId: co.A, bankAccountId: bank.A, depositDate: DAY, items: [] }))).toBe(true);
    expect(NOT_READY(await api("adminA", "post", "/api/bank-recon/sessions", { companyId: co.A, bankAccountId: bank.A, periodStart: "2097-09-01", periodEnd: "2097-09-30", statementBeginningBalance: 0 }))).toBe(true);
    expect(NOT_READY(await api("adminA", "post", `/api/bank-recon/sessions/${ids.sessionA}/run-matching`))).toBe(true);
    const imp = await request(app).post(`/api/bank-recon/sessions/${ids.sessionA}/import`).set(as("adminA")).attach("file", Buffer.from("Date,Description,Debit,Credit\n2097-08-02,x,1,0"), "s.csv");
    expect(NOT_READY(imp)).toBe(true);
    expect(NOT_READY(await api("adminA", "post", `/api/bank-recon/sessions/${ids.sessionA}/finalize`, { overrideReason: "x" }))).toBe(true);
    expect((await api("adminA", "get", `/api/bank-recon/sessions/${ids.sessionA}`)).status).toBe(200);
    expect((await api("adminA", "get", "/api/bank-codes?companyId=" + co.A)).status).toBe(200);
  });

  test("AI write actions are refused the same way; AI reads still work", async () => {
    const user = { id: ids.user_adminA, roleCode: "ADMIN", username: `${P.toLowerCase()}_adminA` };
    await expect(AgentActions.runAs(user, () => AgentActions.runMatchingForSession(ids.sessionA, user))).rejects.toMatchObject({ code: "BANKING_NOT_READY" });
    const read = await AgentActions.runAs(user, () => AgentActions.getSession(ids.sessionA));
    expect(read.id).toBe(ids.sessionA);
  });

  test("no new bank configuration and no COA sync while not ready; the sync preview (read) still answers", async () => {
    expect(NOT_READY(await api("adminA", "post", "/api/bank-codes", { companyId: co.A, bankCode: `${P}-NEW`, bankName: "x" }))).toBe(true);
    expect(NOT_READY(await api("adminA", "post", "/api/bank-codes/sync", { companyId: co.A }))).toBe(true);
    expect((await api("adminA", "get", `/api/bank-codes/sync/preview?companyId=${co.A}`)).status).toBe(200);
  });

  test("a ready company is unaffected: bank-linked OR, reconciliation session, deposit slip", async () => {
    expect((await api("adminC", "post", "/api/or", docBody("or", "C", { bankId: bank.C, method: "Check" }))).status).toBe(200);
    const s = await api("adminC", "post", "/api/bank-recon/sessions", { companyId: co.C, bankAccountId: bank.C, periodStart: "2097-08-01", periodEnd: "2097-08-31", statementBeginningBalance: 0 });
    expect(s.status).toBe(200);
    sessions.push(s.body.id);
    expect((await api("adminC", "post", "/api/bank-recon/deposit-slips", { companyId: co.C, bankAccountId: bank.C, depositDate: DAY, items: [] })).status).not.toBe(409);
  });
});

describe("C. administrative diagnostics", () => {
  test("an administrator sees what blocks their company: the unassigned bank, masked, with reference counts", async () => {
    const r = await api("adminA", "get", `/api/bank-codes/readiness?companyId=${co.A}`);
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body.status).toBe("NOT_READY");
    const [c] = r.body.companies;
    expect(c).toMatchObject({ companyId: co.A, ready: false, reason: "OWNERSHIP_INCOMPLETE" });
    expect(c.blockers).toEqual([{ type: "UNASSIGNED_BANK_REFERENCED", bankId: bank.U, bankCode: `${P}-U`, accountNoMasked: "****4444", ownerCompanyId: null, references: { or_headers: 1 } }]);
    expect(leaks(r.body)).toBe(false);
  });

  test("another company's bank is not identified to a company administrator; Super Admin sees the owner", async () => {
    const b = await api("adminB", "get", "/api/bank-codes/readiness");
    expect(b.body.companies[0].blockers).toEqual([{ type: "FOREIGN_BANK_REFERENCED", bankId: null, bankCode: null, accountNoMasked: null, ownerCompanyId: null, references: { cv_headers: 1 } }]);
    const sa = await api("sa", "get", `/api/bank-codes/readiness?companyId=${co.B}`);
    expect(sa.body.companies[0].blockers[0]).toMatchObject({ type: "FOREIGN_BANK_REFERENCED", bankId: bank.A, ownerCompanyId: co.A, accountNoMasked: "****4444" });
    expect(leaks([b.body, sa.body])).toBe(false);
  });

  test("diagnostics need CONFIGURE and stay inside the caller's companies", async () => {
    expect((await api("acctA", "get", "/api/bank-codes/readiness")).status).toBe(403);
    expect((await api("adminA", "get", `/api/bank-codes/readiness?companyId=${co.B}`)).status).toBe(403);
  });

  test("the boot summary reports counts only", async () => {
    const line = await BankingReadiness.bootSummary(pool);
    expect(line).toMatch(/^\[banking-readiness\] NOT READY for \d+ of \d+ compan/);
    expect(leaks(line)).toBe(false);
  });
});

describe("C. the gate never assigns, and fixing ownership restores banking", () => {
  test("nothing above changed any bank configuration (no automatic assignment)", async () => {
    expect(await fixtureBanks()).toEqual(ids.banksBefore);
    expect((await one("SELECT company_id FROM bank_codes WHERE id = ?", [bank.U])).company_id).toBeNull();
  });

  test("after ownership is resolved (bank assigned / reference corrected), banking works again", async () => {
    await q("UPDATE bank_codes SET company_id = ? WHERE id = ?", [co.A, bank.U]); // as the reviewed tool would
    await q("UPDATE cv_headers SET bank_account_id = ? WHERE id = ?", [bank.B, ids.legacyCvB]); // approved correction
    expect((await BankingReadiness.companyReadiness(pool, co.A)).ready).toBe(true);
    expect((await BankingReadiness.companyReadiness(pool, co.B)).ready).toBe(true);
    expect((await api("adminA", "post", "/api/cv", docBody("cv", "A", { bankId: bank.A, method: "Check" }))).status).toBe(200);
    expect((await api("adminA", "post", `/api/bank-recon/sessions/${ids.sessionA}/run-matching`)).status).toBe(200);
    const r = await api("adminA", "get", `/api/bank-codes/readiness?companyId=${co.A}`);
    expect(r.body.companies[0]).toMatchObject({ ready: true, blockers: [] });
  });
});

describe("C. schema not migrated and background processes", () => {
  test("without the FS-10 column, bank routes answer 409 BANKING_NOT_READY instead of failing", async () => {
    const realQuery = pool.query.bind(pool);
    const spy = jest.spyOn(pool, "query").mockImplementation((sql, params) => {
      if (/information_schema\.COLUMNS/.test(String(sql)) && /bank_codes/.test(String(sql)) && /company_id/.test(String(sql))) return Promise.resolve([[]]);
      return realQuery(sql, params);
    });
    BankingReadiness.resetSchemaCacheForTests();
    try {
      const r = await api("adminC", "get", `/api/bank-codes?companyId=${co.C}`);
      expect(NOT_READY(r)).toBe(true);
      expect((await BankingReadiness.companyReadiness(pool, co.C)).reason).toBe("SCHEMA_NOT_MIGRATED");
    } finally {
      spy.mockRestore();
      BankingReadiness.resetSchemaCacheForTests();
    }
    expect((await api("adminC", "get", `/api/bank-codes?companyId=${co.C}`)).status).toBe(200);
  });

  test("background recurring generation never creates a bank-linked document (nothing for the gate to miss)", () => {
    const src = fs.readFileSync(path.join(__dirname, "../services/recurringGenerationService.js"), "utf8");
    expect(src).toMatch(/'Draft', 'Cash', NULL, '', NULL, \?\)/); // OR: payment 'Cash', bank_account_id NULL
    expect(src).toMatch(/'Draft', 'Cash', NULL, NULL, \?\)/); // CV: payment 'Cash', bank_account_id NULL
    for (const job of fs.readdirSync(path.join(__dirname, "../jobs"))) {
      expect([job, /bank_codes|bank_account_id/.test(fs.readFileSync(path.join(__dirname, "../jobs", job), "utf8"))]).toEqual([job, false]);
    }
  });
});
