// AB-RELEASE-04H regression: the bank-label redaction SQL must work against REAL table columns AND
// parameter / literal input, whatever the session (connection) collation, the column collation and the
// column character set are.
//
// On MySQL 8.4 the original pattern - plain literals (connection collation, mysql2 default
// utf8mb4_unicode_ci) concatenated with CHAR(63 USING utf8mb4) (utf8mb4_0900_ai_ci) - became a
// collation conflict, and every query that masked a bank_codes column failed with
// "Illegal mix of collations ... for operation 'regexp_replace'", even on an empty table.
// The C2.5-2G twin test (parameter input) failed on 8.4 as well; on 9.7 both happened to work.
const pool = require("../db");
const L = require("../lib/bankAccountMask");

const SESSIONS = ["utf8mb4_unicode_ci", "utf8mb4_general_ci", "utf8mb4_0900_ai_ci", "utf8mb4_bin"];
const COLUMNS = [
  "utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  "utf8mb4 COLLATE utf8mb4_unicode_ci",
  "utf8mb4 COLLATE utf8mb4_general_ci",
  "utf8mb4 COLLATE utf8mb4_bin",
  "utf8mb3 COLLATE utf8mb3_general_ci",
  "latin1 COLLATE latin1_swedish_ci",
];
const LABELS = [
  "BDO Savings 1234-5678-90",
  "Acct 1234 5678 9012 3456",
  "RCBC 98/7654/3210 Peso",
  "BPI 12.34.56.78",
  "Metrobank 123456",
  "Branch 2024",
  "Code 12345",
  "CASH IN BANK - OPERATING",
  "",
  null,
];
const FULL_NUMBERS = ["1234-5678-90", "1234 5678 9012 3456", "98/7654/3210", "12.34.56.78", "123456"];

let conn;
let originalCollation;
beforeAll(async () => {
  conn = await pool.getConnection();
  [[{ c: originalCollation }]] = await conn.query("SELECT @@collation_connection AS c");
  const cols = COLUMNS.map((c, i) => `n${i} VARCHAR(255) CHARACTER SET ${c} NULL, k${i} VARCHAR(255) CHARACTER SET ${c} NULL`).join(", ");
  await conn.query(`CREATE TEMPORARY TABLE tmp_mask_04h (id INT PRIMARY KEY, ${cols})`);
  await conn.query("CREATE TEMPORARY TABLE tmp_mask_04h_empty LIKE tmp_mask_04h");
  for (const [i, label] of LABELS.entries()) {
    // k = the linked GL code; row 8 is a bank code equal to its GL code (kept as is)
    const vals = COLUMNS.flatMap(() => [label, i === 7 ? label : "101010"]);
    await conn.query(`INSERT INTO tmp_mask_04h VALUES (?, ${COLUMNS.map(() => "?, ?").join(", ")})`, [i + 1, ...vals]);
  }
});
afterAll(async () => {
  if (conn) {
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_mask_04h, tmp_mask_04h_empty");
    await conn.query(`SET NAMES utf8mb4 COLLATE ${originalCollation}`);
    conn.release();
  }
  await pool.end();
});

describe("AB-RELEASE-04H: bank-label redaction SQL under mixed / default collations", () => {
  test("the app's pool session collation is a utf8mb4 collation (the mysql2 default the masking must survive)", () => {
    expect(originalCollation).toMatch(/^utf8mb4_/);
  });

  test("every REGEXP_REPLACE operand is pinned to utf8mb4 / utf8mb4_bin; no server- or version-specific collation is named", () => {
    const sql = L.redactedLabelSql("bc.bank_name");
    expect(sql).toMatch(/^REGEXP_REPLACE\(CONVERT\(bc\.bank_name USING utf8mb4\) COLLATE utf8mb4_bin, CONCAT\(/);
    expect((sql.match(/COLLATE utf8mb4_bin/g) || []).length).toBe(3); // subject, pattern, replacement
    expect(sql).not.toMatch(/0900|unicode_ci|general_ci/);
    expect(sql + L.redactedBankCodeSql("bc.bank_code", "bc.coa_code")).not.toMatch(/\?/); // still safe for client-side parameter formatting
  });

  for (const session of SESSIONS) {
    test(`session ${session}: every column collation / character set, query() and execute(), populated and empty tables`, async () => {
      await conn.query(`SET NAMES utf8mb4 COLLATE ${session}`);
      for (const [i] of COLUMNS.entries()) {
        const label = L.redactedLabelSql(`n${i}`);
        const code = L.redactedBankCodeSql(`n${i}`, `k${i}`);
        const sql = `SELECT id, ${label} AS shown, ${code} AS shownCode, COLLATION(${label}) AS resultCollation FROM tmp_mask_04h ORDER BY id`;
        for (const how of ["query", "execute"]) {
          const [rows] = await conn[how](sql);
          expect(rows).toHaveLength(LABELS.length);
          for (const r of rows) {
            const original = LABELS[r.id - 1];
            expect(r.shown).toBe(L.redactEmbeddedNumbers(original)); // identical to the JavaScript twin
            expect(r.shownCode).toBe(r.id === 8 ? original : L.redactBankCode(original, "101010"));
            expect(r.resultCollation).toBe("utf8mb4_bin"); // one deterministic collation, whatever the column / session
            for (const full of FULL_NUMBERS) if (r.shown) expect(r.shown).not.toContain(full);
          }
          const [empty] = await conn[how](`SELECT ${label} AS shown, ${code} AS shownCode FROM tmp_mask_04h_empty`); // zero bank rows
          expect(empty).toEqual([]);
        }
      }
    });

    test(`session ${session}: parameter / literal input (derived table and plain parameter)`, async () => {
      await conn.query(`SET NAMES utf8mb4 COLLATE ${session}`);
      for (const original of LABELS.filter((x) => x !== null)) {
        for (const how of ["query", "execute"]) {
          const [[a]] = await conn[how](`SELECT ${L.redactedLabelSql("v.x")} AS shown FROM (SELECT ? AS x) v`, [original]);
          expect(a.shown).toBe(L.redactEmbeddedNumbers(original));
        }
      }
    });
  }

  test("masked values stay masked: a full embedded account number never leaves the server", async () => {
    await conn.query(`SET NAMES utf8mb4 COLLATE ${originalCollation}`);
    const [[r]] = await conn.execute(`SELECT ${L.redactedLabelSql("n0")} AS shown, ${L.redactedLabelSql("n5")} AS shownLatin1 FROM tmp_mask_04h WHERE id = 1`);
    expect(r.shown).toBe("BDO Savings ****7890");
    expect(r.shownLatin1).toBe("BDO Savings ****7890");
    expect(r.shown).not.toMatch(/1234|5678/);
  });
});
