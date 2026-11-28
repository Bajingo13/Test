// Phase 4C - posting audit classification. Posting a Draft from the document's
// own form (PUT) now records exactly one POST audit event for Invoice, OR,
// APV and CV (OPEN for a Purchase Order - not a GL posting), the same way JV /
// Petty Cash and Bulk Posting already did; an ordinary Draft save stays EDIT.
// Refused attempts (self-posting, duplicate posting, another branch, a closed
// period, content changed while posting) write no audit event. Historical
// rows are never rewritten. Maker-Checker is ENFORCED in this file.
// Local test database only. Prefix UAT-PAC-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(240000);

const P = "UAT-PAC-";
const DATE = "2097-09-15";
const ids = { companies: [], users: [] };
const co = {};
const br = {};
const tok = {};
const usr = {};
const acc = {};
const party = {};
let seq = 0;

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
async function roleId(code) { return (await pool.query("SELECT id FROM roles WHERE code = ?", [code]))[0][0].id; }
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
}
async function mkAccount(key, cls, flag) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2097-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
async function mkParty(key, companyId, type) {
  const [r] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, ?, ?, 'ACTIVE')", [companyId, `${P}${key}`, type, `${P}${key}`]);
  party[key] = { id: r.insertId, code: `${P}${key}`, name: `${P}${key}`, type };
}
const L = (key, debit, credit) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: acc[key].code, particulars: "x", debit, credit });

