// Phase 4F.2A - AP Payables & Payments historical correction (report-only).
//   * Payables: a reversed APV stays a payable on its own date; its reversal
//     is a negative payable on the reversal date (it used to vanish from every
//     period, rewriting periods before the reversal)
//   * Payments keep their meaning - amounts Posted CVs allocated to APVs / AP
//     beginning balances. A Draft CV's allocation is not a payment. A reversed
//     CV (whose allocation rows the reversal deletes) keeps its payment on its
//     own date and gets the opposite on the reversal date
//   * unallocated supplier payments cannot exist (the server refuses them), so
//     a Posted CV's allocation always equals its AP control amount
//   * every period's Ending Payable equals the AP Statement's ending balance
// Local test database only. Prefix UAT-APH-.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-APH-";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const W = { start: shift(TODAY, -30), before: shift(TODAY, -1), after1: shift(TODAY, 1), after5: shift(TODAY, 5) };
const APV_DATE = shift(TODAY, -10);
const CV_DATE = shift(TODAY, -8);
const ids = { companies: [], users: [], banks: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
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
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function supplier(tag) {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co.A, `${P}${tag}-${++seq}`, `${P}${tag}-${seq}`]);
  return { id: r.insertId, name: `${P}${tag}-${seq}` };
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });
async function apv(s, amount, { date = APV_DATE, branchId = br.A1 } = {}) {
  const n = `${P}APV-${++seq}`;
  const r = await request(app).post("/api/apv").set(as("admin")).send({
    voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-APH", status: "Posted",
    supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: { companyId: co.A }, branchId,
  });
  if (r.status !== 200) throw new Error(`apv ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
function cvBody(s, apps, { date = CV_DATE, charge = 0, branchId = br.A1, status = "Posted", apAmount } = {}) {
  const allocated = round(apps.reduce((t, a) => t + a.amount, 0));
  const ap = apAmount ?? allocated;
  const n = `${P}CV-${++seq}`;
  return {
    voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-APH", status, paymentMethod: "Cash", bankAccountId: bank.K1,
    payeeId: s.id, payeeName: s.name, lines: [L("AP", ap, 0), ...(charge ? [L("FEE", charge, 0)] : []), L("K1", 0, ap + charge)],
    totalDebit: ap + charge, totalCredit: ap + charge,
    apvApplications: apps.map((a) => ({ sourceType: a.sourceType || "APV", sourceId: a.sourceId, amount: a.amount, applicationDate: date })),
    currency: { companyId: co.A }, branchId,
  };
}
async function cv(s, apps, opts = {}) {
  const r = await request(app).post("/api/cv").set(as("admin")).send(cvBody(s, apps, opts));
  if (r.status !== 200) throw new Error(`cv ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
async function reverse(mod, id) {
  const r = await request(app).post(`/api/${mod}/${id}/reverse`).set(as("admin")).send({ reason: "UAT-APH" });
  if (r.status !== 200) throw new Error(`reverse ${mod} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const get = async (url, who = "admin") => {
  const r = await request(app).get(url).set(as(who));
  if (r.status !== 200) throw new Error(`${url} ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
};
const branchQ = (branch) => (branch ? `&branch=${branch}` : "");
async function payables(s, from, to, branch) {
  const b = await get(`/api/reports/ap-payables-and-payments?partyId=${s.id}&from=${from}&to=${to}&companyId=${co.A}${branchQ(branch)}`);
  const r = b.suppliers.find((x) => Number(x.partyId) === s.id);
  return { begin: round(r.beginningPayable), payables: round(r.payables), payments: round(r.payments), end: round(r.endingPayable) };
}
const stmtEnd = async (s, from, to, branch) => round((await get(`/api/reports/ap-statement-of-accounts?partyId=${s.id}&from=${from}&to=${to}&companyId=${co.A}${branchQ(branch)}`)).endingBalance);
async function windows(s, branch) {
  const w = {
    before: await payables(s, W.start, W.before, branch),
    containing: await payables(s, W.start, TODAY, branch),
    fromToday: await payables(s, TODAY, TODAY, branch),
    after: await payables(s, W.after1, W.after5, branch),
  };
  // Ending Payable reconciles with the AP Statement (same supplier, window, scope)
  for (const [k, [f, t]] of Object.entries({ before: [W.start, W.before], containing: [W.start, TODAY], fromToday: [TODAY, TODAY], after: [W.after1, W.after5] })) {
    expect([k, w[k].end]).toEqual([k, await stmtEnd(s, f, t, branch)]);
  }
  return w;
}

beforeAll(async () => {
  assertNotProductionDatabase();
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}A`]);
  co.A = c.insertId; ids.companies.push(c.insertId);
  for (const code of ["A1", "A2"]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${code}`, `${P}${code}`]))[0].insertId;
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co.A });
  await mkUser("admin", "ADMIN", [co.A]);
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("FEE", "EXPENSE");
  await mkAccount("AP", "LIABILITY", "AP CODE");
  await mkAccount("K1", "ASSET", "BANK / CASH");
  const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, '0001', ?, ?, ?, 'ACTIVE')", [co.A, `${P}K1`, `${P}K1`, `${P}K1`, acc.K1.id, acc.K1.code]);
  bank.K1 = b.insertId; ids.banks.push(b.insertId);
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN cv_headers h ON h.id = ta.applied_id AND ta.applied_type = 'CV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"], ["memo_lines", "memo_id", "memo_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]);
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]);
    }
    await pool.query("DELETE l FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM arap_beginning_balance_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_tax_entries", "transaction_currency_snapshots", "audit_logs", "general_libraries", "currency_rates", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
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

describe("APV reversal", () => {
  test("APH-1 APV posted, not reversed: payable 100 in its period, carried after", async () => {
    const s = await supplier("S1");
    await apv(s, 100);
    const w = await windows(s);
    expect(w.before).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
    expect(w.after).toEqual({ begin: 100, payables: 0, payments: 0, end: 100 });
  });

  test("APH-2 APV reversed later: the period before the reversal is unchanged (100); the reversal is a negative payable on its date", async () => {
    const s = await supplier("S2");
    const a = await apv(s, 100);
    const pre = await windows(s);
    await reverse("apv", a);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.before).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
    expect(w.fromToday).toEqual({ begin: 100, payables: -100, payments: 0, end: 0 });
    expect(w.after).toEqual({ begin: 0, payables: 0, payments: 0, end: 0 });
  });

  test("APH-3 APV dated and reversed in the same period: that period nets to zero (100 - 100)", async () => {
    const s = await supplier("S3");
    const a = await apv(s, 100, { date: TODAY });
    await reverse("apv", a);
    const w = await windows(s);
    expect(w.fromToday).toEqual({ begin: 0, payables: 0, payments: 0, end: 0 });
    expect(w.before).toEqual({ begin: 0, payables: 0, payments: 0, end: 0 });
  });
});

