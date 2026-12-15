// AB-RELEASE-04E (FS-11): SUPER_ADMIN "Unassigned Records" - fixed assets and
// prepaid expenses that have no owning company (company_id IS NULL).
//
//   GET  /api/admin/unassigned-records          list + category / evidence / proposal,
//                                               and the companies + branches to choose from
//   POST /api/admin/unassigned-records/assign   { table, id, companyId, branchId?, confirm: true, reason? }
//
// SUPER_ADMIN only (requireSuperAdmin - no permission grant opens it). Unassigned
// records exist ONLY here: every company-scoped API filters by company_id, so they
// never appear in a company list or report. An assignment is accepted only while
// the record is still unowned (changing an existing owner is not possible here),
// only with explicit confirmation, only for an existing company and a branch of
// that company; it is logged (asset_prepaid_ownership_log + audit_logs).
const express = require("express");
const router = express.Router();
const pool = require("../db");
const { authenticateToken } = require("../lib/auth");
const requireSuperAdmin = require("../middleware/requireSuperAdmin");
const Ownership = require("../services/assetPrepaidOwnershipService");

function fail(res, err, label) {
  if (err.statusCode && err.statusCode < 500) {
    return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  console.error(`${label}:`, err.message);
  return res.status(500).json({ message: "Unable to process unassigned records." });
}

router.get("/", authenticateToken, requireSuperAdmin, async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const result = await Ownership.classify(pool);
    const [branches] = await pool.query("SELECT id, company_id AS companyId, code, name, status FROM branches ORDER BY company_id, code");
    res.json({
      counts: Ownership.countByCategory(result.records),
      records: result.records,
      companies: result.companies.map((c) => ({ ...c, branches: branches.filter((b) => Number(b.companyId) === c.id) })),
    });
  } catch (err) {
    fail(res, err, "UNASSIGNED RECORDS LIST ERROR");
  }
});

router.post("/assign", authenticateToken, requireSuperAdmin, async (req, res) => {
  try {
    const { table, id, companyId, branchId = null, confirm, reason = null } = req.body || {};
    if (confirm !== true) {
      return res.status(400).json({ message: "Confirm the assignment explicitly.", code: "OWNERSHIP_CONFIRMATION_REQUIRED" });
    }
    const result = await Ownership.assign(pool, {
      table,
      id,
      companyId,
      branchId,
      rule: "SUPER_ADMIN_REVIEW",
      reason: reason ? String(reason).slice(0, 255) : null,
      actor: { user: req.user, ipAddress: req.ip || null, userAgent: req.get("user-agent") || null },
    });
    res.json({ message: "Owner assigned.", ...result });
  } catch (err) {
    fail(res, err, "UNASSIGNED RECORDS ASSIGN ERROR");
  }
});

module.exports = router;
