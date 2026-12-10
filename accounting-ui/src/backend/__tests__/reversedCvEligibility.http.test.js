// Phase 4D.1 - a REVERSED Check Voucher is no longer eligible for new bank
// reconciliation or deposit work (its status stays Posted, so it used to be):
//   * not a match candidate / book item, nor its reversing JV line
//   * not an outstanding item from the reversal date on (earlier periods unchanged)
//   * refused by the direct match API (BOOK_DOCUMENT_REVERSED) and the deposit
//     slip API (DEPOSIT_ITEM_REVERSED), concurrency-safe against Reverse
//   * a normal Posted CV is still eligible; the book balance is unchanged
// Local test database only. Prefix UAT-RCE-.
const request = require("supertest");
const bcrypt = require("bcryptjs");
const app = require("../server");
const pool = require("../db");
const { makeBankTwinner } = require("../lib/testBankTwin");
// C2.5-2B (FS-10): bank configurations are company-owned. Where a scenario put
// another company "on the same bank account", that company now uses its OWN
// configuration for the same GL account (its twin) - see lib/testBankTwin.js.
let twin;
const whoCo = (who) => (/B$/.test(String(who)) ? "B" : "A");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { withFixtureParty, cleanupFixtureParties } = require("../lib/testFixtureParty");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-RCE-";
const PW = "UatRce!2026x";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const co = {}, cur = {}, tok = {}, users = {}, acct = {}, bankCoa = {};
const banks = [], sessions = [];
let seq = 0;

const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const api = async (who, method, url, body) => {
  const r = request(app)[method](url).set({ Authorization: `Bearer ${tok[who]}` });
  return body === undefined ? r : r.send(await withFixtureParty(pool, method, url, body));
};
async function makeUser(tag, roleCode, companyIds = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, password, role_id, status, email) VALUES (?, ?, ?, 'ACTIVE', ?)",
    [`${P}${tag}`, await bcrypt.hash(PW, 10), role.id, `${P}${tag}@example.test`]);
  for (const c of companyIds) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  users[tag] = { id: u.insertId };
  const res = await request(app).post("/api/login").send({ username: `${P}${tag}`, password: PW });
  if (res.status !== 200) throw new Error(`login ${tag}`);
  tok[tag] = res.body.token;
}
async function newBank(tag) {
  const code = `${P}BANK-${tag}`;
  const coa = { id: (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, 'ASSET')", [code, `RCE Bank ${tag}`])).insertId, code, title: `RCE Bank ${tag}` };
  const id = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, 'RCE', ?, ?, 'ACTIVE')",
    [co.A, `${P}${tag}`, `RCE ${tag}`, `000-${tag}`, coa.id, coa.code])).insertId;
  banks.push(id); bankCoa[id] = coa;
  return id;
}
const ln = (a, debit, credit) => ({ accountId: a.id, accountCode: a.code, accountTitle: a.title, particulars: "", debit, credit });
// Posted CV on `bank`: money out (Dr Expense / Cr Bank, a check) or money in (Dr Bank / Cr AR, cash)
async function cv(bank, { amount = 700, date = shift(TODAY, -3), moneyIn = false, company = "A", who = "acctA" } = {}) {
  const no = `${P}CV-${++seq}`;
  const body = {
    voucherNo: no, referenceNo: no, payeeName: "RCE Party", transactionDate: date, description: "RCE", status: "Posted",
    paymentMethod: moneyIn ? "Cash" : "Check", bankAccountId: await twin(company, bank), totalDebit: amount, totalCredit: amount,
    lines: moneyIn ? [ln(bankCoa[bank], amount, 0), ln(acct.AR, 0, amount)] : [ln(acct.EXP, amount, 0), ln(bankCoa[bank], 0, amount)],
    currency: { companyId: co[company], currencyId: cur[company], exchangeRate: 1, rateDate: date },
    ...(moneyIn ? {} : { checkNo: `CHK-${seq}`, checkDate: date }),
  };
  const res = await api(who, "post", "/api/cv", body);
  if (res.status !== 200) throw new Error(`cv ${no}: ${res.status} ${res.body.message}`);
  return { id: res.body.id, no, amount };
}
const reverse = (id, who = "acctA2") => api(who, "post", `/api/cv/${id}/reverse`, { reason: "RCE test" });
const voidCv = (id, who = "acctA2") => api(who, "post", `/api/cv/${id}/void`, { reason: "RCE test" });
async function newSession(bank, start, end, who = "acctA") {
  const res = await api(who, "post", "/api/bank-recon/sessions", { bankAccountId: await twin(whoCo(who), bank), periodStart: start, periodEnd: end, dateToleranceDays: 3, statementBeginningBalance: 0, statementEndingBalance: 0 });
  if (res.status !== 200) throw new Error(`session ${res.status} ${res.body.message}`);
  sessions.push(res.body.id);
  return res.body.id;
}
async function importRows(sid, rows, who = "acctA") {
  const res = await request(app).post(`/api/bank-recon/sessions/${sid}/import`).set({ Authorization: `Bearer ${tok[who]}` })
    .attach("file", Buffer.from(["Date,Description,Reference,Check No,Debit,Credit", ...rows].join("\n")), "stmt.csv");
  if (res.status !== 200) throw new Error(`import ${res.status} ${res.body.message}`);
}
const lineOf = async (sid, desc) => (await one("SELECT id FROM bank_recon_statement_lines WHERE description = ? AND company_id IN (?) ORDER BY id DESC LIMIT 1", [desc, Object.values(co)])).id;
const bookItems = async (sid, who = "acctA") => {
  const r = await api(who, "get", `/api/bank-recon/sessions/${sid}/book-items`);
  expect(r.status).toBe(200);
  return r.body.map((t) => `${t.sourceType}:${t.sourceId}`);
};
const summary = async (sid, who = "acctA") => (await api(who, "get", `/api/bank-recon/sessions/${sid}/summary`)).body;
const eligible = async (bank, date, who = "acctA") => (await api(who, "get", `/api/bank-recon/deposit-slips/eligible?bankAccountId=${bank}&depositDate=${date}`)).body.rows.map((r) => `${r.sourceType}:${r.sourceId}`);
const reversalJv = async (cvId) => one("SELECT id, status, branch_id FROM jv_headers WHERE source_module = 'CV_REVERSAL' AND source_reference_id = ?", [cvId]);
const reversalJvLine = async (cvId, bank) => one("SELECT l.id, l.jv_id FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.source_module = 'CV_REVERSAL' AND h.source_reference_id = ? AND l.account_id = ?", [cvId, bankCoa[bank].id]);
const confirmedMatches = async (cvId) => Number((await one("SELECT COUNT(*) n FROM bank_recon_matches WHERE book_source_type = 'CV' AND book_source_id = ? AND status = 'CONFIRMED'", [cvId])).n);
const activeSlipLines = async (cvId) => Number((await one("SELECT COUNT(*) n FROM deposit_slip_lines WHERE cv_id = ? AND released_at IS NULL", [cvId])).n);
// GL effect of the CV (while Posted) plus its Posted reversing JV
async function glNet(cvId) {
  const rows = await q(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM cv_lines l JOIN cv_headers h ON h.id = l.cv_id WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE j.source_module = 'CV_REVERSAL' AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [cvId, cvId]);
  return rows.every((r) => Number(r.net) === 0);
}

