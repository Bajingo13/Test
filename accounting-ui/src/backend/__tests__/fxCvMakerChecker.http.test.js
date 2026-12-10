// Phase 4F.2C - foreign-currency CV Maker-Checker compatibility.
//   * the realized FX of a foreign-currency CV is computed by the server when
//     the Draft is SAVED (same code as posting): the content the checker posts
//     is the content the maker prepared, fingerprint unchanged and complete
//   * an independent checker posts the unchanged Draft; the maker cannot
//   * a changed allocation or exchange rate is refused at posting (409); the
//     maker re-saves; a missing FX account is a clear 422 at posting
//   * no duplicate FX line when the form re-sends a Draft's stored lines
//   * domestic CVs, competing Drafts, bulk posting, isolation and Commit A
//     history unchanged
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-FXC-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-FXC-";
const TODAY = AccountingPeriodService.toDateOnly(new Date());
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const D = { apv: shift(TODAY, -30), cv: shift(TODAY, -8), start: shift(TODAY, -40) };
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
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', ?, ?)", [`${P}${key}`, title || `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function supplier(tag, company = "A") {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co[company], `${P}${tag}-${++seq}`, `${P}${tag}-${seq}`]);
  return { id: r.insertId, name: `${P}${tag}-${seq}` };
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });
function apvBody(s, amount, { date = D.apv, company = "A", branchId = br[`${company}1`], currency } = {}) {
  const n = `${P}APV-${++seq}`;
  return { voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-FXC", status: "Draft",
    supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: currency || { companyId: co[company] }, branchId };
}
function cvBody(s, apps, { date = D.cv, company = "A", branchId = br[`${company}1`], currency } = {}) {
  const total = round(apps.reduce((t, a) => t + a.amount, 0));
  const n = `${P}CV-${++seq}`;
  return { voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-FXC", status: "Draft", paymentMethod: "Cash", bankAccountId: bank.K1,
    payeeId: s.id, payeeName: s.name, lines: [L("AP", total, 0), L("K1", 0, total)], totalDebit: total, totalCredit: total,
    apvApplications: apps.map((a) => ({ sourceType: a.sourceType || "APV", sourceId: a.sourceId, amount: a.amount, applicationDate: date })),
    currency: currency || { companyId: co[company] }, branchId };
}
async function draft(path, body, who = "maker") {
  const c = await request(app).post(path).set(as(who)).send(body);
  if (c.status !== 200) throw new Error(`${path} draft ${c.status} ${JSON.stringify(c.body)}`);
  return c.body.id;
}
const postDoc = (path, id, body, who = "checker") => request(app).put(`${path}/${id}`).set(as(who)).send({ ...body, status: "Posted" });
async function postedApv(s, amount, opts) {
  const b = apvBody(s, amount, opts);
  const id = await draft("/api/apv", b);
  const p = await postDoc("/api/apv", id, b);
  if (p.status !== 200) throw new Error(`apv post ${p.status} ${JSON.stringify(p.body)}`);
  return id;
}
async function draftCv(s, apps, opts, who = "maker") { const b = cvBody(s, apps, opts); return { id: await draft("/api/cv", b, who), body: b }; }
async function postedCv(s, apps, opts) {
  const d = await draftCv(s, apps, opts);
  const p = await postDoc("/api/cv", d.id, d.body);
  if (p.status !== 200) throw new Error(`cv post ${p.status} ${JSON.stringify(p.body)}`);
  return d.id;
}
async function beginning(s, amount, { paid = 0, company = "A" } = {}) {
  const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', ?, 'PHP', 'PHILIPPINE PESO', 'UAT-FXC', 'Posted')", [co[company], br[`${company}1`], D.apv]);
  const [l] = await pool.query(
    `INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_code, party_name, account_id, account_code, account_title, reference_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    [h.insertId, s.id, s.name, s.name, acc.AP.id, acc.AP.code, acc.AP.code, `${P}BB-${++seq}`, D.apv, D.apv, amount, amount - paid, paid, paid > 0 ? "Partially Paid" : "Unpaid"]);
  return l.insertId;
}
const apvState = async (id) => {
  const h = await one("SELECT paid_amount, balance_amount, payment_status FROM apv_headers WHERE id = ?", [id]);
  return { paid: round(h.paid_amount), balance: round(h.balance_amount), status: h.payment_status };
};
const bbState = async (id) => {
  const l = await one("SELECT paid_amount, balance_amount, status FROM arap_beginning_balance_lines WHERE id = ?", [id]);
  return { paid: round(l.paid_amount), balance: round(l.balance_amount), status: l.status };
};
const unpaidListed = async (s, apvId) => {
  const r = await request(app).get(`/api/apv/unpaid?supplierId=${s.id}&companyId=${co.A}`).set(as("checker"));
  const row = (Array.isArray(r.body) ? r.body : r.body.rows || []).find((x) => Number(x.id) === apvId);
  return row ? round(row.balanceAmount) : null;
};
const get = async (url) => { const r = await request(app).get(url).set(as("checker")); if (r.status !== 200) throw new Error(`${url} ${r.status}`); return r.body; };
const agingTotal = async (s, asOf) => round((await get(`/api/reports/ap-aging?asOf=${asOf}&partyId=${s.id}&companyId=${co.A}`)).rows.reduce((t, r) => t + Number(r.baseBalance), 0));
const stmtEnd = async (s, to) => round((await get(`/api/reports/ap-statement-of-accounts?partyId=${s.id}&from=${D.start}&to=${to}&companyId=${co.A}`)).endingBalance);
async function payablesEnd(s) {
  const b = await get(`/api/reports/ap-payables-and-payments?partyId=${s.id}&from=${D.start}&to=${TODAY}&companyId=${co.A}`);
  return round(b.suppliers.find((x) => Number(x.partyId) === s.id).endingPayable);
}

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B", "C"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  for (const code of ["A1", "A2"]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${code}`, `${P}${code}`]))[0].insertId;
  br.C1 = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.C, `${P}C1`, `${P}C1`]))[0].insertId; // the repair test only
  cur.USD = (await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "USD", currencyName: "US Dollar", currencySymbol: "$", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "MANUAL", isBaseCurrency: false, companyId: co.A })).id;
  await mkUser("maker", "ACCOUNTANT", [co.A, co.C], [br.A1, br.A2, br.C1]);
  await mkUser("noPost", "ACCOUNTANT", [co.A], [br.A1]);
  await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 0, 'UAT-FXC' FROM permissions WHERE module_key = 'POSTING' AND action = 'POST'", [usr.noPost.id]);
  await mkUser("acct2", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await mkUser("checker", "ADMIN", [co.A, co.C]);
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
  // USD: APVs dated D.apv carry 56; CVs dated D.cv pay at 58 (a realized FX loss on a payable)
  await rate(56, shift(D.apv, -1));
  await rate(58, shift(D.cv, -1));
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
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

// ---- Phase 4F.2C helpers ----
const usd = (date) => ({ companyId: co.A, currencyId: cur.USD, rateDate: date });
const rate = (r, effectiveDate) => CurrencyService.recordRate({ id: usr.checker.id, roleCode: "ADMIN" }, cur.USD, { rateMode: "MANUAL", rate: r, effectiveDate });
const linesOf = async (cvId) => (await q("SELECT account_id, account_code, account_title, particulars, debit, credit, foreign_debit, foreign_credit FROM cv_lines WHERE cv_id = ? ORDER BY id", [cvId]))
  .map((l) => [l.account_code, round(l.debit), round(l.credit), l.particulars]);
const fxLines = async (cvId) => (await linesOf(cvId)).filter((l) => /^Realized Foreign Exchange/.test(l[3]));
const header = async (cvId) => one("SELECT status, total_debit, total_credit, created_by, updated_by, posted_by FROM cv_headers WHERE id = ?", [cvId]);
const auditCount = async (cvId, action) => Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE entity_type = 'CV' AND entity_id = ? AND action = ?", [cvId, action])).n);
// What the CV form re-sends for a saved Draft: its stored lines, each amount
// as `foreignDebit ?? debit` (a realized-FX line has no foreign amount, so it
// comes back with its BASE amount - the server must drop it, never convert it).
async function uiResend(cvId, body) {
  const r = await request(app).get(`/api/cv/${cvId}?companyId=${co.A}`).set(as("checker"));
  if (r.status !== 200) throw new Error(`get cv ${r.status}`);
  const lines = r.body.lines.map((l) => ({
    accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars,
    debit: Number(l.foreignDebit ?? l.debit) || 0, credit: Number(l.foreignCredit ?? l.credit) || 0,
  }));
  return { ...body, lines };
}

describe("Phase 4F.2C - bulk posting (runs first: it posts every eligible Draft of the company)", () => {
  test("FXC-1 bulk posting still skips a foreign-currency CV with a realized FX difference (reported); a domestic Draft posts", async () => {
    const s = await supplier("B1");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const fx = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const sd = await supplier("B2");
    const ad = await postedApv(sd, 70);
    const dom = await draftCv(sd, [{ sourceId: ad, amount: 70 }]);
    const r = await request(app).post("/api/posting/post").set(as("checker")).send({ scope: "ap", companyId: co.A });
    expect(r.status).toBe(200);
    expect(r.body.blockedCount).toBe(1);
    expect((await header(fx.id)).status).toBe("Draft");
    expect((await header(dom.id)).status).toBe("Posted");
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
    expect(await apvState(ad)).toEqual({ paid: 70, balance: 0, status: "Paid" });
    // the skipped FX Draft is then posted individually by the checker
    const p = await postDoc("/api/cv", fx.id, fx.body);
    expect(p.status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 5600, balance: 0, status: "Paid" });
  });
});

