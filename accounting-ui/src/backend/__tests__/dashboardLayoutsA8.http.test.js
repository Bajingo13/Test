// Test Case 1 - Dashboard Phase A8 (DB-14): named dashboard layouts per user
// AND company - schema, CRUD, the one-default invariant, optimistic locking,
// concurrency (first layout, imports, default changes, deletes, updates),
// user / company isolation, revoked access, Super Admin, validation, and that a
// saved layout never changes what the dashboard may show. Local test database
// only; every row created here is removed afterwards.
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");
const Catalog = require("../lib/dashboardWidgetCatalog");

jest.setTimeout(240000);

const P = "UAT-LAY-";
const co = {}, tok = {}, uid = {};
const ids = { users: [] };
const L = (...pairs) => pairs.map(([id, span]) => ({ id, span }));
const BASE = L(["revenueMtd", 3], ["revenueTrend", 5], ["receivables", 4]);

async function user(tag, roleCode, companies, overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-LAY' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  uid[tag] = u.insertId;
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const list = (who, company) => request(app).get("/api/dashboard/layouts").query({ companyId: String(company) }).set(as(who));
const create = (who, company, body) => request(app).post("/api/dashboard/layouts").set(as(who)).send({ companyId: company, ...body });
const update = (who, id, body) => request(app).put(`/api/dashboard/layouts/${id}`).set(as(who)).send(body);
const setDefault = (who, id, company) => request(app).put(`/api/dashboard/layouts/${id}/default`).set(as(who)).send({ companyId: company });
const remove = (who, id, company, version) => request(app).delete(`/api/dashboard/layouts/${id}`).query({ companyId: String(company), version: String(version) }).set(as(who));
const rows = async (who, company) => (await pool.query("SELECT id, name, is_default, version FROM dashboard_layouts WHERE user_id = ? AND company_id = ? ORDER BY id", [uid[who], company]))[0];
const defaults = async (who, company) => (await rows(who, company)).filter((r) => Number(r.is_default) === 1).length;

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B", "C"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}${tag}`]);
    co[tag] = c.insertId;
  }
  await user("u1", "ADMIN", [co.A, co.B]);
  await user("u2", "ADMIN", [co.A]);
  await user("acct", "ACCOUNTANT", [co.A]);
  await user("noDash", "ADMIN", [co.A], [["DASHBOARD", "VIEW", 0]]);
  await user("noFin", "ADMIN", [co.A], [["REPORTS.FINANCIAL", "VIEW", 0]]);
  await user("revoked", "ADMIN", [co.A]);
  await user("sa", "SUPER_ADMIN", []);
  // a branch-restricted Accountant assigned to TWO branches, without the
  // consolidation permission (must pick a branch for figures)
  for (const b of ["B1", "B2"]) {
    const [r] = await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${b}`, `${P}${b}`]);
    ids[b] = r.insertId;
  }
  await user("acct2", "ACCOUNTANT", [co.A]);
  for (const b of ["B1", "B2"]) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [uid.acct2, ids[b]]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co).concat(0);
    await pool.query("DELETE FROM dashboard_layouts WHERE user_id IN (?) OR company_id IN (?)", [ids.users.concat(0), cos]);
    for (const t of ["audit_logs", "user_permissions", "user_branches", "user_companies"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM audit_logs WHERE company_id IN (?)", [cos]).catch(() => {});
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("schema (tc1a8_dashboard_layouts_migration.sql)", () => {
  test("LAY-1 table, keys and checks as reviewed; registered last in the migration order", async () => {
    const [[t]] = await pool.query("SHOW CREATE TABLE dashboard_layouts");
    const ddl = t["Create Table"];
    for (const s of [
      "UNIQUE KEY `uq_dashboard_layout_name` (`user_id`,`company_id`,`name`)",
      "UNIQUE KEY `uq_dashboard_layout_default` (`user_id`,`company_id`,`default_key`)",
      "FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE",
      "FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`) ON DELETE CASCADE",
      "GENERATED ALWAYS AS (if((`is_default` = 1),1,NULL)) STORED",
      "`layout_json` json NOT NULL",
    ]) expect(ddl).toContain(s);
    const { MIGRATION_ORDER } = require("../scripts/migrationOrder");
    // C2.5-2B: fs10_bank_company_ownership_migration.sql was registered after
    // this one, so it is no longer the LAST entry; what matters is that it is
    // registered once, after the users / companies tables it depends on.
    expect(MIGRATION_ORDER.filter((m) => m === "tc1a8_dashboard_layouts_migration.sql")).toHaveLength(1);
    expect(MIGRATION_ORDER.indexOf("tc1a8_dashboard_layouts_migration.sql")).toBeGreaterThan(MIGRATION_ORDER.indexOf("user_access_control_migration.sql"));
    // AB-RELEASE-04E: fs11 (fixed asset / prepaid ownership) was registered after fs10
    expect(MIGRATION_ORDER[MIGRATION_ORDER.length - 1]).toBe("fs11_fixed_asset_prepaid_company_ownership_migration.sql");
  });

  test("LAY-2 the database itself refuses a second default, a duplicate name (any case), non-object JSON and version 0", async () => {
    const ins = (name, json, def, version = 1) => pool.query("INSERT INTO dashboard_layouts (user_id, company_id, name, layout_json, is_default, version) VALUES (?, ?, ?, ?, ?, ?)", [uid.u2, co.C, name, json, def, version]);
    await ins("Schema One", '{"version":3,"widgets":[]}', 1);
    await expect(ins("Schema Two", '{"version":3,"widgets":[]}', 1)).rejects.toMatchObject({ errno: 1062 });
    await expect(ins("SCHEMA ONE", '{"version":3,"widgets":[]}', 0)).rejects.toMatchObject({ errno: 1062 });
    await expect(ins("Schema Three", "[1,2]", 0)).rejects.toMatchObject({ errno: 3819 });
    await expect(ins("Schema Four", "{}", 0, 0)).rejects.toMatchObject({ errno: 3819 });
    await ins("Schema Five", '{"version":3,"widgets":[]}', 0); // any number of non-defaults
    await pool.query("DELETE FROM dashboard_layouts WHERE user_id = ? AND company_id = ?", [uid.u2, co.C]);
  });
});

