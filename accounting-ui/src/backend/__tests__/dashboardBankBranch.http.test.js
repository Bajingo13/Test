// Dashboard Bank & Cash widget - which bank rows a user may SEE and what each
// row's balance is (DB-01 / DB-02).
//   DB-01  under a branch scope only banks on a SHARED GL account or one owned
//          by a branch in that scope are listed: another branch's bank name,
//          account number, GL code and title are never sent. Another company's
//          branch-owned bank is never listed, even in the company-wide view.
//   DB-02  a GL code reused by two branches' banks (Phase B): each bank shows
//          only its own branch's opening balance + movements, never the
//          combined code balance, and its own account title.
// Section totals (opening, inflows, outflows, ending) are exactly what they
// were before this change. Local test database only. Fixture prefix dbb-.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(180000);

const P = "dbb-";
const RANGE = "from=2096-05-01&to=2096-05-31";
const ids = { companies: [], users: [], banks: [] };
const co = {};
const br = {};
const tok = {};
const acc = {};

async function mkUser(tag, roleCode, companies = [], branches = []) {
  const role = (await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]))[0][0].id;
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: "user", token_version: 0 });
}
// key "X@B1" = code dbb-X owned by branch B1 (same code may be owned by B2 too)
async function mkAccount(key, cls, branchId = null, title = `${P}${key} title`) {
  const code = `${P}${key.replace(/@.*/, "")}`;
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2096-01-01', ?, ?, ?)", [code, title, cls, branchId]);
  acc[key] = { id: r.insertId, code };
}
// C2.5-2B (FS-10): bank configurations are company-owned (default company A).
async function mkBank(bankCode, accountName, accountNo, key, company = "A") {
  const [b] = await pool.query(
    "INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')",
    [co[company], `${P}${bankCode}`, `${P}Bank`, accountNo, `${P}${accountName}`, acc[key].id, acc[key].code]
  );
  ids.banks.push(b.insertId);
}
async function jv(company, branchId, no, dr, cr, amount, date = "2096-05-10") {
  const [r] = await pool.query(
    "INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, total_debit, total_credit, status) VALUES (?, ?, ?, ?, ?, ?, 'Posted')",
    [company, branchId, `${P}${no}`, date, amount, amount]
  );
  await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, debit, credit) VALUES (?, ?, ?, 'x', ?, 0), (?, ?, ?, 'x', 0, ?)",
    [r.insertId, acc[dr].id, acc[dr].code, amount, r.insertId, acc[cr].id, acc[cr].code, amount]);
}
const summary = (who, branch, companyId = co.A) =>
  request(app).get(`/api/dashboard/summary?companyId=${companyId}&${RANGE}${branch === undefined ? "" : `&branch=${branch}`}`).set({ Authorization: `Bearer ${tok[who]}` });