describe("Phase 4F.2C - the Draft carries its realized FX", () => {
  test("FXC-2 the maker's Draft holds the realized FX computed by the server: AP at the APV's rate, loss line, balanced; nothing settled, no posting audit", async () => {
    const s = await supplier("F2");
    const a = await postedApv(s, 100, { currency: usd(D.apv) }); // 100 USD @ 56 = 5,600
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) }); // paid @ 58 = 5,800
    expect(await linesOf(d.id)).toEqual([
      [acc.AP.code, 5600, 0, "x"],
      [acc.K1.code, 0, 5800, "x"],
      [acc.FXL.code, 200, 0, "Realized Foreign Exchange Loss"],
    ]);
    const h = await header(d.id);
    expect([round(h.total_debit), round(h.total_credit), h.status]).toEqual([5800, 5800, "Draft"]);
    const ta = await one("SELECT fx_difference, fx_direction, fx_account_id FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [d.id]);
    expect([round(ta.fx_difference), ta.fx_direction, ta.fx_account_id]).toEqual([200, "REALIZED_LOSS", acc.FXL.id]);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
    expect(await auditCount(d.id, "FOREIGN_SETTLEMENT_POSTED")).toBe(0);
  });

  test("FXC-3 an independent checker posts the unchanged Draft: same content, one FX line, balanced, APV settled, maker attribution kept", async () => {
    const s = await supplier("F3");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const drafted = await linesOf(d.id);
    const p = await postDoc("/api/cv", d.id, d.body);
    expect(p.status).toBe(200);
    expect(await linesOf(d.id)).toEqual(drafted);
    expect(await fxLines(d.id)).toHaveLength(1);
    const h = await header(d.id);
    expect([h.status, round(h.total_debit), round(h.total_credit)]).toEqual(["Posted", 5800, 5800]);
    expect([h.created_by, h.updated_by, h.posted_by]).toEqual([usr.maker.id, usr.maker.id, usr.checker.id]);
    expect(await apvState(a)).toEqual({ paid: 5600, balance: 0, status: "Paid" });
    expect(await auditCount(d.id, "FOREIGN_SETTLEMENT_POSTED")).toBe(1);
  });

  test("FXC-4 posting from the form's re-sent lines (the stored FX line comes back at its base amount) posts the same content - never a second FX line", async () => {
    const s = await supplier("F4");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const drafted = await linesOf(d.id);
    // the maker re-saves the Draft from the form twice - still exactly one FX line
    for (let i = 0; i < 2; i++) {
      const again = await request(app).put(`/api/cv/${d.id}`).set(as("maker")).send(await uiResend(d.id, d.body));
      expect(again.status).toBe(200);
      expect(await linesOf(d.id)).toEqual(drafted);
    }
    const p = await request(app).put(`/api/cv/${d.id}`).set(as("checker")).send({ ...(await uiResend(d.id, d.body)), status: "Posted" });
    expect(p.status).toBe(200);
    expect(await linesOf(d.id)).toEqual(drafted);
    expect(await fxLines(d.id)).toHaveLength(1);
  });

  test("FXC-5 realized FX GAIN, partial payment: gain line credited, AP at the source rate, balanced; posting settles exactly the base carried", async () => {
    const dg = shift(TODAY, -20);
    await rate(61, shift(dg, -1));
    const s = await supplier("F5");
    const a = await postedApv(s, 100, { currency: usd(dg), date: dg }); // 100 USD @ 61 = 6,100
    const d = await draftCv(s, [{ sourceId: a, amount: 40 }], { currency: usd(D.cv) }); // 40 USD @ 58 = 2,320 vs 2,440 carried
    expect(await linesOf(d.id)).toEqual([
      [acc.AP.code, 2440, 0, "x"],
      [acc.K1.code, 0, 2320, "x"],
      [acc.FXG.code, 0, 120, "Realized Foreign Exchange Gain"],
    ]);
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 2440, balance: 3660, status: "Partially Paid" });
    const t = await one("SELECT SUM(debit) d, SUM(credit) c FROM cv_lines WHERE cv_id = ?", [d.id]);
    expect(round(t.d)).toBe(round(t.c));
  });
});