describe("CRUD and the one-default rule", () => {
  let first, second;
  test("LAY-3 the first layout becomes the default; the server stores only { id, span } from the catalog", async () => {
    const r = await create("u1", co.A, { name: "  Daily   view ", widgets: [{ id: "revenueMtd", span: 3, extra: "<script>x</script>" }, { id: "revenueTrend", span: 5, color: "red" }] });
    expect(r.status).toBe(201);
    first = r.body;
    expect(first).toMatchObject({ name: "Daily view", isDefault: true, version: 1, widgets: L(["revenueMtd", 3], ["revenueTrend", 5]) });
    const [[raw]] = await pool.query("SELECT layout_json FROM dashboard_layouts WHERE id = ?", [first.id]);
    expect(raw.layout_json).toEqual({ version: 3, widgets: [{ id: "revenueMtd", span: 3 }, { id: "revenueTrend", span: 5 }] });
  });

  test("LAY-4 a second layout is not the default unless asked; makeDefault moves the default atomically", async () => {
    second = (await create("u1", co.A, { name: "Executive", widgets: BASE })).body;
    expect(second.isDefault).toBe(false);
    const third = await create("u1", co.A, { name: "Collections", widgets: L(["receivables", 12]), makeDefault: true });
    expect(third.body.isDefault).toBe(true);
    expect(await defaults("u1", co.A)).toBe(1);
    const l = (await list("u1", co.A)).body;
    expect(l.defaultId).toBe(third.body.id);
    expect(l.layouts.map((x) => x.name)).toEqual(["Collections", "Daily view", "Executive"]);
    expect((await request(app).get("/api/dashboard/layouts/default").query({ companyId: String(co.A) }).set(as("u1"))).body.layout.name).toBe("Collections");
  });

  test("LAY-5 rename / update with the version read; a stale version is a 409 carrying the current layout", async () => {
    const r1 = await update("u1", second.id, { companyId: co.A, version: second.version, name: "Executive summary", widgets: L(["revenueTrend", 12]) });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ name: "Executive summary", version: second.version + 1, widgets: L(["revenueTrend", 12]) });
    const r2 = await update("u1", second.id, { companyId: co.A, version: second.version, name: "Lost update" });
    expect(r2.status).toBe(409);
    expect(r2.body.code).toBe("LAYOUT_STALE");
    expect(r2.body.current).toMatchObject({ name: "Executive summary", version: second.version + 1 });
    expect((await update("u1", second.id, { companyId: co.A, name: "x" })).status).toBe(400); // version required
    second = r1.body;
  });

  test("LAY-6 names are unique per user + company regardless of case; another company may reuse a name", async () => {
    const dup = await create("u1", co.A, { name: "DAILY VIEW", widgets: BASE });
    expect([dup.status, dup.body.code]).toEqual([409, "NAME_TAKEN"]);
    const ren = await update("u1", second.id, { companyId: co.A, version: second.version, name: "daily view" });
    expect([ren.status, ren.body.code]).toEqual([409, "NAME_TAKEN"]);
    expect((await create("u1", co.B, { name: "Daily view", widgets: BASE })).status).toBe(201);
  });

  test("LAY-7 set default; deleting the default promotes the most recently updated remaining layout in the same transaction", async () => {
    const d = await setDefault("u1", second.id, co.A);
    expect(d.body.isDefault).toBe(true);
    expect(await defaults("u1", co.A)).toBe(1);
    const cur = (await list("u1", co.A)).body.layouts.find((x) => x.id === second.id);
    const del = await remove("u1", second.id, co.A, cur.version);
    expect(del.status).toBe(200);
    expect(del.body.promotedId).toBeTruthy();
    expect(await defaults("u1", co.A)).toBe(1);
    const stale = await remove("u1", first.id, co.A, 99);
    expect([stale.status, stale.body.code]).toEqual([409, "LAYOUT_STALE"]);
  });

  test("LAY-8 deleting the last layout leaves none (the dashboard then uses the system default)", async () => {
    const l = (await list("u1", co.B)).body.layouts;
    expect(l).toHaveLength(1);
    expect((await remove("u1", l[0].id, co.B, l[0].version)).status).toBe(200);
    expect((await list("u1", co.B)).body).toMatchObject({ layouts: [], defaultId: null });
  });

  test("LAY-9 at most 20 layouts per user + company", async () => {
    for (let i = (await rows("u1", co.A)).length; i < 20; i += 1) expect((await create("u1", co.A, { name: `Bulk ${i}`, widgets: BASE })).status).toBe(201);
    const over = await create("u1", co.A, { name: "One too many", widgets: BASE });
    expect([over.status, over.body.code]).toEqual([409, "LAYOUT_LIMIT"]);
    await pool.query("DELETE FROM dashboard_layouts WHERE user_id = ? AND company_id = ? AND name LIKE 'Bulk %'", [uid.u1, co.A]);
    expect(await defaults("u1", co.A)).toBe(1);
  });
});

