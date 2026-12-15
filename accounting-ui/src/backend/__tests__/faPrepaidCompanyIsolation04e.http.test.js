// AB-RELEASE-04E (FS-11): Fixed Assets and Prepaid Expenses company isolation.
//
// Companies A (branches A1, A2), B (B1), C (C1). Users:
//   sa       SUPER_ADMIN
//   adminAB  ADMIN of A + B (every branch)            multi-company ADMIN
//   adminA   ADMIN of A only                          single-company ADMIN
//   adminC   ADMIN of C only                          (cross-company attacker)
//   acctA1   ACCOUNTANT of A, branch A1 only, with user-level FILESETUP grants
//   acctB    ACCOUNTANT of B only (reports)
//   nocomp   ACCOUNTANT with no company
// Every request names its company the way the browser does (X-Active-Company).
const os = require("os");
const path = require("path");
const fs = require("fs");
const bcrypt = require("bcryptjs");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const OwnershipTool = require("../scripts/assetPrepaidOwnership");

jest.setTimeout(180000);

const T = `e4${Date.now().toString(36).slice(-5)}`; // unique per run (shared test DB)
const co = {}, br = {}, usr = {}, tok = {};
const PASS = "E04e!Pass1";

async function one(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows[0];
}
async function mkUser(key, roleCode, companies, branches = null) {
  const hash = await bcrypt.hash(PASS, 4);
  const [r] = await pool.execute(
    "INSERT INTO users (username, password, role_id, status, full_name, email) VALUES (?, ?, (SELECT id FROM roles WHERE code = ?), 'ACTIVE', ?, ?)",
    [`${T}_${key}`, hash, roleCode, `${key} (SYNTHETIC)`, `${T}_${key}@example.invalid`]
  );
  usr[key] = r.insertId;
  for (const c of companies) await pool.execute("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [r.insertId, co[c]]);
  for (const b of branches || []) await pool.execute("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [r.insertId, br[b]]);
}
async function login(key) {
  const res = await request(app).post("/api/login").send({ username: `${T}_${key}`, password: PASS });
  if (res.status !== 200) throw new Error(`login ${key}: ${res.status}`);
  tok[key] = res.body.token;
}
const as = (key, company) => {
  const h = { Authorization: `Bearer ${tok[key]}` };
  if (company) h["X-Active-Company"] = String(co[company] ?? company);
  return h;
};
const get = (key, company, url) => request(app).get(url).set(as(key, company));
const send = (method, key, company, url, body) => request(app)[method](url).set(as(key, company)).send(body || {});
const codes = (res) => (Array.isArray(res.body) ? res.body : res.body?.rows || []).map((r) => r.assetCode || r.prepaidCode);

const fa = (code, cost, extra = {}) => ({ assetCode: code, assetName: `${code} (SYNTHETIC)`, category: "Equipment", acquisitionDate: "2025-01-01", acquisitionCost: cost, salvageValue: 0, usefulLifeYears: 5, depreciationMethod: "STRAIGHT_LINE", assetAccountCode: "", status: "Active", ...extra });
const pp = (code, amount, extra = {}) => ({ prepaidCode: code, description: `${code} (SYNTHETIC)`, partyName: "Synthetic Supplier", accountCode: "", expenseAccountCode: "", startDate: "2025-01-01", amount, termMonths: 12, status: "Active", ...extra });
const ids = {};

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const c of ["A", "B", "C"]) {
    const [r] = await pool.execute("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${T} Company ${c} (SYNTHETIC)`]);
    co[c] = r.insertId;
  }
  for (const [b, c] of [["A1", "A"], ["A2", "A"], ["B1", "B"], ["C1", "C"]]) {
    const [r] = await pool.execute("INSERT INTO branches (company_id, code, name, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${T}${b}`, `${b} (SYNTHETIC)`]);
    br[b] = r.insertId;
  }
  await mkUser("sa", "SUPER_ADMIN", []);
  await mkUser("adminAB", "ADMIN", ["A", "B"]);
  await mkUser("adminA", "ADMIN", ["A"]);
  await mkUser("adminC", "ADMIN", ["C"]);
  await mkUser("acctA1", "ACCOUNTANT", ["A"], ["A1"]);
  await mkUser("acctB", "ACCOUNTANT", ["B"], ["B1"]);
  await mkUser("nocomp", "ACCOUNTANT", []);
  // user-level FILESETUP grants for the branch-restricted ACCOUNTANT (as an owner could grant)
  await pool.query(
    `INSERT INTO user_permissions (user_id, permission_id, granted, reason)
     SELECT ?, p.id, 1, '04E test' FROM permissions p
     WHERE p.module_key IN ('FILESETUP.FIXED_ASSETS', 'FILESETUP.PREPAID_ACCOUNTS') AND p.action IN ('VIEW', 'CREATE', 'EDIT', 'DELETE')`,
    [usr.acctA1]
  );
  for (const k of Object.keys(usr)) await login(k);

  // records created THROUGH the API (company from the header)
  for (const [key, company, code, cost] of [["adminAB", "A", "FA-A", 120000], ["adminAB", "B", "FA-B", 360000], ["acctA1", "A", "FA-A1", 60000]]) {
    const r = await send("post", key, company, "/api/fixed-assets", fa(`${T}-${code}`, cost));
    if (r.status !== 200) throw new Error(`create ${code}: ${r.status} ${JSON.stringify(r.body)}`);
    ids[code] = r.body.id;
  }
  for (const [key, company, code, amount] of [["adminAB", "A", "PP-A", 12000], ["adminAB", "B", "PP-B", 36000], ["acctA1", "A", "PP-A1", 6000]]) {
    const r = await send("post", key, company, "/api/prepaid-accounts", pp(`${T}-${code}`, amount));
    if (r.status !== 200) throw new Error(`create ${code}: ${r.status} ${JSON.stringify(r.body)}`);
    ids[code] = r.body.id;
  }
});

afterAll(async () => {
  await pool.end();
});

describe("ownership is recorded on create", () => {
  test("company from the header; ADMIN -> company level; branch-restricted user -> their only branch", async () => {
    const a = await one("SELECT company_id, branch_id FROM fixed_assets WHERE id = ?", [ids["FA-A"]]);
    const b = await one("SELECT company_id, branch_id FROM fixed_assets WHERE id = ?", [ids["FA-B"]]);
    const a1 = await one("SELECT company_id, branch_id FROM fixed_assets WHERE id = ?", [ids["FA-A1"]]);
    expect([a.company_id, a.branch_id]).toEqual([co.A, null]);
    expect([b.company_id, b.branch_id]).toEqual([co.B, null]);
    expect([a1.company_id, a1.branch_id]).toEqual([co.A, br.A1]);
    const p1 = await one("SELECT company_id, branch_id FROM prepaid_accounts WHERE id = ?", [ids["PP-A1"]]);
    expect([p1.company_id, p1.branch_id]).toEqual([co.A, br.A1]);
  });
  test("an unauthorized branch is refused (another company's branch, or a branch the user lacks)", async () => {
    const foreign = await send("post", "adminAB", "A", "/api/fixed-assets", fa(`${T}-X1`, 1, { branchId: br.C1 }));
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.status).toBeLessThan(500);
    const notMine = await send("post", "acctA1", "A", "/api/fixed-assets", fa(`${T}-X2`, 1, { branchId: br.A2 }));
    expect([403, 404]).toContain(notMine.status);
    const ppForeign = await send("post", "adminAB", "A", "/api/prepaid-accounts", pp(`${T}-X3`, 1, { branchId: br.B1 }));
    expect(ppForeign.status).toBeGreaterThanOrEqual(400);
    const [[n]] = await pool.query("SELECT COUNT(*) AS n FROM fixed_assets WHERE asset_code IN (?, ?)", [`${T}-X1`, `${T}-X2`]);
    expect(n.n).toBe(0);
  });
  test("no company / unassigned company / explicit foreign companyId -> refused, nothing created", async () => {
    expect((await send("post", "adminAB", null, "/api/fixed-assets", fa(`${T}-N1`, 1))).status).toBe(400); // two companies, none chosen
    expect((await send("post", "adminC", "A", "/api/fixed-assets", fa(`${T}-N2`, 1))).status).toBe(403);
    expect((await send("post", "adminC", "C", `/api/fixed-assets?companyId=${co.A}`, fa(`${T}-N3`, 1))).status).toBe(403);
    expect((await send("post", "nocomp", null, "/api/prepaid-accounts", pp(`${T}-N4`, 1))).status).toBe(403);
    expect((await send("post", "sa", null, "/api/fixed-assets", fa(`${T}-N5`, 1))).status).toBe(400); // several companies, none chosen
    const [[n]] = await pool.query("SELECT COUNT(*) AS n FROM fixed_assets WHERE asset_code LIKE ?", [`${T}-N%`]);
    expect(n.n).toBe(0);
  });
});

