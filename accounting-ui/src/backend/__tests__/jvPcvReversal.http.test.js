// Phase 4E - Journal Voucher and Petty Cash Voucher Void / Reverse.
//   * Reverse: the original stays Posted; one separate, balanced, Posted JV
//     dated today with every line's debit/credit swapped, in the original's
//     company and branch, linked by JV_REVERSAL / PCV_REVERSAL
//   * Void: Posted -> Void in place, open period only (closed -> REVERSAL_REQUIRED)
//   * reason required; maker / last editor refused (SUPER_ADMIN too);
//     ACCOUNTANT has no VOID authority; system-generated JVs refused; no
//     reverse-of-reverse; void-after-reverse and reverse-after-void refused
//   * bank reconciliation: finalized / matched JV lines protected, reversed
//     pair leaves candidates and outstanding lists together, a PCV bank line
//     is never reversed
//   * exactly one reversing JV and one audit row under concurrency
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-JPR-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-JPR-";
const DOC_DATE = "2097-03-10";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const ids = { companies: [], users: [], banks: [], sessions: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {}, party = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
async function roleId(code) { return (await one("SELECT id FROM roles WHERE code = ?", [code])).id; }
async function mkUser(tag, roleCode, companies, branches = []) {
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, await roleId(roleCode)]);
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
const MOD = {
  JV: { path: "/api/jv", table: "jv_headers", lines: "jv_lines", fk: "jv_id", audit: "JV" },
  PCV: { path: "/api/petty-cash", table: "petty_cash_headers", lines: "petty_cash_lines", fk: "petty_cash_id", audit: "PETTY_CASH" },
};
// Dr debitKey / Cr creditKey (default: Dr expense / Cr petty-cash fund - no bank)
function body(mod, { tag = "A", branchId = br.A1, date = DOC_DATE, amount = 100, debitKey = "EXP", creditKey = "FUND", lines, voucherNo } = {}) {
  const n = voucherNo || `${P}${mod}-${++seq}`;
  const p = party[tag];
  return {
    voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-JPR", status: "Draft",
    preparedFor: p.name, payeeId: p.id, payeeName: p.name,
    lines: lines || [L(debitKey, amount, 0), L(creditKey, 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: { companyId: co[tag] }, branchId,
  };
}
async function draft(mod, opts = {}) {
  const b = body(mod, opts);
  const c = await request(app).post(MOD[mod].path).set(as(opts.maker || "maker")).send(b);
  if (c.status !== 200) throw new Error(`${mod} draft: ${c.status} ${JSON.stringify(c.body)}`);
  return { id: c.body.id, b };
}
async function post(mod, id, b, who = "checker") {
  const p = await request(app).put(`${MOD[mod].path}/${id}`).set(as(who)).send({ ...b, status: "Posted" });
  if (p.status !== 200) throw new Error(`${mod} post: ${p.status} ${JSON.stringify(p.body)}`);
}
async function posted(mod, opts = {}) {
  const { id, b } = await draft(mod, opts);
  await post(mod, id, b, opts.checker || "checker");
  return id;
}
// AB-RELEASE-04C: a Super Admin works in the company selected in the shared header
// (X-Active-Company) - there is no silent first-company default any more. The
// documents here belong to company A. Other users keep sending no company: their
// own assignments decide (another company still answers not-found).
const act = (who, mod, id, action, reason = `UAT-JPR ${action}`) => {
  const r = request(app).post(`${MOD[mod].path}/${id}/${action}`).set(as(who));
  if (who === "superA") r.set("X-Active-Company", String(co.A));
  return r.send(reason === null ? {} : { reason });
};
const statusOf = async (mod, id) => (await one(`SELECT status FROM ${MOD[mod].table} WHERE id = ?`, [id])).status;
const reversals = async (mod, id) => q("SELECT * FROM jv_headers WHERE source_module = ? AND source_reference_id = ?", [`${mod}_REVERSAL`, id]);
const auditActions = async (mod, id) => (await q("SELECT action FROM audit_logs WHERE module = ? AND entity_type = ? AND entity_id = ? ORDER BY id", [MOD[mod].audit, MOD[mod].audit, id])).map((r) => r.action);
const count = (arr, v) => arr.filter((x) => x === v).length;
// GL effect of the original (only while Posted) plus its Posted reversing JV, per account
async function glNet(mod, id) {
  const m = MOD[mod];
  const rows = await q(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM ${m.lines} l JOIN ${m.table} h ON h.id = l.${m.fk} WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL
       SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE j.source_module = ? AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [id, `${mod}_REVERSAL`, id]);
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}
const zero = (...keys) => Object.fromEntries(keys.map((k) => [acc[k].code, 0]));
// reconciliation fixtures (direct rows - guard tests)
async function session(bankKey, { start, end, status = "IN_PROGRESS" }) {
  const [s] = await pool.query("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end, statement_beginning_balance, statement_ending_balance, status, created_by) VALUES (?, ?, ?, ?, 0, 0, ?, ?)",
    [co.A, bank[bankKey], start, end, status, usr.superA.id]);
  ids.sessions.push(s.insertId);
  return s.insertId;
}
async function confirmJvMatch(sessionId, bankKey, jvId, amount = 100) {
  const line = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [jvId, acc[bankKey].id]);
  const [b] = await pool.query("INSERT INTO bank_recon_import_batches (session_id, company_id, bank_account_id, file_name) VALUES (?, ?, ?, 'uat.csv')", [sessionId, co.A, bank[bankKey]]);
  const [l] = await pool.query("INSERT INTO bank_recon_statement_lines (batch_id, session_id, company_id, bank_account_id, txn_date, debit, credit, match_status) VALUES (?, ?, ?, ?, ?, ?, 0, 'MATCHED')",
    [b.insertId, sessionId, co.A, bank[bankKey], DOC_DATE, amount]);
  await pool.query("INSERT INTO bank_recon_matches (session_id, statement_line_id, book_source_type, book_source_id, book_line_id, match_type, status, amount, matched_by, matched_at) VALUES (?, ?, 'JV', ?, ?, 'MANUAL', 'CONFIRMED', ?, ?, NOW())",
    [sessionId, l.insertId, jvId, line.id, amount, usr.superA.id]);
}
// reconciliation through the API (candidate / summary tests)
async function apiSession(bankKey, start, end) {
  const r = await request(app).post("/api/bank-recon/sessions").set(as("checker"))
    .send({ bankAccountId: bank[bankKey], periodStart: start, periodEnd: end, dateToleranceDays: 3, statementBeginningBalance: 0, statementEndingBalance: 0 });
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
const bookItems = async (sid) => {
  const r = await request(app).get(`/api/bank-recon/sessions/${sid}/book-items`).set(as("checker"));
  expect(r.status).toBe(200);
  return r.body.map((t) => `${t.sourceType}:${t.sourceId}`);
};
const summary = async (sid) => (await request(app).get(`/api/bank-recon/sessions/${sid}/summary`).set(as("checker"))).body;
const bankLine = async (jvId, bankKey) => one("SELECT id, jv_id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [jvId, acc[bankKey].id]);
const matchJv = (sid, desc, jvId, lineId) => stmtLine(sid, desc).then((statementLineId) =>
  request(app).post("/api/bank-recon/matches").set(as("checker")).send({ statementLineId, bookSourceType: "JV", bookSourceId: jvId, bookLineId: lineId }));

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]);
  await mkCompany("P", ["P1"]); // manages accounting periods
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("acctPoster", "ACCOUNTANT", [co.A], [br.A1]); // POSTING.POST but no JV / PCV VOID
  await mkUser("branchA2", "ACCOUNTANT", [co.A], [br.A2]); // given VOID per user below
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("checker2", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B]);
  await mkUser("superA", "SUPER_ADMIN", []);
  await mkUser("makerP", "ACCOUNTANT", [co.P], [br.P1]);
  await mkUser("checkerP", "ADMIN", [co.P]);
  for (const k of ["JV", "PETTY_CASH"]) {
    await pool.query(
      "INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 1, 'UAT-JPR' FROM permissions WHERE module_key = ? AND action = 'VOID'",
      [usr.branchA2.id, `TRANSACTIONS.${k}`]
    );
  }
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("FUND", "ASSET"); // petty cash fund - not a bank account
  await mkAccount("EXPT", "EXPENSE"); // trial-balance test only
  await mkAccount("FUNDT", "ASSET");
  for (const k of ["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9", "K10"]) await mkBank(k);
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    const sess = ids.sessions.concat(0);
    for (const t of ["bank_recon_adjustments", "bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) {
      await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [sess]).catch(() => {});
    }
    await pool.query("DELETE m FROM bank_recon_matches m JOIN bank_recon_sessions s ON s.id = m.session_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_recon_statement_lines WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_recon_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["petty_cash_lines", "petty_cash_id", "petty_cash_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]);
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]);
    }
    await pool.query("DELETE FROM transaction_tax_entries WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM transaction_currency_snapshots WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM audit_logs WHERE company_id IN (?) OR user_id IN (?)", [cos, ids.users.concat(0)]);
    await pool.query("DELETE FROM accounting_periods WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks.concat(0)]);
    await pool.query("DELETE FROM general_libraries WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM currency_rates WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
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

describe.each(["JV", "PCV"])("%s reverse", (mod) => {
  test("JPR-1 one balanced Posted reversing JV (lines swapped, same company / branch / reference, dated today); original untouched; GL nets to zero; one REVERSE audit row", async () => {
    const id = await posted(mod);
    const before = await one(`SELECT status, total_debit, total_credit, transaction_date, branch_id FROM ${MOD[mod].table} WHERE id = ?`, [id]);
    const origLines = await q(`SELECT account_code, debit, credit FROM ${MOD[mod].lines} WHERE ${MOD[mod].fk} = ? ORDER BY id`, [id]);
    const r = await act("checker", mod, id, "reverse");
    expect(r.status).toBe(200);
    expect(r.body.reversalDate).toBe(TODAY);
    const jvs = await reversals(mod, id);
    expect(jvs).toHaveLength(1);
    const j = jvs[0];
    expect([j.status, Number(j.total_debit), Number(j.total_credit), j.company_id, j.branch_id]).toEqual(["Posted", 100, 100, co.A, br.A1]);
    expect(AccountingPeriodService.toDateOnly(j.transaction_date)).toBe(TODAY);
    const origNo = (await one(`SELECT voucher_no FROM ${MOD[mod].table} WHERE id = ?`, [id])).voucher_no;
    expect([j.voucher_no, r.body.reversalVoucher, j.reference_no]).toEqual([`JV-REV-${mod}-${origNo}`, `JV-REV-${mod}-${origNo}`, origNo]);
    expect(j.description).toContain("Reason: UAT-JPR reverse");
    const revLines = await q("SELECT account_code, debit, credit FROM jv_lines WHERE jv_id = ? ORDER BY id", [j.id]);
    expect(revLines.map((l) => [l.account_code, Number(l.debit), Number(l.credit)])).toEqual(origLines.map((l) => [l.account_code, Number(l.credit), Number(l.debit)]));
    expect(await glNet(mod, id)).toEqual(zero("EXP", "FUND"));
    const after = await one(`SELECT status, total_debit, total_credit, transaction_date, branch_id FROM ${MOD[mod].table} WHERE id = ?`, [id]);
    expect(after).toEqual(before);
    expect(count(await auditActions(mod, id), "REVERSE")).toBe(1);
    // the read API reports the derived reversed state
    const g = await request(app).get(`${MOD[mod].path}/${id}`).set(as("checker"));
    expect(g.body.reversal).toEqual(expect.objectContaining({ reversed: true, reversedByVoucher: j.voucher_no, reversalJvId: j.id }));
    const gr = await request(app).get(`/api/jv/${j.id}`).set(as("checker"));
    expect([gr.body.sourceModule, gr.body.sourceReferenceId]).toEqual([`${mod}_REVERSAL`, id]);
  });

  test("JPR-2 a reversed document cannot be reversed again or voided; nothing new is written", async () => {
    const id = await posted(mod);
    expect((await act("checker", mod, id, "reverse")).status).toBe(200);
    for (const a of ["reverse", "void"]) {
      const r = await act("checker2", mod, id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "TRANSACTION_ALREADY_REVERSED"]);
    }
    expect(await reversals(mod, id)).toHaveLength(1);
    expect(await statusOf(mod, id)).toBe("Posted");
    const acts = await auditActions(mod, id);
    expect([count(acts, "REVERSE"), count(acts, "VOID")]).toEqual([1, 0]);
  });

  test("JPR-3 the reversing JV itself can never be voided or reversed (no reverse-of-reverse)", async () => {
    const id = await posted(mod);
    const r = await act("checker", mod, id, "reverse");
    for (const a of ["reverse", "void"]) {
      const x = await act("checker2", "JV", r.body.reversalJvId, a);
      expect([a, x.status, x.body.code]).toEqual([a, 409, "TRANSACTION_IS_REVERSAL"]);
    }
    expect((await one("SELECT status FROM jv_headers WHERE id = ?", [r.body.reversalJvId])).status).toBe("Posted");
    expect(await reversals("JV", r.body.reversalJvId)).toHaveLength(0);
  });
});

describe.each(["JV", "PCV"])("%s void", (mod) => {
  test("JPR-4 void (period open): status Void, no reversing JV, GL effect gone, one VOID audit row; then reverse and a second void are refused", async () => {
    const id = await posted(mod);
    const v = await act("checker", mod, id, "void");
    expect([v.status, v.body.status]).toEqual([200, "Void"]);
    expect(await statusOf(mod, id)).toBe("Void");
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await glNet(mod, id)).toEqual({});
    expect((await q(`SELECT COUNT(*) n FROM ${MOD[mod].lines} WHERE ${MOD[mod].fk} = ?`, [id]))[0].n).toBe(2); // history preserved
    const r = await act("checker2", mod, id, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "TRANSACTION_NOT_EDITABLE"]);
    const v2 = await act("checker2", mod, id, "void");
    expect([v2.status, v2.body.code]).toEqual([409, "TRANSACTION_ALREADY_VOIDED"]);
    const acts = await auditActions(mod, id);
    expect([count(acts, "VOID"), count(acts, "REVERSE")]).toEqual([1, 0]);
  });

  test("JPR-5 a Draft cannot be voided or reversed; a reason is required; refusals write no audit row", async () => {
    const { id } = await draft(mod);
    for (const a of ["void", "reverse"]) {
      const r = await act("checker", mod, id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "TRANSACTION_NOT_POSTED"]);
    }
    const p = await posted(mod);
    for (const a of ["void", "reverse"]) {
      for (const reason of [null, "", "   "]) {
        const r = await act("checker", mod, p, a, reason);
        expect([a, reason, r.status]).toEqual([a, reason, 400]);
      }
    }
    expect(await statusOf(mod, p)).toBe("Posted");
    expect(await reversals(mod, p)).toHaveLength(0);
    for (const x of [id, p]) {
      const acts = await auditActions(mod, x);
      expect([count(acts, "VOID"), count(acts, "REVERSE")]).toEqual([0, 0]);
    }
  });
});

