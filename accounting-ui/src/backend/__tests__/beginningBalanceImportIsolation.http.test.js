// Phase C2.2d - Beginning Balance import: company context + batch isolation.
//   * a multi-company user previews and commits into the company it names;
//     without a company it fails closed (400); a forged company is refused (403)
//   * a batch is committed only under its own company (another company -> 404)
//   * import history lists only the resolved company's batches (it used to
//     return every company's); a forged company is refused
//   * a batch's error report is served only to its own company (404 otherwise)
//   * a batch whose owner cannot be determined (legacy row without __scope) is
//     never listed, never readable and never committable (fail closed)
// Local test database only. Prefix UAT-BBI-.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(240000);

const P = "UAT-BBI-";
const D = "2095-01-31";
const companies = {};
const users = [];
let legacyBatchId = null;

async function makeUser(name, companyIds) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN'");
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${name}`, `${P}${name}`, role.id]);
  for (const co of companyIds) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, co]);
  const user = { id: u.insertId, username: `${P}${name}`, role: "ADMIN", roleCode: "ADMIN", token_version: 0 };
  users.push(user.id);
  return { user, tok: signSessionToken(user) };
}

async function makeCompany(key) {
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${key}`]);
  const co = c.insertId;
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, {
    currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2,
    symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co,
  });
  const acc = {};
  for (const [k, cls] of [["CASH", "ASSET"], ["EQ", "EQUITY"]]) {
    const code = `${P}${key}-${k}`;
    await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2095-01-01', ?, ?)", [code, code, cls]);
    acc[k] = code;
  }
  companies[key] = { co, acc, admin: await makeUser(`${key}-admin`, [co]) };
  return companies[key];
}

const csvGl = (c, ref, amt = "1000.00") =>
  `Account Code,Account Title,Beginning Balance Date,Currency Code,Debit,Credit,Reference Number,Description\n` +
  `${c.acc.CASH},Cash,${D},PHP,${amt},0,${ref}-A,C2.2d\n${c.acc.EQ},Equity,${D},PHP,0,${amt},${ref}-B,C2.2d\n`;
const auth = (who) => ({ Authorization: `Bearer ${who.tok}` });
const preview = (who, csv, companyId) => {
  let r = request(app).post("/api/beginning-balances/gl/import/preview").set(auth(who)).field("duplicateMode", "REJECT");
  if (companyId) r = r.field("companyId", String(companyId));
  return r.attach("file", Buffer.from(csv), "bb.csv");
};
const commit = (who, batchId, companyId) => request(app).post("/api/beginning-balances/gl/import/commit").set(auth(who)).send({ batchId, ...(companyId ? { companyId } : {}) });
const history = (who, companyId) => request(app).get(`/api/beginning-balances/gl/import-history${companyId ? `?companyId=${companyId}` : ""}`).set(auth(who));
const errors = (who, batchId, companyId, csv) => request(app).get(`/api/beginning-balances/gl/import/${batchId}/errors?${csv ? "format=csv&" : ""}${companyId ? `companyId=${companyId}` : ""}`).set(auth(who));
const historyIds = (res) => (res.body.history || []).map((h) => Number(h.id));
const glLines = async (co) => Number((await pool.query("SELECT COUNT(*) v FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id = ?", [co]))[0][0].v);

let A, B, multi, batchA, batchB;
beforeAll(async () => {
  assertNotProductionDatabase();
  A = await makeCompany("A");
  B = await makeCompany("B");
  multi = await makeUser("multi", [A.co, B.co]);
  const pa = await preview(A.admin, csvGl(A, "BBI-A"));
  expect(pa.status).toBe(200);
  batchA = pa.body.batchId;
  const pb = await preview(B.admin, csvGl(B, "BBI-B"));
  expect(pb.status).toBe(200);
  batchB = pb.body.batchId;
  // a legacy batch: stored row without any ownership scope (cannot be attributed to a company)
  const [[tv]] = await pool.query("SELECT template_version FROM import_batches WHERE id = ?", [batchA]);
  const [ins] = await pool.query("INSERT INTO import_batches (module, template_version, file_name, status, total_rows, valid_rows, invalid_rows, warning_rows, total_debit, total_credit, duplicate_mode, created_by, created_by_username) VALUES ('GL_BEGINNING_BALANCE', ?, 'legacy.csv', 'PREVIEWED', 1, 0, 1, 0, 0, 0, 'REJECT', ?, ?)", [tv.template_version, A.admin.user.id, A.admin.user.username]);
  legacyBatchId = ins.insertId;
  await pool.query("INSERT INTO import_batch_rows (batch_id, row_num, raw_data, resolved_data, status, errors) VALUES (?, 2, ?, '{}', 'INVALID', ?)", [legacyBatchId, JSON.stringify({ accountCode: A.acc.CASH }), JSON.stringify([{ column: "Account Code", value: "", message: "legacy" }])]);
});

