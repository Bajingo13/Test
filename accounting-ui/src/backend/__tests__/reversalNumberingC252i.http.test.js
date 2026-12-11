// Phase C2.5-2I - reversal voucher numbering hardening.
//   JV-REV-<CODE>-<voucher>            unchanged when the original's number fits
//   JV-REVID-<CODE>-<id>[-<hint>]      blank (CV) or too-long original numbers,
//                                      or a readable number already held by an
//                                      unrelated historical JV
//   reserved prefixes                  JV-REV- / JV-REVID- / JV-FXR-REV- refused
//                                      on manual JV entry, edit and import
// Covers blank-number CVs (independent, repeated, simultaneous, reverse+void),
// maximum-length numbers, historical reversals and historical manual JVs,
// cross-company / cross-branch, failure after the number is chosen, and the
// accounting effect. Maker-Checker ENFORCED. Disposable local test DB only.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const AccountingPeriodService = require("../services/accountingPeriodService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const { reversalVoucherNo, JV_VOUCHER_NO_MAX } = require("../services/reversalService");
const { reservedJvVoucherPrefix } = require("../services/voucherNumberService");

jest.setTimeout(300000);

const P = "UAT-C252I-";
const DOC_DATE = "2097-05-12";
const TODAY = AccountingPeriodService.toDateOnly(new Date());
const FROM = TODAY < DOC_DATE ? TODAY : DOC_DATE;
const TO = TODAY < DOC_DATE ? DOC_DATE : TODAY;
const TRIGGER = "c252i_fail_reversal_line";
const ids = { companies: [], users: [], banks: [] };
const co = {};
const br = {};
const tok = {};
const usr = {};
const acc = {};
const party = {};
const originals = [];
let seq = 0;

const MOD = {
  APV: { path: "/api/apv", table: "apv_headers", lines: ["apv_lines", "apv_id"], src: "APV_REVERSAL" },
  CV: { path: "/api/cv", table: "cv_headers", lines: ["cv_lines", "cv_id"], src: "CV_REVERSAL" },
  JV: { path: "/api/jv", table: "jv_headers", lines: ["jv_lines", "jv_id"], src: "JV_REVERSAL" },
  PCV: { path: "/api/petty-cash", table: "petty_cash_headers", lines: ["petty_cash_lines", "petty_cash_id"], src: "PCV_REVERSAL" },
  DM: { path: "/api/debit-memos", table: "memo_headers", lines: ["memo_lines", "memo_id"], src: "MEMO_REVERSAL" },
  CM: { path: "/api/credit-memos", table: "memo_headers", lines: ["memo_lines", "memo_id"], src: "MEMO_REVERSAL" },
};
const BUSY_OR_DONE = ["TRANSACTION_BUSY", "TRANSACTION_ALREADY_REVERSED", "DUPLICATE_VOUCHER_NO"];

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const one = async (sql, params) => (await pool.query(sql, params))[0][0];
const round = (n) => Math.round(Number(n) * 100) / 100;
async function roleId(code) { return (await one("SELECT id FROM roles WHERE code = ?", [code])).id; }
async function permId(mk, action) { return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [mk, action])).id; }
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

