// Phase C2.5-2B (FS-10) - bank ownership diagnostic / assignment tooling
// (services/bankOwnershipService.js, scripts/bankOwnership.js) on synthetic
// fixtures in the disposable test database.
//
//   A  one company references the bank            -> ASSIGN
//   B  several companies reference it               -> SPLIT (person picks keepCompanyId)
//   C  no references, no GL activity                 -> LEAVE (unassigned, inaccessible)
//   D  no references, GL activity from companies     -> RECORD_AMBIGUOUS (never guessed)
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const BankOwnership = require("../services/bankOwnershipService");
const { guard } = require("../scripts/bankOwnership");

jest.setTimeout(180000);

const P = "C252T";
const RAW = { A: "4000300020001000", B: "5000400030002000", C: "6000", D: "7000600050004000" };
const co = {};
const bank = {};
const coa = {};
const sessions = [];
const q = async (sql, params) => (await pool.query(sql, params))[0];

const mine = (diag) => diag.items.filter((i) => Object.values(bank).includes(i.bankId));
const byId = (diag, id) => diag.items.find((i) => i.bankId === id);

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const t of ["X", "Y"]) co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P} Co ${t}`])).insertId;
  for (const k of ["GA", "GB", "GC", "GD"]) {
    coa[k] = (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, 'ASSET')", [`${P}-${k}`, `${P} ${k}`])).insertId;
  }
  const mk = async (k, g) => {
    bank[k] = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (NULL, ?, ?, ?, 'x', ?, ?, 'ACTIVE')",
      [`${P}-${k}`, `${P} ${k}`, RAW[k], coa[g], `${P}-${g}`])).insertId;
  };
  await mk("A", "GA");
  await mk("B", "GB");
  await mk("C", "GC");
  await mk("D", "GD");
  const session = async (companyId, bankId, month) => {
    const id = (await q("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end) VALUES (?, ?, ?, ?)",
      [companyId, bankId, `2098-${month}-01`, `2098-${month}-28`])).insertId;
    sessions.push(id);
    return id;
  };
  await session(co.X, bank.A, "01"); // A: X only
  await session(co.X, bank.B, "02"); // B: X and Y
  await session(co.Y, bank.B, "03");
  // D: GL activity from both companies on its GL account, but no direct reference
  for (const c of [co.X, co.Y]) {
    const jv = (await q("INSERT INTO jv_headers (company_id, voucher_no, transaction_date, status) VALUES (?, ?, '2098-01-05', 'Posted')", [c, `${P}-JV-${c}`])).insertId;
    await q("INSERT INTO jv_lines (jv_id, account_id, debit, credit) VALUES (?, ?, 10, 0)", [jv, coa.GD]);
  }
});

afterAll(async () => {
  try {
    if (sessions.length) await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    await pool.query("DELETE FROM bank_recon_sessions WHERE company_id IN (?)", [[co.X, co.Y]]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.voucher_no LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM jv_headers WHERE voucher_no LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND action LIKE 'BANK_OWNERSHIP%' AND username = 'c252-test'");
    await pool.query("DELETE FROM bank_codes WHERE bank_code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [[co.X, co.Y]]);
  } finally {
    await pool.end();
  }
});

test("diagnose classifies A / B / C / D from direct references only, and never outputs a full number", async () => {
  const diag = await BankOwnership.diagnose(pool);
  expect(byId(diag, bank.A).rule).toBe("A");
  expect(byId(diag, bank.A).suggestion).toEqual({ action: "ASSIGN", companyId: co.X });
  expect(byId(diag, bank.B).rule).toBe("B");
  expect(byId(diag, bank.B).suggestion).toEqual({ action: "SPLIT", keepCompanyId: null, splitCompanyIds: [co.X, co.Y].sort((a, b) => a - b) });
  expect(byId(diag, bank.C).rule).toBe("C");
  expect(byId(diag, bank.D).rule).toBe("D");
  expect(byId(diag, bank.D).glActivityCompanyIds).toEqual([co.X, co.Y].sort((a, b) => a - b));
  expect(byId(diag, bank.A).accountNoMasked).toBe("****1000");
  expect(byId(diag, bank.C).accountNoMasked).toBe("****");
  const text = JSON.stringify(diag);
  for (const raw of Object.values(RAW)) expect(text.includes(raw)).toBe(false);
});

test("dry run (the default) validates and changes nothing", async () => {
  const before = await q("SELECT id, company_id FROM bank_codes WHERE id IN (?) ORDER BY id", [Object.values(bank)]);
  const plan = { decisions: [{ bankId: bank.A, action: "ASSIGN", companyId: co.X }] };
  const report = await BankOwnership.apply(pool, plan);
  expect(report.dryRun).toBe(true);
  expect(report.valid).toBe(true);
  expect(report.toApply).toEqual([{ bankId: bank.A, action: "ASSIGN" }]);
  expect(await q("SELECT id, company_id FROM bank_codes WHERE id IN (?) ORDER BY id", [Object.values(bank)])).toEqual(before);
});

test("an invalid plan is refused as a whole - no guessing, nothing written", async () => {
  const plan = {
    decisions: [
      { bankId: bank.A, action: "ASSIGN", companyId: co.X }, // valid on its own
      { bankId: bank.B, action: "ASSIGN", companyId: co.X }, // Y also references it
      { bankId: bank.D, action: "ASSIGN", companyId: co.X }, // no direct evidence, no acknowledgement
      { bankId: bank.C, action: "SPLIT" }, // no keep company
    ],
  };
  const report = await BankOwnership.apply(pool, plan, { dryRun: false, actor: "c252-test" });
  expect(report.valid).toBe(false);
  expect(report.invalid).toEqual([
    { bankId: bank.B, action: "ASSIGN", reason: "REFERENCED_BY_OTHER_COMPANY_USE_SPLIT" },
    { bankId: bank.D, action: "ASSIGN", reason: "NO_DIRECT_EVIDENCE_ACKNOWLEDGEMENT_REQUIRED" },
    { bankId: bank.C, action: "SPLIT", reason: "KEEP_COMPANY_REQUIRED" },
  ]);
  expect((await q("SELECT COUNT(*) AS n FROM bank_codes WHERE id IN (?) AND company_id IS NOT NULL", [Object.values(bank)]))[0].n).toBe(0);
  await expect(BankOwnership.apply(pool, { decisions: [{ bankId: bank.A, action: "LEAVE" }, { bankId: bank.A, action: "LEAVE" }] })).rejects.toThrow(/Duplicate/);
});

test("the reviewed plan applies A / B / C / D with audit rows, keeps references valid, and is idempotent", async () => {
  const diag = await BankOwnership.diagnose(pool);
  const plan = BankOwnership.buildPlan({ items: mine(diag) });
  plan.decisions.find((d) => d.bankId === bank.B).keepCompanyId = co.X; // the person's choice
  const report = await BankOwnership.apply(pool, plan, { dryRun: false, actor: "c252-test" });
  expect(report.valid).toBe(true);
  expect(report.error).toBeUndefined();

  // A -> X
  expect((await q("SELECT company_id FROM bank_codes WHERE id = ?", [bank.A]))[0].company_id).toBe(co.X);
  // B -> kept by X; Y has its own copy (no account number copied) and Y's session points at it
  expect((await q("SELECT company_id FROM bank_codes WHERE id = ?", [bank.B]))[0].company_id).toBe(co.X);
  const copies = await q("SELECT id, account_no, coa_account_id FROM bank_codes WHERE company_id = ? AND bank_code = ?", [co.Y, `${P}-B`]);
  expect(copies.length).toBe(1);
  expect(copies[0].account_no).toBe("");
  expect(copies[0].coa_account_id).toBe(coa.GB);
  const ySessions = await q("SELECT bank_account_id FROM bank_recon_sessions WHERE company_id = ? AND id IN (?)", [co.Y, sessions]);
  expect(ySessions.map((r) => r.bank_account_id)).toEqual([copies[0].id]);
  const xSessions = await q("SELECT bank_account_id FROM bank_recon_sessions WHERE company_id = ? AND id IN (?) ORDER BY id", [co.X, sessions]);
  expect(xSessions.map((r) => r.bank_account_id)).toEqual([bank.A, bank.B]);
  // C and D stay unassigned; D's ambiguity is recorded
  expect((await q("SELECT company_id FROM bank_codes WHERE id IN (?)", [[bank.C, bank.D]])).every((r) => r.company_id === null)).toBe(true);
  const audits = await q("SELECT action, entity_id, after_data FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND username = 'c252-test' ORDER BY id");
  expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["BANK_OWNERSHIP_ASSIGN", "BANK_OWNERSHIP_SPLIT", "BANK_OWNERSHIP_SPLIT_COPY", "BANK_OWNERSHIP_AMBIGUOUS"]));
  for (const raw of Object.values(RAW)) expect(JSON.stringify(audits).includes(raw)).toBe(false);

  // restart / re-run: nothing more happens, no duplicates
  const count = async () => Number((await q("SELECT COUNT(*) AS n FROM bank_codes WHERE bank_code LIKE ?", [`${P}-%`]))[0].n);
  const n = await count();
  const auditCount = audits.length;
  const again = await BankOwnership.apply(pool, plan, { dryRun: false, actor: "c252-test" });
  expect(again.valid).toBe(true);
  expect(again.toApply.filter((t) => t.action !== "RECORD_AMBIGUOUS")).toEqual([]);
  expect(again.applied.every((a) => a.action === "RECORD_AMBIGUOUS" && a.recorded === false)).toBe(true);
  expect(await count()).toBe(n);
  expect((await q("SELECT COUNT(*) AS n FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND username = 'c252-test'"))[0].n).toBe(auditCount);

  // an owned bank cannot be re-assigned to another company
  const steal = await BankOwnership.apply(pool, { decisions: [{ bankId: bank.A, action: "ASSIGN", companyId: co.Y }] }, { dryRun: false, actor: "c252-test" });
  expect(steal.invalid).toEqual([{ bankId: bank.A, action: "ASSIGN", reason: "ALREADY_OWNED_BY_OTHER_COMPANY" }]);
});

test("the CLI refuses protected, production and non-local databases", () => {
  expect(() => guard({ host: "127.0.0.1", database: "astrea_r3_local" })).toThrow(/protected/);
  expect(() => guard({ host: "127.0.0.1", database: "railway" })).toThrow();
  expect(() => guard({ host: "10.0.0.5", database: "astrea_c252_seed" })).toThrow(/not local/);
  expect(() => guard({ host: "127.0.0.1", database: "x; drop" })).toThrow();
  expect(() => guard({ host: "127.0.0.1", database: "astrea_c252_seed" })).not.toThrow();
});
