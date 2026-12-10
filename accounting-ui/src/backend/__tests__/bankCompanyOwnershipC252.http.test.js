// Phase C2.5-2B (FS-10) - company-owned bank configurations, masked account
// numbers, the dedicated reveal permission, explicit COA sync, and the three
// error-disclosure fixes. Direct API calls against the disposable test DB.
//
// Scenario numbers follow the C2.5-2B directive, section 10 (1-20); E1-E3 are
// the section 9 error-disclosure regressions.
const bcrypt = require("bcryptjs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const { withFixtureParty, cleanupFixtureParties } = require("../lib/testFixtureParty");
const { maskAccountNo, maskedAccountNoSql } = require("../lib/bankAccountMask");
const CurrencyService = require("../services/currencyService");

jest.setTimeout(300000);

const P = "C252";
const PW = "C252Pass!1";
const DAY = "2099-04-07";
const RAW = { A: "1234567890", B: "9876543210", A2: "5555000011", U: "1111222233", SHORT: "12" };
const co = {};
const cur = {};
const br = {};
const acct = {};
const bank = {};
const tok = {};
const users = [];
const sessions = [];
let seq = 0;

const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
async function makeUser(tag, roleCode, companies = [], branches = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const id = (await q("INSERT INTO users (username, password, role_id, status, email) VALUES (?, ?, ?, 'ACTIVE', ?)",
    [`${P.toLowerCase()}_${tag}`, await bcrypt.hash(PW, 10), role.id, `${P.toLowerCase()}_${tag}@example.test`])).insertId;
  users.push(id);
  for (const c of companies) await q("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [id, c]);
  for (const b of branches) await q("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [id, b]);
  const res = await request(app).post("/api/login").send({ username: `${P.toLowerCase()}_${tag}`, password: PW });
  if (res.status !== 200) throw new Error(`login ${tag}: ${res.status}`);
  tok[tag] = res.body.token;
  return id;
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const api = async (who, method, url, body) => {
  const r = request(app)[method](url).set(as(who));
  return body === undefined ? r : r.send(await withFixtureParty(pool, method, url, body));
};
async function coaAccount(key, { title, cls = "ASSET", branchId = null, bankCash = false }) {
  const code = `${P}-${key}`;
  const id = (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, CURDATE(), ?, ?, ?)", [code, title, cls, branchId])).insertId;
  if (bankCash) await q("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'BANK / CASH')", [id]);
  acct[key] = { id, code, title };
  return acct[key];
}
const newBank = async (key, companyId, { coa = null, accountNo = null, status = "ACTIVE" } = {}) => {
  bank[key] = (await q(
    "INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [companyId, `${P}-BK-${key}`, `${P} Bank ${key}`, accountNo, `${P} ${key} Current`, coa ? coa.id : null, coa ? coa.code : null, status]
  )).insertId;
  return bank[key];
};
const ln = (a, debit, credit) => ({ accountId: a.id, accountCode: a.code, accountTitle: a.title, particulars: "", debit, credit });
function docBody(kind, { company = "A", bankId = null, gl = acct.BANK, method = "Check", status = "Posted", amount = 100 } = {}) {
  const isCv = kind === "cv";
  const no = `${P}-${kind.toUpperCase()}-${++seq}`;
  const b = {
    voucherNo: no, referenceNo: no, receiptNo: "", [isCv ? "payeeName" : "customerName"]: `${P} Party`,
    transactionDate: DAY, description: P, status, paymentMethod: method, bankAccountId: bankId,
    totalDebit: amount, totalCredit: amount,
    lines: isCv ? [ln(acct.EXP, amount, 0), ln(gl, 0, amount)] : [ln(gl, amount, 0), ln(acct.AR, 0, amount)],
    currency: { companyId: co[company], currencyId: cur[company], exchangeRate: 1, rateDate: DAY },
    branchId: company === "A" ? br.A1 : company === "B" ? br.B1 : undefined,
  };
  if (method === "Check") Object.assign(b, { checkNo: `CHK-${seq}`, checkDate: DAY });
  return b;
}
const leaks = (body, ...raws) => {
  const s = JSON.stringify(body);
  return raws.filter((r) => s.includes(r));
};
const listFor = (who, companyId) => request(app).get("/api/bank-codes").query(companyId === undefined ? {} : { companyId }).set(as(who));
const NOT_FOUND = { message: "Bank code not found", code: "BANK_CODE_NOT_FOUND" };

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const t of ["A", "B", "C"]) {
    co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P} Co ${t}`])).insertId;
    cur[t] = (await q("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [co[t]])).insertId;
  }
  br.A1 = (await q("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'A1', 'ACTIVE')", [co.A, `${P}A1`])).insertId;
  br.A2 = (await q("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'A2', 'ACTIVE')", [co.A, `${P}A2`])).insertId;
  br.B1 = (await q("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, 'B1', 'ACTIVE')", [co.B, `${P}B1`])).insertId;

  // ONE shared GL bank account used by both companies (shared COA, unchanged)
  await coaAccount("BANK", { title: `${P} Cash in Bank (shared GL)`, bankCash: true });
  await coaAccount("BANKA2", { title: `${P} Cash in Bank A2`, branchId: br.A2, bankCash: true });
  await coaAccount("AR", { title: `${P} Receivable` });
  await coaAccount("EXP", { title: `${P} Expense`, cls: "EXPENSE" });

  await newBank("A", co.A, { coa: acct.BANK, accountNo: RAW.A });
  await newBank("B", co.B, { coa: acct.BANK, accountNo: RAW.B }); // same GL, other company
  await newBank("A2", co.A, { coa: acct.BANKA2, accountNo: RAW.A2 }); // branch-only GL (A2)
  await newBank("SHORT", co.A, { accountNo: RAW.SHORT });
  await newBank("EMPTY", co.A, { accountNo: null });
  await newBank("U", null, { coa: acct.BANK, accountNo: RAW.U }); // unassigned legacy row

  await makeUser("adminA", "ADMIN", [co.A]);
  await makeUser("adminB", "ADMIN", [co.B]);
  await makeUser("acctA", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await makeUser("acctA1", "ACCOUNTANT", [co.A], [br.A1]); // A2 GL hidden
  await makeUser("acctB", "ACCOUNTANT", [co.B], [br.B1]);
  await makeUser("multi", "ADMIN", [co.A, co.B]);
  await makeUser("sa", "SUPER_ADMIN", []);
  await makeUser("revealer", "ADMIN", [co.A]);
  const [[sens]] = await pool.query("SELECT id FROM permissions WHERE module_key = 'FILESETUP.BANK_CODES' AND action = 'VIEW_SENSITIVE'");
  await q("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'C2.5-2B test grant')", [users[users.length - 1], sens.id]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co);
    if (sessions.length) {
      for (const t of ["bank_recon_adjustments", "bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) {
        await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [sessions]);
      }
      await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    }
    await pool.query("DELETE l FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM deposit_slips WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM or_lines l JOIN or_headers h ON h.id = l.or_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM cv_lines l JOIN cv_headers h ON h.id = l.cv_id WHERE h.company_id IN (?)", [cos]);
    for (const t of ["or_headers", "cv_headers", "transaction_currency_snapshots", "audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]);
    await pool.query("DELETE FROM bank_codes WHERE bank_code LIKE ? OR company_id IN (?) OR coa_code LIKE ?", [`${P}-%`, cos, `${P}-%`]);
    if (users.length) {
      await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM users WHERE id IN (?)", [users]);
    }
    await cleanupFixtureParties(pool, cos);
    await pool.query("DELETE v FROM coa_validations v JOIN chart_of_accounts c ON c.id = v.coa_id WHERE c.code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE g FROM coa_groups g JOIN chart_of_accounts c ON c.id = g.coa_id WHERE c.code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM branches WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("1-2. company isolation of the bank list and of edit / delete", () => {
  test("1. company A lists only its own banks; company B only its own; unassigned rows nowhere", async () => {
    const a = await listFor("adminA", co.A);
    expect(a.status).toBe(200);
    const aIds = a.body.map((r) => r.id);
    expect(aIds).toEqual(expect.arrayContaining([bank.A, bank.A2, bank.SHORT, bank.EMPTY]));
    expect(aIds).not.toContain(bank.B);
    expect(aIds).not.toContain(bank.U);
    expect(a.body.every((r) => r.companyId === co.A)).toBe(true);

    const b = await listFor("adminB", co.B);
    expect(b.body.map((r) => r.id)).toEqual([bank.B]);

    // asking for the other company is refused, not answered with its banks
    const cross = await listFor("adminA", co.B);
    expect(cross.status).toBe(403);
    expect(leaks(cross.body, RAW.B, `${P}-BK-B`)).toEqual([]);
  });

  test("2. company A cannot edit or delete company B's bank (same 404 as a missing bank; B's row unchanged)", async () => {
    const before = await one("SELECT * FROM bank_codes WHERE id = ?", [bank.B]);
    const put = await request(app).put(`/api/bank-codes/${bank.B}`).set(as("adminA"))
      .send({ companyId: co.A, bankCode: "HIJACK", bankName: "HIJACK", accountName: "x", status: "INACTIVE", replaceAccountNo: true, accountNo: "000" });
    const del = await request(app).delete(`/api/bank-codes/${bank.B}`).query({ companyId: co.A }).set(as("adminA"));
    const missingPut = await request(app).put("/api/bank-codes/999999999").set(as("adminA")).send({ companyId: co.A, bankCode: "x", bankName: "x" });
    for (const r of [put, del, missingPut]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual(NOT_FOUND);
    }
    expect(await one("SELECT * FROM bank_codes WHERE id = ?", [bank.B])).toEqual(before);
  });
});

describe("3-4. explicit company context", () => {
  test("3. a multi-company user must choose; each choice shows only that company's banks; switching never mixes them", async () => {
    const none = await listFor("multi");
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("COMPANY_REQUIRED");
    const a = await listFor("multi", co.A);
    const b = await listFor("multi", co.B);
    expect(a.body.map((r) => r.id)).not.toContain(bank.B);
    expect(b.body.map((r) => r.id)).toEqual([bank.B]);
    expect((await listFor("multi", co.C)).status).toBe(403); // not one of the user's companies
  });

  test("4. Super Admin must explicitly select a company (no silent lowest-company fallback)", async () => {
    const none = await listFor("sa");
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("COMPANY_REQUIRED");
    const reveal = await request(app).post(`/api/bank-codes/${bank.A}/reveal`).set(as("sa")).send({});
    expect(reveal.status).toBe(400);
    const a = await listFor("sa", co.A);
    expect(a.status).toBe(200);
    expect(a.body.map((r) => r.id)).toContain(bank.A);
    expect(a.body.map((r) => r.id)).not.toContain(bank.B);
    // a single-company non-admin may omit it
    expect((await listFor("acctA")).status).toBe(200);
  });
});

describe("5-9. masking and the dedicated sensitive-data permission", () => {
  test("5. VIEW returns masked numbers only - list and detail, no hidden raw field anywhere", async () => {
    const list = await listFor("acctA", co.A);
    const row = list.body.find((r) => r.id === bank.A);
    expect(row.accountNo).toBe("****7890");
    expect(Object.keys(row).sort()).toEqual(["accountName", "accountNo", "bankCode", "bankName", "coaAccountId", "coaCode", "companyId", "id", "status"]);
    const detail = await request(app).get(`/api/bank-codes/${bank.A}`).query({ companyId: co.A }).set(as("acctA"));
    expect(detail.body.accountNo).toBe("****7890");
    expect(leaks(list.body, RAW.A, RAW.A2)).toEqual([]);
    expect(leaks(detail.body, RAW.A)).toEqual([]);
  });

  test("6. CONFIGURE alone cannot reveal; editing without 'replace' never overwrites the stored number with the masked placeholder", async () => {
    const reveal = await request(app).post(`/api/bank-codes/${bank.A}/reveal`).set(as("adminA")).send({ companyId: co.A });
    expect(reveal.status).toBe(403);
    expect(leaks(reveal.body, RAW.A)).toEqual([]);

    // the form sends back what it was loaded with ("****7890") - ignored
    const edit = await request(app).put(`/api/bank-codes/${bank.A}`).set(as("adminA"))
      .send({ companyId: co.A, bankCode: `${P}-BK-A`, bankName: `${P} Bank A renamed`, accountNo: "****7890", accountName: `${P} A Current`, status: "ACTIVE" });
    expect(edit.status).toBe(200);
    expect(leaks(edit.body, RAW.A)).toEqual([]);
    expect((await one("SELECT account_no, bank_name FROM bank_codes WHERE id = ?", [bank.A]))).toEqual({ account_no: RAW.A, bank_name: `${P} Bank A renamed` });

    // a masked value can never be stored, even with the replace flag
    const placeholder = await request(app).put(`/api/bank-codes/${bank.A}`).set(as("adminA"))
      .send({ companyId: co.A, replaceAccountNo: true, accountNo: "****7890" });
    expect(placeholder.status).toBe(400);
    expect((await one("SELECT account_no FROM bank_codes WHERE id = ?", [bank.A])).account_no).toBe(RAW.A);

    // legitimate replacement without seeing the old number
    const replaced = await request(app).put(`/api/bank-codes/${bank.SHORT}`).set(as("adminA"))
      .send({ companyId: co.A, replaceAccountNo: true, accountNo: "77" });
    expect(replaced.status).toBe(200);
    expect((await one("SELECT account_no FROM bank_codes WHERE id = ?", [bank.SHORT])).account_no).toBe("77");
    await q("UPDATE bank_codes SET account_no = ? WHERE id = ?", [RAW.SHORT, bank.SHORT]);
  });

  test("7. the dedicated permission is enforced independently of role and CONFIGURE; no role holds it by default", async () => {
    const granted = await request(app).post(`/api/bank-codes/${bank.A}/reveal`).set(as("revealer")).send({ companyId: co.A });
    expect(granted.status).toBe(200);
    // C2.5-2G: reveal also returns the unredacted labels (which may embed numbers)
    expect(granted.body).toEqual({ id: bank.A, accountNo: RAW.A, bankName: expect.any(String), accountName: expect.any(String), bankCode: expect.any(String) });
    expect(granted.headers["cache-control"]).toBe("no-store");
    for (const who of ["acctA", "adminA", "multi"]) {
      expect((await request(app).post(`/api/bank-codes/${bank.A}/reveal`).set(as(who)).send({ companyId: co.A })).status).toBe(403);
    }
    const roleRows = await q(
      `SELECT r.code, rp.granted FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
         JOIN permissions p ON p.id = rp.permission_id WHERE p.module_key = 'FILESETUP.BANK_CODES' AND p.action = 'VIEW_SENSITIVE'`
    );
    expect(roleRows.length).toBeGreaterThan(0);
    expect(roleRows.every((r) => Number(r.granted) === 0)).toBe(true);
    expect(roleRows.map((r) => r.code)).not.toContain("SUPER_ADMIN");
    // the grant is still company-bound: another company's bank is "not found"
    const foreign = await request(app).post(`/api/bank-codes/${bank.B}/reveal`).set(as("revealer")).send({ companyId: co.A });
    expect(foreign.status).toBe(404);
    expect(leaks(foreign.body, RAW.B)).toEqual([]);
  });

  test("8. a reveal is audited (who / which bank / company) and the audit row never contains the number", async () => {
    await request(app).post(`/api/bank-codes/${bank.A2}/reveal`).set(as("revealer")).send({ companyId: co.A });
    const rows = await q("SELECT * FROM audit_logs WHERE action = 'BANK_ACCOUNT_REVEAL' AND entity_id = ? AND company_id = ?", [bank.A2, co.A]);
    expect(rows.length).toBe(1);
    expect(rows[0].module).toBe("FILESETUP.BANK_CODES");
    expect(leaks(rows[0], RAW.A2, "0011")).toEqual([]);
    const all = await q("SELECT description, before_data, after_data FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND company_id IN (?)", [[co.A, co.B]]);
    expect(leaks(all, RAW.A, RAW.B, RAW.A2)).toEqual([]);
  });

  test("9. short and missing numbers are masked safely (lib, SQL and API agree)", async () => {
    for (const [raw, masked] of [[null, ""], [undefined, ""], ["", ""], ["   ", ""], ["1", "****"], ["12", "****"], ["1234", "****"], ["12345", "****2345"], [" 000-111-2222 ", "****2222"], [RAW.A, "****7890"]]) {
      expect(maskAccountNo(raw)).toBe(masked);
      if (raw !== undefined) {
        const [[r]] = await pool.query(`SELECT ${maskedAccountNoSql("v.x")} AS m FROM (SELECT ? AS x) v`, [raw]);
        expect(r.m).toBe(masked);
      }
    }
    expect(() => maskedAccountNoSql("x); DROP TABLE y; --")).toThrow();
    const list = (await listFor("adminA", co.A)).body;
    expect(list.find((r) => r.id === bank.SHORT).accountNo).toBe("****");
    expect(list.find((r) => r.id === bank.EMPTY).accountNo).toBe("");
  });
});

describe("10-12. documents, deposits, reconciliation and imports stay inside the company", () => {
  test("10. an OR or CV of company A cannot reference company B's bank (or an unassigned one); its own bank works", async () => {
    for (const kind of ["or", "cv"]) {
      for (const foreign of [bank.B, bank.U, 999999999]) {
        const res = await api("adminA", "post", `/api/${kind}`, docBody(kind, { bankId: foreign }));
        expect(res.status).toBe(404);
        expect(res.body.code).toBe("BANK_ACCOUNT_NOT_FOUND");
        expect(leaks(res.body, RAW.B, RAW.U)).toEqual([]);
      }
    }
    const ok = await api("adminA", "post", "/api/or", docBody("or", { bankId: bank.A }));
    expect(ok.status).toBe(200);
  });

  test("10b. a branch-only bank (A2 GL) is unusable for a user without that branch, usable for one with it", async () => {
    const hidden = await api("acctA1", "post", "/api/or", { ...docBody("or", { bankId: bank.A2 }), branchId: br.A1 });
    expect(hidden.status).toBe(404);
    const list = await listFor("acctA1", co.A);
    expect(list.body.map((r) => r.id)).not.toContain(bank.A2);
    expect((await listFor("acctA", co.A)).body.map((r) => r.id)).toContain(bank.A2);
  });

  test("11. deposit slips, reconciliation sessions, opening balances and statement history refuse another company's bank", async () => {
    const slip = await api("adminA", "post", "/api/bank-recon/deposit-slips", { companyId: co.A, bankAccountId: bank.B, depositDate: DAY, items: [] });
    const session = await api("adminA", "post", "/api/bank-recon/sessions", { companyId: co.A, bankAccountId: bank.B, periodStart: "2099-04-01", periodEnd: "2099-04-30", statementBeginningBalance: 0 });
    const opening = await request(app).get("/api/bank-recon/sessions/opening-balance").query({ companyId: co.A, bankAccountId: bank.B, periodStart: "2099-04-01" }).set(as("adminA"));
    const history = await request(app).get("/api/bank-recon/statement-history").query({ companyId: co.A, bankAccountId: bank.B }).set(as("adminA"));
    for (const r of [slip, session, opening, history]) {
      expect([400, 404]).toContain(r.status);
      expect(leaks(r.body, RAW.B, `${P} Bank B`)).toEqual([]);
    }
    expect(session.status).toBe(404);
    expect(opening.status).toBe(404);
  });

  test("12. statement imports cannot cross companies: no session can bind company A to company B's bank, and an A session never shows B's number", async () => {
    const own = await api("adminA", "post", "/api/bank-recon/sessions", { companyId: co.A, bankAccountId: bank.A, periodStart: "2099-05-01", periodEnd: "2099-05-31", statementBeginningBalance: 0, statementEndingBalance: 0 });
    expect(own.status).toBe(200);
    sessions.push(own.body.id);
    const get = await request(app).get(`/api/bank-recon/sessions/${own.body.id}`).set(as("adminA"));
    expect(get.status).toBe(200);
    expect(get.body.bankAccountNo || get.body.session?.bankAccountNo).toBe("****7890");
    expect(leaks(get.body, RAW.A)).toEqual([]);
    // company B cannot even see the session to import into it
    const foreign = await request(app).post(`/api/bank-recon/sessions/${own.body.id}/import`).set(as("adminB"))
      .attach("file", Buffer.from("Date,Description,Debit,Credit\n2099-05-02,x,1,0"), "s.csv");
    expect(foreign.status).toBe(404);
  });
});

describe("13-14. COA synchronization", () => {
  test("13. creating / editing / un-tagging a BANK / CASH COA account no longer creates or changes any bank configuration", async () => {
    const count = async () => Number((await one("SELECT COUNT(*) AS n FROM bank_codes")).n);
    const before = await count();
    const created = await request(app).post("/api/coa").set(as("adminA"))
      .send({ code: `${P}-NEWBANK`, title: `${P} New Bank GL`, accountClass: "ASSET", date: "2099-01-01", validations: ["BANK / CASH"], groups: [] });
    expect(created.status).toBe(200);
    acct.NEWBANK = { id: created.body.id, code: `${P}-NEWBANK`, title: `${P} New Bank GL` };
    expect(await count()).toBe(before);
    expect(await one("SELECT id FROM bank_codes WHERE coa_account_id = ?", [created.body.id])).toBeUndefined();

    // removing BANK / CASH from the shared GL used by banks A and B no longer deactivates them
    const shared = await request(app).put(`/api/coa/${acct.BANK.id}`).set(as("adminA"))
      .send({ code: acct.BANK.code, title: acct.BANK.title, accountClass: "ASSET", date: "2099-01-01", validations: [], groups: [] });
    expect(shared.status).toBe(200);
    const statuses = await q("SELECT id, status FROM bank_codes WHERE id IN (?)", [[bank.A, bank.B, bank.U]]);
    expect(statuses.every((s) => s.status === "ACTIVE")).toBe(true);
    await request(app).put(`/api/coa/${acct.BANK.id}`).set(as("adminA"))
      .send({ code: acct.BANK.code, title: acct.BANK.title, accountClass: "ASSET", date: "2099-01-01", validations: ["BANK / CASH"], groups: [] });
  });

  test("14. the explicit sync previews, then changes only the selected company's own banks (audited); CONFIGURE required", async () => {
    expect((await request(app).get("/api/bank-codes/sync/preview").query({ companyId: co.A }).set(as("acctA"))).status).toBe(403);
    expect((await request(app).post("/api/bank-codes/sync").set(as("acctA")).send({ companyId: co.A })).status).toBe(403);
    expect((await request(app).post("/api/bank-codes/sync").set(as("multi")).send({})).status).toBe(400);

    const bBefore = await q("SELECT * FROM bank_codes WHERE company_id = ? ORDER BY id", [co.B]);
    const preview = await request(app).get("/api/bank-codes/sync/preview").query({ companyId: co.A }).set(as("adminA"));
    expect(preview.status).toBe(200);
    expect(preview.body.companyId).toBe(co.A);
    expect(preview.body.plan.create.map((c) => c.coaAccountId)).toContain(acct.NEWBANK.id);
    // the shared GL is already configured by A (bank A) -> not created again
    expect(preview.body.plan.create.map((c) => c.coaAccountId)).not.toContain(acct.BANK.id);
    // nothing written by a preview
    expect(await one("SELECT id FROM bank_codes WHERE coa_account_id = ?", [acct.NEWBANK.id])).toBeUndefined();

    const applied = await request(app).post("/api/bank-codes/sync").set(as("adminA")).send({ companyId: co.A });
    expect(applied.status).toBe(200);
    const made = await q("SELECT company_id, account_no FROM bank_codes WHERE coa_account_id = ?", [acct.NEWBANK.id]);
    expect(made).toEqual([{ company_id: co.A, account_no: null }]);
    expect(await q("SELECT * FROM bank_codes WHERE company_id = ? ORDER BY id", [co.B])).toEqual(bBefore);
    const audit = await q("SELECT * FROM audit_logs WHERE action = 'SYNC_FROM_COA' AND company_id = ?", [co.A]);
    expect(audit.length).toBe(1);

    // company B syncing the same shared GL gets ITS OWN configuration; A's is untouched
    const bPreview = await request(app).get("/api/bank-codes/sync/preview").query({ companyId: co.B }).set(as("adminB"));
    expect(bPreview.body.plan.create.map((c) => c.coaAccountId)).toContain(acct.NEWBANK.id);
    expect(bPreview.body.plan.create.map((c) => c.coaAccountId)).not.toContain(acct.BANKA2.id); // A's branch-only GL
    await request(app).post("/api/bank-codes/sync").set(as("adminB")).send({ companyId: co.B });
    const both = await q("SELECT company_id FROM bank_codes WHERE coa_account_id = ? ORDER BY company_id", [acct.NEWBANK.id]);
    expect(both.map((r) => r.company_id)).toEqual([co.A, co.B].sort((x, y) => x - y));

    // second run is a no-op (idempotent)
    const again = await request(app).get("/api/bank-codes/sync/preview").query({ companyId: co.A }).set(as("adminA"));
    expect(again.body.summary.create).toBe(0);
  });
});

describe("15-18. fail-closed ownership and non-disclosure", () => {
  test("15. an unassigned bank is invisible and unusable to everyone, Super Admin included", async () => {
    for (const who of ["adminA", "sa"]) {
      expect((await listFor(who, co.A)).body.map((r) => r.id)).not.toContain(bank.U);
      const get = await request(app).get(`/api/bank-codes/${bank.U}`).query({ companyId: co.A }).set(as(who));
      expect(get.status).toBe(404);
    }
    const rev = await request(app).post(`/api/bank-codes/${bank.U}/reveal`).set(as("sa")).send({ companyId: co.A });
    expect(rev.status).toBe(404);
    expect(leaks(rev.body, RAW.U)).toEqual([]);
    const put = await request(app).put(`/api/bank-codes/${bank.U}`).set(as("sa")).send({ companyId: co.A, bankName: "claim" });
    expect(put.status).toBe(404);
    expect((await one("SELECT company_id FROM bank_codes WHERE id = ?", [bank.U])).company_id).toBeNull();
  });

  test("16. a shared GL account does not imply shared bank ownership", async () => {
    // banks A and B (and unassigned U) all use acct.BANK
    const a = (await listFor("adminA", co.A)).body.filter((r) => r.coaAccountId === acct.BANK.id).map((r) => r.id);
    const b = (await listFor("adminB", co.B)).body.filter((r) => r.coaAccountId === acct.BANK.id).map((r) => r.id);
    expect(a).toEqual([bank.A]);
    expect(b).toEqual([bank.B]);
    // and company B cannot post with A's bank although its own bank uses the same GL
    const res = await api("adminB", "post", "/api/or", docBody("or", { company: "B", bankId: bank.A }));
    expect(res.status).toBe(404);
    // bulk posting re-checks: a Draft of B pointing at A's bank (legacy row) is skipped
    const draft = await api("adminB", "post", "/api/or", docBody("or", { company: "B", bankId: bank.B, status: "Draft" }));
    expect(draft.status).toBe(200);
    await q("UPDATE or_headers SET bank_account_id = ? WHERE id = ?", [bank.A, draft.body.id]);
    // (posted by a different user than the maker - Maker-Checker)
    const bulk = await request(app).post("/api/posting/post").set(as("sa")).send({ scope: "ar", companyId: co.B });
    expect(bulk.status).toBe(200);
    expect((await one("SELECT status FROM or_headers WHERE id = ?", [draft.body.id])).status).toBe("Draft");
    await q("UPDATE or_headers SET bank_account_id = ? WHERE id = ?", [bank.B, draft.body.id]);
  });

  test("17. print routes mask the bank number and enforce company access", async () => {
    const created = await api("adminA", "post", "/api/cv", docBody("cv", { bankId: bank.A }));
    expect(created.status).toBe(200);
    const print = await request(app).get(`/api/print/cv/${created.body.id}`).query({ companyId: co.A }).set(as("adminA"));
    expect(print.status).toBe(200);
    expect(JSON.stringify(print.body)).toContain("****7890");
    expect(leaks(print.body, RAW.A)).toEqual([]);
    const list = await request(app).post("/api/print/cv/list").query({ companyId: co.A }).set(as("adminA")).send({ companyId: co.A, from: DAY, to: DAY, grouping: "bank_account" });
    expect(list.status).toBe(200);
    expect(leaks(list.body, RAW.A, RAW.B)).toEqual([]);
    const foreign = await request(app).get(`/api/print/cv/${created.body.id}`).query({ companyId: co.B }).set(as("adminB"));
    expect([403, 404]).toContain(foreign.status);
    expect(leaks(foreign.body, RAW.A, `${P} Bank A`)).toEqual([]);
  });

  test("18. unknown, malformed, foreign and unassigned ids get the same answer", async () => {
    const bodies = [];
    for (const id of [999999999, "12abc", bank.B, bank.U]) {
      const r = await request(app).get(`/api/bank-codes/${id}`).query({ companyId: co.A }).set(as("adminA"));
      expect(r.status).toBe(404);
      bodies.push(r.body);
    }
    for (const b of bodies) expect(b).toEqual(NOT_FOUND);
  });
});

describe("19-20. company switching and existing work", () => {
  test("19. interleaved requests for two companies never return the other company's banks or numbers", async () => {
    const [a, b, a2] = await Promise.all([listFor("multi", co.A), listFor("multi", co.B), listFor("multi", co.A)]);
    expect(a.body.every((r) => r.companyId === co.A)).toBe(true);
    expect(a2.body.every((r) => r.companyId === co.A)).toBe(true);
    expect(b.body.every((r) => r.companyId === co.B)).toBe(true);
    expect(leaks(a.body, RAW.B)).toEqual([]);
    expect(leaks(b.body, RAW.A)).toEqual([]);
  });

  test("20. authorized work still functions: own-company OR/CV with a bank, deposit slip, reconciliation session, bank CRUD", async () => {
    const or = await api("adminA", "post", "/api/or", docBody("or", { bankId: bank.A, method: "Cash" }));
    expect(or.status).toBe(200);
    const slip = await api("adminA", "post", "/api/bank-recon/deposit-slips", { companyId: co.A, bankAccountId: bank.A, depositDate: DAY, items: [{ type: "OR", id: or.body.id }] });
    expect(slip.status).toBe(200);
    const created = await request(app).post("/api/bank-codes").set(as("adminA"))
      .send({ companyId: co.A, bankCode: `${P}-BK-NEW`, bankName: `${P} New`, accountNo: "4444333322221111", accountName: "x" });
    expect(created.status).toBe(200);
    const dup = await request(app).post("/api/bank-codes").set(as("adminA")).send({ companyId: co.A, bankCode: `${P}-BK-NEW`, bankName: "dup" });
    expect(dup.status).toBe(409);
    // the same code is free in another company
    const otherCo = await request(app).post("/api/bank-codes").set(as("adminB")).send({ companyId: co.B, bankCode: `${P}-BK-NEW`, bankName: "B's" });
    expect(otherCo.status).toBe(200);
    expect((await request(app).delete(`/api/bank-codes/${created.body.id}`).query({ companyId: co.A }).set(as("adminA"))).status).toBe(200);
    const inUse = await request(app).delete(`/api/bank-codes/${bank.A}`).query({ companyId: co.A }).set(as("adminA"));
    expect(inUse.status).toBe(409);
    expect(inUse.body.code).toBe("BANK_CODE_IN_USE");
  });
});

describe("E1-E3. error-disclosure fixes (shared sendRouteError helper)", () => {
  test("E1. General Libraries import: an unexpected failure resolving the company is a generic 500; a refusal keeps its status", async () => {
    const spy = jest.spyOn(CurrencyService, "resolveCompanyIdForWrite").mockRejectedValueOnce(new Error("ER_SECRET_SQL select * from users"));
    const res = await request(app).post("/api/genlib/import/preview").set(as("adminA")).attach("file", Buffer.from("Code,Name\nX,Y"), "g.csv");
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/SECRET|select/);
    const forbidden = await request(app).post("/api/genlib/import/preview").query({ companyId: co.B }).set(as("adminA")).attach("file", Buffer.from("Code,Name\nX,Y"), "g.csv");
    expect(forbidden.status).toBe(403);
  });

  test("E2. COA create: validation stays 400; an unexpected internal error is a generic 500 without its text", async () => {
    const invalid = await request(app).post("/api/coa").set(as("adminA")).send({ title: "x", accountClass: "ASSET", date: "2099-01-01" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("COA_CODE_REQUIRED");
    const broken = await request(app).post("/api/coa").set(as("adminA")).send({ code: { toString: 1 }, title: "x", accountClass: "ASSET", date: "2099-01-01" });
    expect(broken.status).toBe(500);
    expect(broken.body).toEqual({ message: "Failed to create account" });
  });

  test("E3. COA update: validation stays 400; an unexpected internal error is a generic 500 without its text", async () => {
    const invalid = await request(app).put(`/api/coa/${acct.AR.id}`).set(as("adminA")).send({ code: acct.AR.code, title: "", accountClass: "ASSET", date: "2099-01-01" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("COA_TITLE_REQUIRED");
    const broken = await request(app).put(`/api/coa/${acct.AR.id}`).set(as("adminA")).send({ code: acct.AR.code, title: { toString: 1 }, accountClass: "ASSET", date: "2099-01-01" });
    expect(broken.status).toBe(500);
    expect(broken.body).toEqual({ message: "Failed to update account" });
    expect((await one("SELECT title FROM chart_of_accounts WHERE id = ?", [acct.AR.id])).title).toBe(acct.AR.title);
  });
});