describe.each(["JV", "PCV"])("%s authority (Maker-Checker, permissions, isolation)", (mod) => {
  test("JPR-6 the maker and the last editor are refused; the poster (a different user) may reverse", async () => {
    const { id, b } = await draft(mod);
    const e = await request(app).put(`${MOD[mod].path}/${id}`).set(as("checker2")).send({ ...b, description: "edited by checker2" });
    expect(e.status).toBe(200);
    await post(mod, id, { ...b, description: "edited by checker2" }, "checker");
    const m = await act("maker", mod, id, "reverse");
    expect(m.status).toBe(403); // ACCOUNTANT: no VOID permission at all
    const le = await act("checker2", mod, id, "reverse");
    expect([le.status, le.body.code]).toEqual([403, "SELF_REVERSAL_NOT_ALLOWED"]);
    const lev = await act("checker2", mod, id, "void");
    expect([lev.status, lev.body.code]).toEqual([403, "SELF_REVERSAL_NOT_ALLOWED"]);
    expect(await reversals(mod, id)).toHaveLength(0);
    expect((await act("checker", mod, id, "reverse")).status).toBe(200);
  });

  test("JPR-7 SUPER_ADMIN is still subject to Maker-Checker: cannot reverse or void what they prepared", async () => {
    const id = await posted(mod, { maker: "superA" });
    for (const a of ["reverse", "void"]) {
      const r = await act("superA", mod, id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 403, "SELF_REVERSAL_NOT_ALLOWED"]);
    }
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await reversals(mod, id)).toHaveLength(0);
    expect((await act("checker2", mod, id, "void")).status).toBe(200);
  });

  test("JPR-8 ACCOUNTANT (POSTING.POST, no VOID) is refused by permission; another company answers not-found; another branch is refused", async () => {
    const id = await posted(mod);
    for (const a of ["reverse", "void"]) {
      expect((await act("acctPoster", mod, id, a)).status).toBe(403);
      expect((await act("adminB", mod, id, a)).status).toBe(404);
      const x = await act("branchA2", mod, id, a); // has VOID via a user grant, but not branch A1
      expect([403, 404]).toContain(x.status);
    }
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await reversals(mod, id)).toHaveLength(0);
    const acts = await auditActions(mod, id);
    expect([count(acts, "VOID"), count(acts, "REVERSE")]).toEqual([0, 0]);
  });
});