describe("validation", () => {
  test("LAY-10 unknown widgets, duplicates, widths outside the presets, wrong shapes and bad names are refused (422); nothing stored", async () => {
    const before = (await rows("u1", co.A)).length;
    for (const widgets of [
      L(["noSuchWidget", 4]),
      L(["revenueMtd", 3], ["revenueMtd", 3]),
      L(["revenueMtd", 12]), // KPI cards stop at 1/2
      L(["aiAssistant", 6]), // the hero is full width only
      L(["revenueTrend", 7]),
      [{ id: "revenueTrend", span: "5" }],
      ["revenueTrend"],
      { widgets: [] },
      Array.from({ length: Catalog.WIDGETS.length + 1 }, () => ({ id: "revenueMtd", span: 3 })),
    ]) {
      const r = await create("u1", co.A, { name: "Invalid", widgets });
      expect([r.status, r.body.code]).toEqual([422, "INVALID_LAYOUT"]);
    }
    for (const name of ["", "   ", "<b>bold</b>", "=cmd|x", "a".repeat(61), "bell\u0007", "zero​width"]) {
      const r = await create("u1", co.A, { name, widgets: BASE });
      expect([r.status, r.body.code]).toEqual([422, "INVALID_NAME"]);
    }
    expect((await rows("u1", co.A)).length).toBe(before);
    // whitespace (tabs, runs of spaces) is normalized to single spaces, never stored raw
    const tab = await create("u1", co.A, { name: "tab\there  too", widgets: BASE });
    expect([tab.status, tab.body.name]).toEqual([201, "tab here too"]);
    expect((await remove("u1", tab.body.id, co.A, tab.body.version)).status).toBe(200);
  });

  test("LAY-11 malformed company and layout ids are a 400; an unknown company a 404", async () => {
    for (const companyId of ["abc", "7abc", "0", "-1", "1.5", "", " ", "99999999999"]) {
      const r = await request(app).get("/api/dashboard/layouts").query({ companyId }).set(as("u1"));
      expect(r.status).toBe(400);
    }
    expect((await request(app).get("/api/dashboard/layouts").set(as("u1"))).status).toBe(400);
    expect((await list("sa", 2147480000)).status).toBe(404);
    expect((await update("u1", "abc", { companyId: co.A, version: 1, name: "x" })).status).toBe(400);
    expect((await remove("u1", "1e3", co.A, 1)).status).toBe(400);
  });
});

