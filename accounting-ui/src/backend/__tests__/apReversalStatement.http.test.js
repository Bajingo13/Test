// Phase 4F.1 - APV and CV reversals in the AP Statement of Accounts and the AP
// Subsidiary Ledger (report-only).
//   * an APV reversal adds the opposite of the APV's AP control amount on the
//     reversal date; a CV reversal adds back what the CV settled on the AP
//     control account (partial payments, several APVs, AP beginning balances,
//     non-AP lines on the CV all handled by the control-line amount)
//   * periods before the reversal are unchanged; the balance after it equals
//     the GL AP control account for the supplier's documents
//   * branch / supplier isolation; no duplicate recognition (legacy duplicate
//     reversal JVs, legacy reversed-then-voided originals); memo reversal rows
//     (Phase 4F) unaffected
// Local test database only. Prefix UAT-ARS-.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-ARS-";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const W = { start: shift(TODAY, -30), before: shift(TODAY, -1), after1: shift(TODAY, 1), after5: shift(TODAY, 5) };
const APV_DATE = shift(TODAY, -10);
const CV_DATE = shift(TODAY, -8);
const ids = { companies: [], users: [], banks: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {};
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
    voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-ARS", status: "Posted",
    supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: { companyId: co.A }, branchId,
  });
  if (r.status !== 200) throw new Error(`apv ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
// A CV settling `apps` ([{ sourceId, amount, sourceType? }]) - Dr AP (settled) [+ Dr bank charge] / Cr bank.
async function cv(s, apps, { date = CV_DATE, charge = 0, branchId = br.A1 } = {}) {
  const settled = round(apps.reduce((t, a) => t + a.amount, 0));
  const n = `${P}CV-${++seq}`;
  const lines = [L("AP", settled, 0), ...(charge ? [L("FEE", charge, 0)] : []), L("K1", 0, settled + charge)];
  const r = await request(app).post("/api/cv").set(as("admin")).send({
    voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-ARS", status: "Posted", paymentMethod: "Cash", bankAccountId: bank.K1,
    payeeId: s.id, payeeName: s.name, lines, totalDebit: settled + charge, totalCredit: settled + charge,
    apvApplications: apps.map((a) => ({ sourceType: a.sourceType || "APV", sourceId: a.sourceId, amount: a.amount, applicationDate: date })),
    currency: { companyId: co.A }, branchId,
  });
  if (r.status !== 200) throw new Error(`cv ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
async function reverse(mod, id) {
  const r = await request(app).post(`/api/${mod}/${id}/reverse`).set(as("admin")).send({ reason: "UAT-ARS" });
  if (r.status !== 200) throw new Error(`reverse ${mod} ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const get = async (url) => {
  const r = await request(app).get(url).set(as("admin"));
  if (r.status !== 200) throw new Error(`${url} ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
};
const branchQ = (branch) => (branch ? `&branch=${branch}` : "");
const stmt = (s, from, to, branch) => get(`/api/reports/ap-statement-of-accounts?partyId=${s.id}&from=${from}&to=${to}&companyId=${co.A}${branchQ(branch)}`);
async function sl(s, from, to, branch) {
  const b = await get(`/api/reports/subsidiary-ledger?type=AP&partyId=${s.id}&from=${from}&to=${to}&companyId=${co.A}${branchQ(branch)}`);
  return Array.isArray(b) ? b : b.rows;
}
const rowsOf = (st) => st.rows.map((r) => [r.sourceType, round(r.debit), round(r.credit)]);
const slEnd = (rows) => (rows.length ? round(rows[rows.length - 1].running_balance) : 0);
// GL: the AP control account across the supplier's APVs / CVs and their Posted reversing JVs
async function glAp(s) {
  const [r] = await q(`SELECT COALESCE(ROUND(SUM(x.credit - x.debit), 2), 0) n FROM (
      SELECT l.credit, l.debit FROM apv_lines l JOIN apv_headers h ON h.id = l.apv_id WHERE h.supplier_id = ? AND UPPER(h.status) = 'POSTED' AND l.account_id = ?
      UNION ALL SELECT l.credit, l.debit FROM cv_lines l JOIN cv_headers h ON h.id = l.cv_id WHERE h.payee_id = ? AND UPPER(h.status) = 'POSTED' AND l.account_id = ?
      UNION ALL SELECT l.credit, l.debit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE UPPER(j.status) = 'POSTED' AND l.account_id = ?
        AND ((j.source_module = 'APV_REVERSAL' AND j.source_reference_id IN (SELECT id FROM apv_headers WHERE supplier_id = ?))
          OR (j.source_module = 'CV_REVERSAL' AND j.source_reference_id IN (SELECT id FROM cv_headers WHERE payee_id = ?)))) x`,
    [s.id, acc.AP.id, s.id, acc.AP.id, acc.AP.id, s.id, s.id]);
  return Number(r.n);
}
// The statement / subsidiary ledger over the four windows around the reversal date.
async function windows(s, branch) {
  const before = await stmt(s, W.start, W.before, branch);
  const containing = await stmt(s, W.start, TODAY, branch);
  const fromToday = await stmt(s, TODAY, TODAY, branch);
  const after = await stmt(s, W.after1, W.after5, branch);
  const slBefore = await sl(s, W.start, W.before, branch);
  const slContaining = await sl(s, W.start, TODAY, branch);
  const slToday = await sl(s, TODAY, TODAY, branch);
  return { before, containing, fromToday, after, slBefore, slContaining, slToday };
}
// Ending balances agree across the statement, the subsidiary ledger and (for the whole history) the GL.
function expectConsistent(w, { before, end }) {
  expect(round(w.before.endingBalance)).toBe(before);
  expect(round(w.containing.endingBalance)).toBe(end);
  expect([round(w.fromToday.beginningBalance), round(w.fromToday.endingBalance)]).toEqual([before, end]);
  expect([round(w.after.beginningBalance), round(w.after.endingBalance), w.after.rows.length]).toEqual([end, end, 0]);
  expect(slEnd(w.slBefore)).toBe(before);
  expect(slEnd(w.slContaining)).toBe(end);
  // the subsidiary ledger shows a BALANCE FORWARD row only for a non-zero opening
  const bf = w.slToday[0] && w.slToday[0].source_type === "BALANCE FORWARD" ? round(w.slToday[0].running_balance) : 0;
  expect([bf, w.slToday.length ? slEnd(w.slToday) : before]).toEqual([before, end]);
}

beforeAll(async () => {
  assertNotProductionDatabase();
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}A`]);
  co.A = c.insertId; ids.companies.push(c.insertId);
  for (const code of ["A1", "A2"]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${code}`, `${P}${code}`]))[0].insertId;
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co.A });
  await mkUser("admin", "ADMIN", [co.A]);
  await mkUser("acctA1", "ACCOUNTANT", [co.A], [br.A1]);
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
  test("ARS-1 APV never paid, then reversed: earlier windows unchanged; the reversal date shows the APV and its opposite; GL agrees (windows 9 / 10 / 11)", async () => {
    const s = await supplier("S1");
    const a = await apv(s, 100);
    const pre = await windows(s);
    const r = await reverse("apv", a);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(w.slBefore).toEqual(pre.slBefore);
    expect(rowsOf(w.containing)).toEqual([["APV", 0, 100], ["APV REVERSAL", 100, 0]]);
    expect(w.containing.rows[1].referenceNo).toBe(r.reversalVoucher);
    expect(w.containing.rows[1].transactionDate).toBe(TODAY);
    expectConsistent(w, { before: 100, end: 0 });
    expect(await glAp(s)).toBe(0);
  });
});