describe("lists: only the selected company, within the branch scope", () => {
  test("multi-company ADMIN: A shows A only, B shows B only", async () => {
    const a = codes(await get("adminAB", "A", "/api/fixed-assets"));
    const b = codes(await get("adminAB", "B", "/api/fixed-assets"));
    expect(a).toEqual(expect.arrayContaining([`${T}-FA-A`, `${T}-FA-A1`]));
    expect(a).not.toContain(`${T}-FA-B`);
    expect(b).toContain(`${T}-FA-B`);
    expect(b.filter((c) => c.startsWith(`${T}-FA-A`))).toEqual([]);
    const pa = codes(await get("adminAB", "A", "/api/prepaid-accounts"));
    expect(pa).toEqual(expect.arrayContaining([`${T}-PP-A`, `${T}-PP-A1`]));
    expect(pa).not.toContain(`${T}-PP-B`);
  });
  test("single-company ADMIN sees its company; another company's ADMIN sees nothing of A/B, whatever the header", async () => {
    expect(codes(await get("adminA", "A", "/api/fixed-assets"))).toEqual(expect.arrayContaining([`${T}-FA-A`, `${T}-FA-A1`]));
    expect(codes(await get("adminA", null, "/api/fixed-assets"))).toContain(`${T}-FA-A`); // one company: unambiguous
    expect((await get("adminA", "B", "/api/fixed-assets")).status).toBe(403);
    const c = codes(await get("adminC", "C", "/api/fixed-assets"));
    expect(c.filter((x) => x.startsWith(T))).toEqual([]);
    expect((await get("adminC", "A", "/api/prepaid-accounts")).status).toBe(403);
    expect((await get("adminC", "C", `/api/prepaid-accounts?companyId=${co.A}`)).status).toBe(403);
  });
  test("branch-restricted user sees only their branch's records (not company-level ones)", async () => {
    const a = codes(await get("acctA1", "A", "/api/fixed-assets"));
    expect(a).toContain(`${T}-FA-A1`);
    expect(a).not.toContain(`${T}-FA-A`);
  });
  test("no company, malformed header", async () => {
    expect((await get("nocomp", null, "/api/fixed-assets")).status).toBe(403);
    expect((await request(app).get("/api/fixed-assets").set({ Authorization: `Bearer ${tok.adminAB}`, "X-Active-Company": "1;DROP" })).status).toBe(400);
  });
});

