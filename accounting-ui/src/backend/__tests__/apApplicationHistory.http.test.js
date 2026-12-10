// Phase 4F.2B Commit A - historical payment applications.
//   * a CV REVERSAL archives every payment application it removes (all
//     fields, company / branch, reversing JV, reversal date) in the same
//     transaction, before deleting the live row; Void and Cancel archive nothing
//   * AP Aging (and so AP Overdue and Dashboard payables) as of a date BEFORE
//     the reversal still sees the payment; on / after it the APV is open again;
//     current-date figures are unchanged; nothing is counted twice
//   * AP Payables & Payments uses the archived rows (exact) instead of the
//     Phase 4F.2A reconstruction, never both
//   * concurrency, rollback, duplicate prevention, isolation, Maker-Checker
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-AAH-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { resolveDatabaseConfig } = require("../config/database");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-AAH-";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const D = { apv: shift(TODAY, -30), cv: shift(TODAY, -8), early: shift(TODAY, -5), before: shift(TODAY, -1), later: shift(TODAY, 3), start: shift(TODAY, -40) };
const ids = { companies: [], users: [], banks: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {}, cur = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const round = (n) => Math.round(Number(n) * 100) / 100;
async function mkUser(tag, roleCode, companies, branches = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, flag, title) {
  // realized FX locates the settlement line by an account title containing "payable"
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', ?, ?)", [`${P}${key}`, title || `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function supplier(tag, company = "A") {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co[company], `${P}${tag}-${++seq}`, `${P}${tag}-${seq}`]);
  return { id: r.insertId, name: `${P}${tag}-${seq}` };
}
const L = (key, debit, credit, fd, fc) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit, ...(fd !== undefined ? { foreignDebit: fd, foreignCredit: fc } : {}) });
// Maker (ACCOUNTANT) drafts, checker (ADMIN) posts - Maker-Checker enforced.
async function makeAndPost(path_, body) {
  const c = await request(app).post(path_).set(as("maker")).send(body);
  if (c.status !== 200) throw new Error(`${path_} draft ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`${path_}/${c.body.id}`).set(as("checker")).send({ ...body, status: "Posted" });
  if (p.status !== 200) throw new Error(`${path_} post ${p.status} ${JSON.stringify(p.body)}`);
  return c.body.id;
}
function apvBody(s, amount, { date = D.apv, branchId = br.A1, currency } = {}) {
  const n = `${P}APV-${++seq}`;
  return { voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-AAH", status: "Draft",
    supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: currency || { companyId: co.A }, branchId };
}
const apv = (s, amount, opts) => makeAndPost("/api/apv", apvBody(s, amount, opts));
function cvBody(s, apps, { date = D.cv, branchId = br.A1, currency } = {}) {
  const total = round(apps.reduce((t, a) => t + a.amount, 0));
  const n = `${P}CV-${++seq}`;
  return { voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-AAH", status: "Draft", paymentMethod: "Cash", bankAccountId: bank.K1,
    payeeId: s.id, payeeName: s.name, lines: [L("AP", total, 0), L("K1", 0, total)], totalDebit: total, totalCredit: total,
    apvApplications: apps.map((a) => ({ sourceType: a.sourceType || "APV", sourceId: a.sourceId, amount: a.amount, applicationDate: date })),
    currency: currency || { companyId: co.A }, branchId };
}
const cv = (s, apps, opts) => makeAndPost("/api/cv", cvBody(s, apps, opts));
const act = (who, id, action) => request(app).post(`/api/cv/${id}/${action}`).set(as(who)).send({ reason: `UAT-AAH ${action}`, companyId: co.A });
async function beginning(s, amount) {
  const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', ?, 'PHP', 'PHILIPPINE PESO', 'UAT-AAH', 'Posted')", [co.A, br.A1, D.apv]);
  const [l] = await pool.query(
    `INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_code, party_name, account_id, account_code, account_title, reference_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 'Unpaid')`,
    [h.insertId, s.id, s.name, s.name, acc.AP.id, acc.AP.code, acc.AP.code, `${P}BB-${++seq}`, D.apv, D.apv, amount, amount]);
  return l.insertId;
}
const APP_COLS = "id, source_type, source_id, applied_type, applied_id, amount, DATE_FORMAT(application_date, '%Y-%m-%d') application_date, source_currency_code, payment_currency_code, foreign_amount_applied, source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount, fx_difference, fx_direction, fx_account_id, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') created_at";
const live = (cvId) => q(`SELECT ${APP_COLS} FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ? ORDER BY id`, [cvId]);
const history = (cvId) => q(`SELECT original_application_id id, source_type, source_id, applied_type, applied_id, amount, DATE_FORMAT(application_date, '%Y-%m-%d') application_date, source_currency_code, payment_currency_code, foreign_amount_applied, source_exchange_rate, payment_exchange_rate, source_base_amount, payment_base_amount, fx_difference, fx_direction, fx_account_id, DATE_FORMAT(application_created_at, '%Y-%m-%d %H:%i:%s') created_at,
  company_id, branch_id, unwind_type, DATE_FORMAT(effective_until, '%Y-%m-%d') effective_until, reversal_jv_id, unwound_by FROM transaction_application_history WHERE applied_type = 'CV' AND applied_id = ? ORDER BY original_application_id`, [cvId]);
const get = async (url, who = "checker") => {
  const r = await request(app).get(url).set(as(who));
  if (r.status !== 200) throw new Error(`${url} ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
};
const bq = (branch) => (branch ? `&branch=${branch}` : "");
const aging = async (s, asOf, branch) => (await get(`/api/reports/ap-aging?asOf=${asOf}&partyId=${s.id}&companyId=${co.A}${bq(branch)}`)).rows.map((r) => [r.sourceType, r.sourceId, round(r.baseBalance)]);
const agingTotal = async (s, asOf, branch) => round((await aging(s, asOf, branch)).reduce((t, r) => t + r[2], 0));
const overdue = async (s, asOf) => (await get(`/api/reports/ap-overdue-accounts?asOf=${asOf}&partyId=${s.id}&companyId=${co.A}`)).rows.map((r) => round(r.baseBalance));
async function dashboardPayable(s, to) {
  const d = await get(`/api/dashboard/summary?from=${shift(to, -60)}&to=${to}&companyId=${co.A}`);
  const found = [];
  const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") { if (Number(x.partyId) === s.id && "balance" in x) found.push(round(x.balance)); Object.values(x).forEach(walk); } };
  walk(d.sections.payables);
  return found[0] ?? 0;
}
const stmtEnd = async (s, to) => round((await get(`/api/reports/ap-statement-of-accounts?partyId=${s.id}&from=${D.start}&to=${to}&companyId=${co.A}`)).endingBalance);
async function payables(s, from, to) {
  const b = await get(`/api/reports/ap-payables-and-payments?partyId=${s.id}&from=${from}&to=${to}&companyId=${co.A}`);
  const r = b.suppliers.find((x) => Number(x.partyId) === s.id);
  return { begin: round(r.beginningPayable), payables: round(r.payables), payments: round(r.payments), end: round(r.endingPayable) };
}
// AP Aging (open documents) agrees with the AP Statement (party balance) as of each date.
async function expectAgingMatchesStatement(s, dates) {
  for (const d of dates) expect([d, await agingTotal(s, d)]).toEqual([d, await stmtEnd(s, d)]);
}

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
  }
  for (const code of ["A1", "A2"]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${code}`, `${P}${code}`]))[0].insertId;
  br.B1 = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.B, `${P}B1`, `${P}B1`]))[0].insertId;
  for (const tag of ["A", "B"]) {
    cur[`PHP${tag}`] = (await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co[tag] })).id;
  }
  cur.USD = (await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "USD", currencyName: "US Dollar", currencySymbol: "$", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "MANUAL", isBaseCurrency: false, companyId: co.A })).id;
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await mkUser("acct2", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("checker2", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B]);
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("AP", "LIABILITY", "AP CODE", `${P}Accounts Payable`);
  await mkAccount("K1", "ASSET", "BANK / CASH");
  await mkAccount("FXG", "INCOME");
  await mkAccount("FXL", "EXPENSE");
  await pool.query("INSERT INTO company_fx_accounts (company_id, realized_fx_gain_account_id, realized_fx_loss_account_id) VALUES (?, ?, ?)", [co.A, acc.FXG.id, acc.FXL.id]);
  const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, '0001', ?, ?, ?, 'ACTIVE')", [co.A, `${P}K1`, `${P}K1`, `${P}K1`, acc.K1.id, acc.K1.code]);
  bank.K1 = b.insertId; ids.banks.push(b.insertId);
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_application_history WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN cv_headers h ON h.id = ta.applied_id AND ta.applied_type = 'CV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]);
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]);
    }
    await pool.query("DELETE l FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM arap_beginning_balance_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["company_fx_accounts", "transaction_tax_entries", "transaction_currency_snapshots", "audit_logs", "general_libraries", "currency_rates"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks.concat(0)]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("settlement without reversal", () => {
  test("AAH-1 a Posted CV's full and partial settlement: aging as of any date reflects it; nothing is archived", async () => {
    const s = await supplier("S1");
    const a1 = await apv(s, 100);
    const a2 = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a1, amount: 100 }, { sourceId: a2, amount: 40 }]);
    expect(await aging(s, D.before)).toEqual([["APV", a2, 60]]);
    expect(await aging(s, TODAY)).toEqual([["APV", a2, 60]]);
    expect(await aging(s, shift(D.cv, -1))).toEqual([["APV", a1, 100], ["APV", a2, 100]]);
    expect(await history(c)).toEqual([]);
    await expectAgingMatchesStatement(s, [shift(D.cv, -1), D.before, TODAY]);
  });
});

describe("CV reversal archives its applications", () => {
  test("AAH-2 full payment reversed: every field archived exactly (company, branch, JV, reversal date), live rows gone; aging / overdue / dashboard keep the payment before the reversal date and drop it from it on; statement agrees", async () => {
    const s = await supplier("S2");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const before = { agingEarly: await aging(s, D.early), agingBefore: await aging(s, D.before), overdueBefore: await overdue(s, D.before), dashBefore: await dashboardPayable(s, D.before) };
    const rows = await live(c);
    expect(rows).toHaveLength(1);
    const r = await act("checker2", c, "reverse");
    expect([r.status, r.body.archivedApplications]).toEqual([200, 1]);
    expect(await live(c)).toEqual([]);
    const h = await history(c);
    expect(h).toEqual(rows.map((x) => ({ ...x, company_id: co.A, branch_id: br.A1, unwind_type: "REVERSE", effective_until: TODAY, reversal_jv_id: r.body.reversalJvId, unwound_by: usr.checker2.id })));
    // historical as-of dates are not rewritten
    expect(await aging(s, D.early)).toEqual(before.agingEarly);
    expect(await aging(s, D.before)).toEqual(before.agingBefore);
    expect(before.agingBefore).toEqual([]);
    expect(await overdue(s, D.before)).toEqual(before.overdueBefore);
    expect(await dashboardPayable(s, D.before)).toBe(before.dashBefore);
    // on / after the reversal date the APV is open again
    expect(await aging(s, TODAY)).toEqual([["APV", a, 100]]);
    expect(await aging(s, D.later)).toEqual([["APV", a, 100]]);
    expect(await overdue(s, TODAY)).toEqual([100]);
    expect(await dashboardPayable(s, TODAY)).toBe(100);
    await expectAgingMatchesStatement(s, [D.early, D.before, TODAY, D.later]);
    const audit = await one("SELECT after_data FROM audit_logs WHERE entity_type = 'CV' AND entity_id = ? AND action = 'REVERSE'", [c]);
    expect((typeof audit.after_data === "string" ? JSON.parse(audit.after_data) : audit.after_data).archivedApplications).toBe(1);
  });

  test("AAH-3 partial payment (40 of 100) reversed: 60 open before the reversal date, 100 from it", async () => {
    const s = await supplier("S3");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 40 }]);
    expect((await act("checker2", c, "reverse")).status).toBe(200);
    expect(await aging(s, D.before)).toEqual([["APV", a, 60]]);
    expect(await aging(s, TODAY)).toEqual([["APV", a, 100]]);
    await expectAgingMatchesStatement(s, [D.before, TODAY]);
  });

  test("AAH-4 one CV paying two APVs and an AP beginning balance (100 + 50 + 80): three archived rows; all paid before, all open from the reversal date", async () => {
    const s = await supplier("S4");
    const a1 = await apv(s, 100);
    const a2 = await apv(s, 50);
    const bb = await beginning(s, 80);
    const c = await cv(s, [{ sourceId: a1, amount: 100 }, { sourceId: a2, amount: 50 }, { sourceType: "AP_BEGINNING", sourceId: bb, amount: 80 }]);
    expect((await act("checker2", c, "reverse")).body.archivedApplications).toBe(3);
    expect((await history(c)).map((h) => [h.source_type, h.source_id, round(h.amount)])).toEqual([["APV", a1, 100], ["APV", a2, 50], ["AP_BEGINNING", bb, 80]]);
    expect(await agingTotal(s, D.before)).toBe(0);
    expect(await agingTotal(s, TODAY)).toBe(230);
    await expectAgingMatchesStatement(s, [D.before, TODAY]);
  });

  test("AAH-5 two CVs paying one APV (30 + 70), the 70 reversed: only its own row archived; 0 open before, 70 from the reversal date", async () => {
    const s = await supplier("S5");
    const a = await apv(s, 100);
    const c1 = await cv(s, [{ sourceId: a, amount: 30 }]);
    const c2 = await cv(s, [{ sourceId: a, amount: 70 }]);
    expect((await act("checker2", c2, "reverse")).status).toBe(200);
    expect((await history(c2)).map((h) => round(h.amount))).toEqual([70]);
    expect(await history(c1)).toEqual([]);
    expect(await live(c1)).toHaveLength(1);
    expect(await aging(s, D.before)).toEqual([]);
    expect(await aging(s, TODAY)).toEqual([["APV", a, 70]]);
    await expectAgingMatchesStatement(s, [D.before, TODAY]);
  });

  test("AAH-6 foreign currency (USD APV at 56, paid at 58 with realized FX): the archived row keeps the foreign amount, both rates, both base amounts and the FX difference / direction / account exactly", async () => {
    await CurrencyService.recordRate({ id: usr.checker.id, roleCode: "ADMIN" }, cur.USD, { rateMode: "MANUAL", rate: 56, effectiveDate: shift(D.apv, -1) });
    const s = await supplier("S6");
    const usd = (date) => ({ companyId: co.A, currencyId: cur.USD, rateDate: date });
    const a = await apv(s, 100, { currency: usd(D.apv) }); // lines in USD; the server derives the PHP base at 56
    await CurrencyService.recordRate({ id: usr.checker.id, roleCode: "ADMIN" }, cur.USD, { rateMode: "MANUAL", rate: 58, effectiveDate: shift(D.cv, -1) });
    // A Draft foreign CV with a rate difference cannot be saved today (pre-existing: the realized-FX
    // account is resolved only when posting) - so this one CV is posted directly, the Maker-Checker
    // bypass switched on for this single request only; the reversal below is checked as usual.
    process.env.POSTING_SOD_TEST_BYPASS = "1";
    let created;
    try {
      created = await request(app).post("/api/cv").set(as("checker")).send({ ...cvBody(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) }), status: "Posted" });
    } finally {
      process.env.POSTING_SOD_TEST_BYPASS = "0";
    }
    expect(created.status).toBe(200);
    const c = created.body.id; // paid in USD at 58: realized FX
    const rows = await live(c);
    expect(rows).toHaveLength(1);
    expect([rows[0].source_currency_code, rows[0].payment_currency_code, round(rows[0].foreign_amount_applied)]).toEqual(["USD", "USD", 100]);
    expect(Number(rows[0].source_exchange_rate)).toBe(56);
    expect(Number(rows[0].payment_exchange_rate)).toBe(58);
    expect(Math.abs(round(rows[0].fx_difference))).toBe(200);
    const r = await act("checker2", c, "reverse");
    expect(r.status).toBe(200);
    const h = await history(c);
    for (const k of Object.keys(rows[0])) expect([k, h[0][k]]).toEqual([k, rows[0][k]]);
    expect(await aging(s, D.before)).toEqual([]);
    expect((await aging(s, TODAY)).map((x) => x[1])).toEqual([a]);
  });
});

describe("void and cancel keep their semantics", () => {
  test("AAH-7 voiding a Posted CV and cancelling a Draft CV archive nothing (void = never happened: the APV is open at every date)", async () => {
    const s = await supplier("S7");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    expect((await act("checker2", c, "void")).status).toBe(200);
    expect(await history(c)).toEqual([]);
    expect(await aging(s, D.before)).toEqual([["APV", a, 100]]);
    const d = await request(app).post("/api/cv").set(as("maker")).send(cvBody(s, [{ sourceId: a, amount: 50 }]));
    expect(d.status).toBe(200);
    expect((await act("acct2", d.body.id, "cancel")).status).toBe(200);
    expect(await history(d.body.id)).toEqual([]);
  });
});

describe("concurrency, rollback and duplicates", () => {
  test.each([2, 5])("AAH-8 x%d simultaneous reversals: one succeeds; each application archived exactly once", async (n) => {
    const s = await supplier(`S8-${n}`);
    const a1 = await apv(s, 60);
    const a2 = await apv(s, 40);
    const c = await cv(s, [{ sourceId: a1, amount: 60 }, { sourceId: a2, amount: 40 }]);
    const results = await Promise.all(Array.from({ length: n }, (_, i) => act(i % 2 ? "checker" : "checker2", c, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect(["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"]).toContain(r.body.code);
    expect((await history(c)).map((h) => round(h.amount))).toEqual([60, 40]);
    expect(await live(c)).toEqual([]);
  });

  test("AAH-9 reverse and void at the same moment: exactly one wins; history exists only if the reversal won", async () => {
    for (let round_ = 0; round_ < 4; round_++) {
      const s = await supplier(`S9-${round_}`);
      const a = await apv(s, 100);
      const c = await cv(s, [{ sourceId: a, amount: 100 }]);
      const [r, v] = await Promise.all([act("checker2", c, "reverse"), act("checker", c, "void")]);
      expect([round_, [r.status, v.status].filter((x) => x === 200).length]).toEqual([round_, 1]);
      expect([round_, (await history(c)).length]).toEqual([round_, r.status === 200 ? 1 : 0]);
      expect(await live(c)).toEqual([]);
    }
  });

  test("AAH-10 a failed reversal rolls back completely (no JV, no history, live applications and APV payment intact); a duplicate archive is refused", async () => {
    const s = await supplier("S10");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const [row] = await live(c);
    // plant a history row for the same original application (a collision the unique key must refuse)
    await pool.query("INSERT INTO transaction_application_history (original_application_id, company_id, source_type, source_id, applied_type, applied_id, application_date, amount, unwind_type, effective_until) VALUES (?, ?, 'APV', ?, 'CV', ?, ?, 1, 'REVERSE', ?)",
      [row.id, co.A, a, c, D.cv, TODAY]);
    const r = await act("checker2", c, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "APPLICATION_ALREADY_ARCHIVED"]);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE source_module = 'CV_REVERSAL' AND source_reference_id = ?", [c])).n)).toBe(0);
    expect(await live(c)).toEqual([row]);
    expect((await history(c)).map((h) => round(h.amount))).toEqual([1]); // only the planted row
    expect(Number((await one("SELECT paid_amount FROM apv_headers WHERE id = ?", [a])).paid_amount)).toBe(100);
    expect(Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'CV' AND entity_id = ? AND action = 'REVERSE'", [c])).n)).toBe(0);
    await pool.query("DELETE FROM transaction_application_history WHERE applied_type = 'CV' AND applied_id = ?", [c]);
    expect((await act("checker2", c, "reverse")).status).toBe(200);
    expect((await history(c)).map((h) => round(h.amount))).toEqual([100]);
    // a second reversal is refused and archives nothing more
    const again = await act("checker", c, "reverse");
    expect([again.status, again.body.code]).toEqual([409, "TRANSACTION_ALREADY_REVERSED"]);
    expect(await history(c)).toHaveLength(1);
    await expect(pool.query("INSERT INTO transaction_application_history (original_application_id, company_id, source_type, source_id, applied_type, applied_id, application_date, amount, unwind_type, effective_until) VALUES (?, ?, 'APV', ?, 'CV', ?, ?, 1, 'REVERSE', ?)",
      [row.id, co.A, a, c, D.cv, TODAY])).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  });
});

describe("isolation and Maker-Checker", () => {
  test("AAH-11 company and branch: another company cannot reverse; a branch A2 CV's archived payment counts only in A2 / consolidated aging", async () => {
    const s = await supplier("S11");
    const a = await apv(s, 100, { branchId: br.A2 });
    const c = await cv(s, [{ sourceId: a, amount: 100 }], { branchId: br.A2 });
    const x = await request(app).post(`/api/cv/${c}/reverse`).set(as("adminB")).send({ reason: "UAT-AAH" });
    expect([403, 404]).toContain(x.status);
    expect(await history(c)).toEqual([]);
    expect((await act("checker2", c, "reverse")).status).toBe(200);
    expect((await history(c))[0].branch_id).toBe(br.A2);
    expect(await aging(s, D.before, br.A2)).toEqual([]);
    expect(await aging(s, TODAY, br.A2)).toEqual([["APV", a, 100]]);
    expect(await aging(s, D.before, br.A1)).toEqual([]);
    expect(await aging(s, TODAY, br.A1)).toEqual([]);
    expect(await aging(s, TODAY, "ALL")).toEqual([["APV", a, 100]]);
  });

  test("AAH-12 the CV's maker cannot reverse it (no history written); another authorized user can", async () => {
    const s = await supplier("S12");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const m = await act("maker", c, "reverse");
    expect([m.status, m.body.code]).toEqual([403, "SELF_REVERSAL_NOT_ALLOWED"]);
    expect(await history(c)).toEqual([]);
    expect(await live(c)).toHaveLength(1);
    expect((await act("acct2", c, "reverse")).status).toBe(200);
    expect(await history(c)).toHaveLength(1);
  });
});

describe("AP Payables & Payments", () => {
  test("AAH-13 uses the archived rows exactly - never together with the Phase 4F.2A reconstruction: the earlier period keeps 100, the reversal date restores it", async () => {
    const s = await supplier("S13");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const pre = await payables(s, D.start, D.before);
    expect((await act("checker2", c, "reverse")).status).toBe(200);
    expect(await payables(s, D.start, D.before)).toEqual(pre);
    expect(pre).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
    expect(await payables(s, TODAY, TODAY)).toEqual({ begin: 0, payables: 0, payments: -100, end: 100 });
    expect(await payables(s, D.start, TODAY)).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
    expect(await stmtEnd(s, TODAY)).toBe(100);
  });
});

describe("migration", () => {
  test("AAH-14 the history migration is registered, additive and idempotent (runs twice; table, unique keys and indexes as designed)", async () => {
    const { MIGRATION_ORDER } = require("../scripts/migrationOrder");
    const file = "phase4f2b_transaction_application_history_migration.sql";
    expect(MIGRATION_ORDER).toContain(file);
    const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", file), "utf8");
    const { environment, ...cfg } = resolveDatabaseConfig();
    const c = await mysql.createConnection({ ...cfg, multipleStatements: true });
    try {
      await c.query(sql);
      await c.query(sql);
    } finally {
      await c.end();
    }
    const idx = await q(`SELECT INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) cols FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_application_history' GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME`);
    expect(idx.map((r) => [r.INDEX_NAME, Number(r.NON_UNIQUE), r.cols])).toEqual([
      ["idx_tah_applied", 1, "applied_type,applied_id"],
      ["idx_tah_company_asof", 1, "company_id,effective_until,application_date"],
      ["idx_tah_source_asof", 1, "source_type,source_id,application_date,effective_until"],
      ["PRIMARY", 0, "id"],
      ["uq_tah_backfill", 0, "backfill_key"],
      ["uq_tah_original", 0, "original_application_id"],
    ]);
    const body = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(body).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE|INSERT|TRUNCATE)\b/i);
  });
});