describe("CV reversal", () => {
  test("ARS-2 APV fully paid by a CV that also carries a bank charge: the CV settles its AP control amount, not its gross; balance 0 = GL", async () => {
    const s = await supplier("S2");
    const a = await apv(s, 100);
    await cv(s, [{ sourceId: a, amount: 100 }], { charge: 5 });
    const w = await windows(s);
    expect(rowsOf(w.containing)).toEqual([["APV", 0, 100], ["CV", 100, 0]]);
    expectConsistent(w, { before: 0, end: 0 });
    expect(await glAp(s)).toBe(0);
  });

  test("ARS-3 the CV is reversed: the APV is outstanding again from the reversal date (100 = GL); the payment stays in earlier periods", async () => {
    const s = await supplier("S3");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }], { charge: 5 });
    const pre = await windows(s);
    await reverse("cv", c);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(rowsOf(w.containing)).toEqual([["APV", 0, 100], ["CV", 100, 0], ["CV REVERSAL", 0, 100]]);
    expectConsistent(w, { before: 0, end: 100 });
    expect(await glAp(s)).toBe(100);
  });

  test("ARS-4 the CV is reversed, then the APV: both opposites on the reversal date; 0 = GL (previously this coincidence-zero would have become -100 with APV rows alone)", async () => {
    const s = await supplier("S4");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 100 }]);
    const pre = await windows(s);
    await reverse("cv", c);
    await reverse("apv", a);
    const w = await windows(s);
    expect(w.before).toEqual(pre.before);
    expect(rowsOf(w.containing)).toEqual([["APV", 0, 100], ["CV", 100, 0], ["APV REVERSAL", 100, 0], ["CV REVERSAL", 0, 100]]);
    expectConsistent(w, { before: 0, end: 0 });
    expect(await glAp(s)).toBe(0);
  });
});

