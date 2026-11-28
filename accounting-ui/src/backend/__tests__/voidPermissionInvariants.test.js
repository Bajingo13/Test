// Phase 4E.1 - permanent invariants for the JV / Petty Cash VOID permissions
// (phase4e_jv_pcv_void_permissions_migration.sql):
//   * ADMIN holds TRANSACTIONS.JV / PETTY_CASH VOID; ACCOUNTANT is explicitly
//     denied (granted = 0 row) - in every permission reader
//   * replaying the older permission migrations (whose blanket ACCOUNTANT
//     grant covers TRANSACTIONS.%) never elevates ACCOUNTANT, and never
//     undoes a deliberate role-editor change either way
//   * the role editor (SUPER_ADMIN) can still deliberately grant / revoke
//   * invitation templates are checked against effective grants
//   * migration order keeps the explicit denial after every blanket grant
// Local test database only. Prefix UAT-VPI-.
const mysql = require("mysql2/promise");
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const PermissionService = require("../services/PermissionService");
const PermissionTemplateService = require("../services/templateService");
const { resolveDatabaseConfig } = require("../config/database");
const { MIGRATION_ORDER } = require("../scripts/migrationOrder");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-VPI-";
const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const PHASE4E = "phase4e_jv_pcv_void_permissions_migration.sql";
const PHASE4F = "phase4f_memo_void_permission_migration.sql";
// Phase 4F: + the Debit / Credit Memo VOID permission (same invariants).
const KEYS = ["TRANSACTIONS.DEBIT_CREDIT_MEMO", "TRANSACTIONS.JV", "TRANSACTIONS.PETTY_CASH"];
const usr = {}, tok = {}, ids = { users: [], templates: [] };
const role = {};
const perm = {};

const q = async (sql, params) => (await pool.query(sql, params))[0];
async function mkUser(tag, roleCode) {
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role[roleCode]]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
// role -> module_key -> granted (0/1, or null when no row)
async function voidGrants() {
  const out = {};
  for (const code of ["ADMIN", "ACCOUNTANT"]) {
    out[code] = {};
    for (const k of KEYS) {
      const [r] = await q("SELECT granted FROM role_permissions WHERE role_id = ? AND permission_id = ?", [role[code], perm[k]]);
      out[code][k] = r ? Number(r.granted) : null;
    }
  }
  return out;
}
const DEFAULT = {
  ADMIN: Object.fromEntries(KEYS.map((k) => [k, 1])),
  ACCOUNTANT: Object.fromEntries(KEYS.map((k) => [k, 0])),
};
// The migrations that write role grants (asserted below to include the older
// blanket grants). A replay re-executes the WHOLE chain in order - the grant
// files depend on schema the chain builds around them, exactly as a real
// re-run (and migrationChainIdempotency) executes them.
const GRANT_MIGRATIONS = MIGRATION_ORDER.filter((f) => /INSERT\s+IGNORE\s+INTO\s+role_permissions/i.test(fs.readFileSync(path.join(REPO_ROOT, f), "utf8")));
async function replayMigrationChain() {
  const { environment, ...cfg } = resolveDatabaseConfig();
  const c = await mysql.createConnection({ ...cfg, multipleStatements: true });
  try {
    for (const f of MIGRATION_ORDER) await c.query(fs.readFileSync(path.join(REPO_ROOT, f), "utf8"));
  } finally {
    await c.end();
  }
}
const setRoleGrant = (who, roleCode, key, granted) =>
  request(app).put(`/api/roles/${role[roleCode]}/permissions`).set({ Authorization: `Bearer ${tok[who]}` }).send({ grants: [{ permissionId: perm[key], granted }] });
