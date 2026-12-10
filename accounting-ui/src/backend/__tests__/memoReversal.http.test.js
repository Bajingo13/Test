// Phase 4F - Debit / Credit Memo Void and Reverse.
//   * Reverse: the memo stays Posted; one separate, balanced, Posted JV dated
//     today (lines swapped, same company / branch, JV-REV-DM|CM-<no>), linked
//     by source_module MEMO_REVERSAL
//   * Void: Posted -> Void in place, open period only
//   * reason required; maker / last editor refused (SUPER_ADMIN too);
//     ACCOUNTANT has no VOID authority; DM routes never touch a CM row
//   * party ledgers recognise the reversal AS OF its date: statements /
//     subsidiary ledger / AP payables show the memo on its date and the
//     opposite row on the reversal date; aging (-> dashboard) drops the memo
//     from the reversal date on; earlier periods are never rewritten
//   * exactly one reversing JV and one audit row under concurrency
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-MRV-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-MRV-";
const TODAY = AccountingPeriodService.toDateOnly(new Date()); // the API's reversal date
const shift = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const MEMO_DATE = shift(TODAY, -10);
const ids = { companies: [], users: [], banks: [], sessions: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, bank = {}, party = {};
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
  for (const [kind, type] of [["CUS", "CUSTOMER"], ["SUP", "SUPPLIER"]]) {
    const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')", [c.insertId, `${P}${kind}-${tag}`, type, `${P}${kind}-${tag}`]);
    party[`${kind}${tag}`] = { id: r.insertId, name: `${P}${kind}-${tag}` };
  }
}
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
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
  DM: { path: "/api/debit-memos", type: "DEBIT", audit: "MEMO_DEBIT" },
  CM: { path: "/api/credit-memos", type: "CREDIT", audit: "MEMO_CREDIT" },
};
// DM to a customer: Dr AR / Cr revenue (AR +). CM to a supplier: Dr expense / Cr AP (AP +).
function body(mod, { tag = "A", branchId = br.A1, date = MEMO_DATE, amount = 100, lines } = {}) {
  const n = `${P}${mod}-${++seq}`;
  const p = mod === "DM" ? party[`CUS${tag}`] : party[`SUP${tag}`];
  return {
    voucherNo: n, transactionDate: date, referenceNo: n, description: "UAT-MRV", status: "Draft",
    partyId: p.id, partyName: p.name,
    lines: lines || (mod === "DM" ? [L("AR", amount, 0), L("REV", 0, amount)] : [L("EXP", amount, 0), L("AP", 0, amount)]),
    totalDebit: amount, totalCredit: amount, currency: { companyId: co[tag] }, branchId,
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
// Sends the memo's own company (as the UI does) - a multi-company user must name it.
const act = async (who, mod, id, action, reason = `UAT-MRV ${action}`) => {
  const row = await one("SELECT company_id FROM memo_headers WHERE id = ?", [id]);
  const companyId = row ? row.company_id : co.A;
  return request(app).post(`${MOD[mod].path}/${id}/${action}`).set(as(who)).send(reason === null ? { companyId } : { reason, companyId });
};
const statusOf = async (id) => (await one("SELECT status FROM memo_headers WHERE id = ?", [id])).status;
const reversals = async (id) => q("SELECT * FROM jv_headers WHERE source_module = 'MEMO_REVERSAL' AND source_reference_id = ?", [id]);
const auditActions = async (mod, id) => (await q("SELECT action FROM audit_logs WHERE module = ? AND entity_type = ? AND entity_id = ? ORDER BY id", [MOD[mod].audit, MOD[mod].audit, id])).map((r) => r.action);
const count = (arr, v) => arr.filter((x) => x === v).length;
async function glNet(id) {
  const rows = await q(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM memo_lines l JOIN memo_headers h ON h.id = l.memo_id WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL
       SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE j.source_module = 'MEMO_REVERSAL' AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [id, id]);
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}
const zero = (...keys) => Object.fromEntries(keys.map((k) => [acc[k].code, 0]));
const get = async (who, url) => {
  const r = await request(app).get(url).set(as(who));
  if (r.status !== 200) throw new Error(`${url}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
// party keys end in their company tag (CUSA -> company A, SUPL -> company L)
const coOf = (partyKey) => co[partyKey.slice(-1)];
const statement = (ledger, partyKey, from, to) => get("checker", `/api/reports/${ledger === "AR" ? "ar" : "ap"}-statement-of-accounts?partyId=${party[partyKey].id}&from=${from}&to=${to}&companyId=${coOf(partyKey)}`);
const subsidiary = (ledger, partyKey, from, to) => get("checker", `/api/reports/subsidiary-ledger?type=${ledger}&partyId=${party[partyKey].id}&from=${from}&to=${to}&companyId=${coOf(partyKey)}`);
const aging = async (ledger, partyKey, asOf) => (await get("checker", `/api/reports/${ledger === "AR" ? "ar" : "ap"}-aging?asOf=${asOf}&partyId=${party[partyKey].id}&companyId=${coOf(partyKey)}`)).rows;
const tb = async (from, to, companyId = co.L) => get("checker", `/api/reports/trial-balance?from=${from}&to=${to}&companyId=${companyId}`);
const tbNet = (rows, key) => { const r = rows.find((x) => x.account_code === acc[key].code); return r ? Math.round((Number(r.debit) - Number(r.credit)) * 100) / 100 : 0; };
const round = (n) => Math.round(Number(n) * 100) / 100;

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]);
  await mkCompany("P", ["P1"]); // manages accounting periods
  await mkCompany("L", ["L1"]); // party-ledger tests: one memo per party at a time
  await mkUser("maker", "ACCOUNTANT", [co.A, co.L], [br.A1, br.L1]);
  await mkUser("acctPoster", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("branchA2", "ACCOUNTANT", [co.A], [br.A2]);
  await mkUser("checker", "ADMIN", [co.A, co.L]);
  await mkUser("checker2", "ADMIN", [co.A, co.L]);
  await mkUser("adminB", "ADMIN", [co.B]);
  await mkUser("superA", "SUPER_ADMIN", []);
  await mkUser("makerP", "ACCOUNTANT", [co.P], [br.P1]);
  await mkUser("checkerP", "ADMIN", [co.P]);
  await pool.query(
    "INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 1, 'UAT-MRV' FROM permissions WHERE module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND action = 'VOID'",
    [usr.branchA2.id]
  );
  await mkAccount("AR", "ASSET", "AR CODE");
  await mkAccount("AP", "LIABILITY", "AP CODE");
  await mkAccount("REV", "INCOME");
  await mkAccount("EXP", "EXPENSE");
  await mkBank("K1");
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    for (const t of ["bank_recon_adjustments", "bank_recon_matches", "bank_recon_statement_lines", "bank_recon_import_batches"]) {
      await pool.query(`DELETE FROM ${t} WHERE session_id IN (?)`, [ids.sessions.concat(0)]).catch(() => {});
    }
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["memo_lines", "memo_id", "memo_headers"]]) {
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

describe.each(["DM", "CM"])("%s reverse", (mod) => {
  const keys = mod === "DM" ? ["AR", "REV"] : ["EXP", "AP"];
  test("MRV-1 one balanced Posted reversing JV (lines swapped, same company / branch / reference / party, dated today, JV-REV-<DM|CM>-<no>); memo untouched; currency snapshot copied; GL nets to zero; one REVERSE audit row; detail + print show the link", async () => {
    const id = await posted(mod);
    const before = await one("SELECT status, total_debit, total_credit, transaction_date, branch_id, party_id FROM memo_headers WHERE id = ?", [id]);
    const orig = await q("SELECT account_code, debit, credit FROM memo_lines WHERE memo_id = ? ORDER BY id", [id]);
    const r = await act("checker", mod, id, "reverse");
    expect(r.status).toBe(200);
    const jvs = await reversals(id);
    expect(jvs).toHaveLength(1);
    const j = jvs[0];
    const no = (await one("SELECT voucher_no FROM memo_headers WHERE id = ?", [id])).voucher_no;
    expect([j.status, Number(j.total_debit), Number(j.total_credit), j.company_id, j.branch_id, j.voucher_no, j.reference_no, r.body.reversalDate])
      .toEqual(["Posted", 100, 100, co.A, br.A1, `JV-REV-${mod}-${no}`, no, TODAY]);
    expect(j.prepared_for).toBe(mod === "DM" ? party.CUSA.name : party.SUPA.name);
    const rev = await q("SELECT account_code, debit, credit FROM jv_lines WHERE jv_id = ? ORDER BY id", [j.id]);
    expect(rev.map((l) => [l.account_code, Number(l.debit), Number(l.credit)])).toEqual(orig.map((l) => [l.account_code, Number(l.credit), Number(l.debit)]));
    expect(await glNet(id)).toEqual(zero(...keys));
    expect(await one("SELECT status, total_debit, total_credit, transaction_date, branch_id, party_id FROM memo_headers WHERE id = ?", [id])).toEqual(before);
    const snapO = await one("SELECT currency_code, exchange_rate FROM transaction_currency_snapshots WHERE transaction_type = ? AND transaction_id = ?", [`MEMO_${MOD[mod].type}`, id]);
    const snapR = await one("SELECT currency_code, exchange_rate FROM transaction_currency_snapshots WHERE transaction_type = 'JV' AND transaction_id = ?", [j.id]);
    expect(snapR).toEqual(snapO);
    expect(count(await auditActions(mod, id), "REVERSE")).toBe(1);
    const g = await get("checker", `${MOD[mod].path}/${id}?companyId=${co.A}`);
    expect(g.reversal).toEqual(expect.objectContaining({ reversed: true, reversedByVoucher: j.voucher_no, reversalJvId: j.id }));
    const pr = await request(app).get(`/api/print/${mod === "DM" ? "debitMemo" : "creditMemo"}/${id}?companyId=${co.A}`).set(as("checker"));
    expect([pr.status, pr.body.reversal]).toEqual([200, expect.objectContaining({ reversed: true, reversedByVoucher: j.voucher_no })]);
  });

  test("MRV-2 no second reverse, no void after reverse, no reverse-of-reverse; nothing new written", async () => {
    const id = await posted(mod);
    const r = await act("checker", mod, id, "reverse");
    for (const a of ["reverse", "void"]) {
      const x = await act("checker2", mod, id, a);
      expect([a, x.status, x.body.code]).toEqual([a, 409, "TRANSACTION_ALREADY_REVERSED"]);
    }
    for (const a of ["reverse", "void"]) {
      const x = await request(app).post(`/api/jv/${r.body.reversalJvId}/${a}`).set(as("checker2")).send({ reason: "UAT-MRV", companyId: co.A });
      expect([a, x.status, x.body.code]).toEqual([a, 409, "TRANSACTION_IS_REVERSAL"]);
    }
    expect(await reversals(id)).toHaveLength(1);
    const acts = await auditActions(mod, id);
    expect([count(acts, "REVERSE"), count(acts, "VOID")]).toEqual([1, 0]);
  });
});

describe.each(["DM", "CM"])("%s void and refusals", (mod) => {
  test("MRV-3 void (open period): Void, no JV, GL effect gone, lines kept, one VOID audit row; then reverse and a second void refused", async () => {
    const id = await posted(mod);
    const v = await act("checker", mod, id, "void");
    expect([v.status, v.body.status]).toEqual([200, "Void"]);
    expect(await statusOf(id)).toBe("Void");
    expect(await reversals(id)).toHaveLength(0);
    expect(await glNet(id)).toEqual({});
    expect(Number((await one("SELECT COUNT(*) n FROM memo_lines WHERE memo_id = ?", [id])).n)).toBe(2);
    expect([(await act("checker2", mod, id, "reverse")).body.code, (await act("checker2", mod, id, "void")).body.code]).toEqual(["TRANSACTION_NOT_EDITABLE", "TRANSACTION_ALREADY_VOIDED"]);
    const acts = await auditActions(mod, id);
    expect([count(acts, "VOID"), count(acts, "REVERSE")]).toEqual([1, 0]);
  });

  test("MRV-4 Draft refused; reason required; a refusal writes no audit row and no JV", async () => {
    const { id } = await draft(mod);
    for (const a of ["void", "reverse"]) expect((await act("checker", mod, id, a)).body.code).toBe("TRANSACTION_NOT_POSTED");
    const p = await posted(mod);
    for (const a of ["void", "reverse"]) for (const reason of [null, "", "  "]) expect([a, reason, (await act("checker", mod, p, a, reason)).status]).toEqual([a, reason, 400]);
    for (const x of [id, p]) {
      const acts = await auditActions(mod, x);
      expect([count(acts, "VOID"), count(acts, "REVERSE")]).toEqual([0, 0]);
      expect(await reversals(x)).toHaveLength(0);
    }
    expect(await statusOf(p)).toBe("Posted");
  });

  test("MRV-5 maker and last editor refused (SUPER_ADMIN too); ACCOUNTANT refused by permission; another company 404; another branch refused; the other memo type's route answers 404", async () => {
    const { id, b } = await draft(mod);
    const e = await request(app).put(`${MOD[mod].path}/${id}`).set(as("checker2")).send({ ...b, description: "edited by checker2" });
    expect(e.status).toBe(200);
    await post(mod, id, { ...b, description: "edited by checker2" }, "checker");
    expect((await act("maker", mod, id, "reverse")).status).toBe(403);
    expect((await act("acctPoster", mod, id, "reverse")).status).toBe(403);
    for (const a of ["reverse", "void"]) {
      expect([a, (await act("checker2", mod, id, a)).body.code]).toEqual([a, "SELF_REVERSAL_NOT_ALLOWED"]);
      expect([403, 404]).toContain((await act("adminB", mod, id, a)).status); // another company's admin: refused either way
      expect([403, 404]).toContain((await act("branchA2", mod, id, a)).status);
      const other = mod === "DM" ? "CM" : "DM";
      expect([a, (await act("checker", other, id, a)).status]).toEqual([a, 404]);
    }
    const sa = await posted(mod, { maker: "superA" });
    for (const a of ["reverse", "void"]) expect([a, (await act("superA", mod, sa, a)).body.code]).toEqual([a, "SELF_REVERSAL_NOT_ALLOWED"]);
    expect(await reversals(id)).toHaveLength(0);
    expect(await statusOf(id)).toBe("Posted");
    expect((await act("checker", mod, id, "reverse")).status).toBe(200); // the poster, not the maker / last editor
  });
});

describe("accounting periods", () => {
  test.each(["DM", "CM"])("MRV-6 %s: void with the original period closed -> REVERSAL_REQUIRED; reverse into a closed period -> refused; reverse into the open current period works", async (mod) => {
    const [y, m] = TODAY.split("-").map(Number);
    const [my, mm] = MEMO_DATE.split("-").map(Number);
    const end = (yy, mo) => new Date(Date.UTC(yy, mo, 0)).toISOString().slice(0, 10);
    const per = (yy, mo) => [co.P, yy, mo, `${yy}-${String(mo).padStart(2, "0")}-01`, end(yy, mo)];
    await pool.query("DELETE FROM accounting_periods WHERE company_id = ?", [co.P]);
    // the memo is dated a month before today's, so its period can close alone
    const memoDate = shift(`${y}-${String(m).padStart(2, "0")}-01`, -5);
    const [dy, dm] = memoDate.split("-").map(Number);
    void my; void mm;
    await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, ?, ?, ?, ?, 'OPEN'), (?, ?, ?, ?, ?, 'OPEN')", [...per(dy, dm), ...per(y, m)]);
    const id = await posted(mod, { tag: "P", branchId: br.P1, maker: "makerP", checker: "checkerP", date: memoDate });
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, dy, dm]);
    expect((await act("checkerP", mod, id, "void")).body.code).toBe("REVERSAL_REQUIRED");
    await pool.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    expect((await act("checkerP", mod, id, "reverse")).body.code).toBe("ACCOUNTING_PERIOD_CLOSED");
    expect(await reversals(id)).toHaveLength(0);
    await pool.query("UPDATE accounting_periods SET status = 'OPEN' WHERE company_id = ? AND year = ? AND period_month = ?", [co.P, y, m]);
    expect((await act("checkerP", mod, id, "reverse")).status).toBe(200);
    expect(AccountingPeriodService.toDateOnly((await reversals(id))[0].transaction_date)).toBe(TODAY);
  });
});

describe("tax entries", () => {
  // transaction_tax_entries.transaction_type is VARCHAR(10): 'MEMO_DEBIT' fits, 'MEMO_CREDIT' (11) cannot -
  // no route writes memo tax rows; a Credit Memo can never carry one at all.
  test("MRV-7 a VAT tax row on a Debit Memo is mirrored negated on the reversing JV; an EWT row refuses the reversal", async () => {
    const dm = await posted("DM");
    const line = await one("SELECT id FROM memo_lines WHERE memo_id = ? AND account_id = ?", [dm, acc.REV.id]);
    await pool.query(
      `INSERT INTO transaction_tax_entries (company_id, transaction_type, transaction_id, line_id, entry_type, transaction_date, gross_amount, net_amount, vat_rate, vat_amount, vat_code, vat_treatment, account_id)
       VALUES (?, 'MEMO_DEBIT', ?, ?, 'OUTPUT_VAT', ?, 112, 100, 12, 12, 'V12', 'STANDARD', ?)`, [co.A, dm, line.id, MEMO_DATE, acc.REV.id]);
    const r = await act("checker", "DM", dm, "reverse");
    expect(r.status).toBe(200);
    const revLine = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [r.body.reversalJvId, acc.REV.id]);
    const rows = await q("SELECT line_id, entry_type, gross_amount, net_amount, vat_amount FROM transaction_tax_entries WHERE transaction_type = 'JV' AND transaction_id = ?", [r.body.reversalJvId]);
    expect(rows.map((x) => [x.line_id, x.entry_type, Number(x.gross_amount), Number(x.net_amount), Number(x.vat_amount)])).toEqual([[revLine.id, "OUTPUT_VAT", -112, -100, -12]]);
    const dm2 = await posted("DM");
    const cl = await one("SELECT id FROM memo_lines WHERE memo_id = ? ORDER BY id LIMIT 1", [dm2]);
    await pool.query("INSERT INTO transaction_tax_entries (company_id, transaction_type, transaction_id, line_id, entry_type, transaction_date, taxable_base, withheld_amount) VALUES (?, 'MEMO_DEBIT', ?, ?, 'EWT', ?, 100, 2)", [co.A, dm2, cl.id, MEMO_DATE]);
    const x = await act("checker", "DM", dm2, "reverse");
    expect([x.status, x.body.code]).toEqual([409, "TAX_ENTRY_REVERSAL_UNSUPPORTED"]);
    expect(await reversals(dm2)).toHaveLength(0);
    expect(count(await auditActions("DM", dm2), "REVERSE")).toBe(0);
  });
});

// Company L: one memo per party, so every party figure below is that memo's alone.
describe("party ledgers recognise the reversal as of its date (earlier periods unchanged)", () => {
  const before = shift(TODAY, -1);
  const windowStart = shift(TODAY, -30);
  let dm, cm, dmRev, cmRev;
  const snap = {};
  beforeAll(async () => {
    dm = await posted("DM", { tag: "L", branchId: br.L1, amount: 250 });
    cm = await posted("CM", { tag: "L", branchId: br.L1, amount: 90 });
    for (const [ledger, pk] of [["AR", "CUSL"], ["AP", "SUPL"]]) {
      snap[`${ledger}-stmt-before`] = await statement(ledger, pk, windowStart, before);
      snap[`${ledger}-sl-before`] = await subsidiary(ledger, pk, windowStart, before);
      snap[`${ledger}-aging-before`] = await aging(ledger, pk, before);
    }
    snap["tb-before"] = await tb(windowStart, before);
    snap["payables-before"] = await get("checker", `/api/reports/ap-payables-and-payments?partyId=${party.SUPL.id}&from=${windowStart}&to=${before}&companyId=${co.L}`);
    dmRev = (await act("checker", "DM", dm, "reverse")).body;
    cmRev = (await act("checker", "CM", cm, "reverse")).body;
  });

  test("MRV-8 AR / AP Statement of Accounts: a period before the reversal is unchanged; the period containing it shows the memo and its opposite; a period after starts from the netted balance", async () => {
    for (const [ledger, pk, amt, rev] of [["AR", "CUSL", 250, dmRev], ["AP", "SUPL", 90, cmRev]]) {
      expect([ledger, dmRev.reversalVoucher, cmRev.reversalVoucher].every(Boolean)).toBe(true);
      const earlier = await statement(ledger, pk, windowStart, before);
      expect([ledger, earlier]).toEqual([ledger, snap[`${ledger}-stmt-before`]]);
      expect([ledger, round(earlier.endingBalance)]).toEqual([ledger, amt]);
      const span = await statement(ledger, pk, windowStart, TODAY);
      expect([ledger, span.rows.map((r) => [r.sourceType, r.referenceNo, round(r.debit), round(r.credit)])]).toEqual([ledger, [
        [ledger === "AR" ? "DEBIT MEMO" : "CREDIT MEMO", span.rows[0].referenceNo, ledger === "AR" ? amt : 0, ledger === "AR" ? 0 : amt],
        [ledger === "AR" ? "DEBIT MEMO REVERSAL" : "CREDIT MEMO REVERSAL", rev.reversalVoucher, ledger === "AR" ? 0 : amt, ledger === "AR" ? amt : 0],
      ]]);
      expect([ledger, round(span.endingBalance)]).toEqual([ledger, 0]);
      const later = await statement(ledger, pk, TODAY, TODAY);
      expect([ledger, round(later.beginningBalance), round(later.endingBalance), later.rows.length]).toEqual([ledger, amt, 0, 1]);
      const after = await statement(ledger, pk, shift(TODAY, 1), shift(TODAY, 5));
      expect([ledger, round(after.beginningBalance), after.rows.length]).toEqual([ledger, 0, 0]);
    }
  });

  test("MRV-9 Subsidiary Ledger (AR / AP): earlier window unchanged; balance forward includes the memo; the reversal row nets it to zero", async () => {
    for (const [ledger, pk, amt] of [["AR", "CUSL", 250], ["AP", "SUPL", 90]]) {
      expect([ledger, await subsidiary(ledger, pk, windowStart, before)]).toEqual([ledger, snap[`${ledger}-sl-before`]]);
      const today = await subsidiary(ledger, pk, TODAY, TODAY);
      const rows = Array.isArray(today) ? today : today.rows;
      expect([ledger, rows.map((r) => r.source_type)]).toEqual([ledger, ["BALANCE FORWARD", ledger === "AR" ? "DEBIT MEMO REVERSAL" : "CREDIT MEMO REVERSAL"]]);
      expect([ledger, round(rows[0].running_balance), round(rows[rows.length - 1].running_balance)]).toEqual([ledger, amt, 0]);
    }
  });

  test("MRV-10 AR / AP aging (and so overdue / dashboard): the memo is open as of the day before its reversal, gone from the reversal date on", async () => {
    for (const [ledger, pk, id, amt] of [["AR", "CUSL", dm, 250], ["AP", "SUPL", cm, 90]]) {
      const early = await aging(ledger, pk, before);
      expect([ledger, early]).toEqual([ledger, snap[`${ledger}-aging-before`]]);
      expect([ledger, early.filter((r) => r.sourceId === id).map((r) => r.baseBalance)]).toEqual([ledger, [amt]]);
      expect([ledger, (await aging(ledger, pk, TODAY)).filter((r) => r.sourceId === id)]).toEqual([ledger, []]);
    }
    const dash = (to) => get("checker", `/api/dashboard/summary?from=${shift(to, -30)}&to=${to}&companyId=${co.L}`);
    // the dashboard's top-party list (wherever the section nests it)
    const partyBal = (s, key, pk) => {
      const found = [];
      const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") { if (Number(x.partyId) === party[pk].id && "balance" in x) found.push(String(x.balance)); Object.values(x).forEach(walk); } };
      walk(s.sections[key]);
      return found[0];
    };
    const d1 = await dash(before);
    const d2 = await dash(TODAY);
    expect([partyBal(d1, "receivables", "CUSL"), partyBal(d2, "receivables", "CUSL")]).toEqual(["250", undefined]);
    expect([partyBal(d1, "payables", "SUPL"), partyBal(d2, "payables", "SUPL")]).toEqual(["90", undefined]);
  });

  test("MRV-11 AP Payables & Payments: the period before the reversal keeps the credit memo; a period containing both nets it out", async () => {
    const early = await get("checker", `/api/reports/ap-payables-and-payments?partyId=${party.SUPL.id}&from=${windowStart}&to=${before}&companyId=${co.L}`);
    expect(early).toEqual(snap["payables-before"]);
    const row = (r) => (r.rows || r.suppliers || r.data || []).find((x) => Number(x.partyId ?? x.supplierId ?? x.id) === party.SUPL.id);
    expect(round(row(early).endingPayable)).toBe(90);
    const span = await get("checker", `/api/reports/ap-payables-and-payments?partyId=${party.SUPL.id}&from=${windowStart}&to=${TODAY}&companyId=${co.L}`);
    expect([round(row(span).creditMemos), round(row(span).endingPayable)]).toEqual([0, 0]);
  });

  test("MRV-12 Trial Balance / GL: the earlier window is unchanged; through the reversal date the memo accounts net to zero", async () => {
    expect(await tb(windowStart, before)).toEqual(snap["tb-before"]);
    expect([tbNet(snap["tb-before"], "AR"), tbNet(snap["tb-before"], "AP")]).not.toEqual([0, 0]);
    const t = await tb(windowStart, TODAY);
    const gl = await get("checker", `/api/reports/general-ledger?from=${windowStart}&to=${TODAY}&companyId=${co.L}&accountCode=${encodeURIComponent(acc.AR.code)}`);
    expect(round(gl.reduce((s, r) => s + Number(r.debit || 0) - Number(r.credit || 0), 0))).toBe(0);
    expect(gl.length).toBe(2);
    expect(t.find((r) => r.account_code === acc.REV.code)).toBeUndefined();
  });
});

describe("void and the party ledgers", () => {
  test("MRV-13 a voided memo leaves every party ledger (it never happened); aging and statements no longer carry it", async () => {
    const id = await posted("DM", { amount: 44 });
    const no = (await one("SELECT voucher_no FROM memo_headers WHERE id = ?", [id])).voucher_no;
    const has = async () => (await statement("AR", "CUSA", shift(TODAY, -30), TODAY)).rows.some((r) => r.referenceNo === no);
    expect(await has()).toBe(true);
    expect((await act("checker", "DM", id, "void")).status).toBe(200);
    expect(await has()).toBe(false);
    expect((await aging("AR", "CUSA", TODAY)).filter((r) => r.sourceId === id)).toEqual([]);
  });
});

describe("bank reconciliation", () => {
  test("MRV-14 a memo's reversing JV bank line is never a reconciliation book item and cannot be matched", async () => {
    const id = await posted("DM", { amount: 66, lines: [L("K1", 66, 0), L("REV", 0, 66)] });
    const s = await request(app).post(`/api/bank-recon/sessions?companyId=${co.A}`).set(as("checker"))
      .send({ companyId: co.A, bankAccountId: bank.K1, periodStart: shift(TODAY, -20), periodEnd: shift(TODAY, 10), dateToleranceDays: 3, statementBeginningBalance: 0, statementEndingBalance: 0 });
    expect(s.status).toBe(200);
    ids.sessions.push(s.body.id);
    const r = await act("checker", "DM", id, "reverse");
    expect(r.status).toBe(200);
    const items = (await get("checker", `/api/bank-recon/sessions/${s.body.id}/book-items?companyId=${co.A}`)).map((t) => `${t.sourceType}:${t.sourceId}`);
    expect(items).not.toContain(`JV:${r.body.reversalJvId}`);
    const sum = await get("checker", `/api/bank-recon/sessions/${s.body.id}/summary?companyId=${co.A}`);
    expect([sum.bookBalance, sum.difference, sum.outstandingChecks.length]).toEqual([0, 0, 0]);
    await request(app).post(`/api/bank-recon/sessions/${s.body.id}/import?companyId=${co.A}`).set(as("checker"))
      .attach("file", Buffer.from(["Date,Description,Reference,Check No,Debit,Credit", `${TODAY},Memo out,,,66.00,`].join("\n")), "stmt.csv");
    const line = await one("SELECT id FROM bank_recon_statement_lines WHERE session_id = ? AND description = 'Memo out'", [s.body.id]);
    const jl = await one("SELECT id FROM jv_lines WHERE jv_id = ? AND account_id = ?", [r.body.reversalJvId, acc.K1.id]);
    const m = await request(app).post(`/api/bank-recon/matches?companyId=${co.A}`).set(as("checker")).send({ companyId: co.A, statementLineId: line.id, bookSourceType: "JV", bookSourceId: r.body.reversalJvId, bookLineId: jl.id });
    expect([m.status, m.body.code]).toEqual([409, "BOOK_DOCUMENT_NOT_ELIGIBLE"]);
  });
});

describe("concurrency", () => {
  test.each([["DM", 2], ["DM", 5], ["CM", 2], ["CM", 5]])("MRV-15 %s x%d simultaneous reversals: exactly one reversing JV and one REVERSE audit row", async (mod, n) => {
    const id = await posted(mod);
    const results = await Promise.all(Array.from({ length: n }, (_, i) => act(i % 2 ? "checker2" : "superA", mod, id, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      expect(["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"]).toContain(r.body.code);
    }
    expect(await reversals(id)).toHaveLength(1);
    expect(count(await auditActions(mod, id), "REVERSE")).toBe(1);
  });
  test.each(["DM", "CM"])("MRV-16 %s reverse + void at the same moment: exactly one wins; GL effect removed once; one audit row", async (mod) => {
    const keys = mod === "DM" ? ["AR", "REV"] : ["EXP", "AP"];
    for (let round_ = 0; round_ < 4; round_++) {
      const id = await posted(mod);
      const [r, v] = await Promise.all([act("checker2", mod, id, "reverse"), act("superA", mod, id, "void")]);
      expect([round_, [r.status, v.status].filter((s) => s === 200).length]).toEqual([round_, 1]);
      expect(await glNet(id)).toEqual(r.status === 200 ? zero(...keys) : {});
      const acts = await auditActions(mod, id);
      expect(count(acts, "REVERSE") + count(acts, "VOID")).toBe(1);
    }
  });
});

describe("permission", () => {
  test("MRV-17 TRANSACTIONS.DEBIT_CREDIT_MEMO VOID: ADMIN granted, ACCOUNTANT explicitly denied", async () => {
    const rows = await q(`SELECT r.code, rp.granted FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
      WHERE p.module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND p.action = 'VOID' AND r.code IN ('ADMIN', 'ACCOUNTANT') ORDER BY r.code`);
    expect(rows.map((r) => [r.code, Number(r.granted)])).toEqual([["ACCOUNTANT", 0], ["ADMIN", 1]]);
  });
});