describe("by id: another company's record is unreachable (404) - read, edit, delete", () => {
  test("cross-company edit and delete answer 404 and change nothing", async () => {
    const beforeFa = await one("SELECT * FROM fixed_assets WHERE id = ?", [ids["FA-A"]]);
    expect((await send("put", "adminAB", "B", `/api/fixed-assets/${ids["FA-A"]}`, fa(`${T}-FA-A`, 1))).status).toBe(404);
    expect((await send("put", "adminC", "C", `/api/fixed-assets/${ids["FA-A"]}`, fa(`${T}-FA-A`, 1))).status).toBe(404);
    expect((await send("delete", "sa", "B", `/api/fixed-assets/${ids["FA-A"]}`)).status).toBe(404); // SUPER_ADMIN working in the wrong company
    expect((await send("put", "acctA1", "A", `/api/fixed-assets/${ids["FA-A"]}`, fa(`${T}-FA-A`, 1))).status).toBe(404); // company-level, other branch scope
    expect((await send("put", "adminC", "C", `/api/prepaid-accounts/${ids["PP-A"]}`, pp(`${T}-PP-A`, 1))).status).toBe(404);
    expect((await send("delete", "sa", "C", `/api/prepaid-accounts/${ids["PP-A"]}`)).status).toBe(404);
    expect(await one("SELECT * FROM fixed_assets WHERE id = ?", [ids["FA-A"]])).toEqual(beforeFa);
    expect(Number((await one("SELECT amount FROM prepaid_accounts WHERE id = ?", [ids["PP-A"]])).amount)).toBe(12000);
  });
  test("prepaid subsidiary by id: another company's id is 404", async () => {
    expect((await get("adminAB", "B", `/api/reports/prepaid-subsidiary?prepaidId=${ids["PP-A"]}&asOf=2025-06-30`)).status).toBe(404);
    expect((await get("acctB", "B", `/api/reports/prepaid-subsidiary?prepaidId=${ids["PP-A"]}&asOf=2025-06-30`)).status).toBe(404);
    const own = await get("adminAB", "A", `/api/reports/prepaid-subsidiary?prepaidId=${ids["PP-A"]}&asOf=2025-06-30`);
    expect(own.status).toBe(200);
    expect(own.body.schedule).toHaveLength(12);
  });
  test("own company edit / delete work and keep the record's owner", async () => {
    const up = await send("put", "adminAB", "A", `/api/fixed-assets/${ids["FA-A"]}`, fa(`${T}-FA-A`, 120000, { assetName: "renamed (SYNTHETIC)" }));
    expect(up.status).toBe(200);
    const row = await one("SELECT company_id, branch_id, asset_name FROM fixed_assets WHERE id = ?", [ids["FA-A"]]);
    expect(row).toEqual({ company_id: co.A, branch_id: null, asset_name: "renamed (SYNTHETIC)" });
    const tmp = await send("post", "adminAB", "B", "/api/prepaid-accounts", pp(`${T}-PP-TMP`, 99));
    expect((await send("delete", "sa", "B", `/api/prepaid-accounts/${tmp.body.id}`)).status).toBe(200);
  });
});