describe("Phase 4F.2C - Maker-Checker is unchanged", () => {
  test("FXC-6 the maker cannot self-post the FX Draft; nothing changes", async () => {
    const s = await supplier("F6");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const drafted = await linesOf(d.id);
    const p = await postDoc("/api/cv", d.id, d.body, "maker");
    expect([p.status, p.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    expect(await linesOf(d.id)).toEqual(drafted);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
  });

  test("FXC-7 a changed FX amount (different allocation) is refused at posting: 409 POSTING_CONTENT_CHANGED, the Draft is untouched", async () => {
    const s = await supplier("F7");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 40 }], { currency: usd(D.cv) });
    const drafted = await linesOf(d.id);
    const changed = { ...cvBody(s, [{ sourceId: a, amount: 60 }], { currency: usd(D.cv) }), voucherNo: d.body.voucherNo };
    const p = await postDoc("/api/cv", d.id, changed);
    expect([p.status, p.body.code]).toEqual([409, "POSTING_CONTENT_CHANGED"]);
    expect(await linesOf(d.id)).toEqual(drafted);
    expect((await header(d.id)).status).toBe("Draft");
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
  });

  test("FXC-8 exchange rates: a newer rate never silently changes the Draft; a checker's refresh is refused; the maker refreshes and re-saves, then it posts", async () => {
    const dc = shift(TODAY, -4);
    const s = await supplier("F8");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(dc), date: dc }); // 58 (latest on or before dc)
    expect(await fxLines(d.id)).toEqual([[acc.FXL.code, 200, 0, "Realized Foreign Exchange Loss"]]);
    await rate(60, dc); // a newer rate for the CV date
    const refreshed = await postDoc("/api/cv", d.id, { ...d.body, currency: { ...usd(dc), isRefresh: true } });
    expect([refreshed.status, refreshed.body.code]).toEqual([409, "POSTING_CONTENT_CHANGED"]);
    expect(await fxLines(d.id)).toEqual([[acc.FXL.code, 200, 0, "Realized Foreign Exchange Loss"]]);
    // the maker refreshes the rate and re-saves - the server recomputes the realized FX
    const resave = await request(app).put(`/api/cv/${d.id}`).set(as("maker")).send({ ...d.body, currency: { ...usd(dc), isRefresh: true } });
    expect(resave.status).toBe(200);
    expect(await linesOf(d.id)).toEqual([
      [acc.AP.code, 5600, 0, "x"],
      [acc.K1.code, 0, 6000, "x"],
      [acc.FXL.code, 400, 0, "Realized Foreign Exchange Loss"],
    ]);
    // the checker posts the re-saved Draft unchanged (stored rate kept)
    const p = await postDoc("/api/cv", d.id, d.body);
    expect(p.status).toBe(200);
    expect(await fxLines(d.id)).toEqual([[acc.FXL.code, 400, 0, "Realized Foreign Exchange Loss"]]);
    expect(await apvState(a)).toEqual({ paid: 5600, balance: 0, status: "Paid" });
  });

  test("FXC-9 missing FX configuration: the Draft saves without realized FX; posting is a clear 422; once configured the stale Draft is refused (409) until the maker re-saves it", async () => {
    const s = await supplier("F9");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    await pool.query("UPDATE company_fx_accounts SET realized_fx_loss_account_id = NULL WHERE company_id = ?", [co.A]);
    let d;
    try {
      d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
      expect(await linesOf(d.id)).toEqual([[acc.AP.code, 5800, 0, "x"], [acc.K1.code, 0, 5800, "x"]]);
      const missing = await postDoc("/api/cv", d.id, d.body);
      expect(missing.status).toBe(422);
      expect(missing.body.message).toMatch(/Realized FX Loss account is not configured/);
      expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
    } finally {
      await pool.query("UPDATE company_fx_accounts SET realized_fx_loss_account_id = ? WHERE company_id = ?", [acc.FXL.id, co.A]);
    }
    const stale = await postDoc("/api/cv", d.id, d.body);
    expect([stale.status, stale.body.code]).toEqual([409, "POSTING_CONTENT_CHANGED"]);
    expect(await linesOf(d.id)).toEqual([[acc.AP.code, 5800, 0, "x"], [acc.K1.code, 0, 5800, "x"]]);
    expect((await request(app).put(`/api/cv/${d.id}`).set(as("maker")).send(d.body)).status).toBe(200);
    expect(await fxLines(d.id)).toEqual([[acc.FXL.code, 200, 0, "Realized Foreign Exchange Loss"]]);
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 5600, balance: 0, status: "Paid" });
  });
});

