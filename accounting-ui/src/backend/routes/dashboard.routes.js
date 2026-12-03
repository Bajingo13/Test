const express = require("express");
const router = express.Router();
const { authenticateToken } = require("../lib/auth");
const authorizePermission = require("../middleware/authorizePermission");
const DashboardService = require("../services/dashboardService");
const DashboardExportService = require("../services/dashboardExportService"); // Test Case 1 A5
const pool = require("../db");
const { logAudit, requestMeta } = require("../lib/audit");
const DashboardLayoutService = require("../services/dashboardLayoutService"); // Test Case 1 A8

// Mounted at /api/dashboard. DASHBOARD/VIEW opens the endpoint; every
// section inside is gated again on the permission of the report it mirrors
// (see dashboardService.js), so the dashboard never shows more than the
// user's reports would.
router.get("/summary", authenticateToken, authorizePermission("DASHBOARD", "VIEW"), async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await DashboardService.getDashboardSummary(req.user, req.query));
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("DASHBOARD SUMMARY ERROR:", err.message);
    res.status(500).json({ message: "Unable to load the dashboard." });
  }
});

// Test Case 1 A5 (DB-16): the dashboard as a CSV / Excel file. The SAME
// summary as /summary (same user, company, branch scope - the reportBranchContext
// middleware is mounted on /api/dashboard - period and per-section
// permissions), laid out by dashboardExportService. Only companyId / from / to
// / branch / format are read from the request; never a figure. Audited.
router.get("/export", authenticateToken, authorizePermission("DASHBOARD", "VIEW"), async (req, res) => {
  const format = String(req.query.format || "").toLowerCase();
  try {
    if (!DashboardExportService.FORMATS[format]) return res.status(400).json({ message: "Choose an export format: csv or xlsx." });
    const summary = await DashboardService.getDashboardSummary(req.user, req.query);
    const out = await DashboardExportService.renderExport(summary, format, { username: req.user.username });
    await logAudit(pool, {
      module: "DASHBOARD",
      entityType: "DASHBOARD_EXPORT",
      entityId: null,
      action: "EXPORT",
      description: `${req.user.username} exported the dashboard (${format.toUpperCase()}) for ${summary.meta.from} to ${summary.meta.to}`,
      afterData: { format, from: summary.meta.from, to: summary.meta.to, scope: out.model.meta.scope, sections: out.model.sections, failed: out.model.failed },
      user: { ...req.user, ...requestMeta(req) },
      companyId: summary.meta.companyId,
    });
    res.set({
      "Content-Type": out.contentType,
      "Content-Disposition": `attachment; filename="${out.filename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      // Test Case 1 A6: when the figures were read (also on the Overview sheet)
      "X-Export-Generated-At": summary.meta.generatedAt,
      "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Generated-At",
    });
    res.send(out.buffer);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("DASHBOARD EXPORT ERROR:", err.message);
    res.status(500).json({ message: "Unable to export the dashboard." });
  }
});

// ---------------------------------------------------------------------------
// Test Case 1 A8 (DB-14): named dashboard layouts of the signed-in user for one
// company (services/dashboardLayoutService.js). DASHBOARD/VIEW, strict company
// id + company access and user ownership on every call; personal preferences,
// so no audit-log rows (errors are still logged).
const canView = [authenticateToken, authorizePermission("DASHBOARD", "VIEW")];

function layoutRoute(label, fn, status = 200) {
  return async (req, res) => {
    try {
      res.set("Cache-Control", "private, no-store");
      const out = await fn(req);
      if (status === 204) return res.status(204).end();
      res.status(status).json(out);
    } catch (err) {
      if (err.statusCode && err.statusCode < 500) {
        return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}), ...(err.current ? { current: err.current } : {}) });
      }
      if (err.statusCode === 503) return res.status(503).json({ message: err.message, code: err.code });
      console.error(`DASHBOARD LAYOUT ${label} ERROR:`, err.message);
      res.status(500).json({ message: "Unable to save or load dashboard layouts." });
    }
  };
}

router.get("/layouts", ...canView, layoutRoute("LIST", (req) => DashboardLayoutService.listLayouts(req.user, req.query)));
router.get("/layouts/default", ...canView, layoutRoute("DEFAULT", (req) => DashboardLayoutService.getDefault(req.user, req.query)));
router.post("/layouts", ...canView, layoutRoute("CREATE", (req) => DashboardLayoutService.createLayout(req.user, req.body || {}), 201));
router.put("/layouts/:id", ...canView, layoutRoute("UPDATE", (req) => DashboardLayoutService.updateLayout(req.user, req.params.id, req.body || {})));
router.put("/layouts/:id/default", ...canView, layoutRoute("SET_DEFAULT", (req) => DashboardLayoutService.setDefaultLayout(req.user, req.params.id, req.body || {})));
router.delete("/layouts/:id", ...canView, layoutRoute("DELETE", (req) => DashboardLayoutService.deleteLayout(req.user, req.params.id, req.query)));

module.exports = router;