describe("reports: one company, unchanged calculations", () => {
  const regA = () => get("adminAB", "A", "/api/reports/fixed-asset-register?asOf=2025-12-31");
  test("Fixed Asset Register: A and B separated; straight-line values unchanged", async () => {
    const a = (await regA()).body.filter((r) => r.assetCode.startsWith(T));
    const b = (await get("adminAB", "B", "/api/reports/fixed-asset-register?asOf=2025-12-31")).body.filter((r) => r.assetCode.startsWith(T));
    expect(a.map((r) => r.assetCode).sort()).toEqual([`${T}-FA-A`, `${T}-FA-A1`]);
    expect(b.map((r) => r.assetCode)).toEqual([`${T}-FA-B`]);
    const fa1 = a.find((r) => r.assetCode === `${T}-FA-A`); // 120000 / 60 months = 2000; 11 months to 2025-12-31
    expect(Number(fa1.monthlyDepreciation)).toBe(2000);
    expect(Number(fa1.accumulatedDepreciation)).toBe(22000);
    expect(Number(fa1.bookValue)).toBe(98000);
    expect(Number(b[0].monthlyDepreciation)).toBe(6000);
  });
  test("Fixed Asset Lapsing: A and B separated", async () => {
    const a = (await get("adminAB", "A", "/api/reports/fixed-asset-lapsing?from=2025-01-01&to=2025-12-31")).body.rows.filter((r) => r.assetCode.startsWith(T));
    const b = (await get("adminAB", "B", "/api/reports/fixed-asset-lapsing?from=2025-01-01&to=2025-12-31")).body.rows.filter((r) => r.assetCode.startsWith(T));
    expect(a.map((r) => r.assetCode).sort()).toEqual([`${T}-FA-A`, `${T}-FA-A1`]);
    expect(b.map((r) => r.assetCode)).toEqual([`${T}-FA-B`]);
  });
  test.each([
    ["prepaid-list", "?asOf=2025-06-30"],
    ["prepayment-lapsing", "?asOf=2025-06-30"],
  ])("%s: A and B separated; amortization unchanged", async (ep, q) => {
    const a = (await get("adminAB", "A", `/api/reports/${ep}${q}`)).body.filter((r) => r.prepaidCode.startsWith(T));
    const b = (await get("adminAB", "B", `/api/reports/${ep}${q}`)).body.filter((r) => r.prepaidCode.startsWith(T));
    expect(a.map((r) => r.prepaidCode).sort()).toEqual([`${T}-PP-A`, `${T}-PP-A1`]);
    expect(b.map((r) => r.prepaidCode)).toEqual([`${T}-PP-B`]);
    const pa = a.find((r) => r.prepaidCode === `${T}-PP-A`); // 12000 / 12 = 1000; 5 months elapsed at 2025-06-30
    expect(Number(pa.monthlyAmortization)).toBe(1000);
    expect(Number(pa.amortizedToDate)).toBe(5000);
    expect(Number(pa.remainingBalance)).toBe(7000);
  });
  test("lapsed-prepayments: A and B separated", async () => {
    const a = (await get("adminAB", "A", "/api/reports/lapsed-prepayments?asOf=2026-06-30")).body.filter((r) => r.prepaidCode.startsWith(T));
    const b = (await get("adminAB", "B", "/api/reports/lapsed-prepayments?asOf=2026-06-30")).body.filter((r) => r.prepaidCode.startsWith(T));
    expect(a.map((r) => r.prepaidCode).sort()).toEqual([`${T}-PP-A`, `${T}-PP-A1`]);
    expect(b.map((r) => r.prepaidCode)).toEqual([`${T}-PP-B`]);
  });
  test("ACCOUNTANT of B: B only; A refused; header cannot widen", async () => {
    const b = (await get("acctB", "B", "/api/reports/fixed-asset-register?asOf=2025-12-31")).body.filter((r) => r.assetCode.startsWith(T));
    expect(b.map((r) => r.assetCode)).toEqual([`${T}-FA-B`]);
    for (const ep of ["fixed-asset-register?asOf=2025-12-31", "fixed-asset-lapsing?from=2025-01-01&to=2025-12-31", "prepaid-list?asOf=2025-06-30", "lapsed-prepayments?asOf=2026-06-30", "prepayment-lapsing?asOf=2025-06-30"]) {
      expect((await get("acctB", "A", `/api/reports/${ep}`)).status).toBe(403);
      expect((await get("acctB", "B", `/api/reports/${ep}&companyId=${co.A}`)).status).toBe(403);
    }
  });
  test("branch-restricted ACCOUNTANT: register shows only their branch", async () => {
    const r = (await get("acctA1", "A", "/api/reports/fixed-asset-register?asOf=2025-12-31")).body.filter((x) => x.assetCode.startsWith(T));
    expect(r.map((x) => x.assetCode)).toEqual([`${T}-FA-A1`]);
  });
  test("SUPER_ADMIN: no company -> 400; header company -> that company only", async () => {
    expect((await get("sa", null, "/api/reports/prepaid-list?asOf=2025-06-30")).status).toBe(400);
    const b = (await get("sa", "B", "/api/reports/prepaid-list?asOf=2025-06-30")).body.filter((r) => r.prepaidCode.startsWith(T));
    expect(b.map((r) => r.prepaidCode)).toEqual([`${T}-PP-B`]);
  });
});