describe("ownership, companies, permissions", () => {
  test("LAY-12 another user never sees or changes my layouts (404, not 403 - existence is not revealed)", async () => {
    const mine = (await list("u1", co.A)).body.layouts[0];
    expect((await list("u2", co.A)).body.layouts).toEqual([]);
    expect((await update("u2", mine.id, { companyId: co.A, version: mine.version, name: "Hijack" })).status).toBe(404);
    expect((await setDefault("u2", mine.id, co.A)).status).toBe(404);
    expect((await remove("u2", mine.id, co.A, mine.version)).status).toBe(404);
    expect((await rows("u1", co.A)).find((r) => r.id === mine.id).name).toBe(mine.name);
  });

  test("LAY-13 a layout is reachable only under its own company; companies the user lacks are 403", async () => {
    const mine = (await list("u1", co.A)).body.layouts[0];
    expect((await update("u1", mine.id, { companyId: co.B, version: mine.version, name: "Moved" })).status).toBe(404);
    expect((await list("u2", co.B)).status).toBe(403);
    expect((await create("u2", co.B, { name: "Sneaky", widgets: BASE })).status).toBe(403);
  });

  test("LAY-14 revoked company access takes effect at once; the rows stay, unreachable", async () => {
    const made = (await create("revoked", co.A, { name: "Before revoke", widgets: BASE })).body;
    await pool.query("DELETE FROM user_companies WHERE user_id = ? AND company_id = ?", [uid.revoked, co.A]);
    expect((await list("revoked", co.A)).status).toBe(403);
    expect((await update("revoked", made.id, { companyId: co.A, version: made.version, name: "After" })).status).toBe(403);
    expect((await rows("revoked", co.A))).toHaveLength(1);
    await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [uid.revoked, co.A]);
    expect((await list("revoked", co.A)).body.layouts.map((x) => x.name)).toEqual(["Before revoke"]);
  });

  test("LAY-15 Super Admin: any existing company, but only the Super Admin's OWN layouts", async () => {
    expect((await create("sa", co.C, { name: "SA view", widgets: BASE })).status).toBe(201);
    const l = (await list("sa", co.A)).body.layouts;
    expect(l).toEqual([]); // u1 has layouts in A - not visible to Super Admin
    const u1Layout = (await list("u1", co.A)).body.layouts[0];
    expect((await update("sa", u1Layout.id, { companyId: co.A, version: u1Layout.version, name: "SA edit" })).status).toBe(404);
  });

  test("LAY-16 DASHBOARD VIEW is required; an Accountant with it may keep layouts", async () => {
    expect((await list("noDash", co.A)).status).toBe(403);
    expect((await create("noDash", co.A, { name: "x", widgets: BASE })).status).toBe(403);
    expect((await request(app).get("/api/dashboard/layouts").query({ companyId: String(co.A) })).status).toBe(401);
    expect((await create("acct", co.A, { name: "Accountant view", widgets: BASE })).status).toBe(201);
  });

  test("LAY-17 a saved layout reveals nothing: without REPORTS.FINANCIAL the revenue widgets can be saved, the summary still withholds them", async () => {
    expect((await create("noFin", co.A, { name: "All the money", widgets: L(["revenueMtd", 3], ["revenue", 6], ["cashFlowChart", 12]) })).status).toBe(201);
    const s = await request(app).get("/api/dashboard/summary").query({ companyId: String(co.A), from: "2094-06-01", to: "2094-06-30" }).set(as("noFin"));
    expect([s.body.sections.kpis, s.body.sections.income, s.body.sections.cash]).toEqual([{ status: "forbidden" }, { status: "forbidden" }, { status: "forbidden" }]);
  });

  test("LAY-18 personal preferences write no audit-log rows", async () => {
    const [[n]] = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE user_id IN (?) AND (module = 'DASHBOARD' OR entity_type LIKE '%LAYOUT%')", [ids.users]);
    expect(n.n).toBe(0);
  });
});

