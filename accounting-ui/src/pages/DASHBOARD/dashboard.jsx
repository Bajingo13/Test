import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import { createRequestGuard } from "../../utils/trialBalanceCompany.mjs";
import { branchOptions } from "../REPORTS/reportBranch.mjs";
import { useActiveBranch } from "../../context/ActiveBranchContext";
import { labelFor, reportScope } from "../../utils/activeBranch.mjs";
import { accountAnalysisLink } from "../../utils/accountAnalysisCompany.mjs";
import {
  PRESETS,
  accessFromMe,
  activityVerb,
  canOpen,
  bucketLabel,
  cashOutlook,
  dashboardBranchChoice,
  dashboardCompanyChoice,
  dashboardCompanyLocked,
  dashboardSummaryQuery,
  greetingName,
  financialIndicators,
  formatCompact,
  formatDate,
  formatDateTime,
  formatMoney,
  hasSeriesData,
  periodText,
  presetRange,
  profileFromMe,
  SETTINGS_PATH,
  varianceDisplay,
  incomeStatementLink,
  sparklinePoints,
  summaryForCompany,
  readUserCompany,
  writeUserCompany,
  readUserPeriod,
  sectionState,
  seriesMax,
  summaryLines,
  todayLocal,
  validateRange,
  writeUserPeriod,
  initials,
  exportScope,
  sameExportScope,
  REFRESH_INTERVALS,
  formatClock,
  freshnessState,
  keepFiguresAfterFailure,
  nextRefreshAt,
  readUserRefresh,
  refreshChoice,
  refreshFromChoice,
  writeUserRefresh,
  SIZE_LABELS,
  defaultLayout,
  moveToIndex,
  dropIndex,
  nearestSize,
  readUserCompanyLayout,
  readBrowserLayoutMeta,
  importableBrowserLayout,
  sameLayout,
  widgetSizes,
  writeUserCompanyLayout,
  referenceTemplateActive,
  referenceRegions,
} from "../../utils/dashboardModel.mjs";
import {
  Activity,
  ArrowLeftRight,
  CalendarDays,
  ChartColumn,
  ChartLine,
  ChartPie,
  CreditCard,
  HandCoins,
  Landmark,
  LayoutDashboard,
  MoreHorizontal,
  Plus,
  Receipt,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  GripVertical,
  MoveHorizontal,
  Timer,
  TrendingUp,
  Wallet,
  Building2,
} from "lucide-react";
import {
  ActivityPanel,
  AgingPanel,
  BankAccountsPanel,
  CashFlowPanel,
  CashPositionCard,
  ExpenseSummaryPanel,
  NetIncomeYtdCard,
  RevenueBreakdownPanel,
  RevenueMtdCard,
  RevenueTrendPanel,
  RevenueYtdCard,
  YearComparisonPanel,
} from "./DashboardPanels";
import { DashboardExportMenu, DashboardExportStatus, useDashboardExport } from "./DashboardExport";
import { layoutErrorText, useSavedLayouts } from "./DashboardLayouts";
import { CreditsPeriod, DeveloperCreditsDialog } from "./DeveloperCredits";
import { useHeaderPortal } from "../../components/layout/HeaderSlots";
import "./Dashboard.css";

// The Dashboard is a VIEW of the accounting system: every figure below is
// read from GET /api/dashboard/summary, which reuses the report services
// (Income Statement, Balance Sheet, Daily Cash Position, AR / AP Aging,
// Audit Logs) for the selected company and period. Nothing is estimated or
// filled in here: no data shows an empty state, a failed request shows an
// error - never a zero.

const API_URL = import.meta.env.VITE_API_URL || "";

// Test Case 1 A2.1: the default layout follows the approved dashboard design
// reference - four KPI cards; revenue trend / revenue breakdown / expense
// summary; AR / AP / bank accounts; cash flow / year-to-year / recent
// activities - on a 12-column grid (span = columns at desktop width). kpi /
// frame "none" widgets are self-contained cards without a title bar.
const WIDGET_LIBRARY = [
  { id: "revenueMtd", title: "Revenue This Month", category: "Income Statement · vs last month", span: 3, kind: "kpi", icon: TrendingUp },
  { id: "revenueYtd", title: "Revenue Year to Date", category: "Income Statement · vs last year", span: 3, kind: "kpi", icon: CalendarDays },
  { id: "netIncomeYtd", title: "Net Income (YTD)", category: "Income Statement · vs last year", span: 3, kind: "kpi", icon: ChartPie },
  { id: "cashPosition", title: "Total Cash Position", category: "Bank & cash accounts · vs start of period", span: 3, kind: "kpi", icon: Wallet },
  { id: "revenueTrend", title: "Monthly Revenue Trend", category: "Income Statement · this year vs last year", span: 5, icon: ChartLine },
  { id: "revenueBreakdown", title: "Revenue Breakdown", category: "Income Statement · year to date by Group Code", span: 3, icon: ChartPie },
  // Test Case 1 A3 (DB-09): expense analytics - month / year to date, by section or account group, trend
  { id: "expenseSummary", title: "Expenses Summary", category: "Income Statement · expense analytics", span: 4, icon: Receipt },
  { id: "receivables", title: "Accounts Receivable (AR)", category: "AR Aging", span: 4, icon: HandCoins },
  { id: "payables", title: "Accounts Payable (AP)", category: "AP Aging", span: 4, icon: CreditCard },
  { id: "bankAccounts", title: "Bank Accounts", category: "COA: BANK / CASH", span: 4, icon: Landmark },
  // Test Case 1 A9 (DB-10): bank and cash movement - not a classified cash flow statement
  { id: "cashFlowChart", title: "Bank & Cash Movement", category: "Bank & cash GL accounts · not a cash flow statement", span: 4, icon: ArrowLeftRight },
  { id: "yearComparison", title: "Year to Year Comparison", category: "Income Statement · monthly revenue", span: 4, icon: ChartColumn },
  { id: "recentActivity", title: "Recent Activities", category: "Latest company activity · not limited to the period", span: 4, icon: Activity },
  // more widgets (Widget Library)
  { id: "aiAssistant", title: "Accounting Summary", category: "Overview", span: 12, kind: "hero", icon: LayoutDashboard },
  { id: "revenue", title: "Revenue Detail", category: "Income Statement · month and year to date", span: 6, icon: TrendingUp },
  { id: "profit", title: "Net Profit", category: "Income Statement · gross profit and net income", span: 6, icon: ChartPie },
  { id: "cashForecast", title: "Cash Outlook", category: "Cash", span: 4, icon: Wallet },
  { id: "revenueChart", title: "Revenue Overview", category: "Income Statement", span: 8, icon: ChartColumn },
  { id: "accountOverview", title: "Account Overview", category: "Balance Sheet", span: 4, icon: Building2 },
  { id: "topCustomers", title: "Top Customers", category: "AR Aging", span: 6, icon: HandCoins },
  { id: "financialHealth", title: "Financial Indicators", category: "Ratios", span: 6, icon: Activity },
  { id: "aiAlerts", title: "Accounting Alerts", category: "Warnings", span: 6, icon: Activity },
  { id: "quickActions", title: "Quick Actions", category: "Shortcuts", span: 6, icon: LayoutDashboard },
  { id: "recentTransactions", title: "Recent Transactions", category: "Latest records · not limited to the period", span: 12, icon: Receipt },
  { id: "systemStatus", title: "System Status", category: "System", span: 6, icon: Settings },
];

const DEFAULT_WIDGETS = [
  "revenueMtd",
  "revenueYtd",
  "netIncomeYtd",
  "cashPosition",
  "revenueTrend",
  "revenueBreakdown",
  "expenseSummary",
  "receivables",
  "payables",
  "bankAccounts",
  "cashFlowChart",
  "yearComparison",
  "recentActivity",
];
// Test Case 1 A7: the system default layout (order and widths)
const DEFAULT_LAYOUT = defaultLayout(WIDGET_LIBRARY, DEFAULT_WIDGETS);

// The browser's localStorage, or null where it is unavailable (the
// dashboard then still works for this visit, without saving).
function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// The signed-in user from the session saved at login - only a first guess
// so the layout appears at once; /api/me/permissions confirms it.
function sessionUser() {
  try {
    return JSON.parse(browserStorage()?.getItem("user") || "null");
  } catch {
    return null;
  }
}

// Greeting identity: the USERNAME - the server's (from /api/me/permissions)
// once known, the saved session's until then. Never the e-mail or full name.
function currentUsername(serverUsername) {
  return greetingName({ serverUsername, sessionUser: sessionUser() });
}