beforeAll(async () => {
  twin = makeBankTwinner(pool, { companies: co, banks: banks, bankCoa: bankCoa });
  assertNotProductionDatabase();
  for (const t of ["A", "B"]) {
    co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}Co ${t}`])).insertId;
    cur[t] = (await q("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [co[t]])).insertId;
  }
  for (const [k, t, c] of [["EXP", "RCE Expense", "EXPENSE"], ["AR", "RCE AR", "ASSET"]]) {
    acct[k] = { id: (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, ?)", [`${P}${k}`, t, c])).insertId, code: `${P}${k}`, title: t };
  }
  await makeUser("super", "SUPER_ADMIN");
  await makeUser("acctA", "ACCOUNTANT", [co.A]);
  await makeUser("acctA2", "ACCOUNTANT", [co.A]);
  await makeUser("acctB", "ACCOUNTANT", [co.B]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co);
    const us = Object.values(users).map((u) => u.id);
    if (sessions.length) {
      for (const t of ["bank_recon_adjustments", "bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [sessions]);
      await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    }
    await pool.query("DELETE l FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM deposit_slips WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM cv_lines l JOIN cv_headers h ON h.id = l.cv_id WHERE h.company_id IN (?)", [cos]);
    for (const t of ["cv_headers", "transaction_currency_snapshots", "audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [us]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [us]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [us]);
    if (banks.length) await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [banks]);
    await cleanupFixtureParties(pool, cos);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
  } finally {
    await pool.end();
  }
});

describe("reconciliation candidates and outstanding items", () => {
  test("RCE-1 a normal Posted CV is a book item and an outstanding check; once reversed, neither it nor its reversing JV is", async () => {
    const bank = await newBank("C1");
    const normal = await cv(bank);
    const rev = await cv(bank);
    // an ordinary JV on the bank account (source_module NULL) must stay a book item
    const [jh] = await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, 90, 90, 'Posted')", [co.A, `${P}JV-${++seq}`, shift(TODAY, -2)]);
    await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, debit, credit) VALUES (?, ?, ?, 'x', 90, 0), (?, ?, ?, 'x', 0, 90)",
      [jh.insertId, bankCoa[bank].id, bankCoa[bank].code, jh.insertId, acct.AR.id, acct.AR.code]);
    const sid = await newSession(bank, shift(TODAY, -9), shift(TODAY, 20));
    let items = await bookItems(sid);
    expect(items).toEqual(expect.arrayContaining([`CV:${normal.id}`, `CV:${rev.id}`, `JV:${jh.insertId}`]));
    expect((await reverse(rev.id)).status).toBe(200);
    const jv = await reversalJv(rev.id);
    items = await bookItems(sid);
    expect(items).toContain(`CV:${normal.id}`);
    expect(items).toContain(`JV:${jh.insertId}`); // ordinary JV unaffected
    expect(items).not.toContain(`CV:${rev.id}`);
    expect(items).not.toContain(`JV:${jv.id}`);
    const s = await summary(sid);
    expect(s.outstandingChecks.map((t) => `${t.sourceType}:${t.sourceId}`)).toEqual([`CV:${normal.id}`]);
    expect(s.depositsInTransit.map((t) => `${t.sourceType}:${t.sourceId}`)).toEqual([`JV:${jh.insertId}`]);
    // the reversed pair nets to zero in the book balance: only the normal check and the ordinary JV move it
    expect(s.bookBalance).toBe(-normal.amount + 90);
    expect(s.adjustedBank).toBe(-normal.amount + 90);
    expect(s.difference).toBe(0);
    expect(await glNet(rev.id)).toBe(true);
  });

  test("RCE-2 an EARLIER period (ending before the reversal date) is unchanged: the CV was outstanding then", async () => {
    const bank = await newBank("C2");
    const c = await cv(bank, { date: shift(TODAY, -30) });
    const past = await newSession(bank, shift(TODAY, -40), shift(TODAY, -10));
    const before = await summary(past);
    expect(before.outstandingChecks.map((t) => t.sourceId)).toContain(c.id);
    expect((await reverse(c.id)).status).toBe(200);
    const after = await summary(past);
    expect(after.outstandingChecks.map((t) => t.sourceId)).toContain(c.id);
    expect([after.bookBalance, after.adjustedBank, after.difference]).toEqual([before.bookBalance, before.adjustedBank, before.difference]);
    // the current period: the pair leaves together, the book balance stays consistent
    const now = await newSession(bank, shift(TODAY, -9), shift(TODAY, 20));
    const cs = await summary(now);
    expect(cs.outstandingChecks.map((t) => t.sourceId)).not.toContain(c.id);
    expect(cs.difference).toBe(0);
  });
});

describe("direct API refusal", () => {
  test("RCE-3 matching a reversed CV, or its reversing JV line, is refused; a normal CV still matches", async () => {
    const bank = await newBank("C3");
    const normal = await cv(bank, { amount: 310 });
    const rev = await cv(bank, { amount: 320 });
    const sid = await newSession(bank, shift(TODAY, -9), shift(TODAY, 20));
    await importRows(sid, [`${shift(TODAY, -2)},Check A,,,310.00,`, `${shift(TODAY, -2)},Check B,,,320.00,`]);
    expect((await reverse(rev.id)).status).toBe(200);
    const m1 = await api("acctA", "post", "/api/bank-recon/matches", { statementLineId: await lineOf(sid, "Check B"), bookSourceType: "CV", bookSourceId: rev.id });
    expect([m1.status, m1.body.code]).toEqual([409, "BOOK_DOCUMENT_REVERSED"]);
    const jvLine = await reversalJvLine(rev.id, bank);
    const m2 = await api("acctA", "post", "/api/bank-recon/matches", { statementLineId: await lineOf(sid, "Check B"), bookSourceType: "JV", bookSourceId: jvLine.jv_id, bookLineId: jvLine.id });
    expect(m2.status).toBe(409);
    expect(await confirmedMatches(rev.id)).toBe(0);
    const ok = await api("acctA", "post", "/api/bank-recon/matches", { statementLineId: await lineOf(sid, "Check A"), bookSourceType: "CV", bookSourceId: normal.id });
    expect(ok.status).toBe(200);
  });

  test("RCE-4 a reversed money-in CV is not eligible for a deposit slip and is refused by the API; a normal one is", async () => {
    const bank = await newBank("D1");
    const normal = await cv(bank, { moneyIn: true, amount: 410 });
    const rev = await cv(bank, { moneyIn: true, amount: 420 });
    expect(await eligible(bank, TODAY)).toEqual(expect.arrayContaining([`CV:${normal.id}`, `CV:${rev.id}`]));
    expect((await reverse(rev.id)).status).toBe(200);
    // also a deposit slip dated BEFORE the reversal date never offers it
    for (const date of [TODAY, shift(TODAY, -1)]) {
      const list = await eligible(bank, date);
      expect(list).toContain(`CV:${normal.id}`);
      expect(list).not.toContain(`CV:${rev.id}`);
    }
    const bad = await api("acctA", "post", "/api/bank-recon/deposit-slips", { bankAccountId: bank, depositDate: TODAY, items: [{ type: "CV", id: rev.id }] });
    expect(bad.status).toBe(409);
    expect(["DEPOSIT_ITEM_REVERSED", "DEPOSIT_ITEM_NOT_ELIGIBLE"]).toContain(bad.body.code);
    expect(await activeSlipLines(rev.id)).toBe(0);
    expect((await api("acctA", "post", "/api/bank-recon/deposit-slips", { bankAccountId: bank, depositDate: TODAY, items: [{ type: "CV", id: normal.id }] })).status).toBe(200);
  });

  test("RCE-5 another company cannot see or match the CV at all (isolation unchanged)", async () => {
    const bankA = await newBank("I1");
    const c = await cv(bankA, { amount: 510 });
    const bankB = await newBank("I2");
    const sidB = await newSession(bankB, shift(TODAY, -9), shift(TODAY, 20), "acctB");
    await importRows(sidB, [`${shift(TODAY, -2)},B line,,,510.00,`], "acctB");
    const m = await api("acctB", "post", "/api/bank-recon/matches", { statementLineId: await lineOf(sidB, "B line"), bookSourceType: "CV", bookSourceId: c.id });
    expect(m.status).toBe(404);
    expect((await bookItems(sidB, "acctB"))).not.toContain(`CV:${c.id}`);
  });

  test("RCE-6 Phase 4D guards still hold: a matched CV cannot be reversed; a reversed CV cannot be voided or reversed again", async () => {
    const bank = await newBank("G1");
    const matched = await cv(bank, { amount: 610 });
    const sid = await newSession(bank, shift(TODAY, -9), shift(TODAY, 20));
    await importRows(sid, [`${shift(TODAY, -2)},Matched,,,610.00,`]);
    expect((await api("acctA", "post", "/api/bank-recon/matches", { statementLineId: await lineOf(sid, "Matched"), bookSourceType: "CV", bookSourceId: matched.id })).status).toBe(200);
    const r = await reverse(matched.id);
    expect([r.status, r.body.code]).toEqual([409, "BANK_RECON_MATCHED"]);
    const other = await cv(bank, { amount: 620 });
    expect((await reverse(other.id)).status).toBe(200);
    expect((await voidCv(other.id)).body.code).toBe("TRANSACTION_ALREADY_REVERSED");
    expect((await reverse(other.id)).body.code).toBe("TRANSACTION_ALREADY_REVERSED");
    expect(await glNet(other.id)).toBe(true);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE source_module = 'CV_REVERSAL' AND source_reference_id = ?", [other.id])).n)).toBe(1);
  });
});

describe("concurrency", () => {
  test("RCE-7 Reverse and a manual match at the same moment: never both - no reconciled CV that is also reversed", async () => {
    const bank = await newBank("R1");
    const sid = await newSession(bank, shift(TODAY, -9), shift(TODAY, 20));
    for (let round = 0; round < 6; round++) {
      const c = await cv(bank, { amount: 700 + round });
      const desc = `Race ${round}`;
      await importRows(sid, [`${shift(TODAY, -2)},${desc},,,${700 + round}.00,`]);
      const line = await lineOf(sid, desc);
      const [r, m] = await Promise.all([reverse(c.id), api("acctA", "post", "/api/bank-recon/matches", { statementLineId: line, bookSourceType: "CV", bookSourceId: c.id })]);
      const reversed = !!(await reversalJv(c.id));
      const matched = (await confirmedMatches(c.id)) > 0;
      expect([round, reversed && matched]).toEqual([round, false]);
      expect([round, [r.status, m.status].filter((s) => s === 200).length]).toEqual([round, 1]);
      expect(r.status === 200).toBe(reversed);
      expect(m.status === 200).toBe(matched);
    }
  });

  test("RCE-8 Reverse and a deposit-slip creation at the same moment: never both - no reversed CV on an active slip", async () => {
    const bank = await newBank("R2");
    for (let round = 0; round < 6; round++) {
      const c = await cv(bank, { moneyIn: true, amount: 800 + round });
      const [r, d] = await Promise.all([
        reverse(c.id),
        api("acctA", "post", "/api/bank-recon/deposit-slips", { bankAccountId: bank, depositDate: TODAY, items: [{ type: "CV", id: c.id }] }),
      ]);
      const reversed = !!(await reversalJv(c.id));
      const onSlip = (await activeSlipLines(c.id)) > 0;
      expect([round, reversed && onSlip]).toEqual([round, false]);
      expect([round, [r.status, d.status].filter((s) => s === 200).length]).toEqual([round, 1]);
    }
  });
});