function body(mod, { voucherNo, amount = 100, tag = "A", supplier } = {}) {
  const n = voucherNo !== undefined ? voucherNo : `${P}${mod}-${++seq}`;
  const base = { voucherNo: n, transactionDate: DOC_DATE, dueDate: DOC_DATE, referenceNo: `${P}ref`, description: "UAT-C252I", status: "Draft", currency: { companyId: co[tag] }, branchId: br[`${tag}1`], totalDebit: amount, totalCredit: amount };
  const s = party[supplier || `SUP${tag}`], c = party[`CUS${tag}`];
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
  const tag = opts.tag || "A";
  const b = body(mod, opts);
  const c = await request(app).post(MOD[mod].path).set(as(`maker${tag}`)).send(b);
  if (c.status !== 200) throw new Error(`${mod} draft: ${c.status} ${JSON.stringify(c.body)}`);
  const p = await request(app).put(`${MOD[mod].path}/${c.body.id}`).set(as(`checker${tag}`)).send({ ...b, status: "Posted" });
  if (p.status !== 200) throw new Error(`${mod} post: ${p.status} ${JSON.stringify(p.body)}`);
  const h = await one(`SELECT voucher_no, total_debit, total_credit FROM ${MOD[mod].table} WHERE id = ?`, [c.body.id]);
  originals.push([mod, c.body.id, h.total_debit, h.total_credit]);
  return { id: c.body.id, voucherNo: h.voucher_no };
}
// A Posted CV whose stored number is blank, as legacy / numberless CVs are (NULL or '').
async function blankCv(blank = null, tag = "A") {
  const { id } = await posted("CV", { tag });
  await pool.query("UPDATE cv_headers SET voucher_no = ? WHERE id = ?", [blank, id]);
  return id;
}
const act = (who, mod, id, action, reason = `UAT-C252I ${action}`) => request(app).post(`${MOD[mod].path}/${id}/${action}`).set(as(who)).send({ reason });
const reversals = async (mod, id, tag = "A") => (await pool.query("SELECT id, voucher_no, status, description FROM jv_headers WHERE company_id = ? AND source_module = ? AND source_reference_id = ?", [co[tag], MOD[mod].src, id]))[0];
async function glNet(mod, id) {
  const [lt, fk] = MOD[mod].lines;
  const [rows] = await pool.query(
    `SELECT code, ROUND(SUM(amt), 2) net FROM (
       SELECT l.account_code code, l.debit - l.credit amt FROM ${lt} l JOIN ${MOD[mod].table} h ON h.id = l.${fk} WHERE h.id = ? AND UPPER(h.status) = 'POSTED'
       UNION ALL
       SELECT l.account_code, l.debit - l.credit FROM jv_lines l JOIN jv_headers j ON j.id = l.jv_id JOIN ${MOD[mod].table} h ON h.id = ? AND j.company_id = h.company_id
        WHERE j.source_module = ? AND j.source_reference_id = ? AND UPPER(j.status) = 'POSTED'
     ) x GROUP BY code`, [id, id, MOD[mod].src, id]);
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}
const zeroNet = (mod) => Object.fromEntries(body(mod).lines.map((l) => [l.accountCode, 0]));
const jvCreate = (who, voucherNo, extra = {}) => request(app).post("/api/jv").set(as(who)).send({ ...body("JV", { voucherNo }), ...extra });

beforeAll(async () => {
  assertNotProductionDatabase();
  await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]);
  await mkUser("makerA", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("branchA2", "ACCOUNTANT", [co.A], [br.A2]);
  await mkUser("checkerA", "ADMIN", [co.A]);
  await mkUser("checker2A", "ADMIN", [co.A]);
  await mkUser("makerB", "ACCOUNTANT", [co.B], [br.B1]);
  await mkUser("checkerB", "ADMIN", [co.B]);
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1]);
  await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-C252I')", [usr.importer.id, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  await pool.query(
    "INSERT IGNORE INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, 1, 'UAT-C252I' FROM permissions WHERE action = 'VOID' AND module_key IN ('TRANSACTIONS.APV', 'TRANSACTIONS.CV', 'TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH', 'TRANSACTIONS.DEBIT_CREDIT_MEMO')",
    [usr.branchA2.id]
  );
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("BANK", "ASSET", "BANK / CASH");
  for (const t of ["A", "B"]) {
    const [r] = await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, NULL, ?, ?, ?, 'ACTIVE')",
      [co[t], `${P}BANK-${t}`, `${P}Bank`, `${P}BANK`, acc.BANK.id, acc.BANK.code]);
    ids.banks.push(r.insertId);
  }
  await mkAccount("FUND", "ASSET");
  await mkAccount("AR", "ASSET", "AR CODE");
  await mkAccount("AP", "LIABILITY", "AP CODE");
  await mkAccount("REV", "INCOME");
});

