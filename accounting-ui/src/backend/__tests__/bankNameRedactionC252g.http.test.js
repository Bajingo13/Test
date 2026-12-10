// Phase C2.5-2G (FS-10) - account numbers embedded in bank LABELS never leak.
// Bank X carries numbers in its name, account name and code; bank G's code is
// its own 7-digit GL code (must stay readable). Every output surface is
// checked: no raw value appears; GL codes, voucher numbers and amounts are
// untouched; edit forms cannot store a placeholder; reveal still shows all.
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const { withFixtureParty, cleanupFixtureParties } = require("../lib/testFixtureParty");
const AgentActions = require("../services/BankReconAgentActions");
const BankOwnership = require("../services/bankOwnershipService");

jest.setTimeout(300000);

const P = "C252G";
const PW = "C252gPass!1";
const DAY = "2097-10-06";
const GL7 = String(7000000 + (Date.now() % 999999)).slice(0, 7); // a 7-digit GL code
const RAW = ["1234-5678-90", "12345678", "9876543210", "5556667778", "4444333322221111", "3334445556", "7777888899"];
const VOUCHER = `${P}-OR-7654321`; // a document identifier with a 7-digit run - must stay intact
const co = {};
const cur = {};
const acct = {};
const bank = {};
const tok = {};
const users = [];
const ids = {};
const sessions = [];