describe("concurrency", () => {
  test("LAY-19 ten simultaneous FIRST layouts for an empty user + company: all saved, exactly one default", async () => {
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => create("u2", co.A, { name: `Race ${i}`, widgets: BASE })));
    expect(rs.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(rs.filter((r) => r.body.isDefault)).toHaveLength(1);
    expect(await defaults("u2", co.A)).toBe(1);
  });

  test("LAY-20 ten simultaneous browser imports into an empty account: exactly one imported, the rest 409 ALREADY_HAS_LAYOUTS", async () => {
    const rs = await Promise.all(Array.from({ length: 10 }, () => create("u2", co.C, { source: "browser-import", widgets: BASE })));
    // u2 has no access to C: 403 for all (no cross-company import)
    expect(rs.every((r) => r.status === 403)).toBe(true);
    await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [uid.u2, co.C]);
    const ok = await Promise.all(Array.from({ length: 10 }, () => create("u2", co.C, { source: "browser-import", widgets: BASE })));
    expect(ok.filter((r) => r.status === 201)).toHaveLength(1);
    expect(ok.filter((r) => r.status === 409 && r.body.code === "ALREADY_HAS_LAYOUTS")).toHaveLength(9);
    expect((await rows("u2", co.C)).map((r) => [r.name, Number(r.is_default)])).toEqual([["My layout", 1]]);
  });

  test("LAY-21 ten simultaneous default changes to different layouts: exactly one default afterwards", async () => {
    const l = (await list("u2", co.A)).body.layouts;
    const rs = await Promise.all(l.map((x) => setDefault("u2", x.id, co.A)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(await defaults("u2", co.A)).toBe(1);
  });

  test("LAY-22 simultaneous deletes of the default and others: always exactly one default while layouts remain", async () => {
    const l = (await list("u2", co.A)).body.layouts;
    const def = l.find((x) => x.isDefault);
    const victims = [def, ...l.filter((x) => !x.isDefault).slice(0, 4)];
    const rs = await Promise.all(victims.map((x) => remove("u2", x.id, co.A, x.version)));
    // a promoted layout's version moves on, so a delete of it may be refused as stale - never two defaults
    expect(rs.every((r) => r.status === 200 || (r.status === 409 && r.body.code === "LAYOUT_STALE"))).toBe(true);
    const left = await rows("u2", co.A);
    expect(left.length).toBeGreaterThan(0);
    expect(await defaults("u2", co.A)).toBe(1);
  });

  test("LAY-23 five simultaneous updates of one layout with the same version: exactly one wins, the others are stale", async () => {
    const x = (await list("u2", co.A)).body.layouts[0];
    const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => update("u2", x.id, { companyId: co.A, version: x.version, name: `Winner ${i}` })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409 && r.body.code === "LAYOUT_STALE")).toHaveLength(4);
  });

  test("LAY-24 an import into an account that already has layouts never overwrites them", async () => {
    const before = await rows("u2", co.A);
    const r = await create("u2", co.A, { source: "browser-import", widgets: L(["payables", 12]) });
    expect([r.status, r.body.code]).toEqual([409, "ALREADY_HAS_LAYOUTS"]);
    expect(await rows("u2", co.A)).toEqual(before);
  });
});

