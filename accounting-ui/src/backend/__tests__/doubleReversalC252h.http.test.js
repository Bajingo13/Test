// Phase C2.5-2H - double-reversal P0, every module that can reverse a posted
// accounting document (APV, CV, JV, PCV, Debit Memo, Credit Memo, FX
// revaluation). Production 214fc91 let a REVERSED APV / CV also be VOIDED
// (effect removed twice) and let a simultaneous reverse + void both commit.
// Each module is checked for: first reversal; sequential retry (network
// retry / repeated submit); a different user retrying; void after reverse;
// simultaneous duplicate reversals; simultaneous reverse + void; a failure
// part-way through the reversal followed by a retry; maker-checker;
// cross-company and cross-branch refusal; the database backstop; and the
// accounting effect (GL nets to zero, trial balance balanced, subsidiary
// ledger consistent, original amounts unchanged).
// Maker-Checker ENFORCED. Disposable local test database only. Prefix UAT-C252H-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-C252H-";
const DOC_DATE = "2097-04-14";
const TODAY = AccountingPeriodService.toDateOnly(new Date());
const FROM = TODAY < DOC_DATE ? TODAY : DOC_DATE;
const TO = TODAY < DOC_DATE ? DOC_DATE : TODAY;
const TRIGGER = "c252h_fail_reversal_line";
const ids = { companies: [], users: [], banks: [] };
const co = {};
const br = {};
const tok = {};
const usr = {};
const acc = {};
const party = {};
const originals = []; // [mod, id, totalDebit, totalCredit] captured at posting
let seq = 0;

const MOD = {
  APV: { path: "/api/apv", table: "apv_headers", lines: ["apv_lines", "apv_id"], src: "APV_REVERSAL", audit: ["TRANSACTIONS", "APV"], code: "APV" },
  CV: { path: "/api/cv", table: "cv_headers", lines: ["cv_lines", "cv_id"], src: "CV_REVERSAL", audit: ["TRANSACTIONS", "CV"], code: "CV" },
  JV: { path: "/api/jv", table: "jv_headers", lines: ["jv_lines", "jv_id"], src: "JV_REVERSAL", audit: ["JV", "JV"], code: "JV" },
  PCV: { path: "/api/petty-cash", table: "petty_cash_headers", lines: ["petty_cash_lines", "petty_cash_id"], src: "PCV_REVERSAL", audit: ["PETTY_CASH", "PETTY_CASH"], code: "PCV" },
  DM: { path: "/api/debit-memos", table: "memo_headers", lines: ["memo_lines", "memo_id"], src: "MEMO_REVERSAL", audit: ["MEMO_DEBIT", "MEMO_DEBIT"], code: "DM" },
  CM: { path: "/api/credit-memos", table: "memo_headers", lines: ["memo_lines", "memo_id"], src: "MEMO_REVERSAL", audit: ["MEMO_CREDIT", "MEMO_CREDIT"], code: "CM" },
};
const MODULES = Object.keys(MOD);
const BUSY_OR_DONE = ["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"];

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const one = async (sql, params) => (await pool.query(sql, params))[0][0];
const round = (n) => Math.round(Number(n) * 100) / 100;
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
  for (const [kind, type] of [["SUP", "SUPPLIER"], ["CUS", "CUSTOMER"], ["SUPX", "SUPPLIER"]]) {
    const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')", [c.insertId, `${P}${kind}-${tag}`, type, `${P}${kind}-${tag}`]);
    party[`${kind}${tag}`] = { id: r.insertId, name: `${P}${kind}-${tag}` };
  }
}
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2020-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });

function body(mod, { voucherNo, amount = 100, supplier = "SUPA" } = {}) {
  const n = voucherNo || `${P}${mod}-${++seq}`;
  const base = { voucherNo: n, transactionDate: DOC_DATE, dueDate: DOC_DATE, referenceNo: n, description: "UAT-C252H", status: "Draft", currency: { companyId: co.A }, branchId: br.A1, totalDebit: amount, totalCredit: amount };
  const s = party[supplier], c = party.CUSA;
  switch (mod) {
    case "APV": return { ...base, supplierId: s.id, supplierName: s.name, lines: [L("EXP", amount, 0), L("BANK", 0, amount)] };
    case "CV": return { ...base, payeeId: s.id, payeeName: s.name, paymentMethod: "Cash", lines: [L("EXP", amount, 0), L("BANK", 0, amount)] };
    case "JV":
    case "PCV": return { ...base, preparedFor: s.name, payeeId: s.id, payeeName: s.name, lines: [L("EXP", amount, 0), L("FUND", 0, amount)] };
    case "DM": return { ...base, partyId: c.id, partyName: c.name, lines: [L("AR", amount, 0), L("REV", 0, amount)] };
    case "CM": return { ...base, partyId: s.id, partyName: s.name, lines: [L("EXP", amount, 0), L("AP", 0, amount)] };
    default: throw new Error(mod);
  }
}
async function posted(mod, opts = {}) {
  const b = body(mod, opts);
  const c = await request(app).post(MOD[mod].path).set(as("maker")).send(b);
  if (c.status !== 200) throw new Error(`${mod} draft: ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`${MOD[mod].path}/${c.body.id}`).set(as("checker")).send({ ...b, status: "Posted" });
  if (p.status !== 200) throw new Error(`${mod} post: ${p.status} ${JSON.stringify(p.body)}`);
  const h = await one(`SELECT voucher_no, total_debit, total_credit FROM ${MOD[mod].table} WHERE id = ?`, [c.body.id]);
  originals.push([mod, c.body.id, h.total_debit, h.total_credit]);
  return { id: c.body.id, voucherNo: h.voucher_no };
}
const act = (who, mod, id, action, reason = `UAT-C252H ${action}`) => request(app).post(`${MOD[mod].path}/${id}/${action}`).set(as(who)).send({ reason });
const statusOf = async (mod, id) => (await one(`SELECT status FROM ${MOD[mod].table} WHERE id = ?`, [id])).status;
const reversals = async (mod, id) => (await pool.query("SELECT id, voucher_no, status FROM jv_headers WHERE company_id = ? AND source_module = ? AND source_reference_id = ?", [co.A, MOD[mod].src, id]))[0];
const auditCount = async (mod, id, action) => Number((await one("SELECT COUNT(*) n FROM audit_logs WHERE module = ? AND entity_type = ? AND entity_id = ? AND action = ?", [...MOD[mod].audit, id, action])).n);
// GL effect of the original (only while Posted) plus its Posted reversing JV, per account
async function glNet(mod, id) {
  const [lt, fk] = MOD[mod].lines;
  const [rows] = await pool.query(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM ${lt} l JOIN ${MOD[mod].table} h ON h.id = l.${fk} WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL
       SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id WHERE j.company_id = ? AND j.source_module = ? AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [id, co.A, MOD[mod].src, id]);
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}
const zeroNet = (mod) => {
  const b = body(mod);
  return Object.fromEntries(b.lines.map((l) => [l.accountCode, 0]));
};

beforeAll(async () => {
  assertNotProductionDatabase();
  await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]);
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("branchA2", "ACCOUNTANT", [co.A], [br.A2]); // given every VOID below: refused by BRANCH, not by permission
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("checker2", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B]);
  await pool.query(
    "INSERT IGNORE INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 1, 'UAT-C252H' FROM permissions WHERE action = 'VOID' AND module_key IN ('TRANSACTIONS.APV', 'TRANSACTIONS.CV', 'TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH', 'TRANSACTIONS.DEBIT_CREDIT_MEMO')",
    [usr.branchA2.id]
  );
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("BANK", "ASSET", "BANK / CASH");
  await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, NULL, ?, ?, ?, 'ACTIVE')",
    [co.A, `${P}BANK`, `${P}Bank`, `${P}BANK`, acc.BANK.id, acc.BANK.code]).then(([r]) => ids.banks.push(r.insertId));
  await mkAccount("FUND", "ASSET");
  await mkAccount("AR", "ASSET", "AR CODE");
  await mkAccount("AP", "LIABILITY", "AP CODE");
  await mkAccount("REV", "INCOME");
  await mkAccount("FXG", "INCOME");
});

afterAll(async () => {
  try {
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM fx_revaluation_sessions WHERE company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["jv_lines", "jv_id", "jv_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"], ["petty_cash_lines", "petty_cash_id", "petty_cash_headers"], ["memo_lines", "memo_id", "memo_headers"]]) {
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

describe.each(MODULES)("%s", (mod) => {
  test("first reversal: one Posted reversing JV with a deterministic number; original untouched; GL nets to zero; one REVERSE audit row", async () => {
    const { id, voucherNo } = await posted(mod);
    const r = await act("checker", mod, id, "reverse");
    expect([r.status, r.body.status, r.body.reversalVoucher]).toEqual([200, "Posted", `JV-REV-${MOD[mod].code}-${voucherNo}`]);
    const revs = await reversals(mod, id);
    expect(revs.map((x) => [x.id, x.status])).toEqual([[r.body.reversalJvId, "Posted"]]);
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await glNet(mod, id)).toEqual(zeroNet(mod));
    expect(await auditCount(mod, id, "REVERSE")).toBe(1);
  });

  test("repeated submission / network retry / a different user: the same already-reversed answer, nothing new written", async () => {
    const { id } = await posted(mod);
    const first = await act("checker", mod, id, "reverse");
    expect(first.status).toBe(200);
    for (const who of ["checker", "checker", "checker2"]) {
      const again = await act(who, mod, id, "reverse");
      expect([again.status, again.body.code, again.body.reversalJvId, again.body.reversalVoucher])
        .toEqual([409, "TRANSACTION_ALREADY_REVERSED", first.body.reversalJvId, first.body.reversalVoucher]);
    }
    expect(await reversals(mod, id)).toHaveLength(1);
    expect(await auditCount(mod, id, "REVERSE")).toBe(1);
    expect(await glNet(mod, id)).toEqual(zeroNet(mod));
  });

  test("THE P0: a reversed document can never also be voided (its effect would be removed twice)", async () => {
    const { id } = await posted(mod);
    const rev = await act("checker", mod, id, "reverse");
    expect(rev.status).toBe(200);
    for (const who of ["checker", "checker2"]) {
      const v = await act(who, mod, id, "void");
      expect([v.status, v.body.code, v.body.reversalVoucher]).toEqual([409, "TRANSACTION_ALREADY_REVERSED", rev.body.reversalVoucher]);
    }
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await auditCount(mod, id, "VOID")).toBe(0);
    expect(await glNet(mod, id)).toEqual(zeroNet(mod));
  });

  test("a voided document cannot then be reversed", async () => {
    const { id } = await posted(mod);
    expect((await act("checker", mod, id, "void")).status).toBe(200);
    const r = await act("checker2", mod, id, "reverse");
    expect(r.status).toBe(409);
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await glNet(mod, id)).toEqual({});
  });

  test("six simultaneous reversals by two users (double-click, retries): exactly one reversing JV and one audit row", async () => {
    const { id } = await posted(mod);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => act(i % 2 ? "checker2" : "checker", mod, id, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      expect(BUSY_OR_DONE).toContain(r.body.code);
    }
    expect(await reversals(mod, id)).toHaveLength(1);
    expect(await auditCount(mod, id, "REVERSE")).toBe(1);
    expect(await glNet(mod, id)).toEqual(zeroNet(mod));
  });

  test("reverse + void at the same moment: exactly one commits; the effect is removed exactly once", async () => {
    for (let round_ = 0; round_ < 3; round_++) {
      const { id } = await posted(mod);
      const [r, v] = await Promise.all([act("checker", mod, id, "reverse"), act("checker2", mod, id, "void")]);
      expect([round_, [r.status, v.status].filter((s) => s === 200).length]).toEqual([round_, 1]);
      expect(await reversals(mod, id)).toHaveLength(r.status === 200 ? 1 : 0);
      expect(await statusOf(mod, id)).toBe(r.status === 200 ? "Posted" : "Void");
      expect(await glNet(mod, id)).toEqual(r.status === 200 ? zeroNet(mod) : {});
    }
  });

  test("a failure part-way through the reversal rolls everything back (no JV, no audit, no internal detail); the retry succeeds exactly once", async () => {
    const { id } = await posted(mod, { voucherNo: `${P}${mod}-FAILX-${++seq}` });
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
    await pool.query(`CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON jv_lines FOR EACH ROW BEGIN IF NEW.particulars LIKE '%-FAILX-%' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'C2.5-2H injected failure'; END IF; END`);
    let failed;
    try {
      failed = await act("checker", mod, id, "reverse");
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
    }
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toMatch(/injected|SQLSTATE|jv_lines/);
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await auditCount(mod, id, "REVERSE")).toBe(0);
    expect(await statusOf(mod, id)).toBe("Posted");
    const retry = await act("checker", mod, id, "reverse");
    expect(retry.status).toBe(200);
    expect(await reversals(mod, id)).toHaveLength(1);
    expect(await auditCount(mod, id, "REVERSE")).toBe(1);
    expect(await glNet(mod, id)).toEqual(zeroNet(mod));
  });

  test("maker-checker, company and branch boundaries: the maker, another company and another branch are refused; nothing is written", async () => {
    const { id } = await posted(mod);
    for (const action of ["reverse", "void"]) {
      expect((await act("maker", mod, id, action)).status).toBe(403);
      expect((await act("adminB", mod, id, action)).status).toBe(404);
      expect([403, 404]).toContain((await act("branchA2", mod, id, action)).status);
    }
    expect(await reversals(mod, id)).toHaveLength(0);
    expect(await statusOf(mod, id)).toBe("Posted");
    expect(await auditCount(mod, id, "REVERSE") + await auditCount(mod, id, "VOID")).toBe(0);
  });

  test("database backstop: a second reversing JV for the same document is rejected by the unique (company, voucher number) key even if every application check were bypassed", async () => {
    const { id } = await posted(mod);
    const r = await act("checker", mod, id, "reverse");
    expect(r.status).toBe(200);
    await expect(pool.query(
      "INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, source_reference_id) VALUES (?, ?, ?, 0, 0, 'Posted', ?, ?)",
      [co.A, r.body.reversalVoucher, TODAY, MOD[mod].src, id]
    )).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
    expect(await reversals(mod, id)).toHaveLength(1);
  });
});

describe("FX revaluation reverse", () => {
  async function postedSession(dayOffset) {
    const cur = await one("SELECT id FROM currencies WHERE company_id = ? AND is_base_currency = 1", [co.A]);
    const [j] = await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, created_by, posted_by, posted_at) VALUES (?, ?, ?, 40, 40, 'Posted', 'FX_REVALUATION', ?, ?, NOW())",
      [co.A, `${P}FXJV-${++seq}`, DOC_DATE, usr.checker.id, usr.checker.id]);
    await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, ?, 'fx', 40, 0), (?, ?, ?, ?, 'fx', 0, 40)",
      [j.insertId, acc.AR.id, acc.AR.code, acc.AR.code, j.insertId, acc.FXG.id, acc.FXG.code, acc.FXG.code]);
    const [s] = await pool.query("INSERT INTO fx_revaluation_sessions (company_id, revaluation_date, base_currency_id, base_currency_code, status, jv_id, created_by) VALUES (?, DATE_ADD(?, INTERVAL ? DAY), ?, 'PHP', 'POSTED', ?, ?)",
      [co.A, DOC_DATE, dayOffset, cur.id, j.insertId, usr.checker.id]);
    await pool.query("UPDATE jv_headers SET source_reference_id = ? WHERE id = ?", [s.insertId, j.insertId]);
    return { sessionId: s.insertId, jvId: j.insertId };
  }
  const fxReverse = (who, sid) => request(app).post(`/api/fx-revaluation/${sid}/reverse`).set(as(who)).send({});
  const fxReversals = async (sid) => (await pool.query("SELECT id FROM jv_headers WHERE company_id = ? AND source_module = 'FX_REVALUATION_REVERSAL' AND source_reference_id = ?", [co.A, sid]))[0];
  async function fxNet(sid, jvId) {
    const [rows] = await pool.query(
      `SELECT l.account_code code, ROUND(SUM(l.debit - l.credit), 2) net FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id
        WHERE UPPER(j.status) = 'POSTED' AND (j.id = ? OR (j.source_module = 'FX_REVALUATION_REVERSAL' AND j.source_reference_id = ?)) GROUP BY l.account_code`, [jvId, sid]);
    return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
  }
  beforeAll(async () => {
    await pool.query("INSERT IGNORE INTO user_permissions (user_id, permission_id, granted, reason) SELECT u.id, p.id, 1, 'UAT-C252H' FROM permissions p JOIN users u ON u.id IN (?) WHERE p.module_key = 'FX_REVALUATION' AND p.action = 'REVERSE'",
      [[usr.checker.id, usr.checker2.id, usr.adminB.id]]);
  });

  test("first reverse, then retries by the same and another user: one reversing JV; retries answer ALREADY_REVERSED with the same JV", async () => {
    const { sessionId, jvId } = await postedSession(1);
    const r = await fxReverse("checker", sessionId);
    expect([r.status, r.body.status]).toEqual([200, "REVERSED"]);
    for (const who of ["checker", "checker2"]) {
      const again = await fxReverse(who, sessionId);
      expect([again.status, again.body.status, again.body.reversalJvId]).toEqual([200, "ALREADY_REVERSED", r.body.reversalJvId]);
    }
    expect(await fxReversals(sessionId)).toHaveLength(1);
    expect(await fxNet(sessionId, jvId)).toEqual({ [acc.AR.code]: 0, [acc.FXG.code]: 0 });
  });

  test("five simultaneous reverses: exactly one reversing JV", async () => {
    const { sessionId, jvId } = await postedSession(2);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => fxReverse(i % 2 ? "checker2" : "checker", sessionId)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.status === "REVERSED")).toHaveLength(1);
    expect(await fxReversals(sessionId)).toHaveLength(1);
    expect(await fxNet(sessionId, jvId)).toEqual({ [acc.AR.code]: 0, [acc.FXG.code]: 0 });
  });

  test("another company cannot reverse it", async () => {
    const { sessionId } = await postedSession(3);
    expect((await fxReverse("adminB", sessionId)).status).toBe(404);
    expect(await fxReversals(sessionId)).toHaveLength(0);
  });
});

describe("financial integrity after every scenario above", () => {
  test("trial balance is balanced; every original keeps its amounts; GL nets reversed documents to zero", async () => {
    const tb = await request(app).get(`/api/reports/trial-balance?from=${FROM}&to=${TO}&companyId=${co.A}`).set(as("checker"));
    expect(tb.status).toBe(200);
    const rows = tb.body;
    const dr = round(rows.reduce((s, r) => s + Number(r.debit || 0), 0));
    const cr = round(rows.reduce((s, r) => s + Number(r.credit || 0), 0));
    expect(dr).toBe(cr);
    for (const [mod, id, td, tc] of originals) {
      const h = await one(`SELECT total_debit, total_credit FROM ${MOD[mod].table} WHERE id = ?`, [id]);
      expect([mod, id, h.total_debit, h.total_credit]).toEqual([mod, id, td, tc]);
      const revs = await reversals(mod, id);
      expect([mod, id, revs.length <= 1]).toEqual([mod, id, true]);
    }
  });

  test("subsidiary ledger (AP) agrees with the general ledger after a reversal and its rejected retries", async () => {
    const { id } = await posted("CM", { supplier: "SUPXA", amount: 90 });
    expect((await act("checker", "CM", id, "reverse")).status).toBe(200);
    await Promise.all([act("checker", "CM", id, "reverse"), act("checker2", "CM", id, "void"), act("checker2", "CM", id, "reverse")]);
    const sl = await request(app).get(`/api/reports/subsidiary-ledger?type=AP&partyId=${party.SUPXA.id}&from=${FROM}&to=${TO}&companyId=${co.A}`).set(as("checker"));
    expect(sl.status).toBe(200);
    const slRows = (Array.isArray(sl.body) ? sl.body : sl.body.rows).filter((r) => r.source_type !== "BALANCE FORWARD");
    expect(slRows).toHaveLength(2); // the memo and exactly one reversal
    expect(round(slRows[slRows.length - 1].running_balance)).toBe(0);
    expect(await glNet("CM", id)).toEqual({ [acc.EXP.code]: 0, [acc.AP.code]: 0 });
  });
});