describe("partial and multiple payments", () => {
  test("ARS-5 APV partially paid (40 of 100): the CV reversal restores 40 -> 100; reversing the APV then brings it to 0; GL agrees at every step", async () => {
    const s = await supplier("S5");
    const a = await apv(s, 100);
    const c = await cv(s, [{ sourceId: a, amount: 40 }]);
    expect(round((await stmt(s, W.start, TODAY)).endingBalance)).toBe(60);
    await reverse("cv", c);
    let w = await windows(s);
    expectConsistent(w, { before: 60, end: 100 });
    expect(await glAp(s)).toBe(100);
    await reverse("apv", a);
    w = await windows(s);
    expectConsistent(w, { before: 60, end: 0 });
    expect(await glAp(s)).toBe(0);
  });

  test("ARS-6 one CV paying two APVs (100 + 50): its reversal restores the full 150 it settled; reversing one APV leaves the other's 50", async () => {
    const s = await supplier("S6");
    const a1 = await apv(s, 100);
    const a2 = await apv(s, 50);
    const c = await cv(s, [{ sourceId: a1, amount: 100 }, { sourceId: a2, amount: 50 }]);
    await reverse("cv", c);
    let w = await windows(s);
    expect(rowsOf(w.containing).filter((r) => r[0] === "CV REVERSAL")).toEqual([["CV REVERSAL", 0, 150]]);
    expectConsistent(w, { before: 0, end: 150 });
    expect(await glAp(s)).toBe(150);
    await reverse("apv", a1);
    w = await windows(s);
    expectConsistent(w, { before: 0, end: 50 });
    expect(await glAp(s)).toBe(50);
  });

  test("ARS-7 two CVs paying one APV (30 + 70): reversing one restores only its own 70; reversing the other restores the rest", async () => {
    const s = await supplier("S7");
    const a = await apv(s, 100);
    const c1 = await cv(s, [{ sourceId: a, amount: 30 }]);
    const c2 = await cv(s, [{ sourceId: a, amount: 70 }]);
    await reverse("cv", c2);
    expectConsistent(await windows(s), { before: 0, end: 70 });
    expect(await glAp(s)).toBe(70);
    await reverse("cv", c1);
    expectConsistent(await windows(s), { before: 0, end: 100 });
    expect(await glAp(s)).toBe(100);
  });

  test("ARS-8 a CV paying an AP beginning balance (80): its reversal restores the beginning balance (the GL movement of the CV and its reversal nets to 0)", async () => {
    const s = await supplier("S8");
    const [h] = await pool.query("INSERT INTO arap_beginning_balance_headers (company_id, branch_id, balance_type, balance_date, currency_code, currency_name, remarks, status) VALUES (?, ?, 'AP', ?, 'PHP', 'PHILIPPINE PESO', 'UAT-ARS', 'Posted')",
      [co.A, br.A1, shift(TODAY, -20)]);
    const [l] = await pool.query(
      `INSERT INTO arap_beginning_balance_lines (header_id, party_id, party_code, party_name, account_id, account_code, account_title, reference_no, document_date, due_date, debit, credit, balance_amount, paid_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 80, 80, 0, 'Unpaid')`,
      [h.insertId, s.id, s.name, s.name, acc.AP.id, acc.AP.code, acc.AP.code, `${P}BB-${seq}`, shift(TODAY, -20), shift(TODAY, -20)]);
    const c = await cv(s, [{ sourceType: "AP_BEGINNING", sourceId: l.insertId, amount: 80 }]);
    expect(round((await stmt(s, W.start, W.before)).endingBalance)).toBe(0);
    await reverse("cv", c);
    const w = await windows(s);
    expect(rowsOf(w.containing)).toEqual([["AP BEGINNING", 0, 80], ["CV", 80, 0], ["CV REVERSAL", 0, 80]]);
    expectConsistent(w, { before: 0, end: 80 });
    expect(await glAp(s)).toBe(0); // the beginning balance is not a GL AP line; CV + its reversal net to 0
  });
});