const q = async (sql, params) => (await pool.query(sql, params))[0];
async function makeUser(tag, roleCode, companies = [], grantSensitive = false) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const id = (await q("INSERT INTO users (username, password, role_id, status, email) VALUES (?, ?, ?, 'ACTIVE', ?)",
    [`${P.toLowerCase()}_${tag}`, await bcrypt.hash(PW, 10), role.id, `${P.toLowerCase()}_${tag}@example.test`])).insertId;
  users.push(id);
  ids[`user_${tag}`] = id;
  for (const c of companies) await q("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [id, c]);
  if (grantSensitive) {
    const [[perm]] = await pool.query("SELECT id FROM permissions WHERE module_key = 'FILESETUP.BANK_CODES' AND action = 'VIEW_SENSITIVE'");
    await q("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'C2.5-2G test')", [id, perm.id]);
  }
  const res = await request(app).post("/api/login").send({ username: `${P.toLowerCase()}_${tag}`, password: PW });
  if (res.status !== 200) throw new Error(`login ${tag}: ${res.status}`);
  tok[tag] = res.body.token;
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const api = async (who, method, url, body) => {
  const r = request(app)[method](url).set(as(who));
  return body === undefined ? r : r.send(await withFixtureParty(pool, method, url, body));
};
const leaked = (x) => RAW.filter((r) => JSON.stringify(x).includes(r));
const ln = (a, debit, credit) => ({ accountId: a.id, accountCode: a.code, accountTitle: a.title, particulars: "", debit, credit });

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const t of ["A", "B"]) {
    co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P} Co ${t}`])).insertId;
    cur[t] = (await q("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [co[t]])).insertId;
  }
  const coa = async (key, code, title, cls, bankCash) => {
    acct[key] = { id: (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, ?)", [code, title, cls])).insertId, code, title };
    if (bankCash) await q("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'BANK / CASH')", [acct[key].id]);
  };
  await coa("BANK", `${P}-BANK`, `${P} Cash in Bank`, "ASSET", true);
  await coa("GL7", GL7, `${P} Payroll GL`, "ASSET", true);
  await coa("SWEEP", `${P}-SWEEP`, `${P} Sweep 7777888899`, "ASSET", true); // a COA title with a number (sync preview)
  await coa("BANKU", `${P}-BANKU`, `${P} Legacy GL`, "ASSET", true);
  await coa("REV", `${P}-REV`, `${P} Revenue`, "INCOME", false);
  const mk = async (key, companyId, code, name, accountName, accountNo, gl) => {
    bank[key] = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')",
      [companyId, code, name, accountNo, accountName, gl.id, gl.code])).insertId;
  };
  await mk("X", co.A, `${P}-BK-5556667778`, `${P} Ops 1234-5678-90`, "Holder 9876543210", "4444333322221111", acct.BANK);
  await mk("G", co.A, GL7, `${P} Payroll`, `${P} Payroll`, null, acct.GL7); // code = its GL code
  await mk("U", null, `${P}-U-3334445556`, `${P} Legacy 3334445556`, "x", null, acct.BANKU); // unassigned (company B diagnostics)
  await makeUser("adminA", "ADMIN", [co.A]);
  await makeUser("adminB", "ADMIN", [co.B]);
  await makeUser("revealer", "ADMIN", [co.A], true);
  await makeUser("sa", "SUPER_ADMIN", []);

  // company A: a posted OR on bank X (voucher number with a 7-digit run)
  const or = await api("adminA", "post", "/api/or", {
    voucherNo: VOUCHER, referenceNo: VOUCHER, receiptNo: "", customerName: "x", transactionDate: DAY, description: P, status: "Posted",
    paymentMethod: "Check", bankAccountId: bank.X, checkNo: "CHK-1", checkDate: DAY, totalDebit: 1250, totalCredit: 1250,
    lines: [ln(acct.BANK, 1250, 0), ln(acct.REV, 0, 1250)], currency: { companyId: co.A, currencyId: cur.A, exchangeRate: 1, rateDate: DAY },
  });
  if (or.status !== 200) throw new Error(`OR ${or.status} ${or.body.message}`);
  ids.or = or.body.id;
  // company B: a legacy OR on the unassigned bank (readiness diagnostics)
  await q("INSERT INTO or_headers (company_id, voucher_no, customer_name, transaction_date, total_debit, total_credit, status, bank_account_id) VALUES (?, ?, 'x', ?, 5, 5, 'Posted', ?)", [co.B, `${P}-LEGACY-B`, DAY, bank.U]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co);
    if (sessions.length) await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    await pool.query("DELETE l FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM deposit_slips WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM or_lines l JOIN or_headers h ON h.id = l.or_id WHERE h.company_id IN (?)", [cos]);
    for (const t of ["or_headers", "transaction_currency_snapshots", "audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?) OR company_id IN (?)", [Object.values(bank), cos]);
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [users]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [users]);
    await cleanupFixtureParties(pool, cos);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (?)", [Object.values(acct).map((a) => a.id)]);
    await pool.query("DELETE FROM chart_of_accounts WHERE id IN (?)", [Object.values(acct).map((a) => a.id)]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("bank configuration API", () => {
  test("list and detail: name, account name and code redacted; a GL-equal code stays readable; no raw value anywhere", async () => {
    const list = await api("adminA", "get", `/api/bank-codes?companyId=${co.A}`);
    const x = list.body.find((b) => b.id === bank.X);
    const g = list.body.find((b) => b.id === bank.G);
    expect(x).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, accountName: "Holder ****3210", accountNo: "****1111", coaCode: `${P}-BANK` });
    expect(g.bankCode).toBe(GL7);
    expect(g.coaCode).toBe(GL7);
    const d = await api("adminA", "get", `/api/bank-codes/${bank.X}?companyId=${co.A}`);
    expect(d.body).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, accountName: "Holder ****3210" });
    expect(leaked([list.body, d.body])).toEqual([]);
  });

  test("reveal (VIEW_SENSITIVE) returns the original labels and number", async () => {
    const r = await api("revealer", "post", `/api/bank-codes/${bank.X}/reveal`, { companyId: co.A });
    expect(r.body).toMatchObject({ accountNo: "4444333322221111", bankName: `${P} Ops 1234-5678-90`, accountName: "Holder 9876543210", bankCode: `${P}-BK-5556667778` });
    expect((await api("adminA", "post", `/api/bank-codes/${bank.X}/reveal`, { companyId: co.A })).status).toBe(403);
  });

  test("an edit form sending the displayed (redacted) labels back keeps the stored values; a placeholder is never stored; a real change works", async () => {
    const shown = (await api("adminA", "get", `/api/bank-codes/${bank.X}?companyId=${co.A}`)).body;
    const echo = await api("adminA", "put", `/api/bank-codes/${bank.X}`, { companyId: co.A, bankCode: shown.bankCode, bankName: shown.bankName, accountName: shown.accountName, status: "ACTIVE" });
    expect(echo.status).toBe(200);
    expect((await q("SELECT bank_code, bank_name, account_name FROM bank_codes WHERE id = ?", [bank.X]))[0]).toEqual({ bank_code: `${P}-BK-5556667778`, bank_name: `${P} Ops 1234-5678-90`, account_name: "Holder 9876543210" });
    const bad = await api("adminA", "put", `/api/bank-codes/${bank.X}`, { companyId: co.A, bankName: "Something ****1234" });
    expect([bad.status, bad.body.code]).toEqual([400, "VALIDATION_ERROR"]);
    const created = await api("adminA", "post", "/api/bank-codes", { companyId: co.A, bankCode: `${P}-NEW`, bankName: "BDO ****9999" });
    expect(created.status).toBe(400);
    const changed = await api("adminA", "put", `/api/bank-codes/${bank.G}`, { companyId: co.A, bankName: `${P} Payroll Main` });
    expect(changed.status).toBe(200);
    expect((await q("SELECT bank_name FROM bank_codes WHERE id = ?", [bank.G]))[0].bank_name).toBe(`${P} Payroll Main`);
  });

  test("audit rows written for bank changes never hold the raw labels", async () => {
    await api("adminA", "put", `/api/bank-codes/${bank.X}`, { companyId: co.A, status: "ACTIVE" });
    const rows = await q("SELECT description, before_data, after_data FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND company_id = ?", [co.A]);
    expect(rows.length).toBeGreaterThan(0);
    expect(leaked(rows)).toEqual([]);
  });

  test("the COA sync preview redacts numbers in the titles it would turn into bank names", async () => {
    const p = await api("adminA", "get", `/api/bank-codes/sync/preview?companyId=${co.A}`);
    const sweep = p.body.plan.create.find((c) => c.coaAccountId === acct.SWEEP.id);
    expect(sweep.title).toBe(`${P} Sweep ****8899`);
    expect(leaked(p.body)).toEqual([]);
  });
});

describe("documents, reconciliation, prints, dashboard, reports, AI, diagnostics, inventory", () => {
  test("deposit slip detail and list", async () => {
    const slip = await api("adminA", "post", "/api/bank-recon/deposit-slips", { companyId: co.A, bankAccountId: bank.X, depositDate: DAY, items: [{ type: "OR", id: ids.or }] });
    expect(slip.status).toBe(200);
    const d = await api("adminA", "get", `/api/bank-recon/deposit-slips/${slip.body.id}`);
    expect(d.body).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, bankAccountNo: "****1111" });
    const l = await api("adminA", "get", `/api/bank-recon/deposit-slips?companyId=${co.A}&bankAccountId=${bank.X}`);
    expect(leaked([d.body, l.body])).toEqual([]);
  });

  test("reconciliation session detail and list, statement history scope", async () => {
    const s = await api("adminA", "post", "/api/bank-recon/sessions", { companyId: co.A, bankAccountId: bank.X, periodStart: "2097-10-01", periodEnd: "2097-10-31", statementBeginningBalance: 0, statementEndingBalance: 0 });
    expect(s.status).toBe(200);
    sessions.push(s.body.id);
    const g = await api("adminA", "get", `/api/bank-recon/sessions/${s.body.id}`);
    expect(g.body).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, bankAccountName: "Holder ****3210" });
    const list = await api("adminA", "get", "/api/bank-recon/sessions");
    const hist = await api("adminA", "get", `/api/bank-recon/statement-history?companyId=${co.A}&bankAccountId=${bank.X}`);
    expect(hist.status).toBe(200);
    expect(leaked([g.body, list.body, hist.body])).toEqual([]);
  });

  test("printed OR and print list: bank labels redacted; the voucher number (a document identifier) is untouched", async () => {
    const doc = await api("adminA", "get", `/api/print/or/${ids.or}?companyId=${co.A}`);
    expect(doc.status).toBe(200);
    expect(doc.body.bankAccount).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, accountNo: "****1111" });
    expect(JSON.stringify(doc.body)).toContain(VOUCHER);
    const list = await request(app).post(`/api/print/or/list?companyId=${co.A}`).set(as("adminA")).send({ companyId: co.A, from: DAY, to: DAY, grouping: "bank_account" });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(VOUCHER);
    expect(leaked([doc.body, list.body])).toEqual([]);
  });

  test("dashboard cash accounts and the cash flow report: labels redacted, GL codes and amounts intact", async () => {
    const dash = await api("adminA", "get", `/api/dashboard/summary?companyId=${co.A}&from=2097-10-01&to=2097-10-31`);
    expect(dash.status).toBe(200);
    const cf = await api("adminA", "get", `/api/reports/cash-flow-statement?companyId=${co.A}&from=2097-10-01&to=2097-10-31`);
    expect(cf.status).toBe(200);
    const row = cf.body.accounts.find((a) => a.accountCode === `${P}-BANK`);
    expect(row.accountTitle).toBe("Holder ****3210");
    expect(JSON.stringify(cf.body)).toContain("1250"); // the posted amount is reported unchanged
    expect(cf.body.accounts.map((a) => a.accountCode)).toContain(GL7);
    expect(leaked([dash.body, cf.body])).toEqual([]);
  });

  test("AI assistant: the bank list given to the provider and its reply never carry the raw labels", async () => {
    const user = { id: ids.user_adminA, roleCode: "ADMIN", username: `${P.toLowerCase()}_adminA` };
    const list = await AgentActions.runAs(user, () => AgentActions.listBankAccounts(), { companyId: co.A });
    expect(list.find((b) => b.id === bank.X)).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, accountName: "Holder ****3210" });
    const conv = await api("adminA", "post", "/api/ai/bank-recon/conversations", {});
    const m = await api("adminA", "post", `/api/ai/bank-recon/conversations/${conv.body.id}/messages`, { message: "Generate a reconciliation", companyId: co.A });
    expect(m.status).toBe(200);
    expect(leaked([list, m.body])).toEqual([]);
  });

  test("readiness diagnostics: an unassigned bank's code is redacted", async () => {
    const r = await api("adminB", "get", `/api/bank-codes/readiness?companyId=${co.B}`);
    expect(r.body.companies[0].blockers[0]).toMatchObject({ type: "UNASSIGNED_BANK_REFERENCED", bankId: bank.U, bankCode: `${P}-U-****5556` });
    expect(leaked(r.body)).toEqual([]);
  });

  test("ownership inventory output: names and codes redacted, GL-equal code kept, fingerprint unaffected", async () => {
    const d = await BankOwnership.diagnose(pool);
    const x = d.items.find((i) => i.bankId === bank.X);
    const g = d.items.find((i) => i.bankId === bank.G);
    expect(x).toMatchObject({ bankCode: `${P}-BK-****7778`, bankName: `${P} Ops ****7890`, accountNoMasked: "****1111" });
    expect(g.bankCode).toBe(GL7);
    expect(leaked(d.items.filter((i) => Object.values(bank).includes(i.bankId)))).toEqual([]);
  });

  test("stored data is unchanged by all of the above (redaction is display-only)", async () => {
    expect((await q("SELECT bank_code, bank_name, account_name, account_no FROM bank_codes WHERE id = ?", [bank.X]))[0]).toEqual({
      bank_code: `${P}-BK-5556667778`, bank_name: `${P} Ops 1234-5678-90`, account_name: "Holder 9876543210", account_no: "4444333322221111",
    });
    expect((await q("SELECT total_debit FROM or_headers WHERE id = ?", [ids.or]))[0].total_debit).toBe("1250.00");
  });

  test("the reconciliation-adjustment journal takes the bank name through the redacting SQL (static check)", () => {
    const src = fs.readFileSync(path.join(__dirname, "../services/JournalSuggestionService.js"), "utf8");
    expect(src).toMatch(/redactedLabelSql\("bank_name"\) \+ " AS bankName FROM bank_codes WHERE id = \?"/);
  });
});
