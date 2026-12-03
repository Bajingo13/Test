const express = require("express");
const router = express.Router();
const { authenticateToken } = require("../lib/auth");
const authorizePermission = require("../middleware/authorizePermission");
const DashboardService = require("../services/dashboardService");
const DashboardExportService = require("../services/dashboardExportService"); // Test Case 1 A5
const pool = require("../db");
const { logAudit, requestMeta } = require("../lib/audit");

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

module.exports = router;