describe("payments", () => {
  test("APH-4 CV fully paying an APV (the CV also carries a bank charge): payment 100, not its 105 gross", async () => {
    const s = await supplier("S4");
    const a = await apv(s, 100);
    await cv(s, [{ sourceId: a, amount: 100 }], { charge: 5 });
    expect((await windows(s)).before).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
  });

  test("APH-5 CV partially paying an APV (40 of 100)", async () => {
    const s = await supplier("S5");
    const a = await apv(s, 100);
    await cv(s, [{ sourceId: a, amount: 40 }]);
    expect((await windows(s)).before).toEqual({ begin: 0, payables: 100, payments: 40, end: 60 });
  });

  test("APH-6 CV reversed after paying: the earlier period keeps the payment (it used to vanish); the reversal date restores the payable", async () => {
    const s = await supplier("S6");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }], { charge: 5 });
    const pre = await windows(s);
    await reverse("cv", c);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.before).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
    expect(w.fromToday).toEqual({ begin: 0, payables: 0, payments: -100, end: 100 });
    expect(w.containing).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
  });

  test("APH-7 CV reversed, then the APV reversed: the earlier period is unchanged; both opposites on the reversal date; 0", async () => {
    const s = await supplier("S7");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const pre = await windows(s);
    await reverse("cv", c);
    await reverse("apv", a);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.fromToday).toEqual({ begin: 0, payables: -100, payments: -100, end: 0 });
  });

  test("APH-8 one CV paying two APVs (100 + 50), then reversed: 150 kept before, 150 restored on the reversal date", async () => {
    const s = await supplier("S8");
    const a1 = await apv(s, 100);
    const a2 = await apv(s, 50);
    const c = await cv(s, [{ sourceId: a1, amount: 100 }, { sourceId: a2, amount: 50 }]);
    const pre = await windows(s);
    await reverse("cv", c);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.before).toEqual({ begin: 0, payables: 150, payments: 150, end: 0 });
    expect(w.fromToday).toEqual({ begin: 0, payables: 0, payments: -150, end: 150 });
  });

  test("APH-9 two CVs paying one APV (30 + 70): reversing one moves only its own 70", async () => {
    const s = await supplier("S9");
    const a = await apv(s, 100);
    await cv(s, [{ sourceId: a, amount: 30 }]);
    const c2 = await cv(s, [{ sourceId: a, amount: 70 }]);
    await reverse("cv", c2);
    const w = await windows(s);
    expect(w.before).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
    expect(w.fromToday).toEqual({ begin: 0, payables: 0, payments: -70, end: 70 });
  });

  test("APH-10 an unallocated supplier payment cannot exist - a Posted CV must allocate exactly its AP control amount - so Payments keep their meaning", async () => {
    const s = await supplier("S10");
    const a = await apv(s, 100);
    for (const body of [cvBody(s, [], { apAmount: 50 }), cvBody(s, [{ sourceId: a, amount: 70 }], { apAmount: 100 })]) {
      const r = await request(app).post("/api/cv").set(as("admin")).send(body);
      expect([r.status, r.body.code]).toEqual([400, "UNAPPLIED_CONTROL_PAYMENT"]);
    }
    expect((await windows(s)).before).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
  });

  test("APH-11 a CV paying an AP beginning balance (80), then reversed: kept before, restored on the reversal date", async () => {
    const s = await supplier("S11");
    const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', ?, 'PHP', 'PHILIPPINE PESO', 'UAT-APH', 'Posted')",
      [co.A, br.A1, shift(TODAY, -20)]);
    const [l] = await pool.query(
      `INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_code, party_name, account_id, account_code, account_title, reference_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 80, 80, 0, 'Unpaid')`,
      [h.insertId, s.id, s.name, s.name, acc.AP.id, acc.AP.code, acc.AP.code, `${P}BB-${seq}`, shift(TODAY, -20), shift(TODAY, -20)]);
    const c = await cv(s, [{ sourceType: "AP_BEGINNING", sourceId: l.insertId, amount: 80 }]);
    const pre = await windows(s);
    expect(pre.before).toEqual({ begin: 0, payables: 80, payments: 80, end: 0 });
    await reverse("cv", c);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.fromToday).toEqual({ begin: 0, payables: 0, payments: -80, end: 80 });
  });

  test("APH-12 a Draft CV's allocation is not a payment (it used to count as one)", async () => {
    const s = await supplier("S12");
    const a = await apv(s, 100);
    await cv(s, [{ sourceId: a, amount: 60 }], { status: "Draft" });
    expect((await windows(s)).before).toEqual({ begin: 0, payables: 100, payments: 0, end: 100 });
  });
});