describe("Phase 4F.2C - unchanged behaviour around it", () => {
  test("FXC-10 a domestic CV is unchanged: no FX line, posts by the checker", async () => {
    const s = await supplier("F10");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    expect(await linesOf(d.id)).toEqual([[acc.AP.code, 100, 0, "x"], [acc.K1.code, 0, 100, "x"]]);
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await linesOf(d.id)).toEqual([[acc.AP.code, 100, 0, "x"], [acc.K1.code, 0, 100, "x"]]);
    expect(await apvState(a)).toEqual({ paid: 100, balance: 0, status: "Paid" });
  });

  test("FXC-11 competing FX Drafts: only the first posted settles; the second is refused cleanly and gains no FX line", async () => {
    const s = await supplier("F11");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d1 = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const d2 = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const before2 = await linesOf(d2.id);
    expect((await postDoc("/api/cv", d1.id, d1.body)).status).toBe(200);
    const p2 = await postDoc("/api/cv", d2.id, d2.body);
    expect(p2.status).toBe(400);
    expect(await linesOf(d2.id)).toEqual(before2);
    expect((await header(d2.id)).status).toBe("Draft");
    expect(await apvState(a)).toEqual({ paid: 5600, balance: 0, status: "Paid" });
  });

  test("FXC-12 another company cannot post the FX Draft", async () => {
    const s = await supplier("F12");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    const x = await postDoc("/api/cv", d.id, d.body, "adminB");
    expect([403, 404]).toContain(x.status);
    expect((await header(d.id)).status).toBe("Draft");
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
  });

  test("FXC-13 Commit A: reversing a posted FX CV archives its application once and reopens the APV", async () => {
    const s = await supplier("F13");
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) });
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    const rv = await request(app).post(`/api/cv/${d.id}/reverse`).set(as("checker2")).send({ reason: "UAT-FXC", companyId: co.A });
    expect(rv.status).toBe(200);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_application_history WHERE applied_id = ?", [d.id])).n)).toBe(1);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
  });
});
