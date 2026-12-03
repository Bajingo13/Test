// Test Case 1 - Dashboard Phase A8 (DB-14): named dashboard layouts, per user
// AND per company (table dashboard_layouts, tc1a8_dashboard_layouts_migration.sql).
//
// Ownership: every query is restricted to user_id = the signed-in user AND
// company_id = a company the user may access (strict id, the company must exist,
// user_companies unless Super Admin - checked on EVERY call, so revoking access
// takes effect at once). Another user's layout - or one of another company -
// is "not found" (404): its existence is never revealed. No endpoint lists or
// edits another user's layouts, Super Admin included.
//
// A layout is only widget ids + preset widths, validated against the catalog
// (lib/dashboardWidgetCatalog.js) and rebuilt by the server before storage. It
// grants nothing: every dashboard figure is still authorized per section by
// dashboardService.
//
// Concurrency: every change for one user + company runs
//   1. under a MySQL named lock for that user + company (GET_LOCK) - it exists
//      even while the user has NO layout rows yet, so two "first layout" or
//      two "import from this browser" requests are serialized instead of
//      relying on row locks of rows that do not exist;
//   2. inside one transaction that re-reads the rows FOR UPDATE;
//   3. with the table's UNIQUE keys (name; at most one default) as a final
//      guard - a breach is a 409, never a second default.
// Invariant kept by every change: once a user + company has layouts, exactly
// one of them is the default (first layout = default; deleting the default
// promotes the most recently updated remaining one in the same transaction).
// Updates are optimistic: the client sends the version it read; a different
// current version is a 409 with the current layout.
//
// No audit-log rows: these are personal preferences, not accounting records
// (normal error logging still applies in the route).

const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const UserAccessService = require("./userAccessService");
const Catalog = require("../lib/dashboardWidgetCatalog");

const MAX_LAYOUTS = 20;
const LOCK_WAIT_SECONDS = 10;
// letters, digits, space and . _ - ( ) & ' /
const NAME_RE = /^[\p{L}\p{N} ._\-()&'/]{1,60}$/u;
const DEFAULT_IMPORT_NAME = "My layout";

const ER_DUP_ENTRY = 1062;

// ---- validation -------------------------------------------------------------

function parseId(raw, label) {
  const s = String(raw ?? "").trim();
  if (!/^[1-9]\d{0,9}$/.test(s) || Number(s) > 2147483647) throw new HttpError(400, `${label} must be a positive whole number.`, "INVALID_ID");
  return Number(s);
}

function parseVersion(raw) {
  const s = String(raw ?? "").trim();
  if (!/^[1-9]\d{0,9}$/.test(s)) throw new HttpError(400, "version is required (the version of the layout you edited).", "VERSION_REQUIRED");
  return Number(s);
}

function normalizeName(raw) {
  const name = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!NAME_RE.test(name)) {
    throw new HttpError(422, "Layout names are 1-60 characters: letters, numbers, spaces and . _ - ( ) & ' /", "INVALID_NAME");
  }
  return name;
}

// Strict company id; the company must exist; the user must be assigned to it
// (Super Admin: any existing company). Checked on every call.
async function resolveCompany(user, raw) {
  const companyId = parseId(raw, "companyId");
  const [[company]] = await pool.query("SELECT id FROM companies WHERE id = ?", [companyId]);
  if (!company) throw new HttpError(404, "Company not found.", "COMPANY_NOT_FOUND");
  if (user.roleCode !== "SUPER_ADMIN" && !(await UserAccessService.userHasCompanyAccess(user.id, companyId))) {
    throw new HttpError(403, "You do not have access to this company.", "COMPANY_FORBIDDEN");
  }
  return companyId;
}

function toApi(row) {
  return {
    id: row.id,
    name: row.name,
    isDefault: Number(row.is_default) === 1,
    version: Number(row.version),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    widgets: Catalog.readStored(row.layout_json),
  };
}

const SELECT_COLUMNS = "id, name, layout_json, is_default, version, updated_at";

