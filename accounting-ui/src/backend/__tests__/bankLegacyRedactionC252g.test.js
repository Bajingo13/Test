// Phase C2.5-2G (FS-10)
//   1. embedded-number redaction helpers (JS) and their SQL twin give the
//      same result; context rules (GL-equal codes, short numbers) hold
//   2. the read-only inventory works on schemas that PREDATE the
//      reconciliation company-scope migration (production 2026-10-01 shape):
//      capabilities detected, missing company = unresolved (never assigned)
const pool = require("../db");
const L = require("../lib/bankAccountMask");
const BankOwnership = require("../services/bankOwnershipService");

jest.setTimeout(120000);
afterAll(async () => pool.end());

const CASES = [
  ["BDO Savings 1234567890", "BDO Savings ****7890"],
  ["BPI 1234-5678-90", "BPI ****7890"],
  ["Acct 12 3456 7890 main", "Acct ****7890 main"],
  ["Metrobank 0012.3456.7", "Metrobank ****4567"],
  ["BDO/123/456/789", "BDO/****6789"],
  ["two 111111 and 2222-3333-44", "two ****1111 and ****3344"],
  ["x9876543210y", "x****3210y"],
  ["123456", "****3456"],
  // context: ordinary short numbers stay readable
  ["Branch 2024", "Branch 2024"],
  ["Code 12345", "Code 12345"],
  ["Payroll 2 accts", "Payroll 2 accts"],
  ["no digits", "no digits"],
  ["", ""],
];