describe("isolation", () => {
  test("APH-13 supplier and branch: another supplier is untouched; a branch A2 APV, its CV and their reversals appear only in A2 and the consolidated report", async () => {
    const s = await supplier("S13");
    const other = await supplier("S13o");
    await apv(other, 33);
    const otherPre = await windows(other);
    const a = await apv(s, 100, { branchId: br.A2 });
    const c = await cv(s, [{ sourceId: a, amount: 100 }], { branchId: br.A2 });
    const pre = await windows(s, br.A2);
    await reverse("cv", c);
    await reverse("apv", a);
    expect(await windows(other)).toEqual(otherPre);
    const w2 = await windows(s, br.A2);
    expect(w2.before).toEqual(pre.before);
    expect(w2.before).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
    expect(w2.fromToday).toEqual({ begin: 0, payables: -100, payments: -100, end: 0 });
    expect((await windows(s, br.A1)).containing).toEqual({ begin: 0, payables: 0, payments: 0, end: 0 });
    expect((await windows(s, "ALL")).before).toEqual({ begin: 0, payables: 100, payments: 100, end: 0 });
  });
});

describe("legacy records", () => {
  test("APH-14 a legacy duplicate Posted reversal JV is counted once; a legacy reversed-AND-voided APV leaves no negative payable", async () => {
    const s = await supplier("S14");
    const a = await apv(s, 100);
    const r = await reverse("apv", a);
    const [[orig]] = await pool.query("SELECT * FROM jv_headers WHERE id = ?", [r.reversalJvId]);
    await pool.query("INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, source_reference_id) VALUES (?, ?, ?, ?, ?, ?, 'Posted', 'APV_REVERSAL', ?)",
      [orig.company_id, orig.branch_id, `${orig.voucher_no}-DUP`, orig.transaction_date, orig.total_debit, orig.total_credit, a]);
    expect((await windows(s)).fromToday).toEqual({ begin: 100, payables: -100, payments: 0, end: 0 });
    const s2 = await supplier("S14b");
    const a2 = await apv(s2, 60);
    await reverse("apv", a2);
    await pool.query("UPDATE apv_headers SET status = 'Void' WHERE id = ?", [a2]); // legacy state; refused by the API since Phase 4D
    expect((await windows(s2)).containing).toEqual({ begin: 0, payables: 0, payments: 0, end: 0 });
  });
});
