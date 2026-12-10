// Phase 4D - APV / CV Void and Reverse foundation hardening.
//   * a REVERSED document (still Posted, linked reversing JV) can no longer
//     also be VOIDED - that removed its effect twice (phantom GL entries)
//   * Void / Reverse never change what a bank reconciliation or a deposit
//     slip records: active deposit-slip line, CONFIRMED match (finalized or
//     open session), or an effective date inside a FINALIZED reconciliation
//   * Finalize reads its session and summary under a row lock, so a
//     concurrent Void cannot slip in between
//   * duplicate reversal: exactly one reversing JV and one REVERSE audit row
//     under 2 / 5 simultaneous requests and reverse + void races
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-RVF-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-RVF-";
const DOC_DATE = "2097-03-10";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // reversal date used by the API
const ids = { companies: [], users: [], banks: [] };
const co = {};
const br = {};
const tok = {};
const usr = {};
const acc = {};
const bank = {};
const party = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
async function roleId(code) { return (await pool.query("SELECT id FROM roles WHERE code = ?", [code]))[0][0].id; }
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
  const [[p]] = await pool.query("SELECT id, name FROM general_libraries WHERE company_id = ? AND code = ?", [c.insertId, "__none__"]).catch(() => [[null]]);
  void p;
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [c.insertId, `${P}SUP-${tag}`, `${P}SUP-${tag}`]);
  party[tag] = { id: r.insertId, name: `${P}SUP-${tag}` };
}
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2097-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkBank(key) {
  const [b] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')",
    [co.A, `${P}${key}`, `${P}Bank`, `0000${key}`, `${P}${key}`, acc[key].id, acc[key].code]);
  bank[key] = b.insertId; ids.banks.push(b.insertId);
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });
const MOD = { APV: { path: "/api/apv", table: "apv_headers" }, CV: { path: "/api/cv", table: "cv_headers" } };
function body(mod, { tag = "A", branchId = br.A1, date = DOC_DATE, amount = 100, bankKey = "BANK1", status = "Draft", voucherNo } = {}) {
  const n = voucherNo || `${P}${mod}-${++seq}`;
  const p = party[tag];
  return {
    voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description: "UAT-RVF", status,
    supplierId: p.id, supplierName: p.name, payeeId: p.id, payeeName: p.name,
    lines: [L("EXP", amount, 0), L(bankKey, 0, amount)], totalDebit: amount, totalCredit: amount,
    currency: { companyId: co[tag] }, branchId, ...(mod === "CV" ? { paymentMethod: "Cash" } : {}),
  };
}
async function posted(mod, opts = {}) {
  const maker = opts.maker || "maker", checker = opts.checker || "checker";
  const b = body(mod, opts);
  const c = await request(app).post(MOD[mod].path).set(as(maker)).send(b);
  if (c.status !== 200) throw new Error(`${mod} draft: ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`${MOD[mod].path}/${c.body.id}`).set(as(checker)).send({ ...b, status: "Posted" });
  if (p.status !== 200) throw new Error(`${mod} post: ${p.status} ${JSON.stringify(p.body)}`);
  return c.body.id;
}
const act = (who, mod, id, action, reason = `UAT-RVF ${action}`) => request(app).post(`${MOD[mod].path}/${id}/${action}`).set(as(who)).send({ reason });
const statusOf = async (mod, id) => (await pool.query(`SELECT status FROM ${MOD[mod].table} WHERE id = ?`, [id]))[0][0].status;
const reversals = async (mod, id) => (await pool.query("SELECT id, voucher_no, total_debit, total_credit, status, branch_id FROM jv_headers WHERE source_module = ? AND source_reference_id = ?", [`${mod}_REVERSAL`, id]))[0];
const auditActions = async (mod, id) => (await pool.query("SELECT action FROM audit_logs WHERE module = 'TRANSACTIONS' AND entity_type = ? AND entity_id = ? ORDER BY id", [mod, id]))[0].map((r) => r.action);
// GL effect of the original (only while Posted) plus its Posted reversing JV, per account
async function glNet(mod, id) {
  const lines = mod === "APV" ? ["apv_lines", "apv_id"] : ["cv_lines", "cv_id"];
  const [rows] = await pool.query(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM ${lines[0]} l JOIN ${MOD[mod].table} h ON h.id = l.${lines[1]} WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL
       SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE j.source_module = ? AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [id, `${mod}_REVERSAL`, id]);
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}
// reconciliation fixtures
async function session(bankKey, { tag = "A", start, end, status = "IN_PROGRESS" }) {
  const [s] = await pool.query("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end, statement_beginning_balance, statement_ending_balance, status, created_by) VALUES (?, ?, ?, ?, 0, 0, ?, ?)",
    [co[tag], bank[bankKey], start, end, status, usr.superA.id]);
  return s.insertId;
}
async function confirmMatch(sessionId, bankKey, cvId, amount = 100, tag = "A") {
  const [b] = await pool.query("INSERT INTO bank_recon_import_batches (session_id, company_id, bank_account_id, file_name) VALUES (?, ?, ?, 'uat.csv')", [sessionId, co[tag], bank[bankKey]]);
  const [l] = await pool.query("INSERT INTO bank_recon_statement_lines (batch_id, session_id, company_id, bank_account_id, txn_date, debit, credit, match_status) VALUES (?, ?, ?, ?, ?, ?, 0, 'MATCHED')",
    [b.insertId, sessionId, co[tag], bank[bankKey], DOC_DATE, amount]);
  await pool.query("INSERT INTO bank_recon_matches (session_id, statement_line_id, book_source_type, book_source_id, match_type, status, amount, matched_by, matched_at) VALUES (?, ?, 'CV', ?, 'MANUAL', 'CONFIRMED', ?, ?, NOW())",
    [sessionId, l.insertId, cvId, amount, usr.superA.id]);
}
async function slip(bankKey, cvId, { status = "DRAFT", tag = "A" } = {}) {
  const [s] = await pool.query("INSERT INTO deposit_slips (company_id, bank_account_id, deposit_no, deposit_date, total_amount, status, created_by) VALUES (?, ?, ?, ?, 100, ?, ?)",
    [co[tag], bank[bankKey], `${P}DS-${++seq}`, DOC_DATE, status, usr.superA.id]);
  await pool.query("INSERT INTO deposit_slip_lines (deposit_slip_id, source_type, cv_id, amount, payment_method) VALUES (?, 'CV', ?, 100, 'Cash')", [s.insertId, cvId]);
  return s.insertId;
}

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]);
  await mkCompany("P", ["P1"]); // manages accounting periods
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("otherBranch", "ACCOUNTANT", [co.A], [br.A2]);
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("checker2", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B]);
  await mkUser("superA", "SUPER_ADMIN", []);
  await mkUser("makerP", "ACCOUNTANT", [co.P], [br.P1]);
  await mkUser("checkerP", "ADMIN", [co.P]);
  await mkAccount("EXP", "EXPENSE");
  for (const k of ["BANK1", "BANK2", "BANK3", "BANK4"]) { await mkAccount(k, "ASSET", "BANK / CASH"); await mkBank(k); }
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE m FROM bank_recon_matches m JOIN bank_recon_sessions s ON s.id = m.session_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM bank_recon_statement_lines l WHERE l.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_recon_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM deposit_slip_lines l JOIN deposit_slips s ON s.id = l.deposit_slip_id WHERE s.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM deposit_slips WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN apv_headers h ON h.id = ta.source_id AND ta.source_type = 'APV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"]]) {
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
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe.each(["APV", "CV"])("%s reverse and void", (mod) => {
  test("RVF-1 reverse: one balanced, posted reversing JV in the original's branch; GL nets to zero; one REVERSE audit row", async () => {
    const id = await posted(mod);
    const r = await act("checker", mod, id, "reverse");
    expect(r.status).toBe(200);
    const jvs = await reversals(mod, id);
    expect(jvs).toHaveLength(1);
    expect(Number(jvs[0].total_debit)).toBe(100);
    expect(Number(jvs[0].total_credit)).toBe(100);
    expect(jvs[0].status).toBe("Posted");
    expect(jvs[0].branch_id).toBe(br.A1);
    expect(await glNet(mod, id)).toEqual({ [acc.EXP.code]: 0, [acc.BANK1.code]: 0 });
    expect((await auditActions(mod, id)).filter((a) => a === "REVERSE")).toHaveLength(1);
    expect(await statusOf(mod, id)).toBe("Posted");
  });
  test("RVF-2 GAP FIXED: a reversed document can no longer also be voided (effect would be removed twice)", async () => {
    const id = await posted(mod);
    expect((await act("checker", mod, id, "reverse")).status).toBe(200);
    const v = await act("checker", mod, id, "void");
    expect(v.status).toBe(409);
    expect(v.body.code).toBe("TRANSACTION_ALREADY_REVERSED");
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await glNet(mod, id)).toEqual({ [acc.EXP.code]: 0, [acc.BANK1.code]: 0 });
    expect(await auditActions(mod, id)).not.toContain("VOID");
  });
  test("RVF-3 void (period open): status Void, no reversing JV, GL effect gone; then reverse is refused", async () => {
    const id = await posted(mod);
    const v = await act("checker", mod, id, "void");
    expect(v.status).toBe(200);
    expect(await statusOf(mod, id)).toBe("Void");
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await glNet(mod, id)).toEqual({});
    const r = await act("checker", mod, id, "reverse");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("TRANSACTION_NOT_EDITABLE");
    expect((await auditActions(mod, id)).filter((a) => a === "VOID")).toHaveLength(1);
  });
  test("RVF-4 Maker-Checker: the maker cannot reverse or void; another company answers not-found; nothing changes", async () => {
    const id = await posted(mod);
    for (const a of ["reverse", "void"]) {
      const r = await act("maker", mod, id, a);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("SELF_REVERSAL_NOT_ALLOWED");
      expect((await act("adminB", mod, id, a)).status).toBe(404);
    }
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await reversals(mod, id)).toHaveLength(0);
  });
  test("RVF-5 another branch's user cannot reverse it (branch isolation); nothing changes", async () => {
    const id = await posted(mod);
    const r = await act("otherBranch", mod, id, "reverse");
    expect([403, 404]).toContain(r.status);
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await statusOf(mod, id)).toBe("Posted");
  });
});

describe("bank reconciliation guard (CV)", () => {
  test("RVF-6 a CV confirmed in a FINALIZED reconciliation cannot be voided or reversed; document and session unchanged", async () => {
    const id = await posted("CV", { bankKey: "BANK2" });
    const s = await session("BANK2", { start: "2097-03-01", end: "2097-03-31", status: "FINALIZED" });
    await confirmMatch(s, "BANK2", id);
    for (const a of ["void", "reverse"]) {
      const r = await act("checker", "CV", id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "BANK_RECON_FINALIZED"]);
    }
    expect(await statusOf("CV", id)).toBe("Posted");
    expect(await reversals("CV", id)).toHaveLength(0);
    expect((await pool.query("SELECT status FROM bank_recon_sessions WHERE id = ?", [s]))[0][0].status).toBe("FINALIZED");
    expect((await pool.query("SELECT COUNT(*) n FROM bank_recon_matches WHERE session_id = ? AND status = 'CONFIRMED'", [s]))[0][0].n).toBe(1);
  });
  test("RVF-7 a CV matched in an OPEN reconciliation must be unmatched first", async () => {
    const id = await posted("CV", { bankKey: "BANK3", date: "2097-05-10" });
    const s = await session("BANK3", { start: "2097-05-01", end: "2097-05-31" });
    await confirmMatch(s, "BANK3", id);
    const r = await act("checker", "CV", id, "void");
    expect([r.status, r.body.code]).toEqual([409, "BANK_RECON_MATCHED"]);
    await pool.query("UPDATE bank_recon_matches SET status = 'REJECTED' WHERE session_id = ?", [s]); // unmatched
    expect((await act("checker", "CV", id, "void")).status).toBe(200);
  });
  test("RVF-8 an unmatched CV dated inside a FINALIZED period: void refused (would change it), reverse dated after it allowed", async () => {
    const id = await posted("CV", { bankKey: "BANK4", date: "2097-02-10" });
    await session("BANK4", { start: "2097-02-01", end: "2097-02-28", status: "FINALIZED" });
    const v = await act("checker", "CV", id, "void");
    expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
    expect(await statusOf("CV", id)).toBe("Posted");
    const r = await act("checker", "CV", id, "reverse"); // reversal dated today, after Feb 2097? no - before; see RVF-9
    expect(r.status).toBe(TODAY > "2097-02-28" ? 200 : 409);
  });
  test("RVF-9 a reversal dated inside a FINALIZED period is refused (also for an APV line on that bank account)", async () => {
    for (const mod of ["CV", "APV"]) {
      const id = await posted(mod, { bankKey: "BANK4", date: "2097-04-10" });
      // a finalized reconciliation whose period covers the reversal date (today)
      const s = await session("BANK4", { start: TODAY, end: TODAY, status: "FINALIZED" });
      const r = await act("checker", mod, id, "reverse");
      expect([mod, r.status, r.body.code]).toEqual([mod, 409, "BANK_RECON_PERIOD_FINALIZED"]);
      expect(await reversals(mod, id)).toHaveLength(0);
      await pool.query("DELETE FROM bank_recon_sessions WHERE id = ?", [s]);
    }
  });
  test("RVF-10 unrelated documents are not blocked: another bank account, a date after the finalized period, Draft editing", async () => {
    const other = await posted("CV", { bankKey: "BANK1", date: "2097-02-15" }); // BANK1 has no finalized session
    expect((await act("checker", "CV", other, "void")).status).toBe(200);
    const after = await posted("CV", { bankKey: "BANK4", date: "2097-06-15" }); // after BANK4's finalized Feb period
    expect((await act("checker", "CV", after, "void")).status).toBe(200);
    const d = body("CV", { bankKey: "BANK4", date: "2097-02-12" });
    const c = await request(app).post("/api/cv").set(as("maker")).send(d);
    expect(c.status).toBe(200);
    expect((await request(app).put(`/api/cv/${c.body.id}`).set(as("maker")).send({ ...d, description: "draft edit" })).status).toBe(200);
  });
});

describe("deposit slip guard (CV)", () => {
  test.each(["DRAFT", "DEPOSITED"])("RVF-11 a CV on an active %s deposit slip cannot be voided or reversed; the slip is left as it is", async (status) => {
    const id = await posted("CV", { bankKey: "BANK1", date: "2097-07-10" });
    const s = await slip("BANK1", id, { status });
    for (const a of ["void", "reverse"]) {
      const r = await act("checker", "CV", id, a);
      expect([a, r.status, r.body.code]).toEqual([a, 409, "DOCUMENT_ON_DEPOSIT_SLIP"]);
    }
    expect((await pool.query("SELECT COUNT(*) n FROM deposit_slip_lines WHERE deposit_slip_id = ? AND released_at IS NULL", [s]))[0][0].n).toBe(1);
    expect(await statusOf("CV", id)).toBe("Posted");
  });
  test("RVF-12 once the slip released it (cancelled), the CV can be voided", async () => {
    const id = await posted("CV", { bankKey: "BANK1", date: "2097-07-12" });
    const s = await slip("BANK1", id, { status: "DRAFT" });
    await pool.query("UPDATE deposit_slip_lines SET released_at = NOW() WHERE deposit_slip_id = ?", [s]);
    await pool.query("UPDATE deposit_slips SET status = 'CANCELLED' WHERE id = ?", [s]);
    expect((await act("checker", "CV", id, "void")).status).toBe(200);
  });
});

describe("accounting periods", () => {
  test("RVF-13 void with the original period closed -> REVERSAL_REQUIRED; reverse into a closed period -> ACCOUNTING_PERIOD_CLOSED; nothing created", async () => {
    const [y, m] = TODAY.split("-").map(Number);
    const end = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
    // the document's month (2097-03) and the reversal month (today) both managed
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2097, 3, '2097-03-01', '2097-03-31', 'OPEN')", [co.P]);
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, ?, ?, ?, ?, 'OPEN')", [co.P, y, m, `${y}-${String(m).padStart(2, "0")}-01`, end(y, m)]);
    tok.makerP; // fixtures for company P
    const id = await posted("CV", { tag: "P", branchId: br.P1, maker: "makerP", checker: "checkerP", bankKey: "BANK1" });
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = 2097 AND period_month = 3", [co.P]);
    const v = await act("checkerP", "CV", id, "void");
    expect([v.status, v.body.code]).toEqual([409, "REVERSAL_REQUIRED"]);
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    const r = await act("checkerP", "CV", id, "reverse");
    expect([r.status, r.body.code]).toEqual([409, "ACCOUNTING_PERIOD_CLOSED"]);
    expect(await reversals("CV", id)).toHaveLength(0);
    expect(await statusOf("CV", id)).toBe("Posted");
    await pool.query("UPDATE accounting_periods SET status = 'OPEN' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    expect((await act("checkerP", "CV", id, "reverse")).status).toBe(200); // original period stays closed, reversal lands in the open one
    expect((await reversals("CV", id))[0].status).toBe("Posted");
  });
});

describe("duplicate reversal under concurrency", () => {
  test.each([["APV", 2], ["APV", 5], ["CV", 2], ["CV", 5]])("RVF-14 %s x%d simultaneous reversals: exactly one reversing JV and one REVERSE audit row", async (mod, n) => {
    const id = await posted(mod);
    const results = await Promise.all(Array.from({ length: n }, (_, i) => act(i % 2 ? "checker2" : "checker", mod, id, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      // refused at once while the winner holds the document, or already reversed after it committed
      expect(["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"]).toContain(r.body.code);
    }
    expect(await reversals(mod, id)).toHaveLength(1);
    expect((await auditActions(mod, id)).filter((a) => a === "REVERSE")).toHaveLength(1);
    expect(await glNet(mod, id)).toEqual({ [acc.EXP.code]: 0, [acc.BANK1.code]: 0 });
    const again = await act("checker", mod, id, "reverse");
    expect([again.status, again.body.code]).toEqual([409, "TRANSACTION_ALREADY_REVERSED"]);
  });
  test.each(["APV", "CV"])("RVF-15 %s reverse + void at the same moment: exactly one wins, the GL effect is removed exactly once", async (mod) => {
    for (let round = 0; round < 4; round++) {
      const id = await posted(mod);
      const [r, v] = await Promise.all([act("checker", mod, id, "reverse"), act("checker2", mod, id, "void")]);
      expect([round, [r.status, v.status].filter((s) => s === 200).length]).toEqual([round, 1]);
      expect(await glNet(mod, id)).toEqual(r.status === 200 ? { [acc.EXP.code]: 0, [acc.BANK1.code]: 0 } : {});
      expect(await reversals(mod, id)).toHaveLength(r.status === 200 ? 1 : 0);
    }
  });
});

describe("reconciliation finalize race", () => {
  test("RVF-16 Void and Finalize at the same moment: a Void never commits after the period it changes was finalized", async () => {
    for (let round = 0; round < 5; round++) {
      const start = `2098-${String(round + 1).padStart(2, "0")}-01`;
      const end = `2098-${String(round + 1).padStart(2, "0")}-28`;
      const id = await posted("CV", { bankKey: "BANK3", date: `2098-${String(round + 1).padStart(2, "0")}-10` });
      const s = await session("BANK3", { start, end });
      const [v, f] = await Promise.all([
        act("checker", "CV", id, "void"),
        request(app).post(`/api/bank-recon/sessions/${s}/finalize`).set(as("superA")).send({ overrideReason: "UAT-RVF race" }),
      ]);
      expect([round, f.status]).toEqual([round, 200]);
      const [[voidRow]] = await pool.query("SELECT MAX(id) id FROM audit_logs WHERE module = 'TRANSACTIONS' AND entity_type = 'CV' AND entity_id = ? AND action = 'VOID'", [id]);
      const [[finRow]] = await pool.query("SELECT MAX(id) id FROM audit_logs WHERE module = 'BANK_RECON' AND entity_type = 'SESSION' AND entity_id = ? AND action = 'FINALIZE'", [s]);
      if (v.status === 200) {
        expect(voidRow.id).toBeLessThan(finRow.id); // the void committed first; finalize then saw it
      } else {
        expect([v.status, v.body.code]).toEqual([409, "BANK_RECON_PERIOD_FINALIZED"]);
        expect(voidRow.id).toBeNull();
        expect(await statusOf("CV", id)).toBe("Posted");
      }
    }
  });
});

describe("payment applications", () => {
  test("RVF-17 reversing a CV that paid an APV unwinds the application (APV open again); voiding the APV is refused while an active CV pays it", async () => {
    await mkAccountAp();
    const apvBody = { ...body("APV"), lines: [L("EXP", 100, 0), L("AP", 0, 100)] };
    const a = await request(app).post("/api/apv").set(as("maker")).send(apvBody);
    expect((await request(app).put(`/api/apv/${a.body.id}`).set(as("checker")).send({ ...apvBody, status: "Posted" })).status).toBe(200);
    const cvBody = { ...body("CV"), lines: [L("AP", 100, 0), L("BANK1", 0, 100)], apvApplications: [{ sourceId: a.body.id, amount: 100, applicationDate: DOC_DATE }] };
    const c = await request(app).post("/api/cv").set(as("maker")).send(cvBody);
    expect(c.status).toBe(200);
    expect((await request(app).put(`/api/cv/${c.body.id}`).set(as("checker")).send({ ...cvBody, status: "Posted" })).status).toBe(200);
    const apvVoid = await act("checker", "APV", a.body.id, "void");
    expect([apvVoid.status, apvVoid.body.code]).toEqual([409, "APV_HAS_ACTIVE_PAYMENTS"]);
    expect((await act("checker", "CV", c.body.id, "reverse")).status).toBe(200);
    const [[apps]] = await pool.query("SELECT COUNT(*) n FROM transaction_applications WHERE applied_type = 'CV' AND applied_id = ?", [c.body.id]);
    expect(Number(apps.n)).toBe(0);
    const [[apv]] = await pool.query("SELECT paid_amount, balance_amount FROM apv_headers WHERE id = ?", [a.body.id]);
    expect([Number(apv.paid_amount), Number(apv.balance_amount)]).toEqual([0, 100]);
    expect((await act("checker", "CV", c.body.id, "void")).body.code).toBe("TRANSACTION_ALREADY_REVERSED");
  });
});
async function mkAccountAp() { if (!acc.AP) await mkAccount("AP", "LIABILITY", "AP CODE"); }