afterAll(async () => {
  try {
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM import_batch_rows WHERE batch_id IN (SELECT id FROM import_batches WHERE company_id IN (?))", [cos]).catch(() => {});
    await pool.query("DELETE FROM import_batches WHERE company_id IN (?)", [cos]).catch(() => {});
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

describe("number generator (unit)", () => {
  test("unchanged format when the number fits; id-based for blank / too long; never longer than the column; unsafe input refused", () => {
    expect(reversalVoucherNo("APV", "APV-001", 5)).toBe("JV-REV-APV-APV-001");
    for (const blank of [null, undefined, "", "   "]) expect(reversalVoucherNo("CV", blank, 77)).toBe("JV-REVID-CV-77");
    const fits = "F".repeat(JV_VOUCHER_NO_MAX - "JV-REV-JV-".length);
    expect(reversalVoucherNo("JV", fits, 1)).toHaveLength(JV_VOUCHER_NO_MAX);
    expect(reversalVoucherNo("JV", fits, 1).startsWith("JV-REV-JV-")).toBe(true);
    const long = `${fits}X`;
    const a = reversalVoucherNo("JV", long, 123), b = reversalVoucherNo("JV", `${long}Y`, 124);
    expect([a.startsWith("JV-REVID-JV-123-"), b.startsWith("JV-REVID-JV-124-"), a !== b]).toEqual([true, true, true]);
    expect([Array.from(a).length, Array.from(b).length].every((n) => n <= JV_VOUCHER_NO_MAX)).toBe(true);
    // multi-byte characters are counted as characters, and never split
    const emoji = reversalVoucherNo("DM", "\u{1F600}".repeat(100), 9);
    expect(Array.from(emoji).length).toBeLessThanOrEqual(JV_VOUCHER_NO_MAX);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(reversalVoucherNo("APV", "APV-9", 9, { byId: true })).toBe("JV-REVID-APV-9-APV-9");
    for (const bad of [0, -1, null, "x", 1.5]) expect(() => reversalVoucherNo("CV", "", bad)).toThrow(expect.objectContaining({ code: "REVERSAL_NUMBER_UNAVAILABLE" }));
  });
  test("the two generated namespaces and the FX namespace are reserved; look-alikes that are not are allowed", () => {
    for (const v of ["JV-REV-APV-1", "jv-rev-x", " JV-REVID-CV-5", "JV-FXR-REV-1", "JV-RÉV-APV-1", "ＪＶ-REV-1"]) expect([v, !!reservedJvVoucherPrefix(v)]).toEqual([v, true]);
    for (const v of ["JV-REVIEW-1", "JV-FXR-202612-1", "XJV-REV-1", "JV-RE-1", "", null]) expect([v, reservedJvVoucherPrefix(v)]).toEqual([v, null]);
  });
});

describe("blank-number CVs", () => {
  test("two blank CVs (NULL and '') reverse independently with distinct id-based numbers; GL nets to zero; readable label", async () => {
    const x = await blankCv(null), y = await blankCv("");
    const rx = await act("checkerA", "CV", x, "reverse");
    const ry = await act("checkerA", "CV", y, "reverse");
    expect([rx.status, rx.body.reversalVoucher]).toEqual([200, `JV-REVID-CV-${x}`]);
    expect([ry.status, ry.body.reversalVoucher]).toEqual([200, `JV-REVID-CV-${y}`]);
    for (const id of [x, y]) {
      const revs = await reversals("CV", id);
      expect(revs).toHaveLength(1);
      expect(revs[0].description).toMatch(new RegExp(`^Reversal of CV #${id} `));
      expect(await glNet("CV", id)).toEqual(zeroNet("CV"));
    }
  });

  test("repeated reversal (retries, a second user) and void after reverse: the same already-reversed answer; nothing new", async () => {
    const id = await blankCv(null);
    const first = await act("checkerA", "CV", id, "reverse");
    expect(first.status).toBe(200);
    for (const [who, a] of [["checkerA", "reverse"], ["checker2A", "reverse"], ["checkerA", "void"]]) {
      const r = await act(who, "CV", id, a);
      expect([r.status, r.body.code, r.body.reversalVoucher]).toEqual([409, "TRANSACTION_ALREADY_REVERSED", first.body.reversalVoucher]);
    }
    expect(await reversals("CV", id)).toHaveLength(1);
  });

  test("six simultaneous reversals of a blank CV: exactly one reversing JV", async () => {
    const id = await blankCv(null); // only one '' CV can exist per company (unique key)
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => act(i % 2 ? "checker2A" : "checkerA", "CV", id, "reverse")));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect([r.status, BUSY_OR_DONE.includes(r.body.code)]).toEqual([409, true]);
    expect(await reversals("CV", id)).toHaveLength(1);
    expect(await glNet("CV", id)).toEqual(zeroNet("CV"));
  });

  test("reverse + void of a blank CV at the same moment: exactly one commits", async () => {
    for (let round_ = 0; round_ < 3; round_++) {
      const id = await blankCv(null);
      const [r, v] = await Promise.all([act("checkerA", "CV", id, "reverse"), act("checker2A", "CV", id, "void")]);
      expect([round_, [r.status, v.status].filter((s) => s === 200).length]).toEqual([round_, 1]);
      expect(await reversals("CV", id)).toHaveLength(r.status === 200 ? 1 : 0);
      expect(await glNet("CV", id)).toEqual(r.status === 200 ? zeroNet("CV") : {});
    }
  });

  test("a failure after the number is chosen (inserting a reversal line) rolls everything back; the retry gets the same number once", async () => {
    const id = await blankCv(null);
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
    await pool.query(`CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON jv_lines FOR EACH ROW BEGIN IF NEW.particulars = 'Reversal of CV #${id}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'C2.5-2I injected failure'; END IF; END`);
    let failed;
    try { failed = await act("checkerA", "CV", id, "reverse"); } finally { await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER}`); }
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toMatch(/injected|SQLSTATE/);
    expect(await reversals("CV", id)).toHaveLength(0);
    expect((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND voucher_no = ?", [co.A, `JV-REVID-CV-${id}`])).n).toBe(0);
    const retry = await act("checkerA", "CV", id, "reverse");
    expect([retry.status, retry.body.reversalVoucher]).toEqual([200, `JV-REVID-CV-${id}`]);
    expect(await reversals("CV", id)).toHaveLength(1);
  });

  test("cross-branch and maker-checker: refused, nothing written", async () => {
    const id = await blankCv(null);
    expect((await act("makerA", "CV", id, "reverse")).status).toBe(403);
    expect([403, 404]).toContain((await act("branchA2", "CV", id, "reverse")).status);
    expect((await act("checkerB", "CV", id, "reverse")).status).toBe(404);
    expect(await reversals("CV", id)).toHaveLength(0);
  });
});

describe("maximum-length numbers", () => {
  test.each(["JV", "PCV", "DM", "CM"])("%s: two 100-character numbers sharing a 95-character start reverse to distinct id-based numbers within the column limit", async (mod) => {
    const stem = `${P}${mod}-L${++seq}-`.padEnd(95, "Z");
    const a = await posted(mod, { voucherNo: `${stem}AAAAA` });
    const b = await posted(mod, { voucherNo: `${stem}BBBBB` });
    expect([a.voucherNo.length, b.voucherNo.length]).toEqual([100, 100]);
    const code = mod;
    const ra = await act("checkerA", mod, a.id, "reverse");
    const rb = await act("checkerA", mod, b.id, "reverse");
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(ra.body.reversalVoucher.startsWith(`JV-REVID-${code}-${a.id}-`)).toBe(true);
    expect(rb.body.reversalVoucher.startsWith(`JV-REVID-${code}-${b.id}-`)).toBe(true);
    expect(ra.body.reversalVoucher).not.toBe(rb.body.reversalVoucher);
    for (const r of [ra, rb]) expect(Array.from(r.body.reversalVoucher).length).toBeLessThanOrEqual(100);
    expect(await glNet(mod, a.id)).toEqual(zeroNet(mod));
  });

  test("a number that exactly fits keeps the readable format", async () => {
    const v = `${P}FIT-`.padEnd(100 - "JV-REV-JV-".length, "F");
    const d = await posted("JV", { voucherNo: v });
    const r = await act("checkerA", "JV", d.id, "reverse");
    expect([r.status, r.body.reversalVoucher]).toEqual([200, `JV-REV-JV-${v}`]);
  });
});

describe("historical data", () => {
  test("a historical blank-CV reversal numbered 'JV-REV-CV-' stays linked and discoverable; that CV cannot be reversed or voided again; another blank CV still reverses", async () => {
    const x = await blankCv(null);
    const [j] = await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, source_module, source_reference_id, created_by, posted_by, posted_at) VALUES (?, 'JV-REV-CV-', ?, 100, 100, 'Posted', 'CV_REVERSAL', ?, ?, ?, NOW())",
      [co.A, TODAY, x, usr.checkerA.id, usr.checkerA.id]);
    await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, ?, 'legacy', 100, 0), (?, ?, ?, ?, 'legacy', 0, 100)",
      [j.insertId, acc.BANK.id, acc.BANK.code, acc.BANK.code, j.insertId, acc.EXP.id, acc.EXP.code, acc.EXP.code]);
    for (const a of ["reverse", "void"]) {
      const r = await act("checkerA", "CV", x, a);
      expect([r.status, r.body.code, r.body.reversalVoucher]).toEqual([409, "TRANSACTION_ALREADY_REVERSED", "JV-REV-CV-"]);
    }
    const detail = await request(app).get(`/api/cv/${x}?companyId=${co.A}`).set(as("checkerA"));
    expect(JSON.stringify(detail.body.reversal || {})).toContain("JV-REV-CV-");
    expect(await glNet("CV", x)).toEqual(zeroNet("CV"));
    const y = await blankCv(null);
    const ry = await act("checkerA", "CV", y, "reverse");
    expect([ry.status, ry.body.reversalVoucher]).toEqual([200, `JV-REVID-CV-${y}`]);
    expect((await one("SELECT voucher_no FROM jv_headers WHERE id = ?", [j.insertId])).voucher_no).toBe("JV-REV-CV-"); // never renamed
  });

  test("a historical MANUAL JV already holding a reversal's readable number: the reversal takes the id-based number; the manual JV is untouched; retries still refused", async () => {
    const apv = await posted("APV");
    const taken = `JV-REV-APV-${apv.voucherNo}`;
    const [m] = await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, created_by) VALUES (?, ?, ?, 5, 5, 'Posted', ?)", [co.A, taken, DOC_DATE, usr.checkerA.id]);
    const r = await act("checkerA", "APV", apv.id, "reverse");
    expect([r.status, r.body.reversalVoucher]).toEqual([200, `JV-REVID-APV-${apv.id}-${apv.voucherNo}`]);
    const again = await act("checker2A", "APV", apv.id, "reverse");
    expect([again.status, again.body.code, again.body.reversalVoucher]).toEqual([409, "TRANSACTION_ALREADY_REVERSED", r.body.reversalVoucher]);
    expect(await one("SELECT voucher_no, status, source_module FROM jv_headers WHERE id = ?", [m.insertId])).toEqual({ voucher_no: taken, status: "Posted", source_module: null });
    expect(await reversals("APV", apv.id)).toHaveLength(1);
    expect(await glNet("APV", apv.id)).toEqual(zeroNet("APV"));
  });

  test("simultaneous reversals while a historical manual JV holds the readable number: still exactly one reversing JV", async () => {
    const apv = await posted("APV");
    await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, 5, 5, 'Posted')", [co.A, `JV-REV-APV-${apv.voucherNo}`, DOC_DATE]);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => act(i % 2 ? "checker2A" : "checkerA", "APV", apv.id, "reverse")));
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    for (const x of results.filter((y) => y.status !== 200)) expect([x.status, BUSY_OR_DONE.includes(x.body.code)]).toEqual([409, true]);
    expect(await reversals("APV", apv.id)).toHaveLength(1);
  });
});

describe("reserved numbers on manual JV entry", () => {
  test("create: every reserved prefix (any case, accented, full-width) is refused with nothing created; look-alikes are accepted", async () => {
    const attempted = [`JV-REV-APV-${P}1`, `jv-rev-cv-${P}2`, `JV-REVID-CV-${P}3`, `JV-FXR-REV-${P}4`, `JV-RÉV-${P}5`, `ＪＶ-REV-${P}6`];
    for (const v of attempted) {
      const r = await jvCreate("makerA", v);
      expect([v, r.status, r.body.code]).toEqual([v, 400, "RESERVED_VOUCHER_NUMBER"]);
    }
    expect((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND voucher_no IN (?)", [co.A, attempted])).n).toBe(0);
    for (const v of [`JV-REVIEW-${P}1`, `JV-FXR-202612-${P}1`, `X-JV-REV-${P}1`]) {
      expect([v, (await jvCreate("makerA", v)).status]).toEqual([v, 200]);
    }
  });

  test("edit: renaming a JV to a reserved number is refused; a legacy Draft already carrying one may keep it", async () => {
    const ok = await jvCreate("makerA", `${P}EDIT-1`);
    const renamed = await request(app).put(`/api/jv/${ok.body.id}`).set(as("makerA")).send(body("JV", { voucherNo: `JV-REV-JV-${P}EDIT-1` }));
    expect([renamed.status, renamed.body.code]).toEqual([400, "RESERVED_VOUCHER_NUMBER"]);
    expect((await one("SELECT voucher_no FROM jv_headers WHERE id = ?", [ok.body.id])).voucher_no).toBe(`${P}EDIT-1`);
    const legacyNo = `JV-REV-LEGACY-${P}1`;
    const [lg] = await pool.query("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, total_debit, total_credit, status, created_by, branch_id) VALUES (?, ?, ?, 100, 100, 'Draft', ?, ?)", [co.A, legacyNo, DOC_DATE, usr.makerA.id, br.A1]);
    const keep = await request(app).put(`/api/jv/${lg.insertId}`).set(as("makerA")).send(body("JV", { voucherNo: legacyNo }));
    expect(keep.status).toBe(200);
    const list = await request(app).get(`/api/jv?companyId=${co.A}`).set(as("checkerA"));
    expect(list.body.map((x) => x.voucherNo)).toContain(legacyNo); // still read and listed
  });

  test("import: a reserved number is a row error in the preview; an ordinary number previews cleanly", async () => {
    const HEAD = ["Voucher No", "Transaction Date", "Reference No", "Prepared For", "Description", "Remarks", "Account Code", "Account Title", "Particulars", "Gen Ref", "Debit", "Credit", "Branch Code", "Currency"];
    const rows = (v) => [[v, DOC_DATE, "R", "", "imp", "", acc.EXP.code, "", "dr", "", "50", "", "", ""], [v, "", "", "", "", "", acc.FUND.code, "", "cr", "", "", "50", "", ""]];
    const csv = (v) => Buffer.from([HEAD, ...rows(v)].map((r) => r.join(",")).join("\r\n"), "utf8");
    const preview = (v) => request(app).post("/api/transaction-import/jv/preview").set(as("importer")).attach("file", csv(v), "a.csv").field("branchId", String(br.A1));
    const bad = await preview(`JV-REV-APV-${P}IMP`);
    expect(bad.status).toBe(200);
    const errs = bad.body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors)]).map((e) => e.message).join(" | ");
    expect(errs).toMatch(/reserved for system reversing entries/);
    const good = await preview(`${P}IMP-OK`);
    const goodErrs = good.body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors)]);
    expect([good.status, goodErrs]).toEqual([200, []]);
  });
});

describe("company scope", () => {
  test("the same readable reversal number in two companies does not collide (uniqueness is per company); a blank CV in each company too", async () => {
    const same = `${P}CV-SAME-${++seq}`;
    const a = await posted("CV", { voucherNo: same, tag: "A" });
    const b = await posted("CV", { voucherNo: same, tag: "B" });
    const ra = await act("checkerA", "CV", a.id, "reverse");
    const rb = await act("checkerB", "CV", b.id, "reverse");
    expect([ra.status, rb.status, ra.body.reversalVoucher, rb.body.reversalVoucher]).toEqual([200, 200, `JV-REV-CV-${same}`, `JV-REV-CV-${same}`]);
    expect(await reversals("CV", a.id, "A")).toHaveLength(1);
    expect(await reversals("CV", b.id, "B")).toHaveLength(1);
    const xa = await blankCv(null, "A"), xb = await blankCv(null, "B");
    expect((await act("checkerA", "CV", xa, "reverse")).status).toBe(200);
    expect((await act("checkerB", "CV", xb, "reverse")).status).toBe(200);
    expect((await act("checkerB", "CV", xa, "reverse")).status).toBe(404);
  });
});

describe("financial integrity", () => {
  test("trial balance balanced; originals keep their amounts; at most one Posted reversing JV per original", async () => {
    for (const t of ["A", "B"]) {
      const tb = await request(app).get(`/api/reports/trial-balance?from=${FROM}&to=${TO}&companyId=${co[t]}`).set(as(`checker${t}`));
      expect(tb.status).toBe(200);
      expect(round(tb.body.reduce((s, r) => s + Number(r.debit || 0), 0))).toBe(round(tb.body.reduce((s, r) => s + Number(r.credit || 0), 0)));
    }
    for (const [mod, id, td, tc] of originals) {
      const h = await one(`SELECT total_debit, total_credit, company_id FROM ${MOD[mod].table} WHERE id = ?`, [id]);
      expect([mod, id, h.total_debit, h.total_credit]).toEqual([mod, id, td, tc]);
      const n = (await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND source_module = ? AND source_reference_id = ? AND UPPER(status) = 'POSTED'", [h.company_id, MOD[mod].src, id])).n;
      expect([mod, id, n <= 1]).toEqual([mod, id, true]);
    }
  });

  test("subsidiary ledger (AP): a long-numbered Credit Memo and its id-numbered reversal net to zero; GL agrees", async () => {
    const v = `${P}SL-`.padEnd(100, "S");
    const cm = await posted("CM", { voucherNo: v, supplier: "SUPXA", amount: 90 });
    const r = await act("checkerA", "CM", cm.id, "reverse");
    expect([r.status, r.body.reversalVoucher.startsWith(`JV-REVID-CM-${cm.id}-`)]).toEqual([200, true]);
    const sl = await request(app).get(`/api/reports/subsidiary-ledger?type=AP&partyId=${party.SUPXA.id}&from=${FROM}&to=${TO}&companyId=${co.A}`).set(as("checkerA"));
    expect(sl.status).toBe(200);
    const rows = (Array.isArray(sl.body) ? sl.body : sl.body.rows).filter((x) => x.source_type !== "BALANCE FORWARD");
    expect(rows).toHaveLength(2);
    expect(round(rows[rows.length - 1].running_balance)).toBe(0);
    expect(await glNet("CM", cm.id)).toEqual(zeroNet("CM"));
  });
});