describe("system-generated journal vouchers", () => {
  test.each(["BANK_RECON", "FX_REVALUATION", "FX_REVALUATION_REVERSAL", "APV_REVERSAL", "CV_REVERSAL"])("JPR-9 a Posted %s JV is never voided or reversed here", async (source) => {
    const [h] = await pool.query("INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, source_reference_id, created_by, posted_by, posted_at) VALUES (?, ?, ?, ?, 50, 50, 'Posted', ?, 999999, ?, ?, NOW())",
      [co.A, br.A1, `${P}SYS-${++seq}`, DOC_DATE, source, usr.maker.id, usr.checker2.id]);
    await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, debit, credit) VALUES (?, ?, ?, 'x', 50, 0), (?, ?, ?, 'x', 0, 50)",
      [h.insertId, acc.EXP.id, acc.EXP.code, h.insertId, acc.FUND.id, acc.FUND.code]);
    const expected = source.endsWith("_REVERSAL") ? "TRANSACTION_IS_REVERSAL" : "SYSTEM_GENERATED_JOURNAL";
    for (const a of ["reverse", "void"]) {
      const r = await act("checker", "JV", h.insertId, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, expected]);
    }
    expect((await one("SELECT status FROM jv_headers WHERE id = ?", [h.insertId])).status).toBe("Posted");
    expect(await reversals("JV", h.insertId)).toHaveLength(0);
    expect(await auditActions("JV", h.insertId)).toEqual([]);
  });
});