describe("isolation", () => {
  test("ARS-12 supplier-specific and branch-specific: another supplier is untouched; a branch A2 APV and its reversal appear only in A2 and the consolidated report; a branch A1 user never sees them", async () => {
    const s = await supplier("S12");
    const other = await supplier("S12-other");
    await apv(other, 33);
    const otherBefore = await windows(other);
    const a = await apv(s, 100, { branchId: br.A2 });
    await reverse("apv", a);
    expect(await windows(other)).toEqual(otherBefore);
    expect(rowsOf(await stmt(s, W.start, TODAY, br.A1))).toEqual([]);
    expect(rowsOf(await stmt(s, W.start, TODAY, br.A2))).toEqual([["APV", 0, 100], ["APV REVERSAL", 100, 0]]);
    expect(rowsOf(await stmt(s, W.start, TODAY, "ALL"))).toEqual([["APV", 0, 100], ["APV REVERSAL", 100, 0]]);
    expectConsistent(await windows(s, br.A2), { before: 100, end: 0 });
    const r = await request(app).get(`/api/reports/ap-statement-of-accounts?partyId=${s.id}&from=${W.start}&to=${TODAY}&companyId=${co.A}`).set(as("acctA1"));
    if (r.status === 200) expect(r.body.rows).toEqual([]); // the A1 user's own scope: nothing from A2
    else expect([403, 404]).toContain(r.status);
  });

  test("ARS-13 an APV and a Credit Memo of the same supplier, both reversed: each original and each opposite exactly once; 0 = GL", async () => {
    const s = await supplier("S13");
    const a = await apv(s, 40, { date: shift(TODAY, -9) });
    const n = `${P}CM-${++seq}`;
    const cm = await request(app).post("/api/credit-memos").set(as("admin")).send({
      voucherNo: n, transactionDate: shift(TODAY, -9), referenceNo: n, description: "UAT-ARS", status: "Posted", partyId: s.id, partyName: s.name,
      lines: [L("EXP", 25, 0), L("AP", 0, 25)], totalDebit: 25, totalCredit: 25, currency: { companyId: co.A }, branchId: br.A1,
    });
    expect(cm.status).toBe(200);
    await reverse("credit-memos", cm.body.id);
    await reverse("apv", a);
    const w = await windows(s);
    expect(rowsOf(w.containing).sort()).toEqual([["APV", 0, 40], ["APV REVERSAL", 40, 0], ["CREDIT MEMO", 0, 25], ["CREDIT MEMO REVERSAL", 25, 0]].sort());
    expectConsistent(w, { before: 65, end: 0 });
  });
});

describe("legacy reversal records", () => {
  test("ARS-14 a legacy duplicate Posted reversing JV is recognised once; a legacy reversed-AND-voided original leaves no opposite row behind", async () => {
    const s = await supplier("S14");
    const a = await apv(s, 100);
    const r = await reverse("apv", a);
    const orig = await one("SELECT * FROM jv_headers WHERE id = ?", [r.reversalJvId]);
    // a second Posted reversal of the same APV (possible before Phase 4D's guards)
    await pool.query("INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, source_reference_id) VALUES (?, ?, ?, ?, ?, ?, 'Posted', 'APV_REVERSAL', ?)",
      [orig.company_id, orig.branch_id, `${orig.voucher_no}-DUP`, orig.transaction_date, orig.total_debit, orig.total_credit, a]);
    const w = await windows(s);
    expect(rowsOf(w.containing)).toEqual([["APV", 0, 100], ["APV REVERSAL", 100, 0]]);
    expectConsistent(w, { before: 100, end: 0 });
    // an original reversed and then voided (the pre-4D double reversal): gone from the report, no phantom opposite
    const s2 = await supplier("S14b");
    const a2 = await apv(s2, 60);
    await reverse("apv", a2);
    await pool.query("UPDATE apv_headers SET status = 'Void' WHERE id = ?", [a2]); // legacy state; the API refuses this since Phase 4D
    expect(rowsOf(await stmt(s2, W.start, TODAY))).toEqual([]);
    expect(slEnd(await sl(s2, W.start, TODAY))).toBe(0);
  });
});