// ---- the per user + company critical section ---------------------------------

async function withOwnerLock(userId, companyId, fn) {
  const conn = await pool.getConnection();
  const lockName = `astrea_dash_layouts:${userId}:${companyId}`;
  let locked = false;
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK(?, ?) AS ok", [lockName, LOCK_WAIT_SECONDS]);
    if (!lock || Number(lock.ok) !== 1) throw new HttpError(503, "Your layouts are being changed elsewhere - please try again.", "LAYOUT_BUSY");
    locked = true;
    await conn.beginTransaction();
    try {
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err && err.errno === ER_DUP_ENTRY) {
        throw new HttpError(409, /uq_dashboard_layout_name/.test(err.message) ? "You already have a layout with that name." : "That change conflicts with another one - reload and try again.", /uq_dashboard_layout_name/.test(err.message) ? "NAME_TAKEN" : "LAYOUT_CONFLICT");
      }
      throw err;
    }
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK(?)", [lockName]).catch(() => {});
    conn.release();
  }
}

async function ownerRows(conn, userId, companyId) {
  const [rows] = await conn.query(
    `SELECT ${SELECT_COLUMNS} FROM dashboard_layouts WHERE user_id = ? AND company_id = ? ORDER BY is_default DESC, name, id FOR UPDATE`,
    [userId, companyId]
  );
  return rows;
}

async function ownedRow(conn, userId, companyId, id) {
  const [[row]] = await conn.query(
    `SELECT ${SELECT_COLUMNS} FROM dashboard_layouts WHERE id = ? AND user_id = ? AND company_id = ? FOR UPDATE`,
    [id, userId, companyId]
  );
  if (!row) throw new HttpError(404, "Layout not found.", "LAYOUT_NOT_FOUND");
  return row;
}

async function readBack(conn, id) {
  const [[row]] = await conn.query(`SELECT ${SELECT_COLUMNS} FROM dashboard_layouts WHERE id = ?`, [id]);
  return toApi(row);
}

function stale(row) {
  const err = new HttpError(409, "This layout was changed elsewhere (another tab or device). Load the latest version or save yours as a new layout.", "LAYOUT_STALE");
  err.current = toApi(row);
  return err;
}

// ---- operations ---------------------------------------------------------------