describe("accounting periods", () => {
  test.each(["JV", "PCV"])("JPR-10 %s: void with the original period closed -> REVERSAL_REQUIRED; reverse into a closed period -> ACCOUNTING_PERIOD_CLOSED; reverse into the open period works", async (mod) => {
    const [y, m] = TODAY.split("-").map(Number);
    const end = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
    await pool.query("DELETE FROM accounting_periods WHERE company_id = ?", [co.P]);
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2097, 3, '2097-03-01', '2097-03-31', 'OPEN')", [co.P]);
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, ?, ?, ?, ?, 'OPEN')", [co.P, y, m, `${y}-${String(m).padStart(2, "0")}-01`, end(y, m)]);
    const id = await posted(mod, { tag: "P", branchId: br.P1, maker: "makerP", checker: "checkerP" });
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = 2097 AND period_month = 3", [co.P]);
    const v = await act("checkerP", mod, id, "void");
    expect([v.status, v.body.code]).toEqual([409, "REVERSAL_REQUIRED"]);
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    const r = await act("checkerP", mod, id, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "ACCOUNTING_PERIOD_CLOSED"]);
    expect(await reversals(mod, id)).toHaveLength(0);
    await pool.query("UPDATE accounting_periods SET status = 'OPEN' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    const ok = await act("checkerP", mod, id, "reverse");
    expect(ok.status).toBe(200);
    expect(AccountingPeriodService.toDateOnly((await reversals(mod, id))[0].transaction_date)).toBe(TODAY);
    expect(await statusOf(mod, id)).toBe("Posted");
  });
});

