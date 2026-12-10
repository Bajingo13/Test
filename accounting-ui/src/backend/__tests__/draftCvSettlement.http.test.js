// Phase 4F.2B Commit B - a Draft CV never settles a payable.
//   * a Draft CV's applications are intended allocations: the APV / AP
//     beginning balance stays unpaid, listed, payable by another CV and
//     voidable; only a POSTED CV settles it
//   * posting (per document and bulk) re-validates the allocation against
//     what is still open: two competing Drafts can never both settle
//   * Maker-Checker (self-posting, fingerprint) unchanged; Commit A history
//     unchanged; foreign-currency Drafts save (Phase 4F.2C: with their realized FX)
//   * the one-time repair of stored balances written by the old behaviour is
//     correct and repeatable
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-DCS-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const Repair = require("../services/draftSettlementRepairService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-DCS-";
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
  return { voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-DCS", status: "Draft",
    supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: currency || { companyId: co[company] }, branchId };
}
function cvBody(s, apps, { date = D.cv, company = "A", branchId = br[`${company}1`], currency } = {}) {
  const total = round(apps.reduce((t, a) => t + a.amount, 0));
  const n = `${P}CV-${++seq}`;
  return { voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-DCS", status: "Draft", paymentMethod: "Cash", bankAccountId: company === "A" ? bank.K1 : bank[`K1${company}`],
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
  const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', ?, 'PHP', 'PHILIPPINE PESO', 'UAT-DCS', 'Posted')", [co[company], br[`${company}1`], D.apv]);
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
  await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 0, 'UAT-DCS' FROM permissions WHERE module_key = 'POSTING' AND action = 'POST'", [usr.noPost.id]);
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
  // C2.5-2B (FS-10): bank configurations are company-owned - companies B and C
  // each own their own K1 configuration on the same GL account.
  for (const tag of ["B", "C"]) {
    const [t] = await pool.query(
      "INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) SELECT ?, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status FROM bank_codes WHERE id = ?",
      [co[tag], bank.K1]);
    bank[`K1${tag}`] = t.insertId; ids.banks.push(t.insertId);
  }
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

describe("a Draft CV settles nothing", () => {
  test("DCS-1 a Draft by an ACCOUNTANT without posting authority leaves the APV Unpaid, listed, open in aging and payable by another CV; posting settles it", async () => {
    const s = await supplier("S1");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }], {});
    void d;
    const d1 = await request(app).post("/api/cv").set(as("noPost")).send(cvBody(s, [{ sourceId: a, amount: 100 }]));
    expect(d1.status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect(await unpaidListed(s, a)).toBe(100);
    expect(await agingTotal(s, TODAY)).toBe(100);
    const other = await request(app).post("/api/cv").set(as("acct2")).send(cvBody(s, [{ sourceId: a, amount: 1 }]));
    expect(other.status).toBe(200); // the payable is still open to another CV
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
  });

  test("DCS-2 a Draft CV leaves an AP beginning balance unpaid; posting settles it; a partially paid imported line keeps its imported paid amount", async () => {
    const s = await supplier("S2");
    const bb = await beginning(s, 80, { paid: 10 }); // imported: 10 already paid in the previous system
    const d = await draftCv(s, [{ sourceType: "AP_BEGINNING", sourceId: bb, amount: 30 }]);
    expect(await bbState(bb)).toEqual({ paid: 10, balance: 70, status: "Partially Paid" });
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await bbState(bb)).toEqual({ paid: 40, balance: 40, status: "Partially Paid" });
  });

  test("DCS-3 cancelling a Draft changes nothing (it never settled); cancelling never over-restores", async () => {
    const s = await supplier("S3");
    const a = await postedApv(s, 100);
    const bb = await beginning(s, 50);
    const d = await draftCv(s, [{ sourceId: a, amount: 60 }, { sourceType: "AP_BEGINNING", sourceId: bb, amount: 50 }]);
    expect((await request(app).post(`/api/cv/${d.id}/cancel`).set(as("acct2")).send({ reason: "UAT-DCS" })).status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect(await bbState(bb)).toEqual({ paid: 0, balance: 50, status: "Unpaid" });
  });

  test("DCS-4 editing a Draft moves only its intended allocation; nothing is settled until posting", async () => {
    const s = await supplier("S4");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    const e = await request(app).put(`/api/cv/${d.id}`).set(as("maker")).send({ ...cvBody(s, [{ sourceId: a, amount: 30 }]), voucherNo: d.body.voucherNo });
    expect(e.status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect(Number((await one("SELECT SUM(amount) n FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [d.id])).n)).toBe(30);
  });
});

describe("posting settles and re-validates", () => {
  test("DCS-5 partial payments, one CV paying two APVs, two CVs paying one APV", async () => {
    const s = await supplier("S5");
    const a1 = await postedApv(s, 100);
    const a2 = await postedApv(s, 50);
    await postedCv(s, [{ sourceId: a1, amount: 40 }, { sourceId: a2, amount: 50 }]);
    expect([await apvState(a1), await apvState(a2)]).toEqual([{ paid: 40, balance: 60, status: "Partially Paid" }, { paid: 50, balance: 0, status: "Paid" }]);
    const d = await draftCv(s, [{ sourceId: a1, amount: 60 }]);
    expect(await apvState(a1)).toEqual({ paid: 40, balance: 60, status: "Partially Paid" });
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await apvState(a1)).toEqual({ paid: 100, balance: 0, status: "Paid" });
    expect([await agingTotal(s, TODAY), await stmtEnd(s, TODAY), await payablesEnd(s)]).toEqual([0, 0, 0]);
  });

  test("DCS-6 two competing Drafts for the full APV: both save; the first posted settles; the second is refused cleanly at posting - never overpaid", async () => {
    const s = await supplier("S6");
    const a = await postedApv(s, 100);
    const d1 = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    const d2 = await draftCv(s, [{ sourceId: a, amount: 100 }], {}, "acct2");
    expect((await postDoc("/api/cv", d1.id, d1.body)).status).toBe(200);
    const p2 = await postDoc("/api/cv", d2.id, d2.body);
    expect(p2.status).toBe(400);
    expect(["APV_NOT_PAYABLE", "APPLICATION_EXCEEDS_BALANCE"]).toContain(p2.body.code);
    expect((await one("SELECT status FROM cv_headers WHERE id = ?", [d2.id])).status).toBe("Draft");
    expect(await apvState(a)).toEqual({ paid: 100, balance: 0, status: "Paid" });
  });

  test("DCS-7 bulk posting re-validates too: of two competing Drafts only one is posted; the other is skipped and reported", async () => {
    const s = await supplier("S7");
    const a = await postedApv(s, 100);
    const d1 = await draftCv(s, [{ sourceId: a, amount: 70 }]);
    const d2 = await draftCv(s, [{ sourceId: a, amount: 70 }]);
    // bulk posting posts every eligible AP Draft of the company (scope "ap") - assert on these two
    const r = await request(app).post("/api/posting/post").set(as("checker")).send({ scope: "ap", companyId: co.A });
    expect(r.status).toBe(200);
    expect(r.body.settlementBlockedCount).toBeGreaterThanOrEqual(1);
    const statuses = (await q("SELECT id, status FROM cv_headers WHERE id IN (?) ORDER BY id", [[d1.id, d2.id]])).map((x) => x.status);
    expect(statuses).toEqual(["Posted", "Draft"]);
    expect(await apvState(a)).toEqual({ paid: 70, balance: 30, status: "Partially Paid" });
  });

  test("DCS-8 the APV can be voided while only a Draft references it; posting that Draft then fails cleanly and settles nothing", async () => {
    const s = await supplier("S8");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    const v = await request(app).post(`/api/apv/${a}/void`).set(as("checker2")).send({ reason: "UAT-DCS", companyId: co.A });
    expect(v.status).toBe(200);
    const p = await postDoc("/api/cv", d.id, d.body);
    expect([p.status, p.body.code]).toEqual([400, "APV_NOT_PAYABLE"]);
    expect((await one("SELECT status FROM cv_headers WHERE id = ?", [d.id])).status).toBe("Draft");
    // a POSTED CV still blocks the void exactly as before
    const a2 = await postedApv(s, 100);
    await postedCv(s, [{ sourceId: a2, amount: 100 }]);
    const v2 = await request(app).post(`/api/apv/${a2}/void`).set(as("checker2")).send({ reason: "UAT-DCS", companyId: co.A });
    expect([v2.status, v2.body.code]).toEqual([409, "APV_HAS_ACTIVE_PAYMENTS"]);
  });

  test("DCS-9 payment cap: a Draft cannot allocate more than is open; posting cannot overpay", async () => {
    const s = await supplier("S9");
    const a = await postedApv(s, 100);
    const over = await request(app).post("/api/cv").set(as("maker")).send(cvBody(s, [{ sourceId: a, amount: 150 }]));
    expect(over.status).toBe(400);
    await postedCv(s, [{ sourceId: a, amount: 80 }]);
    const d = await draftCv(s, [{ sourceId: a, amount: 20 }]);
    const tooMuch = await request(app).post("/api/cv").set(as("maker")).send(cvBody(s, [{ sourceId: a, amount: 30 }]));
    expect(tooMuch.status).toBe(400); // only 20 is open (the Draft does not reserve it - but 30 > 20)
    expect((await postDoc("/api/cv", d.id, d.body)).status).toBe(200);
    expect(await apvState(a)).toEqual({ paid: 100, balance: 0, status: "Paid" });
  });
});

describe("Maker-Checker", () => {
  test("DCS-10 the maker cannot post their own Draft CV; nothing is settled", async () => {
    const s = await supplier("S10");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    const p = await postDoc("/api/cv", d.id, d.body, "maker");
    expect([p.status, p.body.code]).toEqual([403, "SELF_POSTING_NOT_ALLOWED"]);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
  });

  test("DCS-11 fingerprint: the checker cannot post a different allocation than the maker drafted; nothing is settled", async () => {
    const s = await supplier("S11");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 40 }]);
    const p = await postDoc("/api/cv", d.id, { ...cvBody(s, [{ sourceId: a, amount: 60 }]), voucherNo: d.body.voucherNo });
    expect([p.status, p.body.code]).toEqual([409, "POSTING_CONTENT_CHANGED"]);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    expect(Number((await one("SELECT SUM(amount) n FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [d.id])).n)).toBe(40);
  });
});

describe("foreign currency", () => {
  test("DCS-12 a USD Draft CV paying a USD APV at a different rate now saves (it returned 500) - with its realized FX (Phase 4F.2C), nothing settled", async () => {
    await CurrencyService.recordRate({ id: usr.checker.id, roleCode: "ADMIN" }, cur.USD, { rateMode: "MANUAL", rate: 56, effectiveDate: shift(D.apv, -1) });
    const s = await supplier("S12");
    const usd = (date) => ({ companyId: co.A, currencyId: cur.USD, rateDate: date });
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    await CurrencyService.recordRate({ id: usr.checker.id, roleCode: "ADMIN" }, cur.USD, { rateMode: "MANUAL", rate: 58, effectiveDate: shift(D.cv, -1) });
    const r = await request(app).post("/api/cv").set(as("maker")).send(cvBody(s, [{ sourceId: a, amount: 100 }], { currency: usd(D.cv) }));
    expect(r.status).toBe(200);
    const lines = await q("SELECT account_code, debit, credit FROM cv_lines WHERE cv_id = ? ORDER BY id", [r.body.id]);
    // Phase 4F.2C: the Draft carries the realized FX the checker will post (see fxCvMakerChecker.http.test.js)
    expect(lines.map((l) => [l.account_code, round(l.debit), round(l.credit)])).toEqual([[acc.AP.code, 5600, 0], [acc.K1.code, 0, 5800], [acc.FXL.code, 200, 0]]);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 5600, status: "Unpaid" });
    const app_ = await one("SELECT fx_difference, fx_direction, fx_account_id FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [r.body.id]);
    expect([round(app_.fx_difference), app_.fx_direction, app_.fx_account_id]).toEqual([200, "REALIZED_LOSS", acc.FXL.id]);
  });

  test("DCS-13 posting such a CV directly (no Maker-Checker) still computes realized FX on the server; with the FX account missing it is a clear 422", async () => {
    const s = await supplier("S13");
    const usd = (date) => ({ companyId: co.A, currencyId: cur.USD, rateDate: date });
    const a = await postedApv(s, 100, { currency: usd(D.apv) });
    process.env.POSTING_SOD_TEST_BYPASS = "1";
    try {
      const ok = await request(app).post("/api/cv").set(as("checker")).send({ ...cvBody(s, [{ sourceId: a, amount: 50 }], { currency: usd(D.cv) }), status: "Posted" });
      expect(ok.status).toBe(200);
      const fxLine = await one("SELECT debit FROM cv_lines WHERE cv_id = ? AND account_id = ?", [ok.body.id, acc.FXL.id]);
      expect(round(fxLine.debit)).toBe(100); // 50 USD x (58 - 56)
      await pool.query("UPDATE company_fx_accounts SET realized_fx_loss_account_id = NULL WHERE company_id = ?", [co.A]);
      const missing = await request(app).post("/api/cv").set(as("checker")).send({ ...cvBody(s, [{ sourceId: a, amount: 50 }], { currency: usd(D.cv) }), status: "Posted" });
      expect(missing.status).toBe(422);
      expect(missing.body.message).toMatch(/Realized FX Loss account is not configured/);
    } finally {
      process.env.POSTING_SOD_TEST_BYPASS = "0";
      await pool.query("UPDATE company_fx_accounts SET realized_fx_loss_account_id = ? WHERE company_id = ?", [acc.FXL.id, co.A]);
    }
  });
});

describe("isolation and Commit A", () => {
  test("DCS-14 another company cannot post a Draft CV; branch scope of the allocation is unchanged", async () => {
    const s = await supplier("S14");
    const a = await postedApv(s, 100);
    const d = await draftCv(s, [{ sourceId: a, amount: 100 }]);
    const x = await postDoc("/api/cv", d.id, d.body, "adminB");
    expect([403, 404]).toContain(x.status);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
    const a2 = await postedApv(s, 100, { branchId: br.A2 });
    const cross = await request(app).post("/api/cv").set(as("maker")).send(cvBody(s, [{ sourceId: a2, amount: 10 }], { branchId: br.A1 }));
    expect(cross.status).toBeGreaterThanOrEqual(400); // a branch A1 CV cannot pay a branch A2 APV
  });

  test("DCS-15 Commit A: reversing a POSTED CV archives its applications; Drafts are never archived; aging history intact", async () => {
    const s = await supplier("S15");
    const a = await postedApv(s, 100);
    const c = await postedCv(s, [{ sourceId: a, amount: 60 }]);
    const d = await draftCv(s, [{ sourceId: a, amount: 1 }]); // 40 still open
    expect((await request(app).post(`/api/cv/${c}/reverse`).set(as("checker2")).send({ reason: "UAT-DCS", companyId: co.A })).status).toBe(200);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_application_history WHERE applied_id = ?", [c])).n)).toBe(1);
    expect(Number((await one("SELECT COUNT(*) n FROM transaction_application_history WHERE applied_id = ?", [d.id])).n)).toBe(0);
    expect(await agingTotal(s, shift(TODAY, -1))).toBe(40);
    expect(await agingTotal(s, TODAY)).toBe(100);
    expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
  });
});

describe("one-time repair of balances written by the old behaviour", () => {
  test("DCS-16 diagnose lists the affected APV and AP beginning line; repair fixes them exactly once; unrelated records untouched", async () => {
    // its own company: repair() is company-wide and assumes every Draft allocation there is legacy
    const s = await supplier("S16", "C");
    const a = await postedApv(s, 100, { company: "C" });
    const bb = await beginning(s, 80, { paid: 10, company: "C" });
    const untouched = await postedApv(s, 70, { company: "C" });
    const d = await draftCv(s, [{ sourceId: a, amount: 60 }, { sourceType: "AP_BEGINNING", sourceId: bb, amount: 30 }], { company: "C" });
    void d;
    // simulate what the OLD code stored when that Draft was saved
    await pool.query("UPDATE apv_headers SET paid_amount = 60, balance_amount = 40, payment_status = 'Partially Paid' WHERE id = ?", [a]);
    await pool.query("UPDATE arap_beginning_balance_lines SET paid_amount = 40, balance_amount = 40, status = 'Partially Paid' WHERE id = ?", [bb]);
    const untouchedBefore = await apvState(untouched);
    const conn = await pool.getConnection();
    try {
      const diag = await Repair.diagnose(conn, { companyId: co.C });
      expect(diag.apvs.map((x) => [x.id, x.storedPaid, x.draftAllocated, x.proposedPaid])).toEqual([[a, 60, 60, 0]]);
      expect(diag.beginningLines.map((x) => [x.id, x.storedPaid, x.draftAllocated, x.proposedPaid, x.alreadyRepaired])).toEqual([[bb, 40, 30, 10, false]]);
      await conn.beginTransaction();
      const r1 = await Repair.repair(conn, { companyId: co.C, user: usr.checker });
      await conn.commit();
      expect(r1.result).toEqual({ apvsRecomputed: 1, beginningLinesRepaired: 1, beginningLinesSkipped: 0 });
      expect(await apvState(a)).toEqual({ paid: 0, balance: 100, status: "Unpaid" });
      expect(await bbState(bb)).toEqual({ paid: 10, balance: 70, status: "Partially Paid" }); // the imported 10 is kept
      await conn.beginTransaction();
      const r2 = await Repair.repair(conn, { companyId: co.C, user: usr.checker });
      await conn.commit();
      expect(r2.result).toEqual({ apvsRecomputed: 1, beginningLinesRepaired: 0, beginningLinesSkipped: 1 });
      expect(await bbState(bb)).toEqual({ paid: 10, balance: 70, status: "Partially Paid" }); // not subtracted twice
    } finally {
      conn.release();
    }
    expect(await apvState(untouched)).toEqual(untouchedBefore);
    const audit = await q("SELECT before_data, after_data FROM audit_logs WHERE entity_type = 'AP_BEGINNING_LINE' AND entity_id = ? AND action = ?", [bb, Repair.REPAIR_ACTION]);
    expect(audit).toHaveLength(1);
    const before = typeof audit[0].before_data === "string" ? JSON.parse(audit[0].before_data) : audit[0].before_data;
    expect([before.paidAmount, before.draftAllocated]).toEqual([40, 30]);
  });
});

describe("AP beginning-balance status", () => {
  test("DCS-17 settling 40 of 80 stores Partially Paid (the previous SQL stored Paid); voiding the CV gives it back to Unpaid", async () => {
    const s = await supplier("S17");
    const bb = await beginning(s, 80);
    const c = await postedCv(s, [{ sourceType: "AP_BEGINNING", sourceId: bb, amount: 40 }]);
    expect(await bbState(bb)).toEqual({ paid: 40, balance: 40, status: "Partially Paid" });
    expect((await request(app).post(`/api/cv/${c}/void`).set(as("checker2")).send({ reason: "UAT-DCS", companyId: co.A })).status).toBe(200);
    expect(await bbState(bb)).toEqual({ paid: 0, balance: 80, status: "Unpaid" });
  });
});