describe("1. embedded-number redaction", () => {
  test.each(CASES)("JS: %j -> %j", (input, expected) => {
    expect(L.redactEmbeddedNumbers(input)).toBe(expected);
  });

  test("SQL twin returns exactly what the JS helper returns (same pattern, same replacement)", async () => {
    for (const [input] of CASES) {
      const [[r]] = await pool.query(`SELECT ${L.redactedLabelSql("v.x")} AS res FROM (SELECT ? AS x) v`, [input]);
      expect([input, r.res]).toEqual([input, L.redactEmbeddedNumbers(input)]);
    }
    const [[n]] = await pool.query(`SELECT ${L.redactedLabelSql("v.x")} AS res FROM (SELECT CAST(NULL AS CHAR CHARACTER SET utf8mb4) AS x) v`); // a NULL VARCHAR, like bank_name
    expect(n.res).toBeNull();
  });

  test("a bank code equal to its GL (COA) code is kept; any other code with an embedded number is redacted (JS and SQL)", async () => {
    expect(L.redactBankCode("1100123", "1100123")).toBe("1100123");
    expect(L.redactBankCode(" 110001 ", "110001")).toBe(" 110001 ");
    expect(L.redactBankCode("BK-5556667778", "1100123")).toBe("BK-****7778");
    expect(L.redactBankCode("BK-5556667778", null)).toBe("BK-****7778");
    expect(L.redactBankCode("BPI", null)).toBe("BPI");
    for (const [code, coa] of [["1100123", "1100123"], ["BK-5556667778", "1100123"], ["BK-5556667778", null], ["BPI", null]]) {
      const [[r]] = await pool.query(`SELECT ${L.redactedBankCodeSql("v.c", "v.k")} AS res FROM (SELECT ? AS c, ? AS k) v`, [code, coa]);
      expect([code, r.res]).toEqual([code, L.redactBankCode(code, coa)]);
    }
  });

  test("redaction is idempotent, and a redacted echo is recognised (forms never overwrite with a placeholder)", () => {
    const once = L.redactEmbeddedNumbers("BPI 1234-5678-90");
    expect(L.redactEmbeddedNumbers(once)).toBe(once);
    expect(L.isRedactedEcho("BPI ****7890", "BPI 1234-5678-90")).toBe(true);
    expect(L.isRedactedEcho("BPI Main", "BPI 1234-5678-90")).toBe(false);
    expect(L.isRedactedEcho("BPI Main", "BPI Main")).toBe(false); // nothing redacted -> a normal value
  });

  test("the SQL fragments contain no literal '?', so client-side parameter formatting (pool.query) cannot corrupt them", async () => {
    expect(L.redactedLabelSql("bc.bank_name").includes("?")).toBe(false);
    expect(L.redactedBankCodeSql("bc.bank_code", "bc.coa_code").includes("?")).toBe(false);
    // pool.query WITH parameters around the fragment (the dashboard pattern)
    const [[r]] = await pool.query(`SELECT ? AS a, ${L.redactedLabelSql("v.x")} AS res, ? AS b FROM (SELECT 'BPI 1234-5678-90' AS x) v`, ["first", "last"]);
    expect(r).toEqual({ a: "first", res: "BPI ****7890", b: "last" });
  });

  test("column references are validated (no SQL injection through the helper)", () => {
    expect(() => L.redactedLabelSql("x); DROP TABLE y; --")).toThrow();
    expect(() => L.redactedBankCodeSql("bc.bank_code", "1=1 OR")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// A recording fake of the 2026-10-01 production SCHEMA SHAPE (no real data):
//   bank_codes without company_id; or/cv with bank + company; deposit_slips
//   absent; bank_recon_sessions with a bank column but NO company column;
//   import batches / statement lines without a bank column.
function oldSchemaFake() {
  const sql = [];
  const has = {
    bank_codes: ["id", "bank_code", "bank_name", "account_no", "account_name", "coa_account_id", "coa_code", "status"],
    or_headers: ["id", "company_id", "bank_account_id"],
    cv_headers: ["id", "company_id", "bank_account_id"],
    bank_recon_sessions: ["id", "bank_account_id"],
    bank_recon_import_batches: ["id", "session_id"],
    bank_recon_statement_lines: ["id", "session_id"],
    jv_lines: ["jv_id", "account_id"],
    jv_headers: ["id", "company_id"],
  };
  return {
    sql,
    async query(text, params = []) {
      const t = String(text);
      sql.push(t.replace(/\s+/g, " ").trim());
      const p = (params || []).map(String);
      if (/information_schema\.COLUMNS/.test(t)) {
        const [table, column] = p;
        return [(has[table] || []).includes(column) ? [{ 1: 1 }] : []];
      }
      if (/information_schema\.TABLES/.test(t)) return [Object.keys(has).filter((x) => (params[0] || []).includes(x)).map((x) => ({ t: x }))];
      if (/information_schema\.STATISTICS/.test(t)) return [[{ name: "PRIMARY", nonUnique: 0, cols: "id" }, { name: "uniq_coa_account", nonUnique: 0, cols: "coa_account_id" }]];
      if (/information_schema\.TABLE_CONSTRAINTS/.test(t)) return [[]];
      if (/FROM bank_codes bc ORDER BY/.test(t)) {
        return [[
          { id: 1, companyId: null, bankCode: "110001", bankName: "Operating", accountNo: null, coaAccountId: 11, coaCode: "110001", status: "ACTIVE" },
          { id: 13, companyId: null, bankCode: "100101", bankName: "Ops 1234-5678-90", accountNo: null, coaAccountId: 13, coaCode: "100101", status: "ACTIVE" },
          { id: 14, companyId: null, bankCode: "BK-5556667778", bankName: "Unused", accountNo: null, coaAccountId: 14, coaCode: "100102", status: "ACTIVE" },
        ]];
      }
      if (/FROM or_headers WHERE bank_account_id IS NOT NULL/.test(t)) return [[{ bankId: 1, companyId: 1, n: 2 }]];
      if (/FROM bank_recon_sessions WHERE bank_account_id IS NOT NULL/.test(t)) {
        if (/GROUP BY bank_account_id, company_id/.test(t)) throw Object.assign(new Error("Unknown column 'company_id'"), { code: "ER_BAD_FIELD_ERROR" });
        return [[{ bankId: 1, companyId: null, n: 4 }, { bankId: 13, companyId: null, n: 1 }]];
      }
      if (/WHERE bank_account_id IS NOT NULL/.test(t)) return [[]];
      if (/FROM jv_lines/.test(t)) return [[{ coaId: 11, companyId: 1 }]];
      return [[]];
    },
  };
}
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE|DROP|TRUNCATE|RENAME|GRANT)\b/i;

describe("2. inventory of a pre-company-scope schema (2026-10-01 production shape)", () => {
  test("capabilities are detected, not assumed (the e99e70f tool failed here with 'Unknown column')", async () => {
    const d = await BankOwnership.diagnose(oldSchemaFake());
    expect(d.schema.referenceCoverage).toEqual({
      or_headers: { present: true, bankColumn: true, companyColumn: true },
      cv_headers: { present: true, bankColumn: true, companyColumn: true },
      deposit_slips: { present: false, bankColumn: false, companyColumn: false },
      bank_recon_sessions: { present: true, bankColumn: true, companyColumn: false },
      bank_recon_import_batches: { present: true, bankColumn: false, companyColumn: false },
      bank_recon_statement_lines: { present: true, bankColumn: false, companyColumn: false },
    });
  });

  test("references without a company are UNRESOLVED (company-less conflict) - never assigned, never 'unused'", async () => {
    const d = await BankOwnership.diagnose(oldSchemaFake());
    const by = Object.fromEntries(d.items.map((i) => [i.bankId, i]));
    expect(by[1].rule).toBe("A"); // company 1 by its ORs; its 4 sessions stay unresolved
    expect(by[1].conflicts).toEqual([{ type: "REFERENCED_BY_COMPANYLESS_DOCUMENTS", count: 4 }]);
    expect(by[13].rule).toBe("D"); // ONLY company-less references -> unresolved, not C
    expect(by[13].conflicts).toEqual([{ type: "REFERENCED_BY_COMPANYLESS_DOCUMENTS", count: 1 }]);
    expect(by[14].rule).toBe("C"); // genuinely unused
    expect(d.blockers).toEqual([{ type: "COMPANYLESS_DOCUMENT_REFERENCES" }]);
    expect(d.items.every((i) => i.ownerCompanyId === null)).toBe(true);
  });

  test("GL activity is still never ownership evidence", async () => {
    const d = await BankOwnership.diagnose(oldSchemaFake());
    const b13 = d.items.find((i) => i.bankId === 13);
    expect(b13.glActivityCompanyIds).toEqual([]);
    expect(b13.suggestion).toEqual({ action: "RECORD_AMBIGUOUS" });
  });

  test("read-only: no write statement; no company column is selected where it does not exist", async () => {
    const db = oldSchemaFake();
    await BankOwnership.diagnose(db);
    expect(db.sql.filter((s) => WRITE.test(s))).toEqual([]);
    expect(db.sql.filter((s) => /FROM bank_recon_sessions/.test(s) && /company_id/.test(s))).toEqual([]);
    expect(db.sql.filter((s) => /FROM bank_recon_(import_batches|statement_lines)/.test(s) && /bank_account_id/.test(s))).toEqual([]);
  });

  test("inventory output is sanitized: embedded numbers redacted, GL-equal codes kept", async () => {
    const d = await BankOwnership.diagnose(oldSchemaFake());
    const by = Object.fromEntries(d.items.map((i) => [i.bankId, i]));
    expect(by[13].bankName).toBe("Ops ****7890");
    expect(by[13].bankCode).toBe("100101"); // = its GL code
    expect(by[14].bankCode).toBe("BK-****7778");
    expect(JSON.stringify(d)).not.toMatch(/1234-5678-90|5556667778/);
  });

  test("the ownership fingerprint is the same from raw or sanitized labels (gates stay stable)", async () => {
    const d = await BankOwnership.diagnose(oldSchemaFake());
    const raw = { ...d, items: d.items.map((i) => (i.bankId === 14 ? { ...i, bankCode: "BK-5556667778" } : i)) };
    expect(BankOwnership.ownershipStateSha256(raw)).toBe(BankOwnership.ownershipStateSha256(d));
  });
});