afterAll(async () => {
  try {
    const cos = Object.values(companies).map((c) => c.co);
    if (cos.length) {
      await pool.query("DELETE l FROM gl_beginning_balance_lines l JOIN gl_beginning_balance_headers h ON h.id = l.header_id WHERE h.company_id IN (?)", [cos]);
      await pool.query("DELETE FROM gl_beginning_balance_headers WHERE company_id IN (?)", [cos]);
      await pool.query("DELETE FROM transaction_currency_snapshots WHERE company_id IN (?)", [cos]).catch(() => {});
      await pool.query("DELETE FROM audit_logs WHERE company_id IN (?)", [cos]);
      await pool.query("DELETE FROM currency_rates WHERE company_id IN (?)", [cos]);
      await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
      await pool.query("DELETE FROM user_companies WHERE company_id IN (?)", [cos]);
    }
    if (users.length) {
      await pool.query("DELETE r FROM import_batch_rows r JOIN import_batches b ON b.id = r.batch_id WHERE b.created_by IN (?)", [users]);
      await pool.query("DELETE FROM import_batches WHERE created_by IN (?)", [users]);
      await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [users]);
      await pool.query("DELETE FROM users WHERE id IN (?)", [users]);
    }
    if (cos.length) await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
  } finally {
    await pool.end();
  }
});

describe("preview / commit company context", () => {
  test("a multi-company user previews and commits into the company it names", async () => {
    const p = await preview(multi, csvGl(B, "BBI-MB", "250.00"), B.co);
    expect(p.status).toBe(200);
    const before = await glLines(B.co);
    const wrong = await commit(multi, p.body.batchId, A.co);
    expect(wrong.status).toBe(404); // another company's batch answers like a missing one
    const c = await commit(multi, p.body.batchId, B.co);
    expect(c.status).toBe(200);
    expect(await glLines(B.co)).toBe(before + 2);
  });
  test("without a company a multi-company user fails closed; a forged company is refused", async () => {
    expect((await preview(multi, csvGl(B, "BBI-N"))).status).toBe(400);
    expect((await commit(multi, batchB)).status).toBe(400);
    expect((await preview(A.admin, csvGl(B, "BBI-F"), B.co)).status).toBe(403);
    expect((await commit(A.admin, batchB, B.co)).status).toBe(403);
  });
  test("another company's batch cannot be committed", async () => {
    expect((await commit(A.admin, batchB)).status).toBe(404);
  });
  test("a batch whose owner cannot be determined is never committed", async () => {
    expect((await commit(A.admin, legacyBatchId)).status).toBe(404);
  });
});

describe("history isolation", () => {
  test("each company sees only its own batches", async () => {
    const ha = await history(A.admin);
    const hb = await history(B.admin);
    expect(ha.status).toBe(200);
    expect(hb.status).toBe(200);
    expect(historyIds(ha)).toContain(Number(batchA));
    expect(historyIds(ha)).not.toContain(Number(batchB));
    expect(historyIds(hb)).toContain(Number(batchB));
    expect(historyIds(hb)).not.toContain(Number(batchA));
    expect(historyIds(ha)).not.toContain(Number(legacyBatchId));
  });
  test("a multi-company user must name the company and sees only it; a forged company is refused", async () => {
    expect((await history(multi)).status).toBe(400);
    const hb = await history(multi, B.co);
    expect(hb.status).toBe(200);
    expect(historyIds(hb)).toContain(Number(batchB));
    expect(historyIds(hb)).not.toContain(Number(batchA));
    expect((await history(A.admin, B.co)).status).toBe(403);
  });
});

describe("batch error reports", () => {
  test("served only to the batch's company (JSON and CSV)", async () => {
    expect((await errors(A.admin, batchA)).status).toBe(200);
    expect((await errors(A.admin, batchB)).status).toBe(404);
    expect((await errors(A.admin, batchB, null, true)).status).toBe(404);
    expect((await errors(multi, batchB)).status).toBe(400);
    expect((await errors(multi, batchB, B.co)).status).toBe(200);
    expect((await errors(multi, batchB, A.co)).status).toBe(404);
    expect((await errors(A.admin, legacyBatchId)).status).toBe(404);
  });
});
