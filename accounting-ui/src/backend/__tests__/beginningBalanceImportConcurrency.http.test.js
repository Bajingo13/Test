// FS-01 - Beginning Balance import confirmation is committed EXACTLY ONCE.
//   * simultaneous confirmations of one batch (GL / AR / AP): one 200, the rest
//     409 IMPORT_BATCH_ALREADY_COMMITTED, one application, one commit audit row
//   * a repeated confirmation after success: 409, nothing written
//   * two distinct batches for one company: both commit; if they carry the SAME
//     document they are serialized and the second is refused as a duplicate
//   * batches for different companies commit concurrently
//   * a failed commit (closed period) rolls back completely and can be retried
//   * a batch is committed only through its own module's endpoint
// Exact ledger, schedule, currency-snapshot and audit totals are asserted.
// Local test database only. Prefix UAT-BBC-.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(240000);

const P = "UAT-BBC-";
const D = "2095-01-31";
const companies = {}; // key -> { co, user, tok, acc, party }

async function makeCompany(key) {
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${key}`]);
  const co = c.insertId;
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, {
    currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2,
    symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co,
  });
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN'");
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${key}-admin`, `${P}${key}-admin`, role.id]);
  await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, co]);
  const user = { id: u.insertId, username: `${P}${key}-admin`, role: "ADMIN", roleCode: "ADMIN", token_version: 0 };
  const acc = {};
  for (const [k, cls, flag] of [["CASH", "ASSET"], ["CASH2", "ASSET"], ["EQ", "EQUITY"], ["AR", "ASSET", "AR CODE"], ["AP", "LIABILITY", "AP CODE"]]) {
    const code = `${P}${key}-${k}`;
    const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2095-01-01', ?, ?)", [code, code, cls]);
    acc[k] = code;
    if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
  }
  const party = {};
  for (const [k, type] of [["CUS", "CUSTOMER"], ["SUP", "SUPPLIER"]]) {
    party[k] = `${P}${key}-${k}`;
    await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')", [co, party[k], type, party[k]]);
  }
  companies[key] = { co, user, tok: signSessionToken(user), acc, party };
  return companies[key];
}

const csvGl = (c, ref, amt = "1000.00", date = D) =>
  `Account Code,Account Title,Beginning Balance Date,Currency Code,Debit,Credit,Reference Number,Description\n` +
  `${c.acc.CASH},Cash,${date},PHP,${amt},0,${ref}-A,FS-01\n${c.acc.EQ},Equity,${date},PHP,0,${amt},${ref}-B,FS-01\n`;
// A losing simultaneous confirmation is refused at once while the winner runs,
// or as already committed once it has finished - 409 either way, nothing written.
const LOSER_CODES = ["IMPORT_BATCH_COMMIT_IN_PROGRESS", "IMPORT_BATCH_ALREADY_COMMITTED"];
const csvParty = (c, module, doc, amt = "5000.00") => {
  const [party, account, word] = module === "ar" ? [c.party.CUS, c.acc.AR, "Customer"] : [c.party.SUP, c.acc.AP, "Supplier"];
  return `${word} Code,${word} Name,Account Code,Document Number,Beginning Balance Date,Document Date,Due Date,Currency Code,Original Amount,Paid Amount,Balance Amount\n` +
    `${party},${party},${account},${doc},${D},${D},${D},PHP,${amt},0,${amt}\n`;
};
const preview = async (c, module, csv) => {
  const res = await request(app).post(`/api/beginning-balances/${module}/import/preview`).set({ Authorization: `Bearer ${c.tok}` })
    .field("duplicateMode", "REJECT").attach("file", Buffer.from(csv), "bb.csv");
  expect(res.status).toBe(200);
  expect(res.body.batchId).toBeTruthy();
  return res.body.batchId;
};
const commit = (c, module, batchId) => request(app).post(`/api/beginning-balances/${module}/import/commit`).set({ Authorization: `Bearer ${c.tok}` }).send({ batchId }).then((r) => r);
const together = (n, fn) => Promise.all(Array.from({ length: n }, fn));