describe("structured tax entries", () => {
  test("JPR-11 a VAT tax row on the original is mirrored with negated amounts on the reversing JV's matching line", async () => {
    const id = await posted("JV");
    const line = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [id, acc.EXP.id]);
    await pool.query(
      `INSERT INTO transaction_tax_entries (company_id, transaction_type, transaction_id, line_id, entry_type, party_name_snapshot, transaction_date, gross_amount, net_amount, vat_rate, vat_amount, vat_code, vat_treatment, account_id)
       VALUES (?, 'JV', ?, ?, 'INPUT_VAT', 'UAT', ?, 112, 100, 12, 12, 'V12', 'STANDARD', ?)`, [co.A, id, line.id, DOC_DATE, acc.EXP.id]);
    const r = await act("checker", "JV", id, "reverse");
    expect(r.status).toBe(200);
    const revLine = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [r.body.reversalJvId, acc.EXP.id]);
    const rows = await q("SELECT line_id, entry_type, gross_amount, net_amount, vat_amount, vat_rate, vat_code, vat_treatment FROM transaction_tax_entries WHERE transaction_type = 'JV' AND transaction_id = ?", [r.body.reversalJvId]);
    expect(rows.map((x) => [x.line_id, x.entry_type, Number(x.gross_amount), Number(x.net_amount), Number(x.vat_amount), Number(x.vat_rate), x.vat_code, x.vat_treatment]))
      .toEqual([[revLine.id, "INPUT_VAT", -112, -100, -12, 12, "V12", "STANDARD"]]);
  });
  test("JPR-12 a tax row a reversal cannot mirror (EWT) refuses the reversal - nothing is written", async () => {
    const id = await posted("PCV");
    const line = await one("SELECT id FROM petty_cash_lines WHERE petty_cash_id = ? ORDER BY id LIMIT 1", [id]);
    await pool.query("INSERT INTO transaction_tax_entries (company_id, transaction_type, transaction_id, line_id, entry_type, transaction_date, taxable_base, withheld_amount) VALUES (?, 'PETTY_CASH', ?, ?, 'EWT', ?, 100, 2)", [co.A, id, line.id, DOC_DATE]);
    const r = await act("checker", "PCV", id, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "TAX_ENTRY_REVERSAL_UNSUPPORTED"]);
    expect(await reversals("PCV", id)).toHaveLength(0);
    expect(count(await auditActions("PCV", id), "REVERSE")).toBe(0);
  });
});

