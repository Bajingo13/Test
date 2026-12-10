// Phase C2.5-2B (FS-10) - company-scoped Bank Codes API (replaces the global
// inline routes formerly in server.js). See services/bankCodeService.js.
//
//   GET    /                    VIEW            masked list of ONE company's configurations
//   GET    /:id                 VIEW            masked detail
//   POST   /:id/reveal          VIEW_SENSITIVE  full number, audited (number never logged)
//   POST   /                    CONFIGURE       create (owned by the resolved company)
//   PUT    /:id                 CONFIGURE       edit; number replaced only with replaceAccountNo: true
//   DELETE /:id                 CONFIGURE       delete (refused while referenced)
//   GET    /sync/preview        CONFIGURE       explicit COA -> bank sync plan for one company
//   POST   /sync                CONFIGURE       apply that plan (audited)
//
// companyId comes from the query (GET/DELETE) or body (POST/PUT). Super Admin
// and multi-company users must send it.
const express = require("express");
const router = express.Router();
const { authenticateToken } = require("../lib/auth");
const authorizePermission = require("../middleware/authorizePermission");
const { sendRouteError } = require("../lib/routeError");
const { requestMeta } = require("../lib/audit");
const BankCodeService = require("../services/bankCodeService");

const MODULE_KEY = "FILESETUP.BANK_CODES";
const requirePerm = (action) => authorizePermission(MODULE_KEY, action);
const companyFrom = (req) => (req.body && req.body.companyId !== undefined ? req.body.companyId : req.query.companyId);
const BankingReadiness = require("../services/bankingReadinessService");
const UserAccessService = require("../services/userAccessService");
const pool = require("../db");

// C2.5-2E: banking readiness diagnostics for administrators (CONFIGURE).
// Super Admin: every company (or ?companyId); others: only their companies.
// Masked numbers only; another company's bank is not identified to non-Super-Admins.
router.get("/readiness", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    const isSuperAdmin = req.user?.roleCode === "SUPER_ADMIN";
    let ids;
    if (isSuperAdmin) {
      ids = req.query.companyId ? [Number(req.query.companyId)] : (await pool.query("SELECT id FROM companies ORDER BY id"))[0].map((r) => r.id);
    } else {
      const mine = (await UserAccessService.getAccessibleCompanyIds(req.user.id)).map(Number);
      ids = req.query.companyId ? mine.filter((id) => id === Number(req.query.companyId)) : mine;
      if (req.query.companyId && !ids.length) return res.status(403).json({ message: "You do not have access to this company", code: "COMPANY_FORBIDDEN" });
    }
    res.set("Cache-Control", "no-store");
    res.json(await BankingReadiness.diagnostics(pool, ids, { isSuperAdmin }));
  } catch (err) {
    sendRouteError(res, err, "BANKING READINESS ERROR", "Failed to check banking readiness");
  }
});

// C2.5-2E: without the FS-10 schema, every other bank-code route answers 409
// BANKING_NOT_READY instead of failing on the missing column.
router.use(async (req, res, next) => {
  try {
    if (await BankingReadiness.schemaReady(pool)) return next();
    return res.status(409).json({ message: BankingReadiness.NOT_READY_MESSAGE, code: "BANKING_NOT_READY" });
  } catch (err) {
    return sendRouteError(res, err, "BANKING READINESS ERROR", "Failed to check banking readiness");
  }
});

router.get("/sync/preview", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    res.json(await BankCodeService.previewSyncFromCoa(req.user, { companyId: req.query.companyId }));
  } catch (err) {
    sendRouteError(res, err, "BANK CODES SYNC PREVIEW ERROR", "Failed to preview bank code sync");
  }
});

router.post("/sync", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    const result = await BankCodeService.applySyncFromCoa(req.user, { companyId: companyFrom(req) }, requestMeta(req));
    res.json({
      success: true,
      message: `${result.summary.create} bank code(s) added from Chart of Accounts`,
      addedCount: result.summary.create,
      ...result,
    });
  } catch (err) {
    sendRouteError(res, err, "SYNC BANK CODES ERROR", "Failed to sync bank codes from Chart of Accounts");
  }
});

router.get("/", authenticateToken, requirePerm("VIEW"), async (req, res) => {
  try {
    const { rows } = await BankCodeService.listBankCodes(req.user, { companyId: req.query.companyId, status: req.query.status });
    res.json(rows);
  } catch (err) {
    sendRouteError(res, err, "GET BANK CODES ERROR", "Failed to load bank codes");
  }
});

router.get("/:id", authenticateToken, requirePerm("VIEW"), async (req, res) => {
  try {
    res.json(await BankCodeService.getBankCode(req.user, req.params.id, { companyId: req.query.companyId }));
  } catch (err) {
    sendRouteError(res, err, "GET BANK CODE ERROR", "Failed to load bank code");
  }
});

router.post("/:id/reveal", authenticateToken, requirePerm("VIEW_SENSITIVE"), async (req, res) => {
  try {
    const result = await BankCodeService.revealAccountNo(req.user, req.params.id, { companyId: companyFrom(req) }, requestMeta(req));
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    sendRouteError(res, err, "REVEAL BANK ACCOUNT ERROR", "Failed to reveal account number");
  }
});

router.post("/", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    const { id } = await BankCodeService.createBankCode(req.user, req.body || {}, requestMeta(req));
    res.json({ success: true, message: "Bank code saved successfully", id });
  } catch (err) {
    sendRouteError(res, err, "CREATE BANK CODE ERROR", "Failed to save bank code");
  }
});

router.put("/:id", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    await BankCodeService.updateBankCode(req.user, req.params.id, req.body || {}, requestMeta(req));
    res.json({ success: true, message: "Bank code updated successfully" });
  } catch (err) {
    sendRouteError(res, err, "UPDATE BANK CODE ERROR", "Failed to update bank code");
  }
});

router.delete("/:id", authenticateToken, requirePerm("CONFIGURE"), async (req, res) => {
  try {
    await BankCodeService.deleteBankCode(req.user, req.params.id, { companyId: companyFrom(req) }, requestMeta(req));
    res.json({ success: true, message: "Bank code deleted successfully" });
  } catch (err) {
    sendRouteError(res, err, "DELETE BANK CODE ERROR", "Failed to delete bank code");
  }
});

module.exports = router;