describe("unassigned historical records", () => {
  const unowned = {};
  beforeAll(async () => {
    // a branch-specific chart account of A1 (evidence B), a shared one (C), and an unknown code (D)
    const [coa] = await pool.execute("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2025-01-01', ?, 'ASSET', ?)", [`${T}9A1`, `${T} A1 equipment (SYNTHETIC)`, br.A1]);
    unowned.coaId = coa.insertId;
    const [shared] = await pool.execute("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2025-01-01', ?, 'ASSET', NULL)", [`${T}9SH`, `${T} shared (SYNTHETIC)`]);
    unowned.sharedId = shared.insertId;
    const ins = async (code, acct) => (await pool.execute(
      "INSERT INTO fixed_assets (asset_code, asset_name, category, acquisition_date, acquisition_cost, salvage_value, useful_life_years, asset_account_code, status) VALUES (?, ?, 'Legacy', '2024-01-01', 50000, 0, 5, ?, 'Active')",
      [code, `${code} legacy (SYNTHETIC)`, acct]
    ))[0].insertId;
    unowned.B = await ins(`${T}-U-B`, `${T}9A1`);
    unowned.C = await ins(`${T}-U-C`, `${T}9SH`);
    unowned.D = await ins(`${T}-U-D`, `${T}9ZZ`);
    unowned.PP = (await pool.execute("INSERT INTO prepaid_accounts (prepaid_code, description, account_code, expense_account_code, start_date, amount, term_months, status) VALUES (?, 'legacy (SYNTHETIC)', '', '', '2024-01-01', 2400, 12, 'Active')", [`${T}-U-PP`]))[0].insertId;
  });
  afterAll(async () => {
    await pool.execute("DELETE FROM fixed_assets WHERE asset_code LIKE ?", [`${T}-U-%`]);
    await pool.execute("DELETE FROM prepaid_accounts WHERE prepaid_code LIKE ?", [`${T}-U-%`]);
    await pool.execute("DELETE FROM chart_of_accounts WHERE code IN (?, ?)", [`${T}9A1`, `${T}9SH`]);
  });

  test("never in a company list or report - not even for the SUPER_ADMIN", async () => {
    for (const [key, company] of [["sa", "A"], ["sa", "B"], ["adminAB", "A"], ["adminA", "A"]]) {
      const lists = [await get(key, company, "/api/fixed-assets"), await get(key, company, "/api/reports/fixed-asset-register?asOf=2025-12-31"), await get(key, company, "/api/reports/fixed-asset-lapsing?from=2024-01-01&to=2025-12-31")];
      for (const l of lists) expect(JSON.stringify(l.body)).not.toContain(`${T}-U-`);
      expect(JSON.stringify((await get(key, company, "/api/prepaid-accounts")).body)).not.toContain(`${T}-U-PP`);
      expect(JSON.stringify((await get(key, company, "/api/reports/prepayment-lapsing?asOf=2025-06-30")).body)).not.toContain(`${T}-U-PP`);
    }
    expect((await get("sa", "A", `/api/reports/prepaid-subsidiary?prepaidId=${unowned.PP}`)).status).toBe(404);
    expect((await send("put", "sa", "A", `/api/fixed-assets/${unowned.B}`, fa(`${T}-U-B`, 1))).status).toBe(404);
    expect((await send("delete", "sa", "A", `/api/fixed-assets/${unowned.C}`)).status).toBe(404);
  });

  test("SUPER_ADMIN view lists them with deterministic categories; nobody else can open it", async () => {
    for (const k of ["adminAB", "adminA", "acctA1", "nocomp"]) expect((await get(k, null, "/api/admin/unassigned-records")).status).toBe(403);
    const res = await get("sa", null, "/api/admin/unassigned-records");
    expect(res.status).toBe(200);
    const byCode = Object.fromEntries(res.body.records.filter((r) => String(r.code).startsWith(`${T}-U-`)).map((r) => [r.code, r]));
    expect(byCode[`${T}-U-B`]).toMatchObject({ category: "B", proposal: { companyId: co.A, branchId: br.A1 } });
    expect(byCode[`${T}-U-C`]).toMatchObject({ category: "C" });
    expect(byCode[`${T}-U-C`].proposal).toBeUndefined();
    expect(byCode[`${T}-U-D`]).toMatchObject({ category: "D" });
    expect(byCode[`${T}-U-PP`]).toMatchObject({ category: "C" }); // no account code -> never guessed
    expect(res.body.companies.find((c) => c.id === co.A).branches.map((b) => b.id)).toEqual(expect.arrayContaining([br.A1, br.A2]));
  });

  test("assignment: explicit confirmation, valid company/branch pair, only while unowned; logged + audited", async () => {
    const base = { table: "fixed_assets", id: unowned.C, companyId: co.B, branchId: br.B1 };
    expect((await send("post", "adminAB", null, "/api/admin/unassigned-records/assign", { ...base, confirm: true })).status).toBe(403);
    expect((await send("post", "sa", null, "/api/admin/unassigned-records/assign", base)).body.code).toBe("OWNERSHIP_CONFIRMATION_REQUIRED");
    const mismatch = await send("post", "sa", null, "/api/admin/unassigned-records/assign", { ...base, branchId: br.A1, confirm: true });
    expect([mismatch.status, mismatch.body.code]).toEqual([400, "BRANCH_COMPANY_MISMATCH"]);
    expect((await send("post", "sa", null, "/api/admin/unassigned-records/assign", { ...base, companyId: 99999999, confirm: true })).status).toBe(404);
    expect((await one("SELECT company_id FROM fixed_assets WHERE id = ?", [unowned.C])).company_id).toBeNull();

    const ok = await send("post", "sa", null, "/api/admin/unassigned-records/assign", { ...base, confirm: true, reason: "confirmed with the register" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ before: { companyId: null, branchId: null }, after: { companyId: co.B, branchId: br.B1 } });
    expect(codes(await get("adminAB", "B", "/api/fixed-assets"))).toContain(`${T}-U-C`);
    expect(codes(await get("adminAB", "A", "/api/fixed-assets"))).not.toContain(`${T}-U-C`);

    const again = await send("post", "sa", null, "/api/admin/unassigned-records/assign", { ...base, companyId: co.A, branchId: null, confirm: true });
    expect([again.status, again.body.code]).toEqual([409, "OWNERSHIP_ALREADY_ASSIGNED"]);

    const log = await one("SELECT * FROM asset_prepaid_ownership_log WHERE table_name = 'fixed_assets' AND record_id = ? ORDER BY id DESC LIMIT 1", [unowned.C]);
    expect(log).toMatchObject({ old_company_id: null, new_company_id: co.B, old_branch_id: null, new_branch_id: br.B1, rule: "SUPER_ADMIN_REVIEW", actor_user_id: usr.sa, reason: "confirmed with the register" });
    const audit = await one("SELECT * FROM audit_logs WHERE module = 'FILESETUP.FIXED_ASSETS' AND entity_id = ? AND action = 'ASSIGN_OWNER' ORDER BY id DESC LIMIT 1", [unowned.C]);
    expect(audit).toMatchObject({ company_id: co.B, user_id: usr.sa });
    expect(typeof audit.before_data === "string" ? JSON.parse(audit.before_data) : audit.before_data).toEqual({ company_id: null, branch_id: null });
  });

  test("reconciliation tool: dry-run writes nothing; apply assigns only A/B proposals, needs --execute + matching --confirm-database", async () => {
    const out = path.join(os.tmpdir(), `${T}-dry.json`);
    const before = await one("SELECT COUNT(*) AS n FROM asset_prepaid_ownership_log");
    const report = await OwnershipTool.main(["dry-run", "--out", out]);
    expect((await one("SELECT COUNT(*) AS n FROM asset_prepaid_ownership_log")).n).toBe(before.n);
    const mine = report.records.filter((r) => String(r.code).startsWith(`${T}-U-`));
    expect(mine.map((r) => `${r.code}:${r.category}`).sort()).toEqual([`${T}-U-B:B`, `${T}-U-D:D`, `${T}-U-PP:C`]);

    // only this suite's records in the plan (the shared test DB may hold others)
    const plan = { ...report, records: mine };
    const planFile = path.join(os.tmpdir(), `${T}-plan.json`);
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const preview = await OwnershipTool.main(["apply", "--plan", planFile]);
    expect(preview.executed).toBe(false);
    expect((await one("SELECT company_id FROM fixed_assets WHERE id = ?", [unowned.B])).company_id).toBeNull();
    await expect(OwnershipTool.main(["apply", "--plan", planFile, "--execute", "--actor", "tester", "--confirm-database", "not-this-db"])).rejects.toThrow(/confirm-database/);

    const [[{ db }]] = await pool.query("SELECT DATABASE() AS db");
    const receipt = await OwnershipTool.main(["apply", "--plan", planFile, "--execute", "--actor", "tester", "--confirm-database", db]);
    expect(receipt.assigned.map((a) => a.id)).toEqual([unowned.B]);
    expect(await one("SELECT company_id, branch_id FROM fixed_assets WHERE id = ?", [unowned.B])).toEqual({ company_id: co.A, branch_id: br.A1 });
    expect((await one("SELECT company_id FROM fixed_assets WHERE id = ?", [unowned.D])).company_id).toBeNull(); // D never auto-assigned
    expect((await one("SELECT company_id FROM prepaid_accounts WHERE id = ?", [unowned.PP])).company_id).toBeNull(); // C never auto-assigned
    const log = await one("SELECT * FROM asset_prepaid_ownership_log WHERE table_name = 'fixed_assets' AND record_id = ? ORDER BY id DESC LIMIT 1", [unowned.B]);
    expect(log).toMatchObject({ rule: "BRANCH_COA", actor_label: "script:tester", new_company_id: co.A, new_branch_id: br.A1 });

    // a stale plan never assigns again
    const again = await OwnershipTool.main(["apply", "--plan", planFile, "--execute", "--actor", "tester", "--confirm-database", db]);
    expect(again.assigned).toEqual([]);

    // explicit operator decision; changing an existing owner needs --reassign + reason
    await expect(OwnershipTool.main(["assign", "--table", "fixed_assets", "--id", String(unowned.D), "--company", String(co.C), "--actor", "tester", "--confirm-database", db, "--execute"])).rejects.toThrow(/reason/);
    await OwnershipTool.main(["assign", "--table", "fixed_assets", "--id", String(unowned.D), "--company", String(co.C), "--actor", "tester", "--reason", "owner decision", "--confirm-database", db, "--execute"]);
    expect((await one("SELECT company_id FROM fixed_assets WHERE id = ?", [unowned.D])).company_id).toBe(co.C);
    await expect(OwnershipTool.main(["assign", "--table", "fixed_assets", "--id", String(unowned.D), "--company", String(co.A), "--actor", "tester", "--reason", "attempt without the reassign flag", "--confirm-database", db, "--execute"])).rejects.toThrow(/already has an owner/);
    await OwnershipTool.main(["assign", "--table", "fixed_assets", "--id", String(unowned.D), "--company", String(co.A), "--actor", "tester", "--reason", "corrected after review", "--confirm-database", db, "--execute", "--reassign"]);
    const re = await one("SELECT * FROM asset_prepaid_ownership_log WHERE table_name = 'fixed_assets' AND record_id = ? ORDER BY id DESC LIMIT 1", [unowned.D]);
    expect(re).toMatchObject({ old_company_id: co.C, new_company_id: co.A, rule: "OPERATOR_REASSIGN", reason: "corrected after review" });
  });
});