describe("branches", () => {
  test("LAY-27 a multi-branch user without consolidation keeps layouts (no branch dimension) - figures still need a branch", async () => {
    const s = await request(app).get("/api/dashboard/summary").query({ companyId: String(co.A), from: "2094-06-01", to: "2094-06-30" }).set(as("acct2"));
    expect([s.status, s.body.code]).toEqual([400, "REPORT_BRANCH_REQUIRED"]); // unchanged
    const e = await request(app).get("/api/dashboard/export").query({ companyId: String(co.A), from: "2094-06-01", to: "2094-06-30", format: "csv" }).set(as("acct2"));
    expect(e.status).toBe(400); // the exemption covers /layouts only
    expect((await list("acct2", co.A)).status).toBe(200);
    const made = await create("acct2", co.A, { name: "Branch user view", widgets: BASE });
    expect(made.status).toBe(201);
    expect((await update("acct2", made.body.id, { companyId: co.A, version: made.body.version, name: "Branch user view 2" })).status).toBe(200);
    // an X-Active-Branch the user lacks does not matter for layouts either
    const other = await request(app).get("/api/dashboard/layouts").query({ companyId: String(co.A) }).set({ ...as("acct2"), "X-Active-Branch": "999999" });
    expect(other.status).toBe(200);
    expect((await remove("acct2", made.body.id, co.A, made.body.version + 1)).status).toBe(200);
  });
});

describe("stored data read back", () => {
  test("LAY-25 a stored layout naming a widget that no longer exists (or a width no longer allowed) is read back cleaned", async () => {
    const [r] = await pool.query("INSERT INTO dashboard_layouts (user_id, company_id, name, layout_json, is_default) VALUES (?, ?, 'Legacy', ?, 0)",
      [uid.acct, co.A, JSON.stringify({ version: 3, widgets: [{ id: "retiredWidget", span: 4 }, { id: "revenueTrend", span: 7 }, { id: "revenueTrend", span: 12 }, { id: "payables", span: 8 }] })]);
    const got = (await list("acct", co.A)).body.layouts.find((x) => x.id === r.insertId);
    expect(got.widgets).toEqual(L(["revenueTrend", 5], ["payables", 8]));
  });

  test("LAY-26 deleting a user or company removes only their layout rows (cascade limited to preferences)", async () => {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [`${P}TEMP`]);
    await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [uid.acct, c.insertId]);
    expect((await create("acct", c.insertId, { name: "Temp", widgets: BASE })).status).toBe(201);
    await pool.query("DELETE FROM user_companies WHERE company_id = ?", [c.insertId]);
    await pool.query("DELETE FROM companies WHERE id = ?", [c.insertId]);
    const [[n]] = await pool.query("SELECT COUNT(*) AS n FROM dashboard_layouts WHERE company_id = ?", [c.insertId]);
    expect(n.n).toBe(0);
    expect((await rows("acct", co.A)).length).toBeGreaterThan(0); // the user's other layouts stay
  });
});
