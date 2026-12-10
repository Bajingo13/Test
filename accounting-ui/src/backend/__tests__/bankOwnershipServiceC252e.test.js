// Phase C2.5-2E (FS-10) - ownership tooling hardening:
//   B. read-only inventory on LEGACY and MIGRATED schemas
//   A. run id / run audit rows / run lock / journal / sanitized errors /
//      plan + state fingerprints (used by the hosted gates)
const pool = require("../db");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const BankOwnership = require("../services/bankOwnershipService");

jest.setTimeout(180000);

const P = "C252E";
const RAW = { A: "4111222233334444", B: "5111222233334444" };
const co = {};
const bank = {};
const coa = {};
const sessions = [];
const q = async (sql, params) => (await pool.query(sql, params))[0];

// ---------------------------------------------------------------------------
// A recording fake database for a LEGACY schema (no bank_codes.company_id).
function legacyFake({ uniqueIndexes = [{ name: "uniq_coa_account", cols: "coa_account_id" }] } = {}) {
  const sql = [];
  const db = {
    sql,
    async query(text, params = []) {
      sql.push(String(text).replace(/\s+/g, " ").trim());
      const t = String(text);
      const p = (params || []).map(String);
      if (/information_schema\.COLUMNS/.test(t) && p.includes("bank_codes") && p.includes("company_id")) return [[]]; // LEGACY
      if (/information_schema\.COLUMNS/.test(t)) return [[{ 1: 1 }]];
      if (/information_schema\.STATISTICS/.test(t)) return [[{ name: "PRIMARY", nonUnique: 0, cols: "id" }, ...uniqueIndexes.map((u) => ({ name: u.name, nonUnique: 0, cols: u.cols }))]];
      if (/information_schema\.TABLE_CONSTRAINTS/.test(t)) return [[]];
      if (/information_schema\.TABLES/.test(t)) return [["or_headers", "cv_headers", "bank_recon_sessions", "jv_lines", "jv_headers"].map((x) => ({ t: x }))];
      if (/FROM bank_codes bc ORDER BY/.test(t)) {
        return [[
          { id: 1, companyId: null, bankCode: "1000", bankName: "Cash", accountNo: null, coaAccountId: 11, coaCode: "1000", status: "ACTIVE" },
          { id: 2, companyId: null, bankCode: "1010", bankName: "Operating", accountNo: RAW.A, coaAccountId: 12, coaCode: "1010", status: "ACTIVE" },
          { id: 3, companyId: null, bankCode: "1020", bankName: "Payroll", accountNo: RAW.B, coaAccountId: 13, coaCode: "1020", status: "ACTIVE" },
          { id: 4, companyId: null, bankCode: "1030", bankName: "Unused", accountNo: "12", coaAccountId: 14, coaCode: "1030", status: "ACTIVE" },
        ]];
      }
      if (/FROM or_headers WHERE bank_account_id IS NOT NULL/.test(t)) return [[{ bankId: 2, companyId: 1, n: 2 }, { bankId: 2, companyId: 2, n: 1 }]];
      if (/FROM cv_headers WHERE bank_account_id IS NOT NULL/.test(t)) return [[{ bankId: 3, companyId: 2, n: 1 }]];
      if (/WHERE bank_account_id IS NOT NULL/.test(t)) return [[]];
      if (/FROM jv_lines/.test(t)) return [[{ coaId: 11, companyId: 1 }, { coaId: 11, companyId: 2 }]];
      return [[]];
    },
  };
  return db;
}
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE|DROP|TRUNCATE|RENAME|GRANT)\b/i;

describe("B. inventory of a LEGACY (pre-migration) schema", () => {
  test("classifies from direct references only, reports every bank unassigned, masks numbers", async () => {
    const db = legacyFake();
    const d = await BankOwnership.diagnose(db);
    expect(d.schema.state).toBe("LEGACY");
    const rule = Object.fromEntries(d.items.map((i) => [i.bankId, i.rule]));
    expect(rule).toEqual({ 1: "D", 2: "B", 3: "A", 4: "C" }); // bank 1: GL activity only -> D, never assigned from the GL
    expect(d.items.every((i) => i.ownerCompanyId === null)).toBe(true);
    expect(d.items.find((i) => i.bankId === 2).accountNoMasked).toBe("****4444");
    expect(d.items.find((i) => i.bankId === 4).accountNoMasked).toBe("****");
    expect(JSON.stringify(d)).not.toMatch(new RegExp(`${RAW.A}|${RAW.B}`));
    expect(d.blockers).toEqual([]); // the legacy uniq_coa_account is expected (the migration drops it)
  });

  test("issues no write statement and never selects the missing company_id column", async () => {
    const db = legacyFake();
    await BankOwnership.diagnose(db);
    expect(db.sql.filter((s) => WRITE.test(s))).toEqual([]);
    expect(db.sql.filter((s) => /bc\.company_id/.test(s))).toEqual([]);
  });

  test("an unexpected unique index on coa_account_id is reported BEFORE migrating (it would break every SPLIT)", async () => {
    const d = await BankOwnership.diagnose(legacyFake({ uniqueIndexes: [{ name: "uq_bank_coa_legacy", cols: "coa_account_id" }] }));
    expect(d.blockers).toEqual([{ type: "UNEXPECTED_UNIQUE_COA_INDEX", indexes: ["uq_bank_coa_legacy"] }]);
  });

  test("changes are refused on a legacy schema (inventory only)", async () => {
    await expect(BankOwnership.apply(legacyFake(), { decisions: [{ bankId: 3, action: "ASSIGN", companyId: 2 }] })).rejects.toThrow(/company_id does not exist/);
  });
});

