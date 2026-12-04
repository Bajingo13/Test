// Dashboard helpers - pure, no React, unit-tested in
// utils/__tests__/dashboardModel.test.js. Every number the dashboard shows
// comes from GET /api/dashboard/summary (backend/services/dashboardService.js);
// the helpers here only pick periods, format, and describe that data.

export const PRESETS = [
  { id: "today", label: "Today" },
  { id: "week", label: "This Week" },
  { id: "month", label: "This Month" },
  { id: "quarter", label: "This Quarter" },
  { id: "year", label: "This Year" },
  { id: "custom", label: "Custom Range" },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n) => String(n).padStart(2, "0");

// Today in the browser's own calendar (not UTC - toISOString() would give
// yesterday's date before 8 AM in Manila).
export function todayLocal(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function parts(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return { y, m, d };
}

export function isValidDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const { y, m, d } = parts(value);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Period-to-date ranges ending today; weeks start on Monday.
export function presetRange(preset, today) {
  const { y, m, d } = parts(today);
  if (preset === "today") return { from: today, to: today };
  if (preset === "week") {
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
    return { from: dt.toISOString().slice(0, 10), to: today };
  }
  if (preset === "month") return { from: `${y}-${pad(m)}-01`, to: today };
  if (preset === "quarter") return { from: `${y}-${pad(Math.floor((m - 1) / 3) * 3 + 1)}-01`, to: today };
  if (preset === "year") return { from: `${y}-01-01`, to: today };
  return null;
}

export function validateRange({ from, to }) {
  if (!isValidDate(from) || !isValidDate(to)) return "Enter both dates.";
  if (from > to) return "The start date must be on or before the end date.";
  const days = (Date.UTC(...toUtcArgs(to)) - Date.UTC(...toUtcArgs(from))) / 86400000;
  if (days > 5 * 366) return "The dashboard period is limited to five years.";
  return "";
}

function toUtcArgs(ymd) {
  const { y, m, d } = parts(ymd);
  return [y, m - 1, d];
}

// ---------------------------------------------------------------------------
// Formatting

export function formatMoney(amount, currency) {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return "-";
  const n = Number(amount);
  const text = Math.abs(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const prefix = currency?.symbol ? `${currency.symbol}` : currency?.code ? `${currency.code} ` : "";
  return `${n < 0 ? "-" : ""}${prefix}${text}`;
}

export function formatCompact(amount) {
  const n = Number(amount) || 0;
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toFixed(0)}`;
}

export function formatDate(ymd) {
  if (!isValidDate(ymd)) return ymd || "";
  const { y, m, d } = parts(ymd);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-PH", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function formatDateTime(value) {
  if (!value) return "";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? "" : dt.toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function bucketLabel(bucket, granularity) {
  const { y, m, d } = parts(bucket.from);
  if (granularity === "day") return `${MONTHS[m - 1]} ${d}`;
  if (granularity === "week") return `${MONTHS[m - 1]} ${d}`;
  if (granularity === "month") return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
  if (granularity === "quarter") return `Q${Math.floor((m - 1) / 3) + 1} ${y}`;
  return String(y);
}

export function periodText(from, to) {
  return from === to ? formatDate(from) : `${formatDate(from)} - ${formatDate(to)}`;
}

// ---------------------------------------------------------------------------
// Section state: what a widget should render for one summary section.
//   loading   - request in flight and nothing to show yet
//   error     - the whole request failed, or this section failed
//   forbidden - the server withheld it (no permission for that report)
//   ok        - data
export function sectionState(request, key) {
  if (request.status === "error") return { kind: "error", message: request.message || "Unable to load data." };
  // "branch": a specific branch must be chosen first (no consolidation permission)
  if (!request.data) return { kind: request.status === "idle" ? "idle" : request.status === "branch" ? "branch" : "loading" };
  const s = request.data.sections?.[key];
  if (!s) return { kind: "error", message: "Unable to load data." };
  if (s.status === "forbidden") return { kind: "forbidden" };
  if (s.status !== "ok") return { kind: "error", message: s.message || "Unable to load data." };
  return { kind: "ok", data: s, stale: request.status === "loading" };
}

// ---------------------------------------------------------------------------
// Layout (saved in this browser only; the data is always fetched fresh)

export function sanitizeLayout(saved, libraryIds, defaults) {
  if (!Array.isArray(saved)) return [...defaults];
  const seen = new Set();
  const out = [];
  for (const id of saved) {
    if (typeof id === "string" && libraryIds.includes(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test Case 1 A7 (DB-12 / DB-13 / DB-19): customizable layout - widget order and
// width, per user AND per company, in this browser (server-side storage and
// named layouts are A8, pending a migration). A layout is [{ id, span }].
// Width is a validated preset of the 12-column grid, so a chart never gets too
// narrow to use; tablets show half / full width, phones one column (resizing
// has no effect there and is not offered). The layout only arranges widgets:
// every figure is still authorized by the server per section.
export const LAYOUT_V3_KEY_PREFIX = "astrea_dashboard_layout_v3";
export const SIZE_LABELS = { 3: "1/4 width", 4: "1/3 width", 5: "5/12 width", 6: "1/2 width", 8: "2/3 width", 12: "Full width" };

export function widgetSizes(widget) {
  if (!widget) return [];
  if (widget.kind === "hero") return [12];
  const base = widget.kind === "kpi" ? [3, 4, 6] : [4, 6, 8, 12];
  return [...new Set([widget.span, ...base])].filter((n) => SIZE_LABELS[n]).sort((x, y) => x - y);
}

export function defaultLayout(library, defaultIds) {
  return defaultIds.map((id) => library.find((w) => w.id === id)).filter(Boolean).map((w) => ({ id: w.id, span: w.span }));
}

// Saved data -> a clean layout: known widgets once each, sizes from the
// widget's presets (else its default). v2 data (an array of ids) is accepted.
export function sanitizeLayoutV3(saved, library, fallback) {
  if (!Array.isArray(saved)) return fallback.map((x) => ({ ...x }));
  const seen = new Set();
  const out = [];
  for (const item of saved) {
    const id = typeof item === "string" ? item : item && typeof item.id === "string" ? item.id : null;
    const w = id ? library.find((x) => x.id === id) : null;
    if (!w || seen.has(id)) continue;
    seen.add(id);
    const span = typeof item === "object" && widgetSizes(w).includes(item.span) ? item.span : w.span;
    out.push({ id, span });
  }
  return out;
}

export function companyLayoutKey(userId, companyId) {
  const u = String(userId ?? "").trim();
  const c = String(companyId ?? "").trim();
  return /^[1-9]\d*$/.test(u) && /^[1-9]\d*$/.test(c) ? `${LAYOUT_V3_KEY_PREFIX}:user:${u}:company:${c}` : null;
}

// This user + company layout; else the user's earlier (A1-A6, not company
// specific) layout as a starting point; else the default.
export function readUserCompanyLayout(storage, userId, companyId, library, defaults) {
  const key = companyLayoutKey(userId, companyId);
  const saved = key ? readJson(storage, key) : null;
  if (saved && Array.isArray(saved.widgets)) return sanitizeLayoutV3(saved.widgets, library, defaults);
  const keys = storageKeys(userId);
  const legacy = keys ? readJson(storage, keys.layout) : null;
  return Array.isArray(legacy) ? sanitizeLayoutV3(legacy, library, defaults) : defaults.map((x) => ({ ...x }));
}

// source (Test Case 1 A8): "browser" - saved here by the user; "server" - a copy
// of a layout saved to the account (cache / offline fallback, never offered
// for import).
export function writeUserCompanyLayout(storage, userId, companyId, layout, library, source = "browser") {
  const key = companyLayoutKey(userId, companyId);
  if (!key || !Array.isArray(layout)) return false;
  return writeJson(storage, key, { version: 3, source: source === "server" ? "server" : "browser", widgets: sanitizeLayoutV3(layout, library, []) });
}

// Test Case 1 A8: the layout this browser holds for this user + company and
// where it came from - "browser" (a user's own, A7), "server" (a cached copy of
// a saved layout) or "legacy" (the earlier per-user, not company-specific
// layout). null when there is none.
export function readBrowserLayoutMeta(storage, userId, companyId, library) {
  const key = companyLayoutKey(userId, companyId);
  const saved = key ? readJson(storage, key) : null;
  if (saved && Array.isArray(saved.widgets)) {
    return { widgets: sanitizeLayoutV3(saved.widgets, library, []), source: saved.source === "server" ? "server" : "browser" };
  }
  const keys = storageKeys(userId);
  const legacy = keys ? readJson(storage, keys.layout) : null;
  return Array.isArray(legacy) ? { widgets: sanitizeLayoutV3(legacy, library, []), source: "legacy" } : null;
}

// A browser layout is offered for import only when it is the user's own (not
// a cached server copy) and differs from the system default.
export function importableBrowserLayout(meta, defaults) {
  if (!meta || meta.source === "server" || !meta.widgets.length) return null;
  return sameLayout(meta.widgets, defaults) ? null : meta.widgets;
}

export function moveToIndex(list, from, to) {
  if (from < 0 || from >= list.length) return list;
  const target = Math.max(0, Math.min(list.length - 1, to));
  if (target === from) return list;
  const copy = [...list];
  const [x] = copy.splice(from, 1);
  copy.splice(target, 0, x);
  return copy;
}

// Index a dragged widget lands at when dropped before / after a target.
export function dropIndex(list, dragId, targetId, after) {
  const from = list.findIndex((x) => x.id === dragId);
  let to = list.findIndex((x) => x.id === targetId);
  if (from < 0 || to < 0) return -1;
  if (after) to += 1;
  if (from < to) to -= 1;
  return to;
}

export function nearestSize(sizes, value) {
  if (!sizes.length) return null;
  return sizes.reduce((best, s) => (Math.abs(s - value) < Math.abs(best - value) ? s : best), sizes[0]);
}

export function sameLayout(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x.id === b[i].id && x.span === b[i].span);
}

export function moveItem(list, id, direction) {
  const index = list.indexOf(id);
  const next = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || next < 0 || next >= list.length) return list;
  const copy = [...list];
  [copy[index], copy[next]] = [copy[next], copy[index]];
  return copy;
}

// ---------------------------------------------------------------------------
// Derived views over the summary. Arithmetic on server figures only - no
// new accounting rules, no estimates.

// Cash position if the open receivables and payables due by each horizon
// (counted from the period end, overdue items included) were settled.
export function cashOutlook(sections) {
  const cash = sections?.cash;
  const ar = sections?.receivables;
  const ap = sections?.payables;
  if (cash?.status !== "ok" || ar?.status !== "ok" || ap?.status !== "ok") return null;
  const at = (days) => {
    const inflow = days === 7 ? ar.dueWithin7 : ar.dueWithin30;
    const outflow = days === 7 ? ap.dueWithin7 : ap.dueWithin30;
    return { days, inflow, outflow, position: round2(cash.endingBalance + inflow - outflow) };
  };
  return { current: cash.endingBalance, horizons: [at(7), at(30)] };
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (num, den) => (Math.abs(Number(den)) > 0.005 ? round2((Number(num) / Number(den)) * 100) : null);

// Ratios over validated figures; null when the denominator is zero.
export function financialIndicators(sections) {
  const out = [];
  const inc = sections?.income;
  const bal = sections?.balance;
  const cash = sections?.cash;
  const ar = sections?.receivables;
  const ap = sections?.payables;
  if (inc?.status === "ok") out.push({ id: "netMargin", label: "Net profit margin", value: inc.netMargin, unit: "%", hint: "Net income / revenue for the period" });
  if (bal?.status === "ok") out.push({ id: "debtToEquity", label: "Liabilities to equity", value: pct(bal.totalLiabilities, bal.totalEquity), unit: "%", hint: "Total liabilities / total equity" });
  if (ar?.status === "ok") out.push({ id: "arOverdue", label: "Receivables overdue", value: pct(ar.overdue, ar.total), unit: "%", hint: "Overdue / total open receivables" });
  if (ap?.status === "ok") out.push({ id: "apOverdue", label: "Payables past due", value: pct(ap.overdue, ap.total), unit: "%", hint: "Past due / total open payables" });
  if (cash?.status === "ok" && ap?.status === "ok") {
    out.push({ id: "cashCover", label: "Cash to payables due in 30 days", value: pct(cash.endingBalance, ap.dueWithin30), unit: "%", hint: "Bank balance / payables due within 30 days" });
  }
  return out;
}

// Plain-language summary lines built only from the figures in the summary.
export function summaryLines(summary) {
  if (!summary) return [];
  const s = summary.sections || {};
  const cur = summary.meta?.currency;
  const lines = [];
  if (s.income?.status === "ok") {
    lines.push({ title: "Profit", text: `Revenue ${formatMoney(s.income.revenue, cur)}, net income ${formatMoney(s.income.netIncome, cur)} for the period.` });
  }
  if (s.cash?.status === "ok") {
    lines.push({
      title: "Cash",
      text: s.cash.accounts.length
        ? `${formatMoney(s.cash.endingBalance, cur)} across ${s.cash.accounts.length} bank account(s) as of ${formatDate(summary.meta.to)}.`
        : "No bank accounts are set up.",
    });
  }
  if (s.receivables?.status === "ok") {
    lines.push({
      title: "Collections",
      text: s.receivables.total > 0
        ? `${formatMoney(s.receivables.total, cur)} open, ${formatMoney(s.receivables.overdue, cur)} overdue (${s.receivables.overdueCount} document(s)).`
        : "No open receivables.",
    });
  }
  if (s.payables?.status === "ok") {
    lines.push({
      title: "Payables",
      text: s.payables.total > 0
        ? `${formatMoney(s.payables.total, cur)} open, ${formatMoney(s.payables.dueSoon, cur)} due within 7 days.`
        : "No open payables.",
    });
  }
  return lines;
}

export function seriesMax(series, keys) {
  let max = 0;
  for (const p of series || []) for (const k of keys) max = Math.max(max, Math.abs(Number(p[k]) || 0));
  return max;
}

export function hasSeriesData(series, keys) {
  return seriesMax(series, keys) > 0.005;
}

// Audit actions shown as readable verbs.
export function activityVerb(action) {
  const map = {
    CREATE: "created",
    UPDATE: "updated",
    EDIT: "edited",
    DELETE: "deleted",
    POST: "posted",
    OPEN: "opened",
    APPROVE: "approved",
    REJECT: "rejected",
    SUBMIT: "submitted",
    VOID: "voided",
    CANCEL: "cancelled",
    REVERSE: "reversed",
    CONVERT_TO_APV: "converted to APV",
    LOGIN: "signed in",
  };
  return map[String(action || "").toUpperCase()] || String(action || "").toLowerCase().replace(/_/g, " ");
}

// ---------------------------------------------------------------------------
// Per-user browser storage. Layout and period are kept per authenticated
// user so two people on one browser never share them; with no known user
// nothing is stored. (The old unscoped keys are never read.)

// Test Case 1 A2.1: v2 - the layout follows the dashboard design reference;
// layouts saved for the previous widget set are not reused.
export const LAYOUT_KEY_PREFIX = "astrea_ai_dashboard_widgets_v2";
export const PERIOD_KEY_PREFIX = "astrea_dashboard_period";
export const COMPANY_KEY_PREFIX = "astrea_dashboard_company"; // Test Case 1 A1
export const REFRESH_KEY_PREFIX = "astrea_dashboard_refresh"; // Test Case 1 A6

export function storageKeys(userId) {
  const id = String(userId ?? "").trim();
  if (!/^[1-9]\d*$/.test(id)) return null;
  return { layout: `${LAYOUT_KEY_PREFIX}:user:${id}`, period: `${PERIOD_KEY_PREFIX}:user:${id}`, company: `${COMPANY_KEY_PREFIX}:user:${id}`, refresh: `${REFRESH_KEY_PREFIX}:user:${id}` };
}

// Test Case 1 A1 (DB-19 / persistence): the company last chosen on the
// dashboard, per user, in this browser. Only a hint - it is used only when it
// is still one of the companies GET /api/companies returns for this user
// (dashboardCompanyChoice), so a revoked company is never selected.
export function readUserCompany(storage, userId) {
  const keys = storageKeys(userId);
  const saved = keys ? readJson(storage, keys.company) : null;
  return saved && /^[1-9]\d*$/.test(String(saved)) ? String(saved) : "";
}

export function writeUserCompany(storage, userId, companyId) {
  const keys = storageKeys(userId);
  if (!keys || !/^[1-9]\d*$/.test(String(companyId ?? ""))) return false;
  return writeJson(storage, keys.company, String(companyId));
}

function readJson(storage, key) {
  try {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(storage, key, value) {
  try {
    storage?.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// Test Case 1 A6 (DB-15): automatic refresh - off unless the user turns it on,
// every 1 / 5 / 10 / 15 minutes, saved per user in this browser. Anything else
// stored under the key is ignored (off).
export const REFRESH_INTERVALS = [1, 5, 10, 15];
export const REFRESH_OFF = { enabled: false, minutes: 5 };

export function readUserRefresh(storage, userId) {
  const keys = storageKeys(userId);
  const saved = keys ? readJson(storage, keys.refresh) : null;
  if (!saved || typeof saved !== "object" || !REFRESH_INTERVALS.includes(saved.minutes)) return { ...REFRESH_OFF };
  return { enabled: saved.enabled === true, minutes: saved.minutes };
}

export function writeUserRefresh(storage, userId, pref) {
  const keys = storageKeys(userId);
  if (!keys || !pref || !REFRESH_INTERVALS.includes(pref.minutes)) return false;
  return writeJson(storage, keys.refresh, { enabled: pref.enabled === true, minutes: pref.minutes });
}

// The <select> value for a preference ("off" or the minutes) and back.
export function refreshChoice(pref) {
  return pref?.enabled && REFRESH_INTERVALS.includes(pref.minutes) ? String(pref.minutes) : "off";
}

export function refreshFromChoice(value, previous = REFRESH_OFF) {
  const minutes = Number(value);
  if (value !== "off" && REFRESH_INTERVALS.includes(minutes)) return { enabled: true, minutes };
  return { enabled: false, minutes: REFRESH_INTERVALS.includes(previous?.minutes) ? previous.minutes : REFRESH_OFF.minutes };
}

// When the next automatic refresh is due (ms since epoch), or null when off /
// nothing has been loaded yet. Counted from the end of the last attempt, so
// a slow or failed request never stacks another one behind it.
export function nextRefreshAt(pref, lastAttemptAt) {
  if (!pref?.enabled || !REFRESH_INTERVALS.includes(pref.minutes) || !Number.isFinite(lastAttemptAt) || lastAttemptAt <= 0) return null;
  return lastAttemptAt + pref.minutes * 60000;
}

// A time of day; with the date when it is not today (a tab left open overnight).
export function formatClock(value, now = new Date()) {
  if (value === null || value === undefined || value === "") return "";
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return "";
  const time = dt.toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", second: "2-digit" });
  return dt.toDateString() === now.toDateString() ? time : `${dt.toLocaleDateString("en-PH", { month: "short", day: "numeric" })}, ${time}`;
}

// After a failed refresh the figures on screen are kept only when they are
// exactly the selected company, branch and period (otherwise: no figures).
export function keepFiguresAfterFailure(data, scope) {
  const m = data?.meta;
  if (!m || !scope) return false;
  return String(m.companyId) === String(scope.companyId) && (m.requestedBranch || "") === (scope.branch || "") && m.from === scope.from && m.to === scope.to;
}

// The data-status line under the welcome title. Never says "live" or
// "real-time": the figures change only when they are fetched again.
//   kind: loading | refreshing | updated | failed | stale | idle
export function freshnessState({ status, summary, refreshError, pref, lastAttemptAt }) {
  const auto = pref?.enabled ? `Auto-refresh every ${pref.minutes} min` : "Auto-refresh off";
  const next = nextRefreshAt(pref, lastAttemptAt);
  const updated = summary?.meta?.generatedAt ? formatClock(summary.meta.generatedAt) : "";
  if (status === "loading") return { kind: summary ? "refreshing" : "loading", text: summary ? "Refreshing..." : "Loading...", auto, next: null };
  if (status === "error") return { kind: "failed", text: "Last refresh failed - no figures loaded", auto, next };
  if (!summary) return { kind: "idle", text: "", auto, next: null };
  if (refreshError) return { kind: "stale", text: `Last refresh failed at ${formatClock(refreshError.at)} - showing figures updated at ${updated}`, auto, next };
  return { kind: "updated", text: `Updated at ${updated}`, auto, next };
}

export function readUserLayout(storage, userId, libraryIds, defaults) {
  const keys = storageKeys(userId);
  const saved = keys ? readJson(storage, keys.layout) : null;
  return sanitizeLayout(saved ?? defaults, libraryIds, defaults);
}

export function writeUserLayout(storage, userId, ids) {
  const keys = storageKeys(userId);
  return keys ? writeJson(storage, keys.layout, ids) : false;
}

export function readUserPeriod(storage, userId, today, fallback = "month") {
  const keys = storageKeys(userId);
  const saved = keys ? readJson(storage, keys.period) : null;
  if (saved?.preset === "custom" && !validateRange(saved)) return { preset: "custom", from: saved.from, to: saved.to };
  const preset = PRESETS.some((p) => p.id === saved?.preset && p.id !== "custom") ? saved.preset : fallback;
  return { preset, ...presetRange(preset, today) };
}

export function writeUserPeriod(storage, userId, period) {
  const keys = storageKeys(userId);
  if (!keys) return false;
  return writeJson(storage, keys.period, period.preset === "custom" ? { preset: "custom", from: period.from, to: period.to } : { preset: period.preset });
}

// ---------------------------------------------------------------------------
// Navigation permissions. The page a link opens enforces its own access on
// the server; the dashboard only hides links the user could not use. Until
// permissions are known every link is hidden (fail closed).

export const PATH_PERMISSIONS = {
  "/transactions/invoice": ["TRANSACTIONS.INVOICE", "CREATE"],
  "/transactions/apv": ["TRANSACTIONS.APV", "VIEW"],
  "/transactions/rfp": ["TRANSACTIONS.RFP", "VIEW"],
  "/coa": ["FILESETUP.COA", "VIEW"],
  "/general-libraries": ["FILESETUP.GENLIB", "VIEW"],
  "/report-sections": ["FILESETUP.REPORT_SECTIONS", "VIEW"],
  "/reports/trial-balance": ["REPORTS.FINANCIAL", "VIEW"],
  "/reports/income-statement": ["REPORTS.FINANCIAL", "VIEW"],
  "/reports/balance-sheet": ["REPORTS.FINANCIAL", "VIEW"],
  "/reports/account-analysis": ["REPORTS.FINANCIAL", "VIEW"],
  "/reports/ar-aging": ["REPORTS.AR", "VIEW"],
  "/reports/ap-aging": ["REPORTS.AP", "VIEW"],
  "/reports/bank-reconciliation": ["REPORTS.BANK_RECONCILIATION", "VIEW"],
  // Test Case 1 A1: the header Settings shortcut opens the existing User
  // Settings page (same permission as its sidebar entry, pathPermissionMap).
  "/admin/user-settings": ["ADMIN.USER_SETTINGS", "VIEW"],
  // Test Case 1 A2.1: panel links (same rules as their sidebar entries)
  "/reports/daily-cash-position": ["REPORTS.FINANCIAL", "VIEW"],
  "/admin/audit-logs": ["ADMIN.AUDIT_LOGS", "VIEW"],
};

// The header Settings shortcut's destination - an existing page, never a new one.
export const SETTINGS_PATH = "/admin/user-settings";

// From the GET /api/me/permissions body: { user: { roleCode }, permissions: [{ moduleKey, action, granted }] }.
export function accessFromMe(me) {
  const granted = new Set();
  for (const p of me?.permissions || []) if (p?.granted) granted.add(`${p.moduleKey}.${p.action}`);
  return { ready: true, superAdmin: me?.user?.roleCode === "SUPER_ADMIN", granted };
}

// Test Case 1 A1 (DB-02 / DB-20): who is signed in and their EFFECTIVE role,
// exactly as GET /api/me/permissions reports it - the role's own name from the
// roles table (never a hard-coded label; the code only when it has no name)
// and whether individual permission overrides change what the role grants.
export function profileFromMe(me) {
  const u = me?.user || {};
  const username = String(u.username || "").trim();
  const roleName = String(u.roleName || "").trim() || String(u.roleCode || "").trim();
  const customAccess = (me?.permissions || []).some((p) => p?.source === "override");
  return { username, roleName, roleCode: u.roleCode || "", customAccess };
}

// Test Case 1 A1 (DB-19): a summary is shown only for the company currently
// selected - figures of the previous company are never rendered under the new
// company's name while its branches / figures are still loading.
export function summaryForCompany(data, companyId) {
  if (!data || !companyId) return null;
  return String(data?.meta?.companyId) === String(companyId) ? data : null;
}

export function canOpen(access, path) {
  if (!access?.ready) return false;
  if (access.superAdmin) return true;
  const base = String(path || "").split("?")[0];
  const rule = PATH_PERMISSIONS[base];
  if (!rule) return false;
  return access.granted.has(`${rule[0]}.${rule[1]}`);
}

// ---------------------------------------------------------------------------
// Bank & Cash Accounts list: client-side search over the summary rows already
// on screen (no extra request). The search box appears only above the
// threshold; at or below it the list is shown as is.

export const BANK_SEARCH_THRESHOLD = 6;

export function bankAccountsSearchable(accounts) {
  return Array.isArray(accounts) && accounts.length > BANK_SEARCH_THRESHOLD;
}

const BANK_SEARCH_FIELDS = ["name", "bankName", "bankCode", "accountNoLast4", "coaCode", "coaTitle"];

// Case-insensitive substring match on account name, bank name, bank code,
// last 4 digits of the account number, GL code and GL title. A blank query
// returns the list unchanged; the order is never changed.
export function filterBankAccounts(accounts, query) {
  const list = Array.isArray(accounts) ? accounts : [];
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return list;
  return list.filter((a) =>
    BANK_SEARCH_FIELDS.some((f) => a?.[f] !== null && a?.[f] !== undefined && String(a[f]).toLowerCase().includes(q))
  );
}

// ---------------------------------------------------------------------------
// Multi-Branch: company + branch context of the Dashboard.
//
// Company: when the signed-in user can reach exactly ONE company (any role,
// Super Admin included - e.g. the ALAS deployment) it is chosen automatically
// and shown, never "Select a company". Several companies keep the chooser.
export function dashboardCompanyChoice({ companies = [], current = "" } = {}) {
  const list = Array.isArray(companies) ? companies : [];
  if (current && list.some((c) => String(c.id) === String(current))) return String(current);
  return list.length === 1 ? String(list[0].id) : "";
}

export function dashboardCompanyLocked({ companies = [] } = {}) {
  return Array.isArray(companies) && companies.length === 1;
}

// Branch: the options come from GET /api/branch-scope/branches through the
// report selector's own rules (pages/REPORTS/reportBranch.mjs). Keep the user's
// current choice while it is still offered, otherwise the default option.
export function dashboardBranchChoice(options = [], current = "") {
  const list = Array.isArray(options) ? options : [];
  if (current && list.some((o) => o.value === String(current))) return String(current);
  return list.length ? list[0].value : "";
}

// GET /api/dashboard/summary query (the server re-authorizes `branch`).
export function dashboardSummaryQuery({ companyId, from, to, branch }) {
  const q = { companyId: String(companyId), from, to };
  if (branch) q.branch = String(branch);
  return new URLSearchParams(q).toString();
}

// Test Case 1 A5 (DB-16): GET /api/dashboard/export. Only the scope of the
// summary on screen - company, period, branch - and the format; the server
// rebuilds every figure. Unsupported formats (PDF, Power BI) are not offered.
export const EXPORT_FORMATS = [
  { id: "csv", label: "CSV (.csv)" },
  { id: "xlsx", label: "Excel (.xlsx)" },
];

export function dashboardExportQuery({ companyId, from, to, branch, format }) {
  if (!EXPORT_FORMATS.some((f) => f.id === format)) return "";
  const q = new URLSearchParams(dashboardSummaryQuery({ companyId, from, to, branch }));
  q.set("format", format);
  return q.toString();
}

// The file name the server chose (Content-Disposition), reduced to a safe
// plain name; the fallback when the header is missing or unusable.
export function exportFilename(contentDisposition, fallback) {
  const m = /filename="?([^";]+)"?/i.exec(String(contentDisposition || ""));
  const name = m ? m[1].trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.(csv|xlsx)$/.test(name) ? name : fallback;
}

// The scope an export is for: the summary on screen. An export started for one
// scope is stale (discarded) once the company, branch or period changes.
export function exportScope(summary) {
  const m = summary?.meta;
  if (!m?.companyId || !m.from || !m.to) return null;
  return { companyId: String(m.companyId), from: m.from, to: m.to, branch: m.requestedBranch || "" };
}

export function sameExportScope(a, b) {
  return !!a && !!b && a.companyId === b.companyId && a.from === b.from && a.to === b.to && a.branch === b.branch;
}

// Dashboard greeting: always the account's USERNAME (login identity), from the
// server when known, else the saved session. Never the e-mail or full name.
export function greetingName({ serverUsername = "", sessionUser = null } = {}) {
  const fromServer = typeof serverUsername === "string" ? serverUsername.trim() : "";
  if (fromServer) return fromServer;
  const fromSession = typeof sessionUser?.username === "string" ? sessionUser.username.trim() : "";
  return fromSession;
}

// ---------------------------------------------------------------------------
// Test Case 1 A2 (DB-04 / DB-05): month-to-date / year-to-date comparison
// display. The figures and the variance (amount, percent, direction) come
// from the server (services/dashboardKpiService.js); these helpers only
// format them. A missing percent means the prior figure was zero.

// tone: for these income figures a higher value is better.
export function varianceDisplay(v, currency) {
  if (!v || typeof v.amount !== "number") return { arrow: "", tone: "neutral", amountText: "-", percentText: "", label: "No comparison" };
  const sign = v.amount > 0 ? "+" : "";
  const amountText = `${sign}${formatMoney(v.amount, currency)}`;
  const percentText = v.percent === null || v.percent === undefined ? "n/a" : `${v.percent > 0 ? "+" : ""}${v.percent.toFixed(2)}%`;
  const arrow = v.direction === "up" ? "▲" : v.direction === "down" ? "▼" : "▬";
  const tone = v.direction === "up" ? "positive" : v.direction === "down" ? "negative" : "neutral";
  const word = v.direction === "up" ? "Up" : v.direction === "down" ? "Down" : "No change";
  const label = v.percent === null || v.percent === undefined
    ? `${word} ${formatMoney(Math.abs(v.amount), currency)} - no percentage, the prior period is zero`
    : `${word} ${formatMoney(Math.abs(v.amount), currency)} (${Math.abs(v.percent).toFixed(2)}%)`;
  return { arrow, tone, amountText, percentText, label };
}

// Drill-down: the Income Statement for exactly the KPI's dates and company
// (pages/REPORTS/IncomeStatement.jsx reads these parameters).
export function incomeStatementLink({ from, to, companyId }) {
  const params = new URLSearchParams();
  if (DATE_ONLY.test(String(from || ""))) params.set("from", from);
  if (DATE_ONLY.test(String(to || ""))) params.set("to", to);
  if (/^[1-9]\d*$/.test(String(companyId ?? "").trim())) params.set("companyId", String(companyId).trim());
  const qs = params.toString();
  return qs ? `/reports/income-statement?${qs}` : "/reports/income-statement";
}
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// Sparkline geometry for the monthly revenue trend: two series on one scale
// (0 .. the largest absolute value), x spread evenly. Returns SVG point lists.
export function sparklinePoints(trend, { width = 100, height = 32, pad = 2 } = {}) {
  const rows = Array.isArray(trend) ? trend : [];
  if (!rows.length) return { current: "", prior: "", max: 0 };
  const values = rows.flatMap((r) => [Number(r.revenue) || 0, Number(r.priorRevenue) || 0]);
  const max = Math.max(...values.map((v) => Math.abs(v)), 0);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const x = (i) => (rows.length === 1 ? width / 2 : pad + (i * (width - pad * 2)) / (rows.length - 1));
  const y = (v) => pad + (height - pad * 2) * (1 - (v - min) / span);
  const line = (key) => rows.map((r, i) => `${x(i).toFixed(2)},${y(Number(r[key]) || 0).toFixed(2)}`).join(" ");
  return { current: line("revenue"), prior: line("priorRevenue"), max };
}

// ---------------------------------------------------------------------------
// Test Case 1 A2.1 (dashboard design reference): chart geometry and display
// helpers for the redesigned panels. Display arithmetic on server figures
// only - shares of a total, running balances, scales - never an accounting
// rule.

// Change of a figure against a reference value, with the SAME rule the
// server applies to the KPI comparisons (services/dashboardKpiService
// variance): percent of |reference|, no percent when the reference is zero.
export function changeFrom(current, reference) {
  const c = Math.round((Number(current) || 0) * 100) / 100;
  const r = Math.round((Number(reference) || 0) * 100) / 100;
  const amount = Math.round((c - r) * 100) / 100;
  return {
    amount,
    percent: Math.abs(r) < 0.005 ? null : Math.round((amount / Math.abs(r)) * 10000) / 100,
    direction: Math.abs(amount) < 0.005 ? "flat" : amount > 0 ? "up" : "down",
  };
}

// For costs a decrease is the good direction (green), an increase red.
export function invertTone(display) {
  if (!display) return display;
  const tone = display.tone === "positive" ? "negative" : display.tone === "negative" ? "positive" : display.tone;
  return { ...display, tone };
}

// Bank balance after each chart bucket: opening + cumulative (in - out).
export function runningBalances(opening, series) {
  let bal = Number(opening) || 0;
  return (Array.isArray(series) ? series : []).map((s) => {
    bal = Math.round((bal + (Number(s.inflows) || 0) - (Number(s.outflows) || 0)) * 100) / 100;
    return bal;
  });
}

// Shares of a total for donut charts: positive parts only; the last share
// absorbs rounding so the shares add up to exactly 100.
export function shares(items, key = "amount") {
  const rows = (Array.isArray(items) ? items : []).filter((x) => Number(x[key]) > 0);
  const total = rows.reduce((s, x) => s + Number(x[key]), 0);
  if (total <= 0) return { total: 0, rows: [] };
  let used = 0;
  const out = rows.map((x, i) => {
    const pct = i === rows.length - 1 ? Math.round((100 - used) * 10) / 10 : Math.round((Number(x[key]) / total) * 1000) / 10;
    used = Math.round((used + pct) * 10) / 10;
    return { ...x, share: pct };
  });
  return { total: Math.round(total * 100) / 100, rows: out };
}

// Donut arcs (SVG circle stroke-dasharray / dashoffset) for share rows.
export function donutArcs(shareRows, radius = 40) {
  const c = 2 * Math.PI * radius;
  let offset = 0;
  return (shareRows || []).map((r) => {
    const len = (Number(r.share) / 100) * c;
    const arc = { dash: `${len.toFixed(2)} ${(c - len).toFixed(2)}`, offset: (-offset).toFixed(2) };
    offset += len;
    return arc;
  });
}

// A "nice" axis for values 0..max: up to 4 ticks at round steps.
export function niceTicks(maxValue, count = 4) {
  const max = Math.max(Number(maxValue) || 0, 0);
  if (max === 0) return { max: 1, ticks: [0] };
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) || 10 * pow;
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
  return { max: top, ticks };
}

// "5 minutes ago" for an ISO timestamp (falls back to the date).
export function relativeTime(iso, now = new Date()) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const sec = Math.round((now.getTime() - t.getTime()) / 1000);
  if (sec < 60) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day} day${day === 1 ? "" : "s"} ago`;
  return formatDate(String(iso).slice(0, 10));
}

export function initials(name) {
  const parts = String(name || "").replace(/[^A-Za-z0-9 ._-]/g, " ").split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

// ---------------------------------------------------------------------------
// Test Case 1 A4 (DB-06 / DB-07): AR / AP aging drill-down. Opens the AR or
// AP Aging report for the dashboard's company and as-of date, optionally one
// bucket (pages/REPORTS/agingDeepLink.mjs reads these). The branch is the
// shared active branch, which the report pages already follow.
export const AGING_BUCKETS = ["current", "days1to30", "days31to60", "days61to90", "over90"];

export function agingReportLink({ kind, asOf, bucket, companyId }) {
  const path = kind === "AP" ? "/reports/ap-aging" : "/reports/ar-aging";
  const params = new URLSearchParams();
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(asOf || ""))) params.set("asOf", asOf);
  if (AGING_BUCKETS.includes(bucket)) params.set("bucket", bucket);
  if (/^[1-9]\d*$/.test(String(companyId ?? "").trim())) params.set("companyId", String(companyId).trim());
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

// ---- Test Case 1 Dashboard visual correction: the owner's reference -------
// arrangement (TEST CASE 1.docx p.15, 1536x1024) as a RENDER template only.
// It is used when the system default layout is on screen (no named layout,
// not customizing, the system default's widgets and widths): four KPI cards;
// Revenue Trend / Revenue Breakdown / Expenses Summary (554 / 383 / 313);
// below, a left block (AR + AP, then Bank & Cash Movement + Year to Year) and
// an independent 348px right column (Bank Accounts above Recent Activities).
// Nothing is stored: saved and customized layouts keep the 12-column flow
// exactly as before, and a user's saved default is never replaced.
export const REFERENCE_TEMPLATE = {
  kpis: ["revenueMtd", "revenueYtd", "netIncomeYtd", "cashPosition"],
  analytics: ["revenueTrend", "revenueBreakdown", "expenseSummary"],
  lowerTop: ["receivables", "payables"],
  lowerBottom: ["cashFlowChart", "yearComparison"],
  right: ["bankAccounts", "recentActivity"],
};

export function referenceTemplateActive({ layout, defaults, customizing, activeLayoutId }) {
  if (customizing) return false;
  if (activeLayoutId !== null && activeLayoutId !== undefined) return false;
  return sameLayout(layout, defaults);
}

// The widgets of each template region, in order; null when a region widget is
// missing (then the flow layout is used).
export function referenceRegions(widgets) {
  const byId = new Map((Array.isArray(widgets) ? widgets : []).map((w) => [w.widget?.id ?? w.id, w]));
  const out = {};
  for (const [region, ids] of Object.entries(REFERENCE_TEMPLATE)) {
    out[region] = ids.map((id) => byId.get(id));
    if (out[region].some((x) => !x)) return null;
  }
  const used = Object.values(REFERENCE_TEMPLATE).flat();
  if (byId.size !== used.length) return null;
  return out;
}
