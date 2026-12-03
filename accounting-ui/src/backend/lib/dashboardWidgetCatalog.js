// Test Case 1 - Dashboard Phase A8: the server's copy of the dashboard widget
// catalog (pages/DASHBOARD/dashboard.jsx WIDGET_LIBRARY), used to validate and
// rebuild saved layouts. Only ids, kinds and widths - no data, no permissions:
// a widget in a layout reveals nothing the summary would not already return
// for that user (each section is gated on the server).
//
// utils/__tests__/dashboardLayoutsA8.test.js asserts this list equals the page's
// widget library (ids, kinds, default widths) and that both sides compute the
// same allowed widths.

const { HttpError } = require("./httpError");

// [id, default span, kind]
const WIDGETS = [
  ["revenueMtd", 3, "kpi"],
  ["revenueYtd", 3, "kpi"],
  ["netIncomeYtd", 3, "kpi"],
  ["cashPosition", 3, "kpi"],
  ["revenueTrend", 5, "panel"],
  ["revenueBreakdown", 3, "panel"],
  ["expenseSummary", 4, "panel"],
  ["receivables", 4, "panel"],
  ["payables", 4, "panel"],
  ["bankAccounts", 4, "panel"],
  ["cashFlowChart", 4, "panel"],
  ["yearComparison", 4, "panel"],
  ["recentActivity", 4, "panel"],
  ["aiAssistant", 12, "hero"],
  ["revenue", 6, "panel"],
  ["profit", 6, "panel"],
  ["cashForecast", 4, "panel"],
  ["revenueChart", 8, "panel"],
  ["accountOverview", 4, "panel"],
  ["topCustomers", 6, "panel"],
  ["financialHealth", 6, "panel"],
  ["aiAlerts", 6, "panel"],
  ["quickActions", 6, "panel"],
  ["recentTransactions", 12, "panel"],
  ["systemStatus", 6, "panel"],
].map(([id, span, kind]) => ({ id, span, kind }));

const BY_ID = new Map(WIDGETS.map((w) => [w.id, w]));
const SIZE_STEPS = [3, 4, 5, 6, 8, 12];

// Same rule as dashboardModel.mjs widgetSizes().
function widgetSizes(widget) {
  if (!widget) return [];
  if (widget.kind === "hero") return [12];
  const base = widget.kind === "kpi" ? [3, 4, 6] : [4, 6, 8, 12];
  return [...new Set([widget.span, ...base])].filter((n) => SIZE_STEPS.includes(n)).sort((a, b) => a - b);
}

const invalid = (message) => new HttpError(422, message, "INVALID_LAYOUT");

// Strict: a layout sent by a client. Anything unknown is refused (422), and
// only { id, span } is kept - extra keys are dropped, never stored.
function validateWidgets(raw) {
  if (!Array.isArray(raw)) throw invalid("widgets must be a list.");
  if (raw.length > WIDGETS.length) throw invalid(`A layout can hold at most ${WIDGETS.length} widgets.`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid("Each widget must be { id, span }.");
    const w = typeof item.id === "string" ? BY_ID.get(item.id) : undefined;
    if (!w) throw invalid("The layout names a widget that does not exist.");
    if (seen.has(w.id)) throw invalid("A widget appears twice in the layout.");
    if (!Number.isInteger(item.span) || !widgetSizes(w).includes(item.span)) throw invalid(`That width is not allowed for widget ${w.id}.`);
    seen.add(w.id);
    out.push({ id: w.id, span: item.span });
  }
  return out;
}

// Tolerant: a stored layout read back (the catalog may have changed since it
// was saved) - unknown / duplicate widgets dropped, a width no longer allowed
// becomes the widget's default.
function readStored(json) {
  let value = json;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  const list = value && Array.isArray(value.widgets) ? value.widgets : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const w = item && typeof item.id === "string" ? BY_ID.get(item.id) : undefined;
    if (!w || seen.has(w.id)) continue;
    seen.add(w.id);
    out.push({ id: w.id, span: widgetSizes(w).includes(item.span) ? item.span : w.span });
  }
  return out;
}

// The only JSON ever written to dashboard_layouts.layout_json.
function canonicalJson(widgets) {
  return JSON.stringify({ version: 3, widgets: widgets.map((w) => ({ id: w.id, span: w.span })) });
}

module.exports = { WIDGETS, widgetSizes, validateWidgets, readStored, canonicalJson };
