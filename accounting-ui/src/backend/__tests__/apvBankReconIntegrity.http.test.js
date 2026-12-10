// Phase 4E.1 - APV bank-account lines and bank reconciliation.
//   The reconciliation book side is built from CV / OR documents and Posted
//   JV lines on the bank GL account. An APV line on a bank GL account is
//   never part of it (APV is not a reconciliation book source). Before this
//   phase the APV's REVERSING JV (source_module APV_REVERSAL) WAS part of
//   it: reversing such an APV put a phantom bank movement into the
//   reconciliation (an outstanding deposit, a matching candidate, a
//   carried item every later period) that no statement line could ever
//   explain. The reversing JV of a document the reconciliation never sees
//   is now invisible to it too - unless a legacy CONFIRMED match already
//   reconciled that line, which keeps every past reconciliation as it was.
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-ABR-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const fs = require("fs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-ABR-";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const ids = { companies: [], users: [], banks: [], sessions: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {}, party = {};
const figures = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
async function mkUser(tag, roleCode, companies, branches = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkCompany(tag, branches) {
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
  co[tag] = c.insertId; ids.companies.push(c.insertId);
  for (const code of branches) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [c.insertId, `${P}${code}`, `${P}${code}`]))[0].insertId;
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, {
    currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2,
    symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId,
  });
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [c.insertId, `${P}SUP-${tag}`, `${P}SUP-${tag}`]);
  party[tag] = { id: r.insertId, name: `${P}SUP-${tag}` };
}
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2097-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkBank(key) {
  await mkAccount(key, "ASSET", "BANK / CASH");
  const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')",
    [co.A, `${P}${key}`, `${P}Bank`, `0000${key}`, `${P}${key}`, acc[key].id, acc[key].code]);
  bank[key] = b.insertId; ids.banks.push(b.insertId);
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });
const PATH = { APV: "/api/apv", CV: "/api/cv", JV: "/api/jv" };
// APV: Dr expense / Cr bank (an APV recorded against the bank account directly)
function body(mod, { bankKey, date, amount = 100, debitKey = "EXP", creditKey } = {}) {
  const n = `${P}${mod}-${++seq}`;
  const p = party.A;
  return {
    voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-ABR", status: "Draft",
    supplierId: p.id, supplierName: p.name, payeeId: p.id, payeeName: p.name, preparedFor: p.name,
    lines: [L(debitKey, amount, 0), L(creditKey || bankKey, 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: { companyId: co.A }, branchId: br.A1,
    ...(mod === "CV" ? { paymentMethod: "Cash", bankAccountId: bank[bankKey] } : {}),
  };
}
async function posted(mod, opts) {
  const b = body(mod, opts);
  const c = await request(app).post(PATH[mod]).set(as("maker")).send(b);
  if (c.status !== 200) throw new Error(`${mod} draft: ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`${PATH[mod]}/${c.body.id}`).set(as("checker")).send({ ...b, status: "Posted" });
  if (p.status !== 200) throw new Error(`${mod} post: ${p.status} ${JSON.stringify(p.body)}`);
  return c.body.id;
}
const act = (who, mod, id, action) => request(app).post(`${PATH[mod]}/${id}/${action}`).set(as(who)).send({ reason: `UAT-ABR ${action}` });
const reversalOf = (mod, id) => one("SELECT id, voucher_no, transaction_date FROM jv_headers WHERE source_module = ? AND source_reference_id = ? AND UPPER(status) = 'POSTED'", [`${mod}_REVERSAL`, id]);
async function apiSession(bankKey, start, end, { begin = 0, ending = 0 } = {}) {
  const r = await request(app).post("/api/bank-recon/sessions").set(as("checker"))
    .send({ bankAccountId: bank[bankKey], periodStart: start, periodEnd: end, dateToleranceDays: 3, statementBeginningBalance: begin, statementEndingBalance: ending });
  if (r.status !== 200) throw new Error(`session ${r.status} ${r.body.message}`);
  ids.sessions.push(r.body.id);
  return r.body.id;
}
async function importRows(sid, rows) {
  const r = await request(app).post(`/api/bank-recon/sessions/${sid}/import`).set(as("checker"))
    .attach("file", Buffer.from(["Date,Description,Reference,Check No,Debit,Credit", ...rows].join("\n")), "stmt.csv");
  if (r.status !== 200) throw new Error(`import ${r.status} ${r.body.message}`);
}
const stmtLine = async (sid, desc) => (await one("SELECT id FROM bank_recon_statement_lines WHERE session_id = ? AND description = ? ORDER BY id DESC LIMIT 1", [sid, desc])).id;
async function bookItems(sid) {
  const r = await request(app).get(`/api/bank-recon/sessions/${sid}/book-items`).set(as("checker"));
  expect(r.status).toBe(200);
  return r.body.map((t) => `${t.sourceType}:${t.sourceId}`);
}
async function summary(sid) {
  const s = (await request(app).get(`/api/bank-recon/sessions/${sid}/summary`).set(as("checker"))).body;
  const ids_ = (xs) => (xs || []).map((t) => `${t.sourceType}:${t.sourceId}:${t.amount}`);
  return { bookBalance: s.bookBalance, adjustedBank: s.adjustedBank, difference: s.difference, outstandingChecks: ids_(s.outstandingChecks), depositsInTransit: ids_(s.depositsInTransit) };
}
// GL balance of a bank account (all Posted documents; the trial balance's canonical union)
async function glBank(bankKey) {
  const rows = (await request(app).get(`/api/reports/trial-balance?from=2000-01-01&to=2099-12-31&companyId=${co.A}`).set(as("checker"))).body;
  const r = rows.find((x) => x.account_code === acc[bankKey].code);
  return r ? Math.round((Number(r.debit) - Number(r.credit)) * 100) / 100 : 0;
}
const matchJv = async (sid, desc, jvId, bankKey) => {
  const line = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [jvId, acc[bankKey].id]);
  return request(app).post("/api/bank-recon/matches").set(as("checker")).send({ statementLineId: await stmtLine(sid, desc), bookSourceType: "JV", bookSourceId: jvId, bookLineId: line.id });
};

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", ["A1"]);
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("checker2", "ADMIN", [co.A]);
  await mkUser("superA", "SUPER_ADMIN", []);
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("AR", "ASSET");
  for (const k of ["B1", "B2", "B3", "B4", "B5", "B6", "B7"]) await mkBank(k);
});

afterAll(async () => {
  try {
    if (process.env.P4E1_FIGURES) fs.writeFileSync(process.env.P4E1_FIGURES, JSON.stringify(figures, null, 2));
    const cos = ids.companies.concat(0);
    const sess = ids.sessions.concat(0);
    for (const t of ["bank_recon_adjustments", "bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) {
      await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [sess]).catch(() => {});
    }
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN apv_headers h ON h.id = ta.source_id AND ta.source_type = 'APV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]);
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]);
    }
    await pool.query("DELETE FROM transaction_tax_entries WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM transaction_currency_snapshots WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM audit_logs WHERE company_id IN (?) OR user_id IN (?)", [cos, ids.users.concat(0)]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks.concat(0)]);
    await pool.query("DELETE FROM general_libraries WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM currency_rates WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("reproduction - reversing an APV that has a bank-account line", () => {
  test("ABR-1 no statement movement: the reconciliation never saw the APV, so after reversal it must not see a phantom deposit either; GL nets to zero", async () => {
    const apv = await posted("APV", { bankKey: "B1", date: shift(TODAY, -3) });
    const jv = await posted("JV", { bankKey: "B1", date: shift(TODAY, -2), amount: 50, debitKey: "B1", creditKey: "AR" }); // an ordinary JV deposit
    const sid = await apiSession("B1", shift(TODAY, -9), shift(TODAY, 20));
    const before = { summary: await summary(sid), items: await bookItems(sid), glBank: await glBank("B1") };
    const r = await act("checker", "APV", apv, "reverse");
    expect(r.status).toBe(200);
    const rev = await reversalOf("APV", apv);
    const after = { summary: await summary(sid), items: await bookItems(sid), glBank: await glBank("B1") };
    figures.ABR1 = { apvId: apv, ordinaryJvId: jv, reversalJvId: rev.id, reversalVoucher: rev.voucher_no, before, after };

    expect(before.summary).toEqual({ bookBalance: 50, adjustedBank: 50, difference: 0, outstandingChecks: [], depositsInTransit: [`JV:${jv}:50`] });
    expect([before.glBank, after.glBank]).toEqual([-50, 50]); // GL: -100 APV + 50 JV, then the reversal adds +100
    expect(after.items).not.toContain(`JV:${rev.id}`);
    expect(after.items).toContain(`JV:${jv}`);
    expect(after.summary).toEqual(before.summary); // the reconciliation is unchanged by the reversal
  });

  test("ABR-2 the statement shows the real APV payment: the unexplained statement line is unchanged; the reversal adds no book item and no carried item next period", async () => {
    const apv = await posted("APV", { bankKey: "B2", date: shift(TODAY, -4), amount: 100 });
    const sid = await apiSession("B2", shift(TODAY, -9), shift(TODAY, 20), { begin: 0, ending: -100 });
    await importRows(sid, [`${shift(TODAY, -4)},APV paid,,,100.00,`]);
    const before = await summary(sid);
    expect((await act("checker", "APV", apv, "reverse")).status).toBe(200);
    const rev = await reversalOf("APV", apv);
    const after = await summary(sid);
    const next = await apiSession("B2", shift(TODAY, 21), shift(TODAY, 50), { begin: -100, ending: -100 });
    const nextSummary = await summary(next);
    figures.ABR2 = { apvId: apv, reversalJvId: rev.id, before, after, nextPeriod: nextSummary };
    expect(before).toEqual({ bookBalance: 0, adjustedBank: -100, difference: -100, outstandingChecks: [], depositsInTransit: [] });
    expect(after).toEqual(before);
    expect(nextSummary.depositsInTransit).toEqual([]); // no phantom carried item
    expect(nextSummary.bookBalance).toBe(-100);
  });

  test("ABR-3 the APV's reversing JV line cannot be matched to a statement line (it never moved money through the bank)", async () => {
    const apv = await posted("APV", { bankKey: "B3", date: shift(TODAY, -3), amount: 130 });
    const sid = await apiSession("B3", shift(TODAY, -9), shift(TODAY, 20));
    await importRows(sid, [`${TODAY},Phantom in,,,,130.00`]);
    expect((await act("checker", "APV", apv, "reverse")).status).toBe(200);
    const rev = await reversalOf("APV", apv);
    const m = await matchJv(sid, "Phantom in", rev.id, "B3");
    figures.ABR3 = { reversalJvId: rev.id, matchStatus: m.status, matchCode: m.body.code };
    expect([m.status, m.body.code]).toEqual([409, "BOOK_DOCUMENT_NOT_ELIGIBLE"]);
    expect(Number((await one("SELECT COUNT(*) n FROM bank_recon_matches WHERE book_source_type = 'JV' AND book_source_id = ? AND status = 'CONFIRMED'", [rev.id])).n)).toBe(0);
  });
});

describe("unchanged behaviour", () => {
  test("ABR-4 a LEGACY APV reversing JV line that was already CONFIRMED-matched keeps reconciling exactly as before (past reconciliations unchanged)", async () => {
    const apv = await posted("APV", { bankKey: "B4", date: shift(TODAY, -3), amount: 70 });
    const sid = await apiSession("B4", shift(TODAY, -9), shift(TODAY, 20), { begin: 0, ending: 70 });
    await importRows(sid, [`${TODAY},Legacy in,,,,70.00`]);
    expect((await act("checker", "APV", apv, "reverse")).status).toBe(200);
    const rev = await reversalOf("APV", apv);
    const line = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [rev.id, acc.B4.id]);
    const stmt = await stmtLine(sid, "Legacy in");
    // a match recorded before Phase 4E.1 refused it
    await pool.query("INSERT INTO bank_recon_matches (session_id, statement_line_id, book_source_type, book_source_id, book_line_id, match_type, status, amount, matched_by, matched_at) VALUES (?, ?, 'JV', ?, ?, 'MANUAL', 'CONFIRMED', 70, ?, NOW())",
      [sid, stmt, rev.id, line.id, usr.superA.id]);
    await pool.query("UPDATE bank_recon_statement_lines SET match_status = 'MATCHED' WHERE id = ?", [stmt]);
    const s = await summary(sid);
    figures.ABR4 = { reversalJvId: rev.id, summary: s };
    expect(s).toEqual({ bookBalance: 70, adjustedBank: 70, difference: 0, outstandingChecks: [], depositsInTransit: [] });
  });

  test("ABR-5 voiding an APV with a bank line (open period) leaves the reconciliation unchanged; a finalized period still refuses it", async () => {
    const apv = await posted("APV", { bankKey: "B5", date: shift(TODAY, -3), amount: 40 });
    const sid = await apiSession("B5", shift(TODAY, -9), shift(TODAY, 20));
    const before = await summary(sid);
    expect((await act("checker", "APV", apv, "void")).status).toBe(200);
    expect(await summary(sid)).toEqual(before);
    const locked = await posted("APV", { bankKey: "B6", date: "2097-02-10", amount: 40 });
    await pool.query("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end, statement_beginning_balance, statement_ending_balance, status, created_by) VALUES (?, ?, '2097-02-01', '2097-02-28', 0, 0, 'FINALIZED', ?)",
      [co.A, bank.B6, usr.superA.id]);
    const v = await act("checker", "APV", locked, "void");
    expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
  });

  test("ABR-6 a reversed CV (a real reconciliation book source) still leaves together with its reversing JV; an ordinary JV and CV still reconcile", async () => {
    const cv = await posted("CV", { bankKey: "B7", date: shift(TODAY, -3), amount: 90 });
    const keep = await posted("CV", { bankKey: "B7", date: shift(TODAY, -3), amount: 20 });
    const sid = await apiSession("B7", shift(TODAY, -9), shift(TODAY, 20));
    expect((await act("checker", "CV", cv, "reverse")).status).toBe(200);
    const rev = await reversalOf("CV", cv);
    const s = await summary(sid);
    const items = await bookItems(sid);
    expect(items).toEqual(expect.arrayContaining([`CV:${keep}`]));
    expect(items).not.toContain(`CV:${cv}`);
    expect(items).not.toContain(`JV:${rev.id}`);
    expect(s).toEqual({ bookBalance: -20, adjustedBank: -20, difference: 0, outstandingChecks: [`CV:${keep}:20`], depositsInTransit: [] });
  });
});

describe("Maker-Checker", () => {
  test.each(["APV", "CV"])("ABR-7 SUPER_ADMIN cannot reverse or void a %s they prepared; another checker can", async (mod) => {
    const b = body(mod, { bankKey: "B1", date: shift(TODAY, -1), amount: 15 });
    const c = await request(app).post(PATH[mod]).set(as("superA")).send(b);
    expect(c.status).toBe(200);
    expect((await request(app).put(`${PATH[mod]}/${c.body.id}`).set(as("checker")).send({ ...b, status: "Posted" })).status).toBe(200);
    for (const a of ["reverse", "void"]) {
      const r = await act("superA", mod, c.body.id, a);
      expect([mod, a, r.status, r.body.code]).toEqual([mod, a, 403, "SELF_REVERSAL_NOT_ALLOWED"]);
    }
    expect(await reversalOf(mod, c.body.id)).toBeUndefined();
    expect((await act("checker2", mod, c.body.id, "void")).status).toBe(200);
  });
});