// module -> route, audit identity, posting status; one payload builder (shapes from makerCheckerRelease1)
const MOD = {
  INV: { path: "/api/invoices", auditModule: "INV", entity: "INV", party: "CUS", lines: () => [L("AR", 100, 0), L("REV", 0, 100)], extra: { invoiceType: "Standard" }, post: "Posted", action: "POST", scope: "ar" },
  // OR / CV use non-control lines here: a line on an AR / AP control account must be fully applied to
  // posted invoices / APVs before posting (UNAPPLIED_CONTROL_PAYMENT) - PAC-7 covers the applied case.
  OR: { path: "/api/or", auditModule: "TRANSACTIONS.OR", entity: "OR", party: "CUS", lines: () => [L("CASH", 100, 0), L("REV", 0, 100)], extra: { paymentMethod: "Cash" }, post: "Posted", action: "POST", scope: "ar" },
  APV: { path: "/api/apv", auditModule: "TRANSACTIONS", entity: "APV", party: "SUP", lines: () => [L("EXP", 100, 0), L("AP", 0, 100)], post: "Posted", action: "POST", scope: "ap" },
  CV: { path: "/api/cv", auditModule: "TRANSACTIONS", entity: "CV", party: "SUP", lines: () => [L("EXP", 100, 0), L("CASH", 0, 100)], extra: { paymentMethod: "Cash" }, post: "Posted", action: "POST", scope: "ap" },
  PO: { path: "/api/purchase-orders", auditModule: "PO", entity: "PO", party: "SUP", lines: () => [L("EXP", 100, 0), L("CASH", 0, 100)], post: "Open", action: "OPEN", scope: "ap" },
};
function body(mod, { companyId = co.A, branchId = br.A1, status = "Draft", voucherNo, description = "UAT-PAC", date = DATE, ...extra } = {}) {
  const m = MOD[mod]; const p = party[m.party];
  const n = voucherNo || `${P}${mod}-${++seq}`;
  return { voucherNo: n, transactionDate: date, dueDate: date, referenceNo: n, description, status,
    supplierId: p.id, supplierName: p.name, customerId: p.id, customerName: p.name, payeeId: p.id, payeeName: p.name, partyId: p.id, partyName: p.name, partyType: p.type,
    lines: m.lines(), totalDebit: 100, totalCredit: 100, currency: { companyId }, branchId, ...(m.extra || {}), ...extra };
}
async function draft(who, mod, opts = {}) {
  const b = body(mod, opts);
  const r = await request(app).post(MOD[mod].path).set(as(who)).send(b);
  if (r.status !== 200 && r.status !== 201) throw new Error(`${mod} draft by ${who}: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.id, body: b };
}
const put = (who, mod, d, changes = {}) => request(app).put(`${MOD[mod].path}/${d.id}`).set(as(who)).send({ ...d.body, ...changes });
const post = (who, mod, d, changes = {}) => put(who, mod, d, { ...changes, status: MOD[mod].post });
async function rows(mod, id) {
  const [r] = await pool.query(
    "SELECT id, action, user_id AS userId, description, before_data AS beforeData, after_data AS afterData FROM audit_logs WHERE module = ? AND entity_type = ? AND entity_id = ? ORDER BY id",
    [MOD[mod].auditModule, MOD[mod].entity, id]);
  return r;
}
const actions = async (mod, id) => (await rows(mod, id)).map((r) => r.action);
const count = (list, a) => list.filter((x) => x === a).length;

beforeAll(async () => {
  assertNotProductionDatabase();
  await mkCompany("A", ["A1", "A2"]);
  await mkCompany("B", ["B1"]); // closed-period company
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("otherBranch", "ACCOUNTANT", [co.A], [br.A2]);
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("makerB", "ACCOUNTANT", [co.B], [br.B1]);
  await mkUser("checkerB", "ADMIN", [co.B]);
  await mkAccount("CASH", "ASSET");
  await mkAccount("AR", "ASSET", "AR CODE");
  await mkAccount("AP", "LIABILITY", "AP CODE");
  await mkAccount("REV", "INCOME");
  await mkAccount("EXP", "EXPENSE");
  await mkParty("CUS", co.A, "CUSTOMER");
  await mkParty("SUP", co.A, "SUPPLIER");
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN invoice_headers h ON h.id = ta.source_id AND ta.source_type = 'INV' WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE ta FROM transaction_applications ta JOIN apv_headers h ON h.id = ta.source_id AND ta.source_type = 'APV' WHERE h.company_id IN (?)", [cos]);
    for (const [lines, fk, head] of [["invoice_lines", "invoice_id", "invoice_headers"], ["or_lines", "or_id", "or_headers"], ["apv_lines", "apv_id", "apv_headers"], ["cv_lines", "cv_id", "cv_headers"], ["purchase_order_lines", "po_id", "purchase_order_headers"]]) {
      await pool.query(`DELETE l FROM ${lines} l JOIN ${head} h ON h.id = l.${fk} WHERE h.company_id IN (?)`, [cos]).catch(() => {});
      await pool.query(`DELETE FROM ${head} WHERE company_id IN (?)`, [cos]).catch(() => {});
    }
    await pool.query("DELETE FROM transaction_tax_entries WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM transaction_currency_snapshots WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM audit_logs WHERE company_id IN (?) OR user_id IN (?)", [cos, ids.users.concat(0)]);
    await pool.query("DELETE FROM accounting_periods WHERE company_id IN (?)", [cos]);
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

describe.each(Object.keys(MOD))("%s posted from its form", (mod) => {
  const m = MOD[mod];
  let d;
  test("PAC-1 a Draft save stays EDIT (one event)", async () => {
    d = await draft("maker", mod);
    expect(await actions(mod, d.id)).toEqual(["CREATE"]);
    const r = await put("maker", mod, d, { description: "UAT-PAC re-save" });
    expect(r.status).toBe(200);
    d.body.description = "UAT-PAC re-save";
    expect(await actions(mod, d.id)).toEqual(["CREATE", "EDIT"]);
  });
  test("PAC-2 the maker posting their own Draft is refused and writes no audit event", async () => {
    const r = await post("maker", mod, d);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("SELF_POSTING_NOT_ALLOWED");
    expect(await actions(mod, d.id)).toEqual(["CREATE", "EDIT"]);
  });
  test("PAC-3 another branch's user cannot post or edit it; no audit event", async () => {
    for (const r of [await post("otherBranch", mod, d), await put("otherBranch", mod, d, { description: "x" })]) expect([403, 404]).toContain(r.status);
    expect(await actions(mod, d.id)).toEqual(["CREATE", "EDIT"]);
  });
  test(`PAC-4 an independent checker posting it records exactly one ${m.action} (no EDIT for that request), Draft -> ${m.post}, actor = checker`, async () => {
    const r = await post("checker", mod, d);
    expect(r.status).toBe(200);
    const all = await rows(mod, d.id);
    expect(all.map((x) => x.action)).toEqual(["CREATE", "EDIT", m.action]);
    const ev = all[2];
    expect(ev.userId).toBe(usr.checker.id);
    expect(ev.beforeData.status).toBe("Draft");
    expect(ev.afterData.status).toBe(m.post);
    expect(ev.description).toMatch(mod === "PO" ? /opened$/ : /posted$/);
    expect(ev.afterData.voucherNo).toBe(d.body.voucherNo); // before/after detail preserved
  });
  test("PAC-5 posting it again is refused and writes no second event", async () => {
    const r = await post("checker", mod, d);
    expect(r.status).toBe(409);
    expect(count(await actions(mod, d.id), m.action)).toBe(1);
  });
});

test("PAC-6 a post refused after the lock (content changed while posting) rolls its audit event back", async () => {
  const d = await draft("maker", "INV");
  const r = await post("checker", "INV", d, { description: "changed while posting" });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe("POSTING_CONTENT_CHANGED");
  expect(await actions("INV", d.id)).toEqual(["CREATE"]);
  expect((await pool.query("SELECT status FROM invoice_headers WHERE id = ?", [d.id]))[0][0].status).toBe("Draft");
});

test("PAC-7 an OR that applies a payment: one POST plus its separate PAYMENT_APPLIED event", async () => {
  const inv = await draft("maker", "INV");
  expect((await post("checker", "INV", inv)).status).toBe(200);
  const orBody = { lines: [L("CASH", 100, 0), L("AR", 0, 100)], invoiceApplications: [{ sourceId: inv.id, amount: 100, applicationDate: DATE }] };
  const or = await draft("maker", "OR", orBody);
  const before = await actions("OR", or.id);
  const r = await post("checker", "OR", or);
  expect(r.status).toBe(200);
  const after = await actions("OR", or.id);
  const added = after.slice(before.length);
  expect(count(added, "POST")).toBe(1);
  expect(count(added, "EDIT")).toBe(0);
  expect(count(after, "PAYMENT_APPLIED")).toBeGreaterThanOrEqual(1); // legitimate payment events kept
  const [[ta]] = await pool.query("SELECT COUNT(*) n FROM transaction_applications WHERE applied_type = 'OR' AND applied_id = ?", [or.id]);
  expect(Number(ta.n)).toBe(1);
});

test("PAC-8 Bulk Posting records exactly one POST per document (OPEN for a Purchase Order)", async () => {
  // only these Drafts are eligible: every earlier Draft is already posted or was created by the poster
  const docs = {};
  for (const mod of Object.keys(MOD)) docs[mod] = await draft("maker", mod);
  for (const scope of ["ar", "ap"]) expect((await request(app).post("/api/posting/post").set(as("checker")).send({ scope, companyId: co.A })).status).toBe(200);
  for (const [mod, d] of Object.entries(docs)) {
    const all = await rows(mod, d.id);
    expect([mod, all.map((x) => x.action)]).toEqual([mod, ["CREATE", MOD[mod].action]]);
    expect(all[1].userId).toBe(usr.checker.id);
    expect(all[1].afterData.status).toBe(MOD[mod].post);
  }
});

test("PAC-9 a closed period refuses the post and writes no POST event", async () => {
  // Company B manages periods; the posting date's month is CLOSED.
  await mkAccountParty();
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2097, 9, '2097-09-01', '2097-09-30', 'CLOSED')", [co.B]);
  await pool.query("INSERT INTO accounting_periods (company_id, year, period_month, start_date, end_date, status) VALUES (?, 2097, 8, '2097-08-01', '2097-08-31', 'OPEN')", [co.B]);
  const d = await draft("makerB", "APV", { companyId: co.B, branchId: br.B1, date: "2097-08-20", supplierId: party.SUPB.id, supplierName: party.SUPB.name });
  const r = await post("checkerB", "APV", d, { transactionDate: "2097-09-15", dueDate: "2097-09-15" });
  expect(r.status).toBe(409);
  expect(await actions("APV", d.id)).toEqual(["CREATE"]);
});
async function mkAccountParty() { await mkParty("SUPB", co.B, "SUPPLIER"); }

test("PAC-10 historical EDIT rows that recorded a post are never rewritten and stay queryable", async () => {
  const inv = await draft("maker", "INV");
  // a pre-Phase-4C style row: posting recorded as EDIT with Draft -> Posted
  const [legacy] = await pool.query(
    "INSERT INTO audit_logs (module, entity_type, entity_id, action, description, company_id, user_id, before_data, after_data) VALUES ('INV', 'INV', ?, 'EDIT', 'legacy posted-as-edit', ?, ?, ?, ?)",
    [inv.id, co.A, usr.checker.id, JSON.stringify({ status: "Draft" }), JSON.stringify({ status: "Posted" })]);
  const snapshot = (await pool.query("SELECT * FROM audit_logs WHERE id = ?", [legacy.insertId]))[0][0];
  expect((await post("checker", "INV", inv)).status).toBe(200);
  expect((await pool.query("SELECT * FROM audit_logs WHERE id = ?", [legacy.insertId]))[0][0]).toEqual(snapshot);
  // Audit Logs viewing is its own permission (granted explicitly, as the other audit suites do)
  const [[perm]] = await pool.query("SELECT id FROM permissions WHERE module_key = 'ADMIN.AUDIT_LOGS' AND action = 'VIEW'");
  await pool.query("INSERT IGNORE INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, ?)", [usr.checker.id, perm.id, `${P}fixture`]);
  const list = async (action) => {
    const r = await request(app).get("/api/audit-logs").set(as("checker")).query({ module: "INV", action, limit: 200 });
    expect(r.status).toBe(200);
    return r.body;
  };
  const ids = (b) => b.map((x) => x.id);
  expect(ids(await list("EDIT"))).toContain(legacy.insertId);
  const posts = (await rows("INV", inv.id)).filter((x) => x.action === "POST");
  expect(posts).toHaveLength(1);
  expect(ids(await list("POST"))).toContain(posts[0].id);
});