// Test Case 1 A2.1: cards like the design reference - an icon and a title, no
// edit buttons. "Customize Dashboard" (customizing) reveals the real layout
// controls and each widget's data source.
// Test Case 1 A7 (DB-12 / DB-13): in customize mode each widget has
//   - a grip handle: drag it (native drag and drop) onto another widget, or
//     focus it and use the arrow keys / Home / End to move the widget;
//   - Move earlier / later buttons (work on touch screens too);
//   - a width handle (slider): drag it, or use the arrow keys, to step through
//     the widget's validated sizes - hidden on phones, where it has no effect;
//   - Remove.
function WidgetFrame({ widget, span, index, count, children, onRemove, onMove, onResize, drag, customizing, template = false }) {
  const Icon = widget.icon;
  const ref = useRef(null);
  // Reference template (fixed heights): a body taller than its card scrolls
  // inside the card and is then a named, focusable region (keyboard scroll).
  const bodyRef = useRef(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const scrollable = /auto|scroll/.test(getComputedStyle(el).overflowY);
    const next = template && scrollable && el.scrollHeight > el.clientHeight + 1;
    if (next !== scrolls) setScrolls(next);
  });
  useEffect(() => {
    const el = bodyRef.current;
    if (!template || !el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => setScrolls(/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [template]);
  const sizes = widgetSizes(widget);
  const title = widget.title;
  const onGripKey = (e) => {
    const to = { ArrowUp: index - 1, ArrowLeft: index - 1, ArrowDown: index + 1, ArrowRight: index + 1, Home: 0, End: count - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (to >= 0 && to < count && to !== index) onMove(to);
  };
  const onResizeKey = (e) => {
    const i = sizes.indexOf(span);
    const next = { ArrowRight: i + 1, ArrowUp: i + 1, ArrowLeft: i - 1, ArrowDown: i - 1, Home: 0, End: sizes.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const v = sizes[Math.max(0, Math.min(sizes.length - 1, next))];
    if (v !== span) onResize(v);
  };
  const onResizePointerDown = (e) => {
    if (e.button !== 0 || !ref.current?.parentElement) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const colWidth = ref.current.parentElement.getBoundingClientRect().width / 12;
    const startX = e.clientX;
    let current = span;
    handle.setPointerCapture?.(e.pointerId);
    const move = (ev) => {
      const v = nearestSize(sizes, span + (ev.clientX - startX) / colWidth);
      if (v !== null && v !== current) {
        current = v;
        onResize(v);
      }
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const dropProps = customizing && drag.id && drag.id !== widget.id
    ? {
        onDragOver: (e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const r = ref.current.getBoundingClientRect();
          drag.over(widget.id, e.clientX > r.left + r.width / 2);
        },
        onDrop: (e) => {
          e.preventDefault();
          const r = ref.current.getBoundingClientRect();
          drag.drop(widget.id, e.clientX > r.left + r.width / 2);
        },
      }
    : {};
  const controls = customizing ? (
    <div className="widget-controls dx-layout-controls">
      <button
        type="button"
        className="dx-grip"
        draggable
        data-testid={`dx-grip-${widget.id}`}
        aria-label={`Move ${title}, position ${index + 1} of ${count}. Drag, or use the arrow keys.`}
        title="Drag to move, or use the arrow keys"
        onKeyDown={onGripKey}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", widget.id);
          if (ref.current && e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(ref.current, 24, 24);
          drag.start(widget.id);
        }}
        onDragEnd={() => drag.end()}
      >
        <GripVertical size={16} aria-hidden="true" />
      </button>
      <button type="button" onClick={() => onMove(index - 1)} disabled={index === 0} title="Move earlier" aria-label={`Move ${title} earlier`}>↑</button>
      <button type="button" onClick={() => onMove(index + 1)} disabled={index === count - 1} title="Move later" aria-label={`Move ${title} later`}>↓</button>
      {sizes.length > 1 ? <span className="dx-size-label" data-testid={`dx-size-${widget.id}`}>{SIZE_LABELS[span]}</span> : null}
      <button type="button" onClick={onRemove} title="Remove" aria-label={`Remove ${title}`}>×</button>
    </div>
  ) : null;
  const kind = widget.kind || "panel";
  const dropClass = drag.overId === widget.id ? (drag.after ? " dx-drop-after" : " dx-drop-before") : "";
  return (
    <section
      ref={ref}
      className={`dashboard-widget dx-span-${span} dx-kind-${kind}${kind === "hero" ? " hero" : ""}${customizing ? " dx-customizing" : ""}${drag.id === widget.id ? " dx-dragging" : ""}${dropClass}${template ? ` dx-ref-item dx-ref-${widget.id}` : ""}`}
      aria-label={title}
      data-widget-id={widget.id}
      {...dropProps}
    >
      {customizing && sizes.length > 1 ? (
        <div
          className="dx-resize"
          role="slider"
          tabIndex={0}
          aria-label={`Width of ${title}`}
          aria-valuemin={sizes[0]}
          aria-valuemax={sizes[sizes.length - 1]}
          aria-valuenow={span}
          aria-valuetext={SIZE_LABELS[span]}
          title="Drag, or use the arrow keys, to change the width"
          data-testid={`dx-resize-${widget.id}`}
          onKeyDown={onResizeKey}
          onPointerDown={onResizePointerDown}
        >
          <MoveHorizontal size={14} aria-hidden="true" />
        </div>
      ) : null}
      {kind === "kpi" ? (
        controls ? <div className="widget-toolbar dx-kpi-toolbar">{controls}</div> : null
      ) : (
        <div className="widget-toolbar">
          <div className="widget-title">
            {Icon ? <span className="dx-title-icon" aria-hidden="true"><Icon size={18} strokeWidth={2.2} /></span> : null}
            <h3>{widget.title}</h3>
            {customizing ? <span className="dx-title-source">{widget.category}</span> : null}
          </div>
          {controls}
        </div>
      )}

      <div
        className="widget-body"
        ref={bodyRef}
        {...(scrolls ? { tabIndex: 0, role: "region", "aria-label": `${title} (scrolls)`, "data-scrolls": "true" } : {})}
      >
        {children}
      </div>
    </section>
  );
}

// Loading / error / no-permission states shared by every data widget.
function SectionGate({ state, onRetry, children }) {
  if (state.kind === "idle") return <p className="dash-state">Select a company to load the dashboard.</p>;
  if (state.kind === "branch") return <p className="dash-state">Select a branch to load this information.</p>;
  if (state.kind === "loading") return <p className="dash-state dash-loading" role="status">Loading...</p>;
  if (state.kind === "forbidden") return <p className="dash-state">You do not have permission to view this information.</p>;
  if (state.kind === "error") {
    return (
      <div className="dash-state dash-error" role="alert">
        <span>Unable to load data. Please try again.</span>
        {onRetry ? <button type="button" onClick={onRetry}>Retry</button> : null}
      </div>
    );
  }
  return <div className={state.stale ? "dash-stale" : undefined}>{children(state.data)}</div>;
}

// Height-capped list that scrolls inside its widget (cap set in Dashboard.css).
// While the content is taller than the cap it is a labelled, keyboard-focusable
// region, so rows below the fold can be reached with the arrow keys.
function ScrollRegion({ label, className, children }) {
  const ref = useRef(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const check = () => setOverflowing(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });
  const regionProps = overflowing ? { role: "region", "aria-label": label, tabIndex: 0 } : {};
  return (
    <div ref={ref} className={`dash-scroll-list ${className}`} {...regionProps}>
      {children}
    </div>
  );
}

export default function Dashboard() {
  const navigate = useNavigate();
  const [showLibrary, setShowLibrary] = useState(false);
  // Test Case 1 Phase A: the restored developer-credits popup (DeveloperCredits.jsx)
  const [showCredits, setShowCredits] = useState(false);
  const creditsTriggerRef = useRef(null);
  const closeCredits = useCallback(() => setShowCredits(false), []);
  const headerPortal = useHeaderPortal();
  // Test Case 1 A2.1 / A7: layout editing is a mode working on a DRAFT of the
  // saved layout - Save keeps it (this user + company, this browser), Cancel
  // discards it. layout / draft: [{ id, span }].
  const [layout, setLayout] = useState(() => DEFAULT_LAYOUT.map((x) => ({ ...x })));
  const [draft, setDraft] = useState(null);
  const customizing = draft !== null;
  const [layoutNote, setLayoutNote] = useState({ text: "", visible: false });
  const [dragState, setDragState] = useState({ id: null, overId: null, after: false });
  // Test Case 1 A1: the signed-in user and effective role, from /api/me/permissions.
  const [profile, setProfile] = useState({ status: "loading", username: "", roleName: "", roleCode: "", customAccess: false });
  // Layout and period are saved per user (see dashboardModel storageKeys).
  const [userId, setUserId] = useState(() => (sessionUser()?.id ? String(sessionUser().id) : ""));
  const userIdRef = useRef(userId);
  const [access, setAccess] = useState({ ready: false, superAdmin: false, granted: new Set() });

  const [period, setPeriod] = useState(() => readUserPeriod(browserStorage(), userId, todayLocal()));
  const [customDraft, setCustomDraft] = useState(() => ({ from: period.from, to: period.to }));
  const [customError, setCustomError] = useState("");
  // Test Case 1 A6 (DB-15): automatic refresh (per user, off by default), when the
  // last load attempt ended, and a refresh that failed while figures were shown.
  const [refreshPref, setRefreshPref] = useState(() => readUserRefresh(browserStorage(), userId));
  const [lastAttemptAt, setLastAttemptAt] = useState(0);
  const [refreshError, setRefreshError] = useState(null); // { at, message, key }

  const [companyState, setCompanyState] = useState({ status: "loading", companies: [], isSuperAdmin: false });
  const [companyId, setCompanyId] = useState("");
  const [signedInUsername, setSignedInUsername] = useState("");
  // System-wide Active Branch: the Dashboard's Branch selector IS the shared
  // active branch (context/ActiveBranchContext) - choosing one here scopes
  // every module, and the dashboard follows a choice made elsewhere. The
  // company chosen here tells the context which company's branches to load.
  // Options and value follow the report rules (reportScope): "All Branches"
  // only for users allowed to consolidate. The server re-checks every figure.
  const activeBranch = useActiveBranch();
  const headerCompanyRef = useRef(activeBranch.companyId);
  headerCompanyRef.current = activeBranch.companyId;
  const branchState = useMemo(() => {
    const ready = !!companyId && activeBranch.ready && String(activeBranch.companyId) === String(companyId);
    return {
      status: !companyId ? "idle" : ready ? "ready" : "loading",
      companyId: ready ? companyId : "",
      // the consolidated option is named for what it covers ("All Assigned
      // Branches" unless the user holds every branch)
      options: ready
        ? branchOptions({ branches: activeBranch.branches, canConsolidate: activeBranch.canConsolidate }).map((o) =>
            o.value === "ALL" && labelFor(activeBranch.options, "ALL") ? { ...o, label: labelFor(activeBranch.options, "ALL") } : o
          )
        : [],
    };
  }, [companyId, activeBranch.ready, activeBranch.companyId, activeBranch.branches, activeBranch.canConsolidate, activeBranch.options]);
  const branchScope = reportScope({ value: activeBranch.value, options: activeBranch.options, canConsolidate: activeBranch.canConsolidate });
  // A user who may not consolidate, with the aggregate selected, gets NO
  // branch: the dashboard waits for an explicit choice (nothing substituted).
  const branchNeeded = branchState.status === "ready" && branchScope.needsBranch;
  const branchValue = branchNeeded ? "" : branchState.options.some((o) => o.value === branchScope.param) ? branchScope.param : dashboardBranchChoice(branchState.options, "");
  const setBranchValue = (value) => activeBranch.requestChange(value);
  const [request, setRequest] = useState({ status: "idle", data: null, message: "" });
  const guard = useRef(createRequestGuard());
  const requestRef = useRef(request);
  requestRef.current = request;
  const scopeKey = `${companyId}|${branchValue}|${period.from}|${period.to}`;

  // The widgets on screen: the draft while customizing, else the saved layout.
  const shownLayout = draft || layout;
  const activeWidgets = useMemo(
    () => shownLayout.map((x) => ({ widget: WIDGET_LIBRARY.find((w) => w.id === x.id), span: x.span })).filter((x) => x.widget),
    [shownLayout]
  );
  const activeWidgetIds = shownLayout.map((x) => x.id);

  // Test Case 1 A7 (DB-19): the layout belongs to this user AND this company -
  // switching company (or user) loads that company's own layout and discards
  // an unsaved draft; nothing of another company's arrangement is reused.
  // Test Case 1 A8 (DB-14): named layouts saved to the account (server), per
  // user + company. The browser copy above is shown first and stays the
  // fallback; once the account's layouts load, its default layout is shown.
  const server = useSavedLayouts({ userId, companyId });
  const [activeLayoutId, setActiveLayoutId] = useState(null); // the named layout on screen (null: system default / browser copy)
  const [layoutForm, setLayoutForm] = useState(null); // { mode: "saveAs" | "rename" | "delete", name, makeDefault }
  const [layoutMsg, setLayoutMsg] = useState(null); // { tone: "error" | "ok", text, current? }
  const [importOffer, setImportOffer] = useState(null); // widgets of a browser-only layout the user may save to the account
  const [layoutBusy, setLayoutBusy] = useState(false);
  const appliedKey = useRef("");
  const activeSaved = server.layouts.find((l) => l.id === activeLayoutId) || null;
  // Test Case 1 Dashboard visual correction: the owner's reference arrangement
  // (TEST CASE 1 p.15) is drawn only for the system default layout - never for
  // a named / saved layout or while customizing (those keep the 12-column flow).
  const refRegions = referenceTemplateActive({ layout: shownLayout, defaults: DEFAULT_LAYOUT, customizing, activeLayoutId }) ? referenceRegions(activeWidgets) : null;
  // Saved layout / auto-refresh / export: in the "More options" popover so the
  // header shows the reference's Customize Dashboard / Refresh / Add Widget.
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef(null);
  const moreBtnRef = useRef(null);
  useEffect(() => {
    if (!moreOpen) return undefined;
    const onDown = (e) => { if (moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") { setMoreOpen(false); moreBtnRef.current?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [moreOpen]);

  useEffect(() => {
    setLayout(readUserCompanyLayout(browserStorage(), userId, companyId, WIDGET_LIBRARY, DEFAULT_LAYOUT));
    setDraft((d) => {
      if (d) setLayoutNote({ text: "Unsaved layout changes were discarded because the company changed.", visible: true });
      return null;
    });
    setShowLibrary(false);
    setActiveLayoutId(null);
    setLayoutForm(null);
    setLayoutMsg(null);
    setImportOffer(null);
    appliedKey.current = "";
  }, [userId, companyId]);

  // A8: once this user + company's saved layouts arrive, show the default one
  // (once per company load - picking another layout afterwards is the user's
  // choice). With none saved, a layout kept only in this browser is OFFERED
  // for saving to the account - never imported silently.
  useEffect(() => {
    const key = `${userId}|${companyId}`;
    if (!companyId || server.key !== key || server.status !== "ready" || appliedKey.current === key) return;
    appliedKey.current = key;
    const def = server.layouts.find((l) => l.isDefault);
    if (def) {
      showSavedLayout(def);
      setImportOffer(null);
    } else {
      setActiveLayoutId(null);
      setImportOffer(importableBrowserLayout(readBrowserLayoutMeta(browserStorage(), userId, companyId, WIDGET_LIBRARY), DEFAULT_LAYOUT));
    }
    // showSavedLayout only sets state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.key, server.status, server.layouts, userId, companyId]);

  // ---- company context (same rules as Trial Balance: one company is
  // automatic; Super Admin / several companies must choose) -------------
  const loadCompanies = useCallback(async () => {
    setCompanyState((s) => ({ ...s, status: "loading" }));
    setProfile((p) => ({ ...p, status: "loading" }));
    try {
      const [meRes, companiesRes] = await Promise.all([
        fetch(`${API_URL}/api/me/permissions`, { credentials: "include", headers: authHeaders() }),
        fetch(`${API_URL}/api/companies`, { credentials: "include", headers: authHeaders() }),
      ]);
      if (handleAuthError(meRes.status) || handleAuthError(companiesRes.status)) return;
      if (!meRes.ok || !companiesRes.ok) throw new Error("companies");
      const me = await meRes.json();
      const companies = await companiesRes.json();
      const list = Array.isArray(companies) ? companies : [];
      const isSuperAdmin = me?.user?.roleCode === "SUPER_ADMIN";
      setAccess(accessFromMe(me));
      setSignedInUsername(me?.user?.username || "");
      setProfile({ status: "ready", ...profileFromMe(me) });
      // The server's word on who is signed in wins over the saved session:
      // if they differ, show this user's own layout and period.
      const confirmedId = me?.user?.id ? String(me.user.id) : "";
      if (confirmedId !== userIdRef.current) {
        userIdRef.current = confirmedId;
        const storage = browserStorage();
        const nextPeriod = readUserPeriod(storage, confirmedId, todayLocal());
        setUserId(confirmedId);
        setRefreshPref(readUserRefresh(storage, confirmedId));
        setPeriod(nextPeriod);
        setCustomDraft({ from: nextPeriod.from, to: nextPeriod.to });
      }
      setCompanyState({ status: "ready", companies: list, isSuperAdmin });
      // Test Case 1 A1: the company this user last chose here is restored -
      // only if it is still among the companies the server allows them.
      // AB-RELEASE-04C: the company selected in the shared header comes first.
      setCompanyId((current) => dashboardCompanyChoice({ companies: list, current: current || headerCompanyRef.current || readUserCompany(browserStorage(), confirmedId) }));
    } catch {
      setCompanyState({ status: "error", companies: [], isSuperAdmin: false });
      setAccess({ ready: false, superAdmin: false, granted: new Set() });
      setProfile({ status: "error", username: "", roleName: "", roleCode: "", customAccess: false });
      setCompanyId("");
    }
  }, []);

  useEffect(() => {
    loadCompanies();
  }, [loadCompanies]);

  // ---- branch context: the shared Active Branch loads this company's
  // branches (GET /api/branch-scope/branches) ---------------------------
  const setActiveCompany = activeBranch.setCompanyId;
  useEffect(() => {
    // Test Case 1 A1 (DB-19): a company switch drops the previous company's
    // figures at once and cancels any response still in flight for it - the
    // new company's branches load first, and nothing of the old company is
    // shown meanwhile.
    guard.current.invalidate();
    setRequest({ status: companyId ? "loading" : "idle", data: null, message: "" });
    if (companyId) writeUserCompany(browserStorage(), userIdRef.current, companyId);
    setActiveCompany(companyId || "");
    // setActiveCompany is recreated with the context value; the company is the trigger
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  // ---- summary -------------------------------------------------------
  const loadSummary = useCallback(async () => {
    if (!companyId) {
      guard.current.invalidate();
      setRequest({ status: "idle", data: null, message: "" });
      return;
    }
    // Wait for this company's branch context, so the first request already
    // carries the selected branch.
    if (branchState.status !== "ready" || branchState.companyId !== companyId) return;
    const ticket = guard.current.next();
    if (branchNeeded) {
      setRequest({ status: "branch", data: null, message: branchScope.note });
      return;
    }
    // Keep showing the previous figures only while they belong to the same
    // company AND branch; a company or branch switch clears them first.
    setRequest((r) => ({
      status: "loading",
      data: r.data && String(r.data.meta.companyId) === String(companyId) && (r.data.meta.requestedBranch || "") === branchValue ? r.data : null,
      message: "",
    }));
    const qs = dashboardSummaryQuery({ companyId, from: period.from, to: period.to, branch: branchValue });
    const scope = { companyId, branch: branchValue, from: period.from, to: period.to };
    const key = `${companyId}|${branchValue}|${period.from}|${period.to}`;
    // Test Case 1 A6: a failed refresh keeps the figures on screen only when they
    // are this exact company / branch / period (marked as not refreshed);
    // otherwise nothing is shown. Either way the failure is stated.
    const fail = (message) => {
      const prev = requestRef.current.data;
      if (keepFiguresAfterFailure(prev, scope)) {
        setRequest({ status: "ready", data: prev, message: "" });
        setRefreshError({ at: Date.now(), message, key });
      } else {
        setRequest({ status: "error", data: null, message });
        setRefreshError(null);
      }
      setLastAttemptAt(Date.now());
    };
    try {
      const res = await fetch(`${API_URL}/api/dashboard/summary?${qs}`, { credentials: "include", headers: authHeaders() });
      if (handleAuthError(res.status)) return;
      const body = await res.json().catch(() => null);
      if (!guard.current.isCurrent(ticket)) return;
      if (!res.ok || !body?.sections) {
        fail(res.status < 500 && body?.message ? body.message : "Unable to load the dashboard.");
        return;
      }
      setRequest({ status: "ready", data: { ...body, meta: { ...body.meta, requestedBranch: branchValue } }, message: "" });
      setRefreshError(null);
      setLastAttemptAt(Date.now());
    } catch {
      if (guard.current.isCurrent(ticket)) fail("Unable to reach the server.");
    }
  }, [companyId, period.from, period.to, branchState, branchValue, branchNeeded, branchScope.note]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  // Test Case 1 A6 (DB-15): automatic refresh. One timer, due one interval after
  // the last attempt ENDED - so requests never overlap - and armed only while a
  // company's figures (or its error) are settled. Paused while the tab is
  // hidden (catches up when it is shown again). A company / branch / period
  // change re-runs loadSummary, whose request guard drops any older response.
  // Timer and listener are cleared on every change and on unmount.
  useEffect(() => {
    const due = nextRefreshAt(refreshPref, lastAttemptAt);
    if (due === null || !companyId || !(request.status === "ready" || request.status === "error")) return undefined;
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = null;
      if (document.visibilityState === "hidden") return;
      timer = setTimeout(() => loadSummary(), Math.max(due - Date.now(), 0));
    };
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [refreshPref, lastAttemptAt, companyId, request.status, loadSummary]);

  // leaving the dashboard: no late response is applied
  useEffect(() => {
    const g = guard.current;
    return () => g.invalidate();
  }, []);

  function chooseRefresh(value) {
    const next = refreshFromChoice(value, refreshPref);
    setRefreshPref(next);
    writeUserRefresh(browserStorage(), userId, next);
  }

  // ---- layout --------------------------------------------------------
  // Test Case 1 A7: every change edits the draft; nothing is stored until Save.
  function startCustomizing() {
    if (!companyId) return;
    setLayoutNote({ text: "", visible: false });
    setDraft((d) => d || layout.map((x) => ({ ...x })));
  }

  function updateDraft(fn) {
    setDraft((d) => fn(d || layout));
  }

  // A8: show a layout saved to the account (and keep this browser's copy of it
  // as the offline fallback - marked as a server copy, never re-offered for import)
  function showSavedLayout(l) {
    const widgets = l.widgets.map((x) => ({ ...x }));
    setLayout(widgets);
    setActiveLayoutId(l.id);
    writeUserCompanyLayout(browserStorage(), userId, companyId, widgets, WIDGET_LIBRARY, "server");
  }

  function finishCustomizing(widgets, text) {
    setLayout(widgets);
    setDraft(null);
    setShowLibrary(false);
    setLayoutForm(null);
    setLayoutMsg(null);
    setLayoutNote({ text, visible: true });
  }

  // A7 behaviour, kept for when the account's layouts cannot be reached
  function saveToBrowserOnly(prefix = "") {
    const saved = writeUserCompanyLayout(browserStorage(), userId, companyId, draft, WIDGET_LIBRARY);
    finishCustomizing(
      draft,
      `${prefix}${saved ? `Layout saved for ${company?.name || "this company"} in this browser only.` : "Layout applied for this visit only - this browser could not save it."}`
    );
  }

  const serverReady = server.status === "ready";

  async function saveCustomizing() {
    if (!draft || layoutBusy) return;
    if (!serverReady) {
      saveToBrowserOnly("Your account's saved layouts could not be reached - ");
      return;
    }
    if (!activeSaved) {
      setLayoutForm({ mode: "saveAs", name: server.layouts.length ? "" : "My layout", makeDefault: server.layouts.length === 0 });
      return;
    }
    setLayoutBusy(true);
    const r = await server.update(activeSaved.id, { version: activeSaved.version, widgets: draft });
    setLayoutBusy(false);
    if (r.ok) {
      writeUserCompanyLayout(browserStorage(), userId, companyId, r.data.widgets, WIDGET_LIBRARY, "server");
      finishCustomizing(r.data.widgets, `Saved "${r.data.name}" to your account.`);
    } else if (!r.dropped) {
      setLayoutMsg({ tone: "error", text: layoutErrorText(r), current: r.code === "LAYOUT_STALE" ? r.current : null });
    }
  }

  async function submitLayoutForm(e) {
    e.preventDefault();
    if (!layoutForm || layoutBusy) return;
    setLayoutBusy(true);
    let r;
    if (layoutForm.mode === "saveAs") {
      r = await server.create({ name: layoutForm.name, widgets: draft || layout, makeDefault: layoutForm.makeDefault === true });
      setLayoutBusy(false);
      if (r.ok) {
        setActiveLayoutId(r.data.id);
        setImportOffer(null);
        writeUserCompanyLayout(browserStorage(), userId, companyId, r.data.widgets, WIDGET_LIBRARY, "server");
        finishCustomizing(r.data.widgets, `Saved "${r.data.name}" to your account${r.data.isDefault ? " as your default layout" : ""}.`);
        return;
      }
    } else if (layoutForm.mode === "rename" && activeSaved) {
      r = await server.update(activeSaved.id, { version: activeSaved.version, name: layoutForm.name });
      setLayoutBusy(false);
      if (r.ok) {
        setLayoutForm(null);
        setLayoutMsg({ tone: "ok", text: `Renamed to "${r.data.name}".` });
        return;
      }
    } else if (layoutForm.mode === "delete" && activeSaved) {
      r = await server.remove(activeSaved.id, activeSaved.version);
      setLayoutBusy(false);
      if (r.ok) {
        const left = await server.reload();
        const next = (left || []).find((l) => l.isDefault);
        if (next) showSavedLayout(next);
        else setActiveLayoutId(null);
        finishCustomizing(next ? next.widgets : DEFAULT_LAYOUT.map((x) => ({ ...x })), `Deleted "${activeSaved.name}".${next ? ` Showing your default layout "${next.name}".` : " Showing the system default layout."}`);
        return;
      }
    } else {
      setLayoutBusy(false);
      return;
    }
    if (!r.dropped) setLayoutMsg({ tone: "error", text: layoutErrorText(r), current: r.code === "LAYOUT_STALE" ? r.current : null });
  }

  async function makeActiveDefault() {
    if (!activeSaved || layoutBusy) return;
    setLayoutBusy(true);
    const r = await server.setDefault(activeSaved.id);
    setLayoutBusy(false);
    setLayoutMsg(r.ok ? { tone: "ok", text: `"${r.data.name}" is now your default layout for ${company?.name || "this company"}.` } : r.dropped ? null : { tone: "error", text: layoutErrorText(r) });
  }

  // after a version conflict: take the latest saved version into the draft
  function loadLatest() {
    const cur = layoutMsg?.current;
    if (!cur) return;
    setDraft(cur.widgets.map((x) => ({ ...x })));
    setLayoutMsg({ tone: "ok", text: `Loaded the latest version of "${cur.name}" - your unsaved changes were replaced.` });
  }

  function pickLayout(value) {
    if (customizing) return;
    if (value === "system") {
      setLayout(DEFAULT_LAYOUT.map((x) => ({ ...x })));
      setActiveLayoutId(null);
      setLayoutNote({ text: "Showing the system default layout (your saved layouts are unchanged).", visible: true });
      return;
    }
    const l = server.layouts.find((x) => String(x.id) === String(value));
    if (l) {
      showSavedLayout(l);
      setLayoutNote({ text: `Showing "${l.name}".`, visible: false });
    }
  }

  async function importBrowserLayout() {
    if (!importOffer || layoutBusy) return;
    setLayoutBusy(true);
    const r = await server.create({ source: "browser-import", widgets: importOffer });
    setLayoutBusy(false);
    setImportOffer(null);
    if (r.ok) {
      showSavedLayout(r.data);
      setLayoutNote({ text: `Saved this browser's layout to your account as "${r.data.name}" - it now follows you to other devices.`, visible: true });
    } else if (r.code === "ALREADY_HAS_LAYOUTS") {
      const list = (await server.reload()) || [];
      const def = list.find((l) => l.isDefault);
      if (def) showSavedLayout(def);
      setLayoutNote({ text: "Your account already has saved layouts for this company - they were loaded and nothing was overwritten.", visible: true });
    } else if (!r.dropped) {
      setLayoutNote({ text: `The layout could not be saved to your account: ${layoutErrorText(r)}`, visible: true });
    }
  }

  function cancelCustomizing() {
    setDraft(null);
    setShowLibrary(false);
    setLayoutForm(null);
    setLayoutMsg(null);
    setLayoutNote({ text: "Layout changes discarded.", visible: true });
  }

  // A8: "Restore system default" - the system default layout into the draft
  // (Save or Save as new keeps it; saved layouts are not touched)
  function resetDraft() {
    updateDraft(() => DEFAULT_LAYOUT.map((x) => ({ ...x })));
    setLayoutNote({ text: "System default layout restored - save to keep it.", visible: false });
  }

  function toggleWidget(id) {
    const w = WIDGET_LIBRARY.find((x) => x.id === id);
    if (!w) return;
    updateDraft((d) => (d.some((x) => x.id === id) ? d.filter((x) => x.id !== id) : [...d, { id, span: w.span }]));
  }

  function moveWidget(id, to) {
    const list = draft || layout;
    const from = list.findIndex((x) => x.id === id);
    const target = Math.max(0, Math.min(list.length - 1, to));
    if (from < 0 || target === from) return;
    updateDraft((d) => moveToIndex(d, d.findIndex((x) => x.id === id), target));
    const title = WIDGET_LIBRARY.find((x) => x.id === id)?.title || id;
    setLayoutNote({ text: `${title} moved to position ${target + 1} of ${list.length}.`, visible: false });
  }

  function resizeWidget(id, span) {
    updateDraft((d) => d.map((x) => (x.id === id ? { ...x, span } : x)));
    const title = WIDGET_LIBRARY.find((x) => x.id === id)?.title || id;
    setLayoutNote({ text: `${title} width: ${SIZE_LABELS[span]}.`, visible: false });
  }

  // native drag and drop between widgets (desktop); the grip's keyboard and the
  // move buttons do the same everywhere
  const drag = {
    id: dragState.id,
    overId: dragState.overId,
    after: dragState.after,
    start: (id) => setDragState({ id, overId: null, after: false }),
    over: (overId, after) => setDragState((s) => (s.overId === overId && s.after === after ? s : { ...s, overId, after })),
    end: () => setDragState({ id: null, overId: null, after: false }),
    drop: (targetId, after) => {
      const dragId = dragState.id;
      setDragState({ id: null, overId: null, after: false });
      if (!dragId) return;
      const to = dropIndex(draft || layout, dragId, targetId, after);
      if (to >= 0) moveWidget(dragId, to);
    },
  };
  const layoutChanged = customizing && !sameLayout(draft, layout);
  // A8: what the picker shows - the named layout on screen, the system
  // default, or a layout that exists only in this browser
  const pickerValue = activeLayoutId ? String(activeLayoutId) : sameLayout(layout, DEFAULT_LAYOUT) ? "system" : "browser";

  // ---- period --------------------------------------------------------
  function choosePreset(preset) {
    if (preset === "custom") {
      setPeriod((p) => ({ ...p, preset: "custom" }));
      setCustomDraft({ from: period.from, to: period.to });
      setCustomError("");
      return;
    }
    const next = { preset, ...presetRange(preset, todayLocal()) };
    setPeriod(next);
    writeUserPeriod(browserStorage(), userId, next);
  }

  function applyCustom(e) {
    e.preventDefault();
    const problem = validateRange(customDraft);
    setCustomError(problem);
    if (problem) return;
    const next = { preset: "custom", from: customDraft.from, to: customDraft.to };
    setPeriod(next);
    writeUserPeriod(browserStorage(), userId, next);
  }

  // Only the selected company's figures, ever (DB-19).
  const summary = summaryForCompany(request.data, companyId);
  // Every widget reads through this guarded request: data of another company
  // is treated as "still loading" (never drawn), even for a single render.
  const shownRequest = request.data && !summary ? { ...request, status: "loading", data: null } : request;
  const currency = summary?.meta?.currency || null;
  const st = (key) => sectionState(shownRequest, key);
  const company = companyState.companies.find((c) => String(c.id) === String(companyId)) || null;
  const locked = companyState.status === "ready" && dashboardCompanyLocked(companyState);
  const branchOpts = branchState.companyId === companyId ? branchState.options : [];
  const branch = branchOpts.find((o) => o.value === branchValue) || null;
  // Test Case 1 A5 (DB-16): Export covers exactly the summary on screen, and
  // only while it is the company / branch / period selected - a switch cancels
  // an export in flight (no stale file).
  const shownScope = exportScope(summary);
  const liveScope = companyId ? { companyId: String(companyId), from: period.from, to: period.to, branch: branchValue } : null;
  const exportFor = sameExportScope(shownScope, liveScope) ? shownScope : null;
  const exporter = useDashboardExport(exportFor);
  // a background refresh of the same scope does not interrupt Export (the file
  // is generated from the server at download time anyway)
  const exportReady = !!exportFor && (request.status === "ready" || request.status === "loading");
  const shownRefreshError = refreshError && refreshError.key === scopeKey && summary ? refreshError : null;
  const fresh = freshnessState({ status: shownRequest.status, summary, refreshError: shownRefreshError, pref: refreshPref, lastAttemptAt });

  function renderWidget(id) {
    const props = { st, currency, navigate, retry: loadSummary, summary, request: shownRequest, access, signedInUsername };
    const icon = WIDGET_LIBRARY.find((w) => w.id === id)?.icon;
    switch (id) {
      // Test Case 1 A2.1 - the design reference panels (DashboardPanels.jsx)
      case "revenueMtd":
        return <RevenueMtdCard {...props} icon={icon} />;
      case "revenueYtd":
        return <RevenueYtdCard {...props} icon={icon} />;
      case "netIncomeYtd":
        return <NetIncomeYtdCard {...props} icon={icon} />;
      case "cashPosition":
        return <CashPositionCard {...props} icon={icon} />;
      case "revenueTrend":
        return <RevenueTrendPanel {...props} frame={refRegions ? { w: 540, h: 150 } : undefined} />;
      case "revenueBreakdown":
        return <RevenueBreakdownPanel {...props} />;
      case "expenseSummary":
        return <ExpenseSummaryPanel {...props} />;
      case "yearComparison":
        return <YearComparisonPanel {...props} frame={refRegions ? { w: 470, h: 130 } : undefined} />;
      case "aiAssistant":
        return <SummaryWidget {...props} />;
      case "revenue":
        return <RevenueWidget {...props} />;
      case "profit":
        return <ProfitWidget {...props} />;
      case "cashForecast":
        return <CashOutlookWidget {...props} />;
      case "revenueChart":
        return <RevenueChartWidget {...props} />;
      case "accountOverview":
        return <AccountOverviewWidget {...props} />;
      case "receivables":
        return <AgingPanel {...props} sectionKey="receivables" kind="AR" />;
      case "payables":
        return <AgingPanel {...props} sectionKey="payables" kind="AP" />;
      case "cashFlowChart":
        return <CashFlowPanel {...props} />;
      case "bankAccounts":
        return <BankAccountsPanel {...props} />;
      case "topCustomers":
        return <TopCustomersWidget {...props} />;
      case "financialHealth":
        return <IndicatorsWidget {...props} />;
      case "aiAlerts":
        return <AlertsWidget {...props} />;
      case "quickActions":
        return <QuickActionsWidget navigate={navigate} summary={summary} access={access} />;
      case "recentTransactions":
        return <RecentTransactionsWidget {...props} />;
      case "recentActivity":
        return <ActivityPanel {...props} />;
      case "systemStatus":
        return <SystemStatusWidget {...props} companyState={companyState} />;
      default:
        return null;
    }
  }

  // Test Case 1 Phase A: the Dashboard's own working header controls (company,
  // branch, period, Settings, signed-in user - unchanged A1 logic) are shown in
  // the ONE global header (components/layout/GlobalHeader.jsx) through its
  // slots; outside the app shell they render in the Dashboard's own header.
  const companyControl = (
    <div className="dash-company dx-field">
      <label htmlFor="dash-company"><Building2 size={15} aria-hidden="true" /> Company</label>
      {companyState.status === "error" ? (
        <span className="dash-inline-error" role="alert">
          Unable to load companies. <button type="button" onClick={loadCompanies}>Retry</button>
        </span>
      ) : locked ? (
        <strong id="dash-company">{company?.name || ""}</strong>
      ) : (
        <select id="dash-company" value={companyId} onChange={(e) => setCompanyId(e.target.value)} disabled={companyState.status !== "ready"}>
          <option value="">Select a company</option>
          {companyState.companies.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      )}
    </div>
  );
  const branchControl = branchOpts.length ? (
    <div className="dash-company dash-branch dx-field">
      <label htmlFor="dash-branch">Branch</label>
      {branchOpts.length > 1 ? (
        <select id="dash-branch" value={branchValue} onChange={(e) => setBranchValue(e.target.value)} aria-invalid={branchNeeded ? "true" : undefined}>
          {branchValue === "" ? <option value="" disabled>Select a branch...</option> : null}
          {branchOpts.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      ) : (
        <strong id="dash-branch">{branchOpts[0].label}</strong>
      )}
    </div>
  ) : null;
  const periodControl = (
    <div className="dx-field dx-period">
      <label htmlFor="dash-period"><CalendarDays size={15} aria-hidden="true" /> <span className="dash-sr-only">Period</span></label>
      <select id="dash-period" value={period.preset} onChange={(e) => choosePreset(e.target.value)}>
        {PRESETS.map((p) => (
          <option key={p.id} value={p.id}>{p.label}</option>
        ))}
      </select>
    </div>
  );
  const userControls = (
    <>
      {canOpen(access, SETTINGS_PATH) ? (
        <button type="button" onClick={() => navigate(SETTINGS_PATH)} data-testid="dash-settings" className="dx-icon-button" aria-label="Settings" title="Settings">
          <Settings size={18} aria-hidden="true" />
        </button>
      ) : null}

      {/* Test Case 1 A1 (DB-02 / DB-20): the signed-in user and the
          effective role exactly as the server reports them; Settings only
          for users who may open the existing User Settings page.
          Notifications and Support have no backend service, so no
          control is shown for them. */}
      <div className="dash-identity" role="group" aria-label="Signed-in user" data-testid="dash-identity">
        <span className="dx-avatar" aria-hidden="true">{initials(profile.username)}</span>
        <span className="dx-identity-text">
          {profile.status === "loading" ? (
            <span className="dash-identity-role" role="status">Loading your profile...</span>
          ) : profile.status === "error" ? (
            <span className="dash-identity-role" role="alert">
              Your profile could not be loaded.{" "}
              <button type="button" className="dash-identity-retry" onClick={loadCompanies}>Retry</button>
            </span>
          ) : (
            <>
              <span className="dash-identity-name" data-testid="dash-identity-name">{profile.username || "Unknown user"}</span>
              <span className="dash-identity-role" data-testid="dash-identity-role">
                Role: {profile.roleName || "No role assigned"}
                {profile.customAccess ? <span className="dash-identity-note"> · individual permission changes apply</span> : null}
              </span>
            </>
          )}
        </span>
      </div>
    </>
  );
  const headerStart = headerPortal("start", companyControl);
  const headerTools = headerPortal("tools", <>{branchControl}{periodControl}</>);
  const headerUser = headerPortal("user", userControls);
  const inGlobalHeader = !!(headerStart && headerTools && headerUser);

  // One widget card: the 12-column flow (saved / customized layouts, exactly
  // as before) or a reference-template card (template = true).
  const frame = ({ widget, span }, template) => {
    const index = activeWidgets.findIndex((x) => x.widget.id === widget.id);
    return (
      <WidgetFrame
        key={widget.id}
        widget={widget}
        span={span}
        index={index}
        count={activeWidgets.length}
        customizing={customizing}
        template={template}
        drag={drag}
        onRemove={() => {
          updateDraft((d) => d.filter((x) => x.id !== widget.id));
          setLayoutNote({ text: `${widget.title} removed - Save layout to keep the change.`, visible: false });
        }}
        onMove={(to) => moveWidget(widget.id, to)}
        onResize={(sz) => resizeWidget(widget.id, sz)}
      >
        {renderWidget(widget.id)}
      </WidgetFrame>
    );
  };

  return (
    <div className="dashboard-page">
      {/* Test Case 1 A2.1 / Phase A: company, branch, period, Settings and the
          signed-in user - in the global header when the app shell is present.
          No global search or notifications: there is no backend for either. */}
      {inGlobalHeader ? (
        <>
          {headerStart}
          {headerTools}
          {headerUser}
        </>
      ) : (
        <header className="dx-topbar" aria-label="Dashboard header">
          <div className="dx-topbar-left">{companyControl}</div>
          <div className="dx-topbar-right">
            {branchControl}
            {periodControl}
            {userControls}
          </div>
        </header>
      )}

      <section className="dx-welcome">
        <div className="dx-welcome-text">
          <div className="dx-welcome-title">
          <h1>{currentUsername(signedInUsername) ? `Welcome back, ${currentUsername(signedInUsername)}` : "Welcome back"}</h1>
          {/* the company / branch / period / data-status line sits beside the
              title (the reference has two header lines) */}
          <div className="ai-status-row dx-context">
            <span className="dash-context-company">{company ? `Company: ${company.name}` : companyState.status === "loading" ? "Loading companies..." : "No company selected"}</span>
            {company && branch ? <span className="dash-context-branch">{`Branch: ${branch.label}`}</span> : null}
            <span>{periodText(period.from, period.to)}</span>
            {/* Test Case 1 A6 (DB-15): data status - when the figures were last
                fetched, never "live" / "real-time" */}
            {fresh.kind !== "idle" ? (
              <span className={`dx-freshness dx-fresh-${fresh.kind}`} data-testid="dash-freshness" role="status" aria-live="polite">
                <span className="dx-fresh-dot" aria-hidden="true"></span>
                <span data-testid="dash-freshness-text">{fresh.text}</span>
                <span className="dx-fresh-auto" data-testid="dash-freshness-auto">
                  {fresh.auto}
                  {fresh.next ? `, next at ${formatClock(fresh.next)}` : ""}
                </span>
              </span>
            ) : null}
          </div>
          </div>
          {/* Test Case 1 Phase A: the owner's two sentences; the final period of
              the second opens the developer credits (approved hidden control). */}
          <p className="dx-subtitle">
            Here's what's happening with your business today.{" "}
            <span className="dashboard-subtext">
              Figures from your posted accounting records<CreditsPeriod onOpen={() => setShowCredits(true)} triggerRef={creditsTriggerRef} />
            </span>
          </p>
        </div>
        <div className="dashboard-header-actions">
          {/* Saved layout, automatic refresh and export: a "More options"
              popover, so the header row matches the owner's reference
              (Customize Dashboard / Refresh / Add Widget). */}
          <div className="dx-more-wrap" ref={moreRef}>
            <button
              type="button"
              ref={moreBtnRef}
              className="dx-btn dx-btn-icon"
              aria-label="More options: saved layout, automatic refresh, export"
              title="More options"
              aria-expanded={moreOpen}
              aria-controls="dash-more-panel"
              onClick={() => setMoreOpen((o) => !o)}
              data-testid="dash-more"
            >
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
            <div className="dx-more-panel" id="dash-more-panel" role="group" aria-label="More dashboard options" hidden={!moreOpen}>
              {/* Test Case 1 A8: the account's saved layouts for this company */}
              {serverReady ? (
                <div className="dx-autorefresh dx-layout-picker">
                  <label htmlFor="dash-layout">
                    <LayoutDashboard size={15} aria-hidden="true" />
                    <span className="dash-sr-only">Saved layout</span>
                  </label>
                  <select id="dash-layout" data-testid="dash-layout-picker" value={pickerValue} onChange={(e) => pickLayout(e.target.value)} disabled={customizing || layoutBusy}>
                    {server.layouts.map((l) => (
                      <option key={l.id} value={String(l.id)}>{l.isDefault ? `${l.name} (default)` : l.name}</option>
                    ))}
                    {pickerValue === "browser" ? <option value="browser" disabled>Not saved to your account</option> : null}
                    <option value="system">System default</option>
                  </select>
                </div>
              ) : null}
              <div className="dx-autorefresh">
                <label htmlFor="dash-autorefresh">
                  <Timer size={15} aria-hidden="true" />
                  <span className="dash-sr-only">Automatic refresh</span>
                </label>
                <select id="dash-autorefresh" data-testid="dash-autorefresh" value={refreshChoice(refreshPref)} onChange={(e) => chooseRefresh(e.target.value)}>
                  <option value="off">Auto-refresh off</option>
                  {REFRESH_INTERVALS.map((m) => (
                    <option key={m} value={m}>{`Every ${m} min`}</option>
                  ))}
                </select>
              </div>
              <DashboardExportMenu exporter={exporter} disabled={!exportReady} />
            </div>
          </div>
          <button type="button" className="dx-btn" onClick={startCustomizing} aria-pressed={customizing} disabled={!companyId || customizing} data-testid="dash-customize">
            <SlidersHorizontal size={16} aria-hidden="true" /> {customizing ? "Customizing..." : "Customize Dashboard"}
          </button>
          <button type="button" className="dx-btn" onClick={loadSummary} disabled={!companyId || request.status === "loading"} data-testid="dash-refresh">
            <RefreshCw size={16} aria-hidden="true" className={request.status === "loading" ? "dx-spin" : undefined} /> {request.status === "loading" && summary ? "Refreshing..." : "Refresh"}
          </button>
          <button
            type="button"
            className="dx-btn dx-btn-primary"
            onClick={() => {
              // Test Case 1 A7: adding widgets is part of customizing (Save / Cancel)
              startCustomizing();
              setShowLibrary((prev) => !prev);
            }}
            disabled={!companyId}
            aria-expanded={showLibrary}
            aria-controls="dash-widget-library"
          >
            <Plus size={16} aria-hidden="true" /> Add Widget
          </button>
        </div>
      </section>

      {/* Test Case 1 A7: the customization toolbar - only while customizing */}
      {customizing ? (
        <section className="dx-customize-bar" aria-label="Customize dashboard" data-testid="dash-customize-bar">
          <p className="dx-customize-hint" data-testid="dash-customize-hint">
            <strong>Customizing {company?.name || "this company"}.</strong> Drag a widget by its handle, or focus the handle and use the arrow keys (or the arrow buttons).<span className="dx-hint-width"> Set widths with the corner handle.</span>{" "}
            {serverReady
              ? activeSaved
                ? `Editing "${activeSaved.name}"${activeSaved.isDefault ? " (your default)" : ""} - saved to your account, on any device.`
                : "Save it to your account to use it on any device."
              : "Saved layouts are unavailable - changes are kept in this browser only."}
          </p>
          <div className="dx-customize-actions">
            <button type="button" className="dx-btn" onClick={resetDraft} data-testid="dash-layout-reset">Restore system default</button>
            <button type="button" className="dx-btn" onClick={cancelCustomizing} data-testid="dash-layout-cancel">Cancel</button>
            {serverReady ? (
              <button type="button" className="dx-btn" onClick={() => setLayoutForm({ mode: "saveAs", name: "", makeDefault: false })} disabled={layoutBusy} data-testid="dash-layout-saveas">Save as new</button>
            ) : null}
            <button type="button" className="dx-btn dx-btn-primary" onClick={saveCustomizing} disabled={layoutBusy} data-testid="dash-layout-save">
              {!serverReady ? "Save in this browser" : activeSaved ? (layoutChanged ? `Save "${activeSaved.name}"` : `Save "${activeSaved.name}" (no changes)`) : "Save to my account"}
            </button>
          </div>
          {/* A8: manage the named layout being edited */}
          {serverReady && activeSaved ? (
            <div className="dx-customize-actions dx-layout-manage" role="group" aria-label={`Layout ${activeSaved.name}`}>
              <span className="dx-layout-current" data-testid="dash-layout-current">Layout: <strong>{activeSaved.name}</strong>{activeSaved.isDefault ? " (default)" : ""}</span>
              <button type="button" className="dx-btn" onClick={() => setLayoutForm({ mode: "rename", name: activeSaved.name })} disabled={layoutBusy} data-testid="dash-layout-rename">Rename</button>
              {!activeSaved.isDefault ? (
                <button type="button" className="dx-btn" onClick={makeActiveDefault} disabled={layoutBusy} data-testid="dash-layout-default">Set as default</button>
              ) : null}
              <button type="button" className="dx-btn" onClick={() => setLayoutForm({ mode: "delete" })} disabled={layoutBusy} data-testid="dash-layout-delete">Delete</button>
            </div>
          ) : null}
          {layoutForm ? (
            <form className="dx-layout-form" onSubmit={submitLayoutForm} data-testid="dash-layout-form">
              {layoutForm.mode === "delete" ? (
                <span>Delete the layout "{activeSaved?.name}" from your account? Your other layouts stay.</span>
              ) : (
                <>
                  <label>
                    {layoutForm.mode === "rename" ? "New name" : "Layout name"}
                    <input
                      type="text"
                      maxLength={60}
                      required
                      autoFocus
                      value={layoutForm.name}
                      onChange={(e) => setLayoutForm((f) => ({ ...f, name: e.target.value }))}
                      data-testid="dash-layout-name"
                    />
                  </label>
                  {layoutForm.mode === "saveAs" && server.layouts.length ? (
                    <label className="dx-layout-check">
                      <input type="checkbox" checked={layoutForm.makeDefault === true} onChange={(e) => setLayoutForm((f) => ({ ...f, makeDefault: e.target.checked }))} data-testid="dash-layout-makedefault" />
                      Make it my default
                    </label>
                  ) : null}
                </>
              )}
              <button type="submit" className="dx-btn dx-btn-primary" disabled={layoutBusy} data-testid="dash-layout-confirm">
                {layoutBusy ? "Saving..." : layoutForm.mode === "delete" ? "Delete" : layoutForm.mode === "rename" ? "Rename" : "Save"}
              </button>
              <button type="button" className="dx-btn" onClick={() => setLayoutForm(null)} disabled={layoutBusy}>{layoutForm.mode === "delete" ? "Keep it" : "Cancel"}</button>
            </form>
          ) : null}
          {layoutMsg ? (
            <div className={layoutMsg.tone === "error" ? "dash-banner dx-layout-msg" : "dash-banner dash-banner-info dx-layout-msg"} role={layoutMsg.tone === "error" ? "alert" : "status"} data-testid="dash-layout-msg">
              {layoutMsg.text}
              {layoutMsg.current ? (
                <>
                  {" "}
                  <button type="button" onClick={loadLatest} data-testid="dash-layout-loadlatest">Load latest</button>{" "}
                  <button type="button" onClick={() => setLayoutForm({ mode: "saveAs", name: "", makeDefault: false })}>Save as new</button>
                </>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      <p className="dash-sr-only" role="status" aria-live="polite" data-testid="dash-layout-announce">{layoutNote.text}</p>

      <section className="dash-filters dx-filters" aria-label="Dashboard filters">
        {/* Test Case 1 A8: saved layouts unavailable -> browser fallback, said plainly */}
        {companyId && server.status === "error" ? (
          <div className="dash-banner" role="status" data-testid="dash-layout-sync">
            Saved layouts could not be loaded. Showing the layout kept in this browser - layout changes are saved in this browser only until the connection is back.{" "}
            <button type="button" onClick={server.reload}>Try again</button>
          </div>
        ) : null}
        {importOffer && !customizing && serverReady ? (
          <div className="dash-banner dash-banner-info" role="status" data-testid="dash-layout-import">
            Your dashboard layout for {company?.name || "this company"} is saved only in this browser.{" "}
            <button type="button" onClick={importBrowserLayout} disabled={layoutBusy} data-testid="dash-layout-import-save">Save it to my account</button>{" "}
            <button type="button" onClick={() => setImportOffer(null)}>Not now</button>
          </div>
        ) : null}
        {layoutNote.visible && layoutNote.text && !customizing ? (
          <div className="dash-banner dash-banner-info" role="status" data-testid="dash-layout-note">
            {layoutNote.text} <button type="button" onClick={() => setLayoutNote({ text: "", visible: false })}>Dismiss</button>
          </div>
        ) : null}
        {period.preset === "custom" ? (
          <form className="dash-custom" onSubmit={applyCustom}>
            <label>
              From
              <input type="date" value={customDraft.from} onChange={(e) => setCustomDraft((d) => ({ ...d, from: e.target.value }))} />
            </label>
            <label>
              To
              <input type="date" value={customDraft.to} onChange={(e) => setCustomDraft((d) => ({ ...d, to: e.target.value }))} />
            </label>
            <button type="submit">Apply</button>
            {customError ? <span className="dash-inline-error" role="alert">{customError}</span> : null}
          </form>
        ) : null}

        <DashboardExportStatus exporter={exporter} canRetry={exportReady} />
        {request.status === "branch" ? (
          <div className="dash-banner dash-banner-info" role="status" data-testid="dash-branch-required">
            {request.message}
          </div>
        ) : null}
        {shownRefreshError ? (
          <div className="dash-banner" role="alert" data-testid="dash-refresh-error">
            Last refresh failed at {formatClock(shownRefreshError.at)}: {shownRefreshError.message} The figures shown were updated at {formatClock(summary.meta.generatedAt)}.{" "}
            <button type="button" onClick={loadSummary} disabled={request.status === "loading"}>Try again</button>
          </div>
        ) : null}
        {request.status === "error" ? (
          <div className="dash-banner" role="alert">
            {request.message} <button type="button" onClick={loadSummary}>Try again</button>
          </div>
        ) : null}
      </section>

      {showLibrary && (
        <section className="widget-library" id="dash-widget-library" aria-label="Widget Library">
          <div className="library-header">
            <div>
              <h2>Widget Library</h2>
              <p>Choose the widgets shown on your dashboard. Changes apply when you save the layout. A widget whose data you may not view shows that instead of figures.</p>
            </div>
            <div className="dx-library-actions">
              <button type="button" className="dx-btn" onClick={resetDraft}>Reset Layout</button>
              <button type="button" className="dx-btn" onClick={() => setShowLibrary(false)}>Close</button>
            </div>
          </div>

          <div className="library-grid">
            {WIDGET_LIBRARY.map((widget) => {
              const added = activeWidgetIds.includes(widget.id);
              return (
                <div key={widget.id} className={added ? "library-item added" : "library-item"}>
                  <div className="library-item-info">
                    <strong>{widget.title}</strong>
                    <span>{widget.category}</span>
                  </div>

                  <label className="widget-switch">
                    <input type="checkbox" checked={added} onChange={() => toggleWidget(widget.id)} aria-label={`Show ${widget.title}`} />
                    <span className="widget-switch-slider"></span>
                  </label>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {refRegions ? (
        // Test Case 1 Dashboard visual correction: the owner's reference
        // arrangement (system default layout only - see refRegions above).
        <main className="dashboard-widget-grid dx-ref-grid" data-layout-template="reference" data-testid="dash-grid">
          <div className="dx-ref-kpis">{refRegions.kpis.map((x) => frame(x, true))}</div>
          <div className="dx-ref-analytics">{refRegions.analytics.map((x) => frame(x, true))}</div>
          <div className="dx-ref-lower">
            <div className="dx-ref-left">
              <div className="dx-ref-pair dx-ref-aging">{refRegions.lowerTop.map((x) => frame(x, true))}</div>
              <div className="dx-ref-pair dx-ref-trends">{refRegions.lowerBottom.map((x) => frame(x, true))}</div>
            </div>
            <div className="dx-ref-right">{refRegions.right.map((x) => frame(x, true))}</div>
          </div>
        </main>
      ) : (
        <main className="dashboard-widget-grid" data-layout-template="flow" data-testid="dash-grid">
          {activeWidgets.length === 0 ? (
            <p className="dash-state dash-empty-grid">No widgets selected. Use Add Widget, or Reset to default.</p>
          ) : null}
          {activeWidgets.map((x) => frame(x, false))}
        </main>
      )}

      {showCredits ? <DeveloperCreditsDialog onClose={closeCredits} returnFocusRef={creditsTriggerRef} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Widgets

const SUMMARY_LINKS = [
  { label: "Generate Trial Balance", path: "/reports/trial-balance" },
  { label: "View Income Statement", path: "/reports/income-statement" },
  { label: "Review APV", path: "/transactions/apv" },
];

function SummaryWidget({ summary, request, navigate, retry, access, signedInUsername }) {
  const links = SUMMARY_LINKS.filter((l) => canOpen(access, l.path));
  const name = currentUsername(signedInUsername);
  const lines = summaryLines(summary);
  return (
    <div className="ai-assistant">
      <div className="ai-orb" aria-hidden="true">{(name || "A").slice(0, 2).toUpperCase()}</div>

      <div className="ai-assistant-content">
        <h2>{name ? `Good day, ${name}.` : "Good day."}</h2>
        {request.status === "error" ? (
          <div className="dash-state dash-error dash-on-dark" role="alert">
            <span>Unable to load data. Please try again.</span>
            <button type="button" onClick={retry}>Retry</button>
          </div>
        ) : !summary ? (
          <p>{request.status === "idle" ? "Select a company to see its figures." : request.status === "branch" ? "Select a branch to see its figures." : "Loading the latest figures..."}</p>
        ) : (
          <>
            <p>
              {summary.meta.companyName} · {periodText(summary.meta.from, summary.meta.to)}
              {summary.meta.currency ? ` · ${summary.meta.currency.code}` : ""}
            </p>
            {lines.length ? (
              <div className="ai-insight-grid">
                {lines.map((l) => (
                  <div key={l.title}>
                    <strong>{l.title}</strong>
                    <span>{l.text}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p>You do not have permission to view the financial figures.</p>
            )}
          </>
        )}

        {links.length ? (
          <div className="ai-command-row">
            {links.map((l) => (
              <button key={l.path} type="button" onClick={() => navigate(l.path)}>{l.label}</button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function KpiValue({ label, amount, currency, note, tone }) {
  return (
    <div className="kpi-widget">
      <div className="kpi-top">
        <span>{label}</span>
      </div>
      <h2 className={tone === "negative" ? "dash-negative" : undefined}>{formatMoney(amount, currency)}</h2>
      {note ? <p>{note}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Test Case 1 A2 (DB-04 / DB-05): this month and year to date vs the prior
// equivalent periods. Every figure and variance comes from the "kpis" section
// (services/dashboardKpiService.js -> the Income Statement engine).

function VarianceChip({ v, currency, testId }) {
  const d = varianceDisplay(v, currency);
  return (
    <span className={`kpi-chip kpi-chip-${d.tone}`} aria-label={d.label} title={d.label} data-testid={testId}>
      <span aria-hidden="true">{d.arrow}</span> {d.percentText} <span className="kpi-chip-amount">{d.amountText}</span>
    </span>
  );
}

function RevenueSparkline({ trend, currency }) {
  const pts = sparklinePoints(trend, { width: 100, height: 34 });
  if (!pts.current) return null;
  return (
    <figure className="kpi-spark">
      <svg viewBox="0 0 100 34" preserveAspectRatio="none" role="img" aria-label="Monthly revenue this year (solid) and the same months last year (dashed)" data-testid="kpi-sparkline">
        <polyline className="kpi-spark-prior" points={pts.prior} />
        <polyline className="kpi-spark-current" points={pts.current} />
      </svg>
      <figcaption className="kpi-spark-legend">
        <span><i className="kpi-spark-key kpi-spark-key-current" aria-hidden="true"></i>{trend[trend.length - 1].month.slice(0, 4)}</span>
        <span><i className="kpi-spark-key kpi-spark-key-prior" aria-hidden="true"></i>{Number(trend[trend.length - 1].month.slice(0, 4)) - 1}</span>
      </figcaption>
      <table className="dash-sr-only">
        <caption>Monthly revenue, this year and last year</caption>
        <thead><tr><th scope="col">Month</th><th scope="col">This year</th><th scope="col">Last year</th></tr></thead>
        <tbody>
          {trend.map((t) => (
            <tr key={t.month}><th scope="row">{t.label}</th><td>{formatMoney(t.revenue, currency)}</td><td>{formatMoney(t.priorRevenue, currency)}</td></tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function KpiCompareCard({ title, range, priorRange, current, prior, variance, currency, testId, children, drill }) {
  return (
    <article className="kpi-compare" data-testid={testId}>
      <header className="kpi-compare-head">
        <h4>{title}</h4>
        <span className="kpi-compare-range">{periodText(range.from, range.to)}</span>
      </header>
      <p className={`kpi-compare-value${current < 0 ? " dash-negative" : ""}`} data-testid={`${testId}-value`}>{formatMoney(current, currency)}</p>
      <div className="kpi-compare-row">
        <VarianceChip v={variance} currency={currency} testId={`${testId}-variance`} />
      </div>
      <p className="kpi-compare-prior" data-testid={`${testId}-prior`}>
        vs {formatMoney(prior, currency)} <span>({periodText(priorRange.from, priorRange.to)})</span>
      </p>
      {children}
      {drill}
    </article>
  );
}

function RevenueWidget({ st, currency, retry, summary, navigate, access }) {
  const inc = st("income");
  const canDrill = canOpen(access, "/reports/income-statement");
  const drill = (range, what) =>
    canDrill ? (
      <button type="button" className="dash-link kpi-drill" onClick={() => navigate(incomeStatementLink({ ...range, companyId: summary?.meta?.companyId }))}>
        Open Income Statement · {what}
      </button>
    ) : null;
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => (
        <div className="kpi-compare-wrap">
          <div className="kpi-compare-grid">
            <KpiCompareCard
              title="Revenue this month"
              range={k.periods.mtd}
              priorRange={k.periods.mtdPrior}
              current={k.mtd.current.revenue}
              prior={k.mtd.prior.revenue}
              variance={k.mtd.variance.revenue}
              currency={currency}
              testId="kpi-revenue-mtd"
              drill={drill(k.periods.mtd, "this month")}
            />
            <KpiCompareCard
              title="Revenue year to date"
              range={k.periods.ytd}
              priorRange={k.periods.ytdPrior}
              current={k.ytd.current.revenue}
              prior={k.ytd.prior.revenue}
              variance={k.ytd.variance.revenue}
              currency={currency}
              testId="kpi-revenue-ytd"
              drill={drill(k.periods.ytd, "year to date")}
            >
              <RevenueSparkline trend={k.trend} currency={currency} />
            </KpiCompareCard>
          </div>
          {inc.kind === "ok" ? (
            <p className="dash-footnote" data-testid="kpi-revenue-selected">
              Selected period {periodText(summary.meta.from, summary.meta.to)}: {formatMoney(inc.data.revenue, currency)}
            </p>
          ) : null}
          <p className="dash-footnote">As of {formatDate(k.asOf)} (end of the selected period) · posted entries · Income Statement total revenue.</p>
          {k.unclassified ? <p className="dash-footnote dash-danger-text">Some income or expense accounts have no Report Section, so they are not in these figures - see the Income Statement.</p> : null}
        </div>
      )}
    </SectionGate>
  );
}

function ProfitRow({ label, cmp, metric, currency, testId }) {
  const cur = cmp.current[metric];
  return (
    <div className="kpi-profit-row" data-testid={testId}>
      <span className="kpi-profit-label">{label}</span>
      <strong className={cur < 0 ? "dash-negative" : undefined} data-testid={`${testId}-value`}>{formatMoney(cur, currency)}</strong>
      <VarianceChip v={cmp.variance[metric]} currency={currency} testId={`${testId}-variance`} />
      <span className="kpi-profit-prior">vs {formatMoney(cmp.prior[metric], currency)}</span>
    </div>
  );
}

function ProfitWidget({ st, currency, retry, summary, navigate, access }) {
  const inc = st("income");
  const kpi = st("kpis");
  return (
    <SectionGate state={inc} onRetry={retry}>
      {(i) => (
        <div className="kpi-profit">
          <KpiValue
            label={`Net income · ${periodText(summary.meta.from, summary.meta.to)}`}
            amount={i.netIncome}
            currency={currency}
            tone={i.netIncome < 0 ? "negative" : undefined}
            note={i.netMargin === null ? "No revenue in this period" : `Net margin ${i.netMargin.toFixed(2)}% · Gross profit ${formatMoney(i.grossProfit, currency)}`}
          />
          {kpi.kind === "ok" ? (
            <div className="kpi-profit-table">
              <div className="kpi-profit-group">
                <h4>This month <span>{periodText(kpi.data.periods.mtd.from, kpi.data.periods.mtd.to)}</span></h4>
                <ProfitRow label="Gross profit" cmp={kpi.data.mtd} metric="grossProfit" currency={currency} testId="kpi-gp-mtd" />
                <ProfitRow label="Net income" cmp={kpi.data.mtd} metric="netIncome" currency={currency} testId="kpi-ni-mtd" />
              </div>
              <div className="kpi-profit-group">
                <h4>Year to date <span>{periodText(kpi.data.periods.ytd.from, kpi.data.periods.ytd.to)}</span></h4>
                <ProfitRow label="Gross profit" cmp={kpi.data.ytd} metric="grossProfit" currency={currency} testId="kpi-gp-ytd" />
                <ProfitRow label="Net income" cmp={kpi.data.ytd} metric="netIncome" currency={currency} testId="kpi-ni-ytd" />
              </div>
              <p className="dash-footnote">Compared with the same days of the prior month / prior year.</p>
            </div>
          ) : kpi.kind === "error" ? (
            <p className="dash-state dash-error">Month and year-to-date comparisons could not be loaded. <button type="button" onClick={retry}>Retry</button></p>
          ) : null}
          {canOpen(access, "/reports/income-statement") ? (
            <button type="button" className="dash-link kpi-drill" onClick={() => navigate(incomeStatementLink({ from: summary.meta.from, to: summary.meta.to, companyId: summary.meta.companyId }))}>
              Open Income Statement · selected period
            </button>
          ) : null}
        </div>
      )}
    </SectionGate>
  );
}

function CashOutlookWidget({ st, currency, retry, summary }) {
  const cash = st("cash");
  return (
    <SectionGate state={cash} onRetry={retry}>
      {(c) => {
        if (!c.accounts.length) return <p className="dash-state">No bank accounts available.</p>;
        const outlook = cashOutlook(summary.sections);
        return (
          <div className="forecast-widget">
            <h2>{formatMoney(c.endingBalance, currency)}</h2>
            <p>Bank balance as of {formatDate(summary.meta.to)}</p>
            {outlook ? (
              <>
                <div className="forecast-list">
                  {outlook.horizons.map((h) => (
                    <div key={h.days}>
                      <span>If items due within {h.days} days settle</span>
                      <strong>{formatMoney(h.position, currency)}</strong>
                    </div>
                  ))}
                </div>
                <p className="dash-footnote">Bank balance + open receivables − open payables due by then (overdue included). Not a forecast.</p>
              </>
            ) : (
              <p className="dash-footnote">Receivables and payables access is needed for the due-date outlook.</p>
            )}
          </div>
        );
      }}
    </SectionGate>
  );
}

function BarChart({ series, granularity, bars, currency, ariaLabel }) {
  const keys = bars.map((b) => b.key);
  const max = seriesMax(series, keys) || 1;
  const hasNegative = series.some((p) => keys.some((k) => Number(p[k]) < 0));
  const height = 160;
  const zero = hasNegative ? height / 2 : height;
  const scale = (hasNegative ? height / 2 : height) / max;
  const groupWidth = 100 / series.length;
  const barWidth = (groupWidth * 0.7) / bars.length;
  return (
    <figure className="dash-chart">
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" role="img" aria-label={ariaLabel}>
        <line x1="0" x2="100" y1={zero} y2={zero} className="dash-axis" />
        {series.map((p, i) =>
          bars.map((b, j) => {
            const v = Number(p[b.key]) || 0;
            const h = Math.abs(v) * scale;
            const x = i * groupWidth + groupWidth * 0.15 + j * barWidth;
            return (
              <rect key={`${i}-${b.key}`} x={x} width={barWidth * 0.92} y={v >= 0 ? zero - h : zero} height={Math.max(h, v ? 0.6 : 0)} className={b.className}>
                <title>{`${bucketLabel(p, granularity)} · ${b.label}: ${formatMoney(v, currency)}`}</title>
              </rect>
            );
          })
        )}
      </svg>
      <div className="dash-chart-labels" style={{ gridTemplateColumns: `repeat(${series.length}, 1fr)` }}>
        {series.map((p) => (
          <span key={p.from}>{bucketLabel(p, granularity)}</span>
        ))}
      </div>
      <figcaption className="dash-legend">
        {bars.map((b) => (
          <span key={b.key}><i className={b.className} aria-hidden="true"></i>{b.label}</span>
        ))}
        <span className="dash-legend-scale">max {formatCompact(max)}</span>
      </figcaption>
    </figure>
  );
}

function RevenueChartWidget({ st, currency, retry }) {
  return (
    <SectionGate state={st("income")} onRetry={retry}>
      {(inc) =>
        hasSeriesData(inc.series, ["revenue", "netIncome"]) ? (
          <BarChart
            series={inc.series}
            granularity={inc.granularity}
            currency={currency}
            ariaLabel="Revenue and net income by period"
            bars={[
              { key: "revenue", label: "Revenue", className: "dash-bar-revenue" },
              { key: "netIncome", label: "Net income", className: "dash-bar-net" },
            ]}
          />
        ) : (
          <p className="dash-state">No revenue or expenses recorded in this period.</p>
        )
      }
    </SectionGate>
  );
}


function AccountOverviewWidget({ st, currency, retry, navigate, access }) {
  return (
    <SectionGate state={st("balance")} onRetry={retry}>
      {(b) => (
        <div className="status-list">
          <div><span>Total assets</span><strong>{formatMoney(b.totalAssets, currency)}</strong></div>
          <div><span>Total liabilities</span><strong>{formatMoney(b.totalLiabilities, currency)}</strong></div>
          <div><span>Total equity</span><strong>{formatMoney(b.totalEquity, currency)}</strong></div>
          {canOpen(access, "/reports/balance-sheet") ? (
            <button type="button" className={`dash-link${b.balanced ? "" : " dash-danger-text"}`} onClick={() => navigate("/reports/balance-sheet")}>
              {b.balanced ? `Balanced as of ${formatDate(b.asOf)}` : "Out of balance - open Balance Sheet"}
            </button>
          ) : (
            <span className={b.balanced ? "" : "dash-danger-text"}>{b.balanced ? `Balanced as of ${formatDate(b.asOf)}` : "Out of balance"}</span>
          )}
        </div>
      )}
    </SectionGate>
  );
}





function TopCustomersWidget({ st, currency, retry }) {
  return (
    <SectionGate state={st("receivables")} onRetry={retry}>
      {(a) =>
        a.topParties.length === 0 ? (
          <p className="dash-state">No customers with open balances.</p>
        ) : (
          <div className="dash-table-wrap">
            <table className="dash-table">
              <thead>
                <tr><th>Customer</th><th className="num">Open balance</th><th className="num">Overdue</th></tr>
              </thead>
              <tbody>
                {a.topParties.map((p) => (
                  <tr key={`${p.partyId}-${p.partyName}`}>
                    <td>{p.partyName || "-"}<small>{p.documents} document(s)</small></td>
                    <td className="num">{formatMoney(p.balance, currency)}</td>
                    <td className="num">{formatMoney(p.overdue, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="dash-footnote">By open receivable balance as of {formatDate(a.asOf)} (AR Aging Summary).</p>
          </div>
        )
      }
    </SectionGate>
  );
}

function IndicatorsWidget({ summary, request, retry }) {
  if (request.status === "error") return <SectionGate state={{ kind: "error" }} onRetry={retry} />;
  if (!summary) return <SectionGate state={{ kind: request.status === "idle" ? "idle" : request.status === "branch" ? "branch" : "loading" }} />;
  const items = financialIndicators(summary.sections);
  if (!items.length) return <p className="dash-state">You do not have permission to view this information.</p>;
  return (
    <div className="health-bars">
      {items.map((i) => (
        <div key={i.id} title={i.hint}>
          <span>{i.label}</span>
          <strong>{i.value === null ? "n/a" : `${i.value.toFixed(2)}${i.unit}`}</strong>
        </div>
      ))}
      <p className="dash-footnote">Calculated from the figures above. n/a = nothing to divide by.</p>
    </div>
  );
}

function AlertsWidget({ summary, request, navigate, retry, access }) {
  if (request.status === "error") return <SectionGate state={{ kind: "error" }} onRetry={retry} />;
  if (!summary) return <SectionGate state={{ kind: request.status === "idle" ? "idle" : request.status === "branch" ? "branch" : "loading" }} />;
  const failed = Object.values(summary.sections).some((s) => s.status === "error");
  return (
    <div className="alert-list">
      {summary.alerts.length ? (
        <ScrollRegion label="Accounting alerts list" className="dash-scroll-alerts">
          <div className="alert-list">
            {summary.alerts.map((alert, index) =>
              canOpen(access, alert.link) ? (
                <button key={index} type="button" className={`alert-item ${alert.level}`} onClick={() => navigate(alert.link)}>
                  {alert.text}
                </button>
              ) : (
                <div key={index} className={`alert-item ${alert.level} dash-alert-static`}>{alert.text}</div>
              )
            )}
          </div>
        </ScrollRegion>
      ) : null}
      {failed ? <p className="dash-state dash-error">Some data could not be loaded, so alerts may be incomplete.</p> : null}
      {!summary.alerts.length && !failed ? <p className="dash-state">No alerts for this period.</p> : null}
    </div>
  );
}

// Every target is an existing route in App.jsx; each is shown only when the
// user holds the permission that page requires (dashboardModel
// PATH_PERMISSIONS). The page's own server checks stay authoritative.
const QUICK_ACTIONS = [
  { label: "Create Invoice", path: "/transactions/invoice" },
  { label: "Open APV", path: "/transactions/apv" },
  { label: "Request for Payment", path: "/transactions/rfp" },
  { label: "Chart of Accounts", path: "/coa" },
  { label: "General Libraries", path: "/general-libraries" },
  { label: "Trial Balance", path: "/reports/trial-balance" },
  { label: "Income Statement", path: "/reports/income-statement" },
  { label: "Balance Sheet", path: "/reports/balance-sheet" },
];

// Account Analysis carries the company and period of the summary on screen
// (the server-resolved company, as the Income Statement / Balance Sheet
// links do); before a summary loads it carries none and Account Analysis asks.
function QuickActionsWidget({ navigate, summary, access }) {
  if (!access.ready) return <p className="dash-state dash-loading" role="status">Loading...</p>;
  const actions = QUICK_ACTIONS.filter((a) => canOpen(access, a.path));
  const analysis = canOpen(access, "/reports/account-analysis");
  if (!actions.length && !analysis) return <p className="dash-state">No shortcuts available for your role.</p>;
  return (
    <div className="quick-actions">
      {actions.map((a) => (
        <button key={a.path} type="button" onClick={() => navigate(a.path)}>{a.label}</button>
      ))}
      {analysis ? (
        <button type="button" onClick={() => navigate(accountAnalysisLink({ accountCode: "", from: summary?.meta?.from, to: summary?.meta?.to, companyId: summary?.meta?.companyId }))}>
          Account Analysis
        </button>
      ) : null}
    </div>
  );
}

function RecentTransactionsWidget({ st, currency, retry, navigate }) {
  return (
    <SectionGate state={st("transactions")} onRetry={retry}>
      {(t) =>
        t.items.length === 0 ? (
          <p className="dash-state">No transactions recorded.</p>
        ) : (
          <div className="dash-table-wrap">
            <table className="dash-table">
              <thead>
                <tr><th>Document</th><th>Party</th><th>Date</th><th>Status</th><th className="num">Amount</th></tr>
              </thead>
              <tbody>
                {t.items.map((x) => (
                  <tr key={`${x.type}-${x.id}`} className="dash-row-link" onClick={() => navigate(x.link)}>
                    <td><button type="button" className="dash-link" onClick={(e) => { e.stopPropagation(); navigate(x.link); }}>{x.voucherNo || `${x.type} #${x.id}`}</button><small>{x.typeLabel}</small></td>
                    <td>{x.party || "-"}</td>
                    <td>{formatDate(x.transactionDate)}</td>
                    <td><span className={`dash-status dash-status-${String(x.status || "").toLowerCase()}`}>{x.status}</span></td>
                    <td className="num">{formatMoney(x.amount, currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="dash-footnote">The latest {t.items.length} record(s) across the modules you can view - not limited to the dashboard period.</p>
          </div>
        )
      }
    </SectionGate>
  );
}


function SystemStatusWidget({ summary, request, companyState, retry }) {
  const p = summary?.sections?.period;
  const sections = summary ? Object.values(summary.sections) : [];
  const failed = sections.filter((s) => s.status === "error").length;
  const restricted = sections.filter((s) => s.status === "forbidden").length;
  return (
    <div className="status-list">
      <div>
        <span>Dashboard data</span>
        <strong className={request.status === "error" ? "dash-danger-text" : undefined}>
          {request.status === "error" ? "Not loaded" : request.status === "loading" ? "Updating..." : summary ? "Loaded" : "Waiting"}
        </strong>
      </div>
      <div><span>Last updated</span><strong>{summary ? formatDateTime(summary.meta.generatedAt) : "-"}</strong></div>
      <div><span>Companies available</span><strong>{companyState.status === "ready" ? companyState.companies.length : "-"}</strong></div>
      <div><span>Reporting currency</span><strong>{summary?.meta?.currency ? `${summary.meta.currency.code}` : summary ? "Not set" : "-"}</strong></div>
      <div>
        <span>Accounting period ({summary ? formatDate(summary.meta.to) : "period end"})</span>
        <strong>{!p || p.status !== "ok" ? "-" : !p.managed ? "Not managed" : p.periodStatus === "MISSING" ? "Not generated" : String(p.periodStatus).replace(/_/g, " ")}</strong>
      </div>
      {summary && (failed || restricted) ? (
        <div>
          <span>Sections</span>
          <strong>{[failed ? `${failed} failed` : null, restricted ? `${restricted} restricted` : null].filter(Boolean).join(", ")}</strong>
        </div>
      ) : null}
      {request.status === "error" ? <button type="button" className="dash-link" onClick={retry}>Retry</button> : null}
    </div>
  );
}