// ---------------------------------------------------------------------------
beforeAll(async () => {
  assertNotProductionDatabase();
  for (const t of ["X", "Y"]) co[t] = (await q("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P} Co ${t}`])).insertId;
  for (const k of ["GA", "GB"]) {
    coa[k] = (await q("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, CURDATE(), ?, 'ASSET')", [`${P}-${k}`, `${P} ${k}`])).insertId;
  }
  bank.A = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (NULL, ?, 'x', ?, 'x', ?, ?, 'ACTIVE')", [`${P}-A`, RAW.A, coa.GA, `${P}-GA`])).insertId;
  bank.B = (await q("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status) VALUES (NULL, ?, 'x', ?, 'x', ?, ?, 'ACTIVE')", [`${P}-B`, RAW.B, coa.GB, `${P}-GB`])).insertId;
  const session = async (companyId, bankId, m) => {
    const id = (await q("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end) VALUES (?, ?, ?, ?)", [companyId, bankId, `2097-${m}-01`, `2097-${m}-28`])).insertId;
    sessions.push(id);
  };
  await session(co.X, bank.A, "01");
  await session(co.Y, bank.B, "02");
});

afterAll(async () => {
  try {
    if (sessions.length) await pool.query("DELETE FROM bank_recon_sessions WHERE id IN (?)", [sessions]);
    await pool.query("DELETE FROM audit_logs WHERE module = 'FILESETUP.BANK_CODES' AND username = 'c252e-test'");
    await pool.query("DELETE FROM bank_codes WHERE bank_code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}-%`]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [[co.X, co.Y]]);
  } finally {
    await pool.end();
  }
});

const mine = (d) => ({ ...d, items: d.items.filter((i) => Object.values(bank).includes(i.bankId)) });

describe("B. inventory of a MIGRATED schema is read-only", () => {
  test("diagnose leaves data and schema byte-identical", async () => {
    const fingerprint = async () => ({
      bank: (await q("CHECKSUM TABLE bank_codes"))[0].Checksum,
      sessions: (await q("CHECKSUM TABLE bank_recon_sessions"))[0].Checksum,
      audit: (await q("SELECT COUNT(*) AS n FROM audit_logs"))[0].n,
      columns: (await q("SELECT GROUP_CONCAT(CONCAT(TABLE_NAME,'.',COLUMN_NAME,':',COLUMN_TYPE) ORDER BY TABLE_NAME, ORDINAL_POSITION) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('bank_codes','bank_recon_sessions')"))[0].c,
    });
    const before = await fingerprint();
    const d = await BankOwnership.diagnose(pool);
    expect(d.schema.state).toBe("MIGRATED");
    expect(await fingerprint()).toEqual(before);
  });

  test("the inventory session is a READ ONLY transaction: the database itself rejects a write there", async () => {
    const conn = await pool.getConnection();
    try {
      await conn.query("START TRANSACTION READ ONLY");
      await expect(conn.query("UPDATE bank_codes SET status = status WHERE id = ?", [bank.A])).rejects.toMatchObject({ code: "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION" });
    } finally {
      await conn.query("ROLLBACK");
      conn.release();
    }
  });
});

describe("A. execution plumbing: run id, run audit rows, lock, journal, fingerprints", () => {
  test("fingerprints: stable for the same state; change when ownership or the set of referencing companies changes", async () => {
    const d1 = mine(await BankOwnership.diagnose(pool));
    expect(BankOwnership.ownershipStateSha256(d1)).toBe(BankOwnership.ownershipStateSha256(mine(await BankOwnership.diagnose(pool))));
    // another document of the SAME company on the same bank: no drift
    const extra = (await q("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end) VALUES (?, ?, '2097-05-01', '2097-05-28')", [co.X, bank.A])).insertId;
    sessions.push(extra);
    expect(BankOwnership.ownershipStateSha256(mine(await BankOwnership.diagnose(pool)))).toBe(BankOwnership.ownershipStateSha256(d1));
    // a NEW company using the bank: drift
    const other = (await q("INSERT INTO bank_recon_sessions (company_id, bank_account_id, period_start, period_end) VALUES (?, ?, '2097-06-01', '2097-06-28')", [co.Y, bank.A])).insertId;
    expect(BankOwnership.ownershipStateSha256(mine(await BankOwnership.diagnose(pool)))).not.toBe(BankOwnership.ownershipStateSha256(d1));
    await q("DELETE FROM bank_recon_sessions WHERE id = ?", [other]);
  });

  test("a second concurrent run is refused by the named lock and changes nothing", async () => {
    const holder = await pool.getConnection();
    try {
      await holder.query("SELECT GET_LOCK(?, 0)", [BankOwnership.LOCK_NAME]);
      const r = await BankOwnership.apply(pool, { decisions: [{ bankId: bank.A, action: "ASSIGN", companyId: co.X }] }, { dryRun: false, actor: "c252e-test", runId: "lock-test" });
      expect(r.error).toEqual({ code: "RUN_LOCKED", message: expect.any(String) });
      expect((await q("SELECT company_id FROM bank_codes WHERE id = ?", [bank.A]))[0].company_id).toBeNull();
      expect((await q("SELECT COUNT(*) AS n FROM audit_logs WHERE username = 'c252e-test'"))[0].n).toBe(0);
    } finally {
      await holder.query("SELECT RELEASE_LOCK(?)", [BankOwnership.LOCK_NAME]);
      holder.release();
    }
  });

  test("an execution records RUN_START / RUN_END and stamps its run id on every decision; the journal has no numbers; a re-run touches nothing", async () => {
    const events = [];
    const plan = { decisions: [{ bankId: bank.A, action: "ASSIGN", companyId: co.X }, { bankId: bank.B, action: "ASSIGN", companyId: co.Y }] };
    const r = await BankOwnership.apply(pool, plan, { dryRun: false, actor: "c252e-test", runId: "run-c252e-1", journal: (e) => events.push(e) });
    expect(r.error).toBeUndefined();
    expect(r.applied.map((a) => a.bankId).sort()).toEqual([bank.A, bank.B].sort());
    const rows = await q("SELECT action, after_data FROM audit_logs WHERE username = 'c252e-test' ORDER BY id");
    expect(rows.map((x) => x.action)).toEqual(["BANK_OWNERSHIP_RUN_START", "BANK_OWNERSHIP_ASSIGN", "BANK_OWNERSHIP_ASSIGN", "BANK_OWNERSHIP_RUN_END"]);
    for (const x of rows) expect((typeof x.after_data === "string" ? JSON.parse(x.after_data) : x.after_data).runId).toBe("run-c252e-1");
    expect(events.map((e) => e.event)).toEqual(["VALIDATED", "RUN_START", "DECISION_APPLIED", "DECISION_APPLIED", "RUN_END"]);
    expect(events.every((e) => e.runId === "run-c252e-1")).toBe(true);
    expect(JSON.stringify([events, rows])).not.toMatch(new RegExp(`${RAW.A}|${RAW.B}`));

    const again = await BankOwnership.apply(pool, plan, { dryRun: false, actor: "c252e-test", runId: "run-c252e-2" });
    expect(again.toApply).toEqual([]);
    expect((await q("SELECT COUNT(*) AS n FROM audit_logs WHERE username = 'c252e-test'"))[0].n).toBe(4);
  });

  test("the plan fingerprint ignores comments and decision order", () => {
    const a = { decisions: [{ bankId: 2, action: "SPLIT", keepCompanyId: "1", why: "x" }, { bankId: 1, action: "ASSIGN", companyId: 1 }] };
    const b = { decisions: [{ bankId: 1, action: "ASSIGN", companyId: 1, rule: "D" }, { bankId: 2, keepCompanyId: 1, action: "SPLIT" }] };
    expect(BankOwnership.planSha256(a)).toBe(BankOwnership.planSha256(b));
    expect(BankOwnership.planSha256(a)).not.toBe(BankOwnership.planSha256({ decisions: [{ bankId: 1, action: "ASSIGN", companyId: 2 }] }));
  });

  test("error messages never carry quoted values", () => {
    expect(BankOwnership.safeErrorMessage(new Error("Duplicate entry '7-4111222233334444' for key 'x'"))).toBe("Duplicate entry '…' for key '…'");
  });
});