const cash = (body) => body.sections.cash;
const ours = (c) => c.accounts.filter((a) => a.bankCode.startsWith(P));
const rows = (c) => Object.fromEntries(ours(c).map((a) => [a.bankCode.slice(P.length), a.balance]));
const totals = (c) => ({ opening: c.openingBalance, inflows: c.inflows, outflows: c.outflows, ending: c.endingBalance });

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const [tag, branches] of [["A", ["B1", "B2"]], ["O", ["OB"]]]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag} Co`]);
    co[tag] = c.insertId;
    ids.companies.push(c.insertId);
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
    for (const b of branches) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [c.insertId, `${P}${b}`, `${P}${b}`]))[0].insertId;
  }
  await mkUser("super", "SUPER_ADMIN");
  await mkUser("admin", "ADMIN", [co.A]);
  await mkUser("acct1", "ACCOUNTANT", [co.A], [br.B1]);
  await mkUser("acct2", "ACCOUNTANT", [co.A], [br.B2]);
  await mkUser("adminO", "ADMIN", [co.O]);

  await mkAccount("SHR", "ASSET");                          // shared bank GL
  await mkAccount("OWN1@B1", "ASSET", br.B1);               // B1-only bank GL
  await mkAccount("OWN2@B2", "ASSET", br.B2);               // B2-only bank GL
  await mkAccount("REU@B1", "ASSET", br.B1, `${P}REUSED title B1`); // same code, owned by B1 ...
  await mkAccount("REU@B2", "ASSET", br.B2, `${P}REUSED title B2`); // ... and by B2
  await mkAccount("OTH@OB", "ASSET", br.OB);                // other company's branch-owned bank GL
  await mkAccount("REV", "INCOME");
  await mkBank("SHR", "Shared Payroll", "100000001111", "SHR");
  await mkBank("OWN1", "B1 Operating", "200000002222", "OWN1@B1");
  await mkBank("OWN2", "B2 Operating", "300000003333", "OWN2@B2");
  await mkBank("REU1", "B1 Reused", "400000004444", "REU@B1");
  await mkBank("REU2", "B2 Reused", "500000005555", "REU@B2");
  await mkBank("OTH", "Other Co Operating", "600000006666", "OTH@OB", "O");
  // company O's OWN configuration on the shared payroll GL account
  await mkBank("SHR", "Shared Payroll", "100000001111", "SHR", "O");

  // opening (April) and period (May) movements, distinct per account / branch
  await jv(co.A, br.B1, "OPEN-B1-REU", "REU@B1", "REV", 40, "2096-04-15");
  await jv(co.A, br.B2, "OPEN-B2-REU", "REU@B2", "REV", 60, "2096-04-15");
  await jv(co.A, br.B1, "B1-SHR", "SHR", "REV", 300);
  await jv(co.A, br.B2, "B2-SHR", "SHR", "REV", 700);
  await jv(co.A, br.B1, "B1-OWN1", "OWN1@B1", "REV", 1000);
  await jv(co.A, br.B2, "B2-OWN2", "OWN2@B2", "REV", 2000);
  await jv(co.A, br.B1, "B1-REU", "REU@B1", "REV", 100);
  await jv(co.A, br.B2, "B2-REU", "REU@B2", "REV", 200);
  await jv(co.O, br.OB, "OB-OTH", "OTH@OB", "REV", 9000);
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE company_id IN (?) OR user_id IN (?)", [cos, ids.users.concat(0)]);
    await pool.query("DELETE FROM bank_codes WHERE id IN (?)", [ids.banks.concat(0)]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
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

// Per-bank balance at 2096-05-31 (opening April + May):
//   SHR  B1 300 + B2 700 = 1000 | OWN1 1000 (B1) | OWN2 2000 (B2)
//   REU1 40 + 100 = 140 (B1)    | REU2 60 + 200 = 260 (B2) - never 400 each
const ALL = { SHR: 1000, OWN1: 1000, OWN2: 2000, REU1: 140, REU2: 260 };
const B1 = { SHR: 300, OWN1: 1000, REU1: 140 };
const B2 = { SHR: 700, OWN2: 2000, REU2: 260 };
// totals (opening = April only, the reused code counted once per branch)
const T = {
  ALL: { opening: 100, inflows: 4300, outflows: 0, ending: 4400 },
  B1: { opening: 40, inflows: 1400, outflows: 0, ending: 1440 },
  B2: { opening: 60, inflows: 2900, outflows: 0, ending: 2960 },
};

describe("DB-01 branch visibility of bank rows", () => {
  test("DBB-01 a Branch-1 accountant sees only shared + Branch-1 banks; nothing of Branch 2 is sent", async () => {
    for (const branch of [br.B1, undefined]) {
      const res = await summary("acct1", branch);
      expect(res.status).toBe(200);
      expect(rows(cash(res.body))).toEqual(B1);
      expect(totals(cash(res.body))).toEqual(T.B1);
      const text = JSON.stringify(cash(res.body));
      for (const leak of ["B2 Operating", "B2 Reused", "3333", "5555", "REUSED title B2", `${P}OWN2`, `${P}OTH`, "Other Co"]) expect(text).not.toContain(leak);
    }
  });
  test("DBB-02 a Branch-2 accountant sees only shared + Branch-2 banks", async () => {
    const res = await summary("acct2", br.B2);
    expect(res.status).toBe(200);
    expect(rows(cash(res.body))).toEqual(B2);
    expect(totals(cash(res.body))).toEqual(T.B2);
    expect(JSON.stringify(cash(res.body))).not.toMatch(/B1 Operating|B1 Reused|2222|4444|REUSED title B1/);
  });
  test("DBB-03 ADMIN: one branch -> that branch's banks; All Branches and the company view -> every bank of this company", async () => {
    expect(rows(cash((await summary("admin", br.B1)).body))).toEqual(B1);
    expect(rows(cash((await summary("admin", br.B2)).body))).toEqual(B2);
    for (const branch of ["ALL", undefined]) {
      const c = cash((await summary("admin", branch)).body);
      expect(rows(c)).toEqual(ALL);
      expect(totals(c)).toEqual(T.ALL);
    }
  });
  test("DBB-04 SUPER_ADMIN: same rows and totals as ADMIN", async () => {
    expect(rows(cash((await summary("super", "ALL")).body))).toEqual(ALL);
    expect(rows(cash((await summary("super", br.B2)).body))).toEqual(B2);
  });
  test("DBB-05 another company's branch-owned bank is never listed; its own company sees it, and only the shared bank of ours", async () => {
    const a = cash((await summary("admin")).body);
    expect(ours(a).map((x) => x.bankCode)).not.toContain(`${P}OTH`);
    const o = cash((await summary("adminO", undefined, co.O)).body);
    const oRows = rows(o);
    expect(oRows.OTH).toBe(9000);
    // C2.5-2B changed reason: SHR is listed because company O owns its own
    // configuration on the shared GL account (no longer because bank codes were
    // shared master data); company A's configurations are never listed for O.
    expect(Object.keys(oRows).sort()).toEqual(["OTH", "SHR"]);
    expect(oRows.SHR).toBe(0); // Company A's money is never shown to Company O
  });
  test("DBB-06 a forged branch is still refused (unchanged)", async () => {
    expect((await summary("acct1", br.B2)).status).toBe(403);
    expect((await summary("acct1", br.OB)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("DB-02 reused GL code across branches", () => {
  test("DBB-07 each reused-code bank shows its own branch's balance and title, never the combined code balance", async () => {
    const c = cash((await summary("admin", "ALL")).body);
    const reu1 = c.accounts.find((a) => a.bankCode === `${P}REU1`);
    const reu2 = c.accounts.find((a) => a.bankCode === `${P}REU2`);
    expect([reu1.balance, reu2.balance]).toEqual([140, 260]);
    expect([reu1.coaTitle, reu2.coaTitle]).toEqual([`${P}REUSED title B1`, `${P}REUSED title B2`]);
    expect(reu1.coaCode).toBe(reu2.coaCode);
  });
  test("DBB-08 the listed rows add up to the section's ending balance in every scope", async () => {
    for (const [who, branch, key] of [["admin", "ALL", "ALL"], ["admin", br.B1, "B1"], ["acct2", br.B2, "B2"]]) {
      const c = cash((await summary(who, branch)).body);
      const sum = Math.round(ours(c).reduce((s, a) => s + a.balance, 0) * 100) / 100;
      expect([key, sum]).toEqual([key, T[key].ending]);
    }
  });
});