describe("audit trail", () => {
  test("create / update / delete of fixed assets and prepaids are audited with company + actor", async () => {
    const tmpFa = await send("post", "adminA", "A", "/api/fixed-assets", fa(`${T}-AUD`, 1000));
    await send("put", "adminA", "A", `/api/fixed-assets/${tmpFa.body.id}`, fa(`${T}-AUD`, 2000));
    await send("delete", "sa", "A", `/api/fixed-assets/${tmpFa.body.id}`);
    const tmpPp = await send("post", "adminA", "A", "/api/prepaid-accounts", pp(`${T}-AUDP`, 1000));
    await send("put", "adminA", "A", `/api/prepaid-accounts/${tmpPp.body.id}`, pp(`${T}-AUDP`, 2000));
    await send("delete", "sa", "A", `/api/prepaid-accounts/${tmpPp.body.id}`);
    for (const [module, id, users] of [["FILESETUP.FIXED_ASSETS", tmpFa.body.id, [usr.adminA, usr.adminA, usr.sa]], ["FILESETUP.PREPAID_ACCOUNTS", tmpPp.body.id, [usr.adminA, usr.adminA, usr.sa]]]) {
      const [rows] = await pool.query("SELECT action, company_id, user_id, before_data, after_data FROM audit_logs WHERE module = ? AND entity_id = ? ORDER BY id", [module, id]);
      expect(rows.map((r) => r.action)).toEqual(["CREATE", "UPDATE", "DELETE"]);
      expect(rows.every((r) => r.company_id === co.A)).toBe(true);
      expect(rows.map((r) => r.user_id)).toEqual(users);
      expect(rows[0].before_data).toBeNull();
      const json = (v) => (typeof v === "string" ? JSON.parse(v) : v); // JSON column
      expect(json(rows[1].before_data)).toMatchObject({ company_id: co.A });
      expect(json(rows[1].after_data)).toMatchObject({ company_id: co.A });
      expect(rows[2].after_data).toBeNull();
    }
  });
  test("refused attempts leave no audit row and no change", async () => {
    const [[n0]] = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE module = 'FILESETUP.FIXED_ASSETS' AND entity_id = ?", [ids["FA-B"]]);
    await send("put", "adminC", "C", `/api/fixed-assets/${ids["FA-B"]}`, fa("hijack", 1));
    await send("delete", "sa", "A", `/api/fixed-assets/${ids["FA-B"]}`);
    const [[n1]] = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE module = 'FILESETUP.FIXED_ASSETS' AND entity_id = ?", [ids["FA-B"]]);
    expect(n1.n).toBe(n0.n);
  });
});