const effective = async (tag, key) => (await PermissionService.getEffectivePermissions(usr[tag].id)).permissions.find((p) => p.moduleKey === key && p.action === "VOID");

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const code of ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"]) role[code] = (await q("SELECT id FROM roles WHERE code = ?", [code]))[0].id;
  for (const k of KEYS) perm[k] = (await q("SELECT id FROM permissions WHERE module_key = ? AND action = 'VOID'", [k]))[0].id;
  await mkUser("super", "SUPER_ADMIN");
  await mkUser("admin", "ADMIN");
  await mkUser("acct", "ACCOUNTANT");
});

afterAll(async () => {
  try {
    // never leave a deliberate test change behind on the shared roles
    for (const code of ["ADMIN", "ACCOUNTANT"]) {
      for (const k of KEYS) {
        await pool.query("UPDATE role_permissions SET granted = ? WHERE role_id = ? AND permission_id = ?", [DEFAULT[code][k], role[code], perm[k]]);
      }
    }
    for (const t of ids.templates) {
      await pool.query("DELETE FROM permission_template_items WHERE template_id = ?", [t]).catch(() => {});
      await pool.query("DELETE FROM permission_templates WHERE id = ?", [t]);
    }
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
  } finally {
    await pool.end();
  }
});

describe("effective grants", () => {
  test("VPI-1 ADMIN is granted, ACCOUNTANT explicitly denied, SUPER_ADMIN always - in the role rows, can(), getEffectivePermissions and GET /api/me/permissions", async () => {
    expect(await voidGrants()).toEqual(DEFAULT);
    for (const k of KEYS) {
      expect([k, await PermissionService.can(usr.admin.id, k, "VOID")]).toEqual([k, true]);
      expect([k, await PermissionService.can(usr.acct.id, k, "VOID")]).toEqual([k, false]);
      expect([k, await PermissionService.can(usr.super.id, k, "VOID")]).toEqual([k, true]);
      expect(await effective("admin", k)).toEqual(expect.objectContaining({ granted: true, source: "role" }));
      expect(await effective("acct", k)).toEqual(expect.objectContaining({ granted: false, source: "role" })); // the explicit row, not a default
    }
    const me = await request(app).get("/api/me/permissions").set({ Authorization: `Bearer ${tok.acct}` });
    expect(me.status).toBe(200);
    const mine = me.body.permissions.filter((p) => KEYS.includes(p.moduleKey) && p.action === "VOID");
    expect(mine.map((p) => [p.moduleKey, p.granted]).sort()).toEqual(KEYS.map((k) => [k, false]));
    // APV / CV VOID (Phase 7K) are unchanged: both roles hold them
    for (const k of ["TRANSACTIONS.APV", "TRANSACTIONS.CV"]) {
      expect([k, await PermissionService.can(usr.acct.id, k, "VOID"), await PermissionService.can(usr.admin.id, k, "VOID")]).toEqual([k, true, true]);
    }
  });
});