describe("trial balance and general ledger", () => {
  test("JPR-13 after reversing a JV and a PCV the trial balance no longer carries their accounts; the general ledger shows both sides", async () => {
    const from = TODAY < DOC_DATE ? TODAY : DOC_DATE, to = TODAY < DOC_DATE ? DOC_DATE : TODAY;
    const tb = async () => (await request(app).get(`/api/reports/trial-balance?from=${from}&to=${to}&companyId=${co.A}`).set(as("checker"))).body;
    const tbRow = (rows, key) => rows.find((r) => r.account_code === acc[key].code);
    const jv = await posted("JV", { debitKey: "EXPT", creditKey: "FUNDT", amount: 250 });
    const pcv = await posted("PCV", { debitKey: "EXPT", creditKey: "FUNDT", amount: 75 });
    let rows = await tb();
    expect([Number(tbRow(rows, "EXPT").debit), Number(tbRow(rows, "FUNDT").credit)]).toEqual([325, 325]);
    expect((await act("checker", "JV", jv, "reverse")).status).toBe(200);
    rows = await tb();
    expect([Number(tbRow(rows, "EXPT").debit), Number(tbRow(rows, "FUNDT").credit)]).toEqual([75, 75]);
    expect((await act("checker", "PCV", pcv, "reverse")).status).toBe(200);
    rows = await tb();
    expect(tbRow(rows, "EXPT")).toBeUndefined();
    expect(tbRow(rows, "FUNDT")).toBeUndefined();
    const gl = await request(app).get(`/api/reports/general-ledger?from=${from}&to=${to}&companyId=${co.A}&accountCode=${encodeURIComponent(acc.EXPT.code)}`).set(as("checker"));
    expect(gl.status).toBe(200);
    const net = gl.body.reduce((s, r) => s + Number(r.debit || 0) - Number(r.credit || 0), 0);
    expect(Math.round(net * 100) / 100).toBe(0);
    expect(gl.body.length).toBe(4); // two originals + two reversing JVs, nothing duplicated
  });
});

describe("bank reconciliation guards (JV bank lines)", () => {
  test("JPR-14 a JV line confirmed in a FINALIZED reconciliation: void and reverse refused; document and session unchanged", async () => {
    const id = await posted("JV", { creditKey: "K1" });
    const s = await session("K1", { start: "2097-03-01", end: "2097-03-31", status: "FINALIZED" });
    await confirmJvMatch(s, "K1", id);
    for (const a of ["void", "reverse"]) {
      const r = await act("checker", "JV", id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "BANK_RECON_FINALIZED"]);
    }
    expect(await statusOf("JV", id)).toBe("Posted");
    expect(await reversals("JV", id)).toHaveLength(0);
    expect((await one("SELECT status FROM bank_recon_sessions WHERE id = ?", [s])).status).toBe("FINALIZED");
  });
  test("JPR-15 a JV line matched in an OPEN reconciliation must be unmatched first", async () => {
    const id = await posted("JV", { creditKey: "K2", date: "2097-05-10" });
    const s = await session("K2", { start: "2097-05-01", end: "2097-05-31" });
    await confirmJvMatch(s, "K2", id);
    for (const a of ["void", "reverse"]) {
      const r = await act("checker", "JV", id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "BANK_RECON_MATCHED"]);
    }
    await pool.query("UPDATE bank_recon_matches SET status = 'REJECTED' WHERE session_id = ?", [s]);
    expect((await act("checker", "JV", id, "void")).status).toBe(200);
  });
  test("JPR-16 an unmatched JV bank line inside a FINALIZED period: void refused; a reversal dated inside a finalized period refused", async () => {
    const id = await posted("JV", { creditKey: "K3", date: "2097-02-10" });
    await session("K3", { start: "2097-02-01", end: "2097-02-28", status: "FINALIZED" });
    const v = await act("checker", "JV", id, "void");
    expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
    // (a separate bank: K3's finalized 2097 period also ends after today, so it
    // correctly refuses any reversal dated today on K3)
    const id2 = await posted("JV", { creditKey: "K10", date: "2097-04-10" });
    const s = await session("K10", { start: TODAY, end: TODAY, status: "FINALIZED" });
    const r = await act("checker", "JV", id2, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
    expect(await reversals("JV", id2)).toHaveLength(0);
    await pool.query("DELETE FROM bank_recon_sessions WHERE id = ?", [s]);
    expect((await act("checker", "JV", id2, "reverse")).status).toBe(200);
    // a JV with no bank line is never blocked by another bank's reconciliation
    const plain = await posted("JV", { date: "2097-02-12" });
    expect((await act("checker", "JV", plain, "void")).status).toBe(200);
  });
  test("JPR-17 a PCV with a bank line is never reversed (the reconciliation book balance ignores PCV lines); it may still be voided in an open, unreconciled period", async () => {
    const id = await posted("PCV", { creditKey: "K4", date: "2097-06-10" });
    const r = await act("checker", "PCV", id, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "PCV_BANK_LINE_REVERSAL_UNSUPPORTED"]);
    expect(await reversals("PCV", id)).toHaveLength(0);
    await session("K4", { start: "2097-06-01", end: "2097-06-30", status: "FINALIZED" });
    const v = await act("checker", "PCV", id, "void");
    expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
    const id2 = await posted("PCV", { creditKey: "K4", date: "2097-07-10" });
    expect((await act("checker", "PCV", id2, "void")).status).toBe(200);
  });
});