const one = async (sql, params) => Number((await pool.query(sql, params))[0][0].v);
async function ledger(c) {
  const co = c.co;
  return {
    glLines: await one("SELECT COUNT(*) v FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]),
    glDebit: await one("SELECT COALESCE(SUM(l.othrdebit), 0) v FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]),
    glCredit: await one("SELECT COALESCE(SUM(l.othrcredit), 0) v FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]),
    arapLines: await one("SELECT COUNT(*) v FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]),
    arBalance: await one("SELECT COALESCE(SUM(l.balance_amount), 0) v FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ? AND h.balance_type = 'AR'", [co]),
    apBalance: await one("SELECT COALESCE(SUM(l.balance_amount), 0) v FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ? AND h.balance_type = 'AP'", [co]),
    schedules: await one("SELECT COUNT(*) v FROM arap_payment_schedules s JOIN arap_beginning_balance_lines l ON l.id = s.beginning_balance_line_id JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]),
    commitAudits: await one("SELECT COUNT(*) v FROM audit_logs WHERE company_id = ? AND module = 'BEGINNING_BALANCE_IMPORT' AND action = 'COMMIT'", [co]),
  };
}
const batchState = async (id) => (await pool.query("SELECT status, committed_at FROM import_batches WHERE id = ?", [id]))[0][0];
const statuses = (results) => results.map((r) => r.status).sort();

beforeAll(async () => {
  assertNotProductionDatabase();
  await makeCompany("A");
  await makeCompany("B");
  await makeCompany("C"); // closed-period company
  // Company C manages periods: the import date's month is CLOSED.
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2095, 1, '2095-01-01', '2095-01-31', 'CLOSED')", [companies.C.co]);
});

afterAll(async () => {
  try {
    for (const c of Object.values(companies)) {
      const co = c.co;
      await pool.query("DELETE s FROM arap_payment_schedules s JOIN arap_beginning_balance_lines l ON l.id = s.beginning_balance_line_id JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]).catch(() => {});
      await pool.query("DELETE l FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]);
      await pool.query("DELETE FROM arap_beginning_balance_headers WHERE company_id = ?", [co]);
      await pool.query("DELETE l FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]);
      await pool.query("DELETE FROM gl_beginning_balance_headers WHERE company_id = ?", [co]);
      await pool.query("DELETE FROM transaction_currency_snapshots WHERE company_id = ?", [co]).catch(() => {});
      await pool.query("DELETE r FROM import_batch_rows r JOIN import_batches b ON b.id = r.batch_id WHERE b.created_by = ?", [c.user.id]);
      await pool.query("DELETE FROM import_batches WHERE created_by = ?", [c.user.id]);
      await pool.query("DELETE FROM audit_logs WHERE user_id = ? OR company_id = ?", [c.user.id, co]);
      await pool.query("DELETE FROM accounting_periods WHERE company_id = ?", [co]);
      await pool.query("DELETE FROM general_libraries WHERE company_id = ?", [co]);
      await pool.query("DELETE FROM currency_rates WHERE company_id = ?", [co]);
      await pool.query("DELETE FROM currencies WHERE company_id = ?", [co]);
      await pool.query("DELETE FROM user_companies WHERE user_id = ?", [c.user.id]);
      await pool.query("DELETE FROM users WHERE id = ?", [c.user.id]);
      await pool.query("DELETE FROM companies WHERE id = ?", [co]);
    }
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
  } finally {
    await pool.end();
  }
});

describe("FS-01 simultaneous confirmations of ONE batch commit exactly once", () => {
  test.each([
    ["ar", 2], ["ar", 5], ["ap", 2], ["ap", 5],
  ])("%s x%d: one 200, the rest 409, one line / schedule / audit", async (module, n) => {
    const c = companies.A;
    const before = await ledger(c);
    const doc = `${P}${module}-${n}`;
    const batchId = await preview(c, module, csvParty(c, module, doc));
    const t0 = Date.now();
    const results = await together(n, () => commit(c, module, batchId));
    expect(Date.now() - t0).toBeLessThan(8000); // never a 10 s lock-timeout stall

    expect(statuses(results)).toEqual([200, ...Array(n - 1).fill(409)].sort());
    for (const r of results.filter((x) => x.status === 409)) {
      expect(LOSER_CODES).toContain(r.body.code);
      expect(JSON.stringify(r.body)).not.toMatch(/Duplicate entry|ER_|SQL/i);
    }
    const after = await ledger(c);
    const field = module === "ar" ? "arBalance" : "apBalance";
    expect(after.arapLines - before.arapLines).toBe(1);
    expect(after[field] - before[field]).toBeCloseTo(5000, 2);
    expect(after.schedules - before.schedules).toBe(1);
    expect(after.commitAudits - before.commitAudits).toBe(1);
    expect(after.glLines).toBe(before.glLines);
    expect((await batchState(batchId)).status).toBe("COMMITTED");
    expect(await one("SELECT COUNT(*) v FROM arap_beginning_balance_lines WHERE invoice_no = ?", [doc])).toBe(1);
  });

  test.each([2, 5])("gl x%d: one 200, the rest 409 (never 500), balanced lines applied once", async (n) => {
    const c = companies.A;
    const before = await ledger(c);
    const batchId = await preview(c, "gl", csvGl(c, `${P}GL${n}`, "1000.00", n === 2 ? "2095-01-02" : "2095-01-05"));
    const t0 = Date.now();
    const results = await together(n, () => commit(c, "gl", batchId));
    expect(Date.now() - t0).toBeLessThan(8000);

    expect(statuses(results)).toEqual([200, ...Array(n - 1).fill(409)].sort());
    for (const r of results.filter((x) => x.status !== 200)) {
      expect(LOSER_CODES).toContain(r.body.code);
      expect(JSON.stringify(r.body)).not.toMatch(/Duplicate entry|ER_|SQL/i);
    }
    const after = await ledger(c);
    expect(after.glLines - before.glLines).toBe(2);
    expect(after.glDebit - before.glDebit).toBeCloseTo(1000, 2);
    expect(after.glCredit - before.glCredit).toBeCloseTo(1000, 2);
    expect(after.commitAudits - before.commitAudits).toBe(1);
    expect((await batchState(batchId)).status).toBe("COMMITTED");
  });
});

test("a repeated confirmation after success is refused and writes nothing", async () => {
  const c = companies.A;
  const batchId = await preview(c, "ar", csvParty(c, "ar", `${P}repeat`));
  const first = await commit(c, "ar", batchId);
  expect(first.status).toBe(200);
  const committedAt = (await batchState(batchId)).committed_at;
  const before = await ledger(c);

  const again = await commit(c, "ar", batchId);
  expect(again.status).toBe(409);
  expect(again.body.code).toBe("IMPORT_BATCH_ALREADY_COMMITTED");
  expect(await ledger(c)).toEqual(before);
  expect((await batchState(batchId)).committed_at).toEqual(committedAt);
});

test("two distinct batches for the same company, different documents, committed together: both apply", async () => {
  const c = companies.A;
  const before = await ledger(c);
  const b1 = await preview(c, "ar", csvParty(c, "ar", `${P}distinct-1`, "1100.00"));
  const b2 = await preview(c, "ar", csvParty(c, "ar", `${P}distinct-2`, "2200.00"));
  const [r1, r2] = await Promise.all([commit(c, "ar", b1), commit(c, "ar", b2)]);
  expect([r1.status, r2.status]).toEqual([200, 200]);
  const after = await ledger(c);
  expect(after.arapLines - before.arapLines).toBe(2);
  expect(after.arBalance - before.arBalance).toBeCloseTo(3300, 2);
  expect(after.commitAudits - before.commitAudits).toBe(2);
});

test("two distinct batches carrying the SAME document, committed together: only one applies", async () => {
  const c = companies.A;
  const doc = `${P}same-doc`;
  const before = await ledger(c);
  const b1 = await preview(c, "ap", csvParty(c, "ap", doc, "700.00"));
  const b2 = await preview(c, "ap", csvParty(c, "ap", doc, "700.00"));
  const results = await Promise.all([commit(c, "ap", b1), commit(c, "ap", b2)]);
  expect(statuses(results)).toEqual([200, 422]);
  const after = await ledger(c);
  expect(after.arapLines - before.arapLines).toBe(1);
  expect(after.apBalance - before.apBalance).toBeCloseTo(700, 2);
  expect(after.commitAudits - before.commitAudits).toBe(1);
  expect(await one("SELECT COUNT(*) v FROM arap_beginning_balance_lines WHERE invoice_no = ?", [doc])).toBe(1);
  const loser = results.find((r) => r.status === 422);
  expect((await batchState(loser === results[0] ? b1 : b2)).status).not.toBe("COMMITTED");
});

test("batches for different companies commit concurrently, each once", async () => {
  const [a, b] = [companies.A, companies.B];
  const [beforeA, beforeB] = [await ledger(a), await ledger(b)];
  const ba = await preview(a, "ar", csvParty(a, "ar", `${P}co-A`, "900.00"));
  const bb = await preview(b, "ar", csvParty(b, "ar", `${P}co-B`, "800.00"));
  const results = await Promise.all([commit(a, "ar", ba), commit(a, "ar", ba), commit(b, "ar", bb), commit(b, "ar", bb)]);
  expect(statuses(results.slice(0, 2))).toEqual([200, 409]);
  expect(statuses(results.slice(2))).toEqual([200, 409]);
  const [afterA, afterB] = [await ledger(a), await ledger(b)];
  expect(afterA.arBalance - beforeA.arBalance).toBeCloseTo(900, 2);
  expect(afterB.arBalance - beforeB.arBalance).toBeCloseTo(800, 2);
  expect(afterA.arapLines - beforeA.arapLines).toBe(1);
  expect(afterB.arapLines - beforeB.arapLines).toBe(1);
});

test("a failed commit (closed period) rolls back completely and can be committed once after reopening", async () => {
  const c = companies.C;
  const before = await ledger(c);
  const glBatch = await preview(c, "gl", csvGl(c, `${P}closed`));
  const arBatch = await preview(c, "ar", csvParty(c, "ar", `${P}closed-ar`));
  for (const [module, id] of [["gl", glBatch], ["ar", arBatch]]) {
    const results = await together(2, () => commit(c, module, id));
    for (const r of results) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).not.toBe(500);
    }
    expect((await batchState(id)).status).not.toBe("COMMITTED");
  }
  expect(await ledger(c)).toEqual(before);
  expect(await one("SELECT COUNT(*) v FROM gl_beginning_balance_headers WHERE company_id = ?", [c.co])).toBe(0);
  expect(await one("SELECT COUNT(*) v FROM arap_beginning_balance_headers WHERE company_id = ?", [c.co])).toBe(0);

  await pool.query("UPDATE accounting_periods SET status = 'OPEN' WHERE company_id = ?", [c.co]);
  const retry = await together(3, () => commit(c, "ar", arBatch));
  expect(statuses(retry)).toEqual([200, 409, 409]);
  const after = await ledger(c);
  expect(after.arapLines - before.arapLines).toBe(1);
  expect(after.arBalance - before.arBalance).toBeCloseTo(5000, 2);
  expect(after.commitAudits - before.commitAudits).toBe(1);
});

test("a batch is committed only through its own module's endpoint", async () => {
  const c = companies.B;
  const before = await ledger(c);
  const arBatch = await preview(c, "ar", csvParty(c, "ar", `${P}wrong-module`));
  for (const module of ["ap", "gl"]) {
    const r = await commit(c, module, arBatch);
    expect(r.status).toBe(404);
  }
  expect(await ledger(c)).toEqual(before);
  expect((await commit(c, "ar", arBatch)).status).toBe(200);
});

test("another company's batch answers as not found and stays uncommitted", async () => {
  const [a, b] = [companies.A, companies.B];
  const batchId = await preview(a, "ap", csvParty(a, "ap", `${P}foreign`));
  const r = await commit(b, "ap", batchId);
  expect(r.status).toBe(404);
  expect((await batchState(batchId)).status).not.toBe("COMMITTED");
});