describe("replaying the older permission migrations", () => {
  test("VPI-2 re-executing every role-grant migration (twice) never elevates ACCOUNTANT and adds no row", async () => {
    expect(GRANT_MIGRATIONS).toEqual(expect.arrayContaining(["user_access_control_migration.sql", "phase7k_void_cancel_permissions_migration.sql", PHASE4E, PHASE4F]));
    const [[before]] = await pool.query("SELECT COUNT(*) n FROM role_permissions");
    await replayMigrationChain();
    await replayMigrationChain();
    expect(await voidGrants()).toEqual(DEFAULT);
    const [[after]] = await pool.query("SELECT COUNT(*) n FROM role_permissions");
    expect(after.n).toBe(before.n);
    for (const k of KEYS) expect([k, await PermissionService.can(usr.acct.id, k, "VOID")]).toEqual([k, false]);
  });

  test("VPI-3 the role editor can deliberately grant and revoke; a replay keeps that deliberate choice either way", async () => {
    try {
      // only SUPER_ADMIN may edit roles
      expect((await setRoleGrant("admin", "ACCOUNTANT", "TRANSACTIONS.JV", true)).status).toBe(403);
      expect((await setRoleGrant("super", "ACCOUNTANT", "TRANSACTIONS.JV", true)).status).toBe(200);
      expect(await PermissionService.can(usr.acct.id, "TRANSACTIONS.JV", "VOID")).toBe(true);
      await replayMigrationChain();
      expect(await PermissionService.can(usr.acct.id, "TRANSACTIONS.JV", "VOID")).toBe(true); // not reverted
      expect((await setRoleGrant("super", "ACCOUNTANT", "TRANSACTIONS.JV", false)).status).toBe(200);
      expect((await setRoleGrant("super", "ADMIN", "TRANSACTIONS.PETTY_CASH", false)).status).toBe(200);
      await replayMigrationChain();
      expect(await PermissionService.can(usr.acct.id, "TRANSACTIONS.JV", "VOID")).toBe(false);
      expect(await PermissionService.can(usr.admin.id, "TRANSACTIONS.PETTY_CASH", "VOID")).toBe(false); // a deliberate revoke is not re-granted
      const [audit] = await pool.query("SELECT COUNT(*) n FROM audit_logs WHERE user_id = ? AND module = 'ROLES'", [usr.super.id]);
      expect(Number(audit[0].n)).toBeGreaterThanOrEqual(3);
    } finally {
      await setRoleGrant("super", "ACCOUNTANT", "TRANSACTIONS.JV", false);
      await setRoleGrant("super", "ADMIN", "TRANSACTIONS.PETTY_CASH", true);
    }
    expect(await voidGrants()).toEqual(DEFAULT);
  });
});

describe("invitation templates", () => {
  test("VPI-4 a template granting JV / PCV VOID can be assigned by ADMIN or SUPER_ADMIN, never by an ACCOUNTANT inviter", async () => {
    const name = `${P}VOID-${Date.now()}`;
    await PermissionTemplateService.createTemplate({ name, description: "UAT", grants: KEYS.map((k) => ({ permissionId: perm[k], granted: true })), actingUser: usr.super });
    const [[t]] = await pool.query("SELECT id FROM permission_templates WHERE name = ?", [name]);
    ids.templates.push(t.id);
    await expect(PermissionTemplateService.assertTemplateAssignable(t.id, { inviterId: usr.acct.id, invitedRoleId: role.ACCOUNTANT }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(PermissionTemplateService.assertTemplateAssignable(t.id, { inviterId: usr.admin.id, invitedRoleId: role.ACCOUNTANT })).resolves.toBeTruthy();
    await expect(PermissionTemplateService.assertTemplateAssignable(t.id, { inviterId: usr.super.id, invitedRoleId: role.ACCOUNTANT })).resolves.toBeTruthy();
  });
});

describe("migration ordering", () => {
  test("VPI-5 the explicit denial runs after every blanket grant; no later migration grants ACCOUNTANT TRANSACTIONS.% wholesale", () => {
    const at = (f) => MIGRATION_ORDER.indexOf(f);
    expect(at(PHASE4E)).toBeGreaterThan(at("user_access_control_migration.sql"));
    expect(at(PHASE4E)).toBeGreaterThan(at("phase7k_void_cancel_permissions_migration.sql"));
    expect(at(PHASE4F)).toBeGreaterThan(at("user_access_control_migration.sql"));
    const later = MIGRATION_ORDER.slice(at(PHASE4E) + 1).filter((f) => /LIKE\s+'TRANSACTIONS\.%'/i.test(fs.readFileSync(path.join(REPO_ROOT, f), "utf8")));
    expect(later).toEqual([]);
    // the only blanket ACCOUNTANT grant is the one the explicit row defends against
    const blanket = MIGRATION_ORDER.filter((f) => /LIKE\s+'TRANSACTIONS\.%'/i.test(fs.readFileSync(path.join(REPO_ROOT, f), "utf8")));
    expect(blanket).toEqual(["user_access_control_migration.sql"]);
  });
});