describe("bank reconciliation candidates and outstanding items", () => {
  test("JPR-18 a reversed JV's bank line and its reversing JV leave the book items and the outstanding list together; book balance stays reconciled; an ordinary JV is unaffected", async () => {
    const normal = await posted("JV", { creditKey: "K5", date: shift(TODAY, -3), amount: 300 });
    const rev = await posted("JV", { creditKey: "K5", date: shift(TODAY, -3), amount: 400 });
    const sid = await apiSession("K5", shift(TODAY, -9), shift(TODAY, 20));
    let items = await bookItems(sid);
    expect(items).toEqual(expect.arrayContaining([`JV:${normal}`, `JV:${rev}`]));
    const r = await act("checker", "JV", rev, "reverse");
    expect(r.status).toBe(200);
    items = await bookItems(sid);
    expect(items).toContain(`JV:${normal}`);
    expect(items).not.toContain(`JV:${rev}`);
    expect(items).not.toContain(`JV:${r.body.reversalJvId}`);
    const s = await summary(sid);
    expect(s.outstandingChecks.map((t) => `${t.sourceType}:${t.sourceId}`)).toEqual([`JV:${normal}`]);
    expect(s.depositsInTransit).toEqual([]);
    expect([s.bookBalance, s.adjustedBank, s.difference]).toEqual([-300, -300, 0]);
  });
  test("JPR-19 an EARLIER period (ending before the reversal date) is unchanged: the JV was outstanding then", async () => {
    const jv = await posted("JV", { creditKey: "K6", date: shift(TODAY, -30), amount: 120 });
    const past = await apiSession("K6", shift(TODAY, -40), shift(TODAY, -10));
    const before = await summary(past);
    expect(before.outstandingChecks.map((t) => t.sourceId)).toContain(jv);
    expect((await act("checker", "JV", jv, "reverse")).status).toBe(200);
    const after = await summary(past);
    expect(after.outstandingChecks.map((t) => t.sourceId)).toContain(jv);
    expect([after.bookBalance, after.adjustedBank, after.difference]).toEqual([before.bookBalance, before.adjustedBank, before.difference]);
  });
  test("JPR-20 matching a reversed JV's line, or its reversing JV's line, is refused; an ordinary JV still matches", async () => {
    const normal = await posted("JV", { creditKey: "K7", date: shift(TODAY, -2), amount: 510 });
    const rev = await posted("JV", { creditKey: "K7", date: shift(TODAY, -2), amount: 520 });
    const sid = await apiSession("K7", shift(TODAY, -9), shift(TODAY, 20));
    await importRows(sid, [`${shift(TODAY, -2)},Out A,,,510.00,`, `${shift(TODAY, -2)},Out B,,,520.00,`, `${TODAY},In B,,,,520.00`]);
    const r = await act("checker", "JV", rev, "reverse");
    expect(r.status).toBe(200);
    const m1 = await matchJv(sid, "Out B", rev, (await bankLine(rev, "K7")).id);
    expect([m1.status, m1.body.code]).toEqual([409, "BOOK_DOCUMENT_REVERSED"]);
    const m2 = await matchJv(sid, "In B", r.body.reversalJvId, (await bankLine(r.body.reversalJvId, "K7")).id);
    expect([m2.status, m2.body.code]).toEqual([409, "BOOK_DOCUMENT_NOT_ELIGIBLE"]);
    const m3 = await matchJv(sid, "Out A", normal, (await bankLine(normal, "K7")).id);
    expect(m3.status).toBe(200);
    expect(Number((await one("SELECT COUNT(*) n FROM bank_recon_matches WHERE session_id = ? AND status = 'CONFIRMED'", [sid])).n)).toBe(1);
  });
});