async function listLayouts(user, query = {}) {
  const companyId = await resolveCompany(user, query.companyId);
  const [rows] = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM dashboard_layouts WHERE user_id = ? AND company_id = ? ORDER BY is_default DESC, name, id`,
    [user.id, companyId]
  );
  const layouts = rows.map(toApi);
  return { companyId, layouts, defaultId: layouts.find((l) => l.isDefault)?.id ?? null, maxLayouts: MAX_LAYOUTS };
}

async function getDefault(user, query = {}) {
  const { companyId, layouts } = await listLayouts(user, query);
  return { companyId, layout: layouts.find((l) => l.isDefault) || null };
}

// body: { companyId, name, widgets, makeDefault?, source? }
// source "browser-import": refused (409 ALREADY_HAS_LAYOUTS) unless this user +
// company has no layout yet - an import never overwrites or duplicates, so a
// second tab importing at the same time gets the 409 and simply reloads.
async function createLayout(user, body = {}) {
  const companyId = await resolveCompany(user, body.companyId);
  const name = normalizeName(body.name ?? (body.source === "browser-import" ? DEFAULT_IMPORT_NAME : ""));
  const widgets = Catalog.validateWidgets(body.widgets);
  const importing = body.source === "browser-import";
  return withOwnerLock(user.id, companyId, async (conn) => {
    const rows = await ownerRows(conn, user.id, companyId);
    if (importing && rows.length) throw new HttpError(409, "Your account already has saved layouts for this company - nothing was imported.", "ALREADY_HAS_LAYOUTS");
    if (rows.length >= MAX_LAYOUTS) throw new HttpError(409, `You can keep up to ${MAX_LAYOUTS} layouts per company. Delete one first.`, "LAYOUT_LIMIT");
    const makeDefault = rows.length === 0 || body.makeDefault === true;
    if (makeDefault && rows.length) {
      await conn.query("UPDATE dashboard_layouts SET is_default = 0, version = version + 1 WHERE user_id = ? AND company_id = ? AND is_default = 1", [user.id, companyId]);
    }
    const [r] = await conn.query(
      "INSERT INTO dashboard_layouts (user_id, company_id, name, layout_json, is_default) VALUES (?, ?, ?, ?, ?)",
      [user.id, companyId, name, Catalog.canonicalJson(widgets), makeDefault ? 1 : 0]
    );
    return readBack(conn, r.insertId);
  });
}

// body: { companyId, version, name?, widgets? }
async function updateLayout(user, rawId, body = {}) {
  const id = parseId(rawId, "Layout id");
  const companyId = await resolveCompany(user, body.companyId);
  const version = parseVersion(body.version);
  const name = body.name !== undefined ? normalizeName(body.name) : undefined;
  const widgets = body.widgets !== undefined ? Catalog.validateWidgets(body.widgets) : undefined;
  if (name === undefined && widgets === undefined) throw new HttpError(400, "Nothing to change - send a name and / or widgets.", "NOTHING_TO_CHANGE");
  return withOwnerLock(user.id, companyId, async (conn) => {
    const row = await ownedRow(conn, user.id, companyId, id);
    if (Number(row.version) !== version) throw stale(row);
    const sets = [];
    const params = [];
    if (name !== undefined) { sets.push("name = ?"); params.push(name); }
    if (widgets !== undefined) { sets.push("layout_json = ?"); params.push(Catalog.canonicalJson(widgets)); }
    await conn.query(`UPDATE dashboard_layouts SET ${sets.join(", ")}, version = version + 1 WHERE id = ? AND version = ?`, [...params, id, version]);
    return readBack(conn, id);
  });
}

// body: { companyId }
async function setDefaultLayout(user, rawId, body = {}) {
  const id = parseId(rawId, "Layout id");
  const companyId = await resolveCompany(user, body.companyId);
  return withOwnerLock(user.id, companyId, async (conn) => {
    const row = await ownedRow(conn, user.id, companyId, id);
    if (Number(row.is_default) !== 1) {
      // clear first, then set - the UNIQUE default key never sees two
      await conn.query("UPDATE dashboard_layouts SET is_default = 0, version = version + 1 WHERE user_id = ? AND company_id = ? AND is_default = 1", [user.id, companyId]);
      await conn.query("UPDATE dashboard_layouts SET is_default = 1, version = version + 1 WHERE id = ?", [id]);
    }
    return readBack(conn, id);
  });
}

// query: { companyId, version }
async function deleteLayout(user, rawId, query = {}) {
  const id = parseId(rawId, "Layout id");
  const companyId = await resolveCompany(user, query.companyId);
  const version = parseVersion(query.version);
  return withOwnerLock(user.id, companyId, async (conn) => {
    const row = await ownedRow(conn, user.id, companyId, id);
    if (Number(row.version) !== version) throw stale(row);
    await conn.query("DELETE FROM dashboard_layouts WHERE id = ?", [id]);
    let promotedId = null;
    if (Number(row.is_default) === 1) {
      const [[next]] = await conn.query(
        "SELECT id FROM dashboard_layouts WHERE user_id = ? AND company_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
        [user.id, companyId]
      );
      if (next) {
        await conn.query("UPDATE dashboard_layouts SET is_default = 1, version = version + 1 WHERE id = ?", [next.id]);
        promotedId = next.id;
      }
    }
    return { deletedId: id, promotedId };
  });
}

module.exports = {
  MAX_LAYOUTS,
  listLayouts,
  getDefault,
  createLayout,
  updateLayout,
  setDefaultLayout,
  deleteLayout,
  // for tests
  normalizeName,
  parseId,
};