describe("concurrency", () => {
  test.each([["JV", 2], ["JV", 5], ["PCV", 2], ["PCV", 5]])("JPR-21 %s x%d simultaneous reversals: exactly one reversing JV and one REVERSE audit row", async (mod, n) => {
    const id = await posted(mod);
    const results = await Promise.all(Array.from({ length: n }, (_, i) => act(i % 2 ? "checker2" : "superA", mod, id, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      expect(["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"]).toContain(r.body.code);
    }
    expect(await reversals(mod, id)).toHaveLength(1);
    expect(count(await auditActions(mod, id), "REVERSE")).toBe(1);
    expect(await glNet(mod, id)).toEqual(zero("EXP", "FUND"));
  });
  test.each(["JV", "PCV"])("JPR-22 %s reverse + void at the same moment: exactly one wins; the GL effect is removed exactly once; one audit row", async (mod) => {
    for (let round = 0; round < 4; round++) {
      const id = await posted(mod);
      const [r, v] = await Promise.all([act("checker2", mod, id, "reverse"), act("superA", mod, id, "void")]);
      expect([round, [r.status, v.status].filter((s) => s === 200).length]).toEqual([round, 1]);
      expect(await glNet(mod, id)).toEqual(r.status === 200 ? zero("EXP", "FUND") : {});
      expect(await reversals(mod, id)).toHaveLength(r.status === 200 ? 1 : 0);
      const acts = await auditActions(mod, id);
      expect(count(acts, "REVERSE") + count(acts, "VOID")).toBe(1);
    }
  });
  test("JPR-23 reverse + bank match of the same JV line at the same moment: never both", async () => {
    const sid = await apiSession("K8", shift(TODAY, -9), shift(TODAY, 20));
    await importRows(sid, [0, 1, 2].map((round) => `${shift(TODAY, -2)},Race ${round},,,${600 + round}.00,`));
    for (let round = 0; round < 3; round++) {
      const jv = await posted("JV", { creditKey: "K8", date: shift(TODAY, -2), amount: 600 + round });
      const lineId = (await bankLine(jv, "K8")).id;
      const [r, m] = await Promise.all([act("checker2", "JV", jv, "reverse"), matchJv(sid, `Race ${round}`, jv, lineId)]);
      const matched = Number((await one("SELECT COUNT(*) n FROM bank_recon_matches WHERE book_source_type = 'JV' AND book_source_id = ? AND status = 'CONFIRMED'", [jv])).n);
      const reversed = (await reversals("JV", jv)).length;
      expect([round, matched + reversed]).toEqual([round, 1]);
      expect([round, r.status === 200]).toEqual([round, reversed === 1]);
      expect([round, m.status === 200]).toEqual([round, matched === 1]);
    }
  });
  test("JPR-24 Void and Finalize at the same moment: a JV void never commits after the period it changes was finalized", async () => {
    for (let round = 0; round < 4; round++) {
      const mm = String(round + 1).padStart(2, "0");
      const id = await posted("JV", { creditKey: "K9", date: `2098-${mm}-10` });
      const s = await session("K9", { start: `2098-${mm}-01`, end: `2098-${mm}-28` });
      const [v, f] = await Promise.all([
        act("checker", "JV", id, "void"),
        request(app).post(`/api/bank-recon/sessions/${s}/finalize`).set(as("superA")).send({ overrideReason: "UAT-JPR race" }),
      ]);
      expect([round, f.status]).toEqual([round, 200]);
      const [[voidRow]] = await pool.query("SELECT MAX(id) id FROM audit_logs WHERE module = 'JV' AND entity_type = 'JV' AND entity_id = ? AND action = 'VOID'", [id]);
      const [[finRow]] = await pool.query("SELECT MAX(id) id FROM audit_logs WHERE module = 'BANK_RECON' AND entity_type = 'SESSION' AND entity_id = ? AND action = 'FINALIZE'", [s]);
      if (v.status === 200) {
        expect(voidRow.id).toBeLessThan(finRow.id);
      } else {
        expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
        expect(voidRow.id).toBeNull();
        expect(await statusOf("JV", id)).toBe("Posted");
      }
    }
  });
});

describe("permission migration", () => {
  test("JPR-25 TRANSACTIONS.JV / PETTY_CASH VOID exist and are granted to ADMIN only (never ACCOUNTANT); the file is additive and idempotent", async () => {
    // ACCOUNTANT carries an explicit granted = 0 row, so a re-run of the
    // blanket TRANSACTIONS.% grant (user_access_control_migration.sql) can
    // never turn it on.
    const acct = await q(
      `SELECT p.module_key, rp.granted FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
        WHERE r.code = 'ACCOUNTANT' AND p.action = 'VOID' AND p.module_key IN ('TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH') ORDER BY p.module_key`);
    expect(acct.map((r) => [r.module_key, Number(r.granted)])).toEqual([["TRANSACTIONS.JV", 0], ["TRANSACTIONS.PETTY_CASH", 0]]);
    const rows = await q(
      `SELECT p.module_key, r.code FROM permissions p
         LEFT JOIN role_permissions rp ON rp.permission_id = p.id AND rp.granted = 1
         LEFT JOIN roles r ON r.id = rp.role_id
        WHERE p.action = 'VOID' AND p.module_key IN ('TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH') ORDER BY p.module_key, r.code`);
    expect(rows.map((r) => [r.module_key, r.code])).toEqual([["TRANSACTIONS.JV", "ADMIN"], ["TRANSACTIONS.PETTY_CASH", "ADMIN"]]);
    const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "phase4e_jv_pcv_void_permissions_migration.sql"), "utf8");
    const body = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(body).not.toMatch(/\b(ALTER|DROP|CREATE|DELETE|UPDATE|TRUNCATE)\b/i);
    expect((body.match(/INSERT IGNORE INTO/g) || []).length).toBe(3);
    // the only ACCOUNTANT statement writes granted = 0
    expect(body).toMatch(/SELECT r\.id, p\.id, 0\s+FROM roles r[\s\S]*?WHERE r\.code = 'ACCOUNTANT';/);
    expect((body.match(/'ACCOUNTANT'/g) || []).length).toBe(1);
    expect(require("../scripts/migrationOrder").MIGRATION_ORDER).toContain("phase4e_jv_pcv_void_permissions_migration.sql");
  });
});
