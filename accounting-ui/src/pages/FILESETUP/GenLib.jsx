import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  BarChart3,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  CreditCard,
  FileSpreadsheet,
  FileText,
  History,
  Home,
  Info,
  MapPin,
  MoreHorizontal,
  Pencil,
  Phone,
  Plus,
  Printer,
  Receipt,
  Save,
  Search,
  ShoppingCart,
  Trash2,
  Upload,
  UserRound,
  Users,
  Truck,
  IdCard,
  Handshake,
  Building2,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import { generateNextCode } from "../../utils/genLibCode";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import usePermissions from "../../hooks/usePermissions";
import AutoResizeTextarea from "../../components/AutoResizeTextarea";
import { DEFAULT_SORT, filterGenLibRecords, sortOptions, sortRecords, statusBadge, toolbarState } from "./fileSetupRecords.mjs";
import { postBulkDelete } from "../../utils/fileSetupBulkDelete";
import useAuthorizedBranches from "../../hooks/useAuthorizedBranches";
import { useActiveBranch, useActiveBranchDirtyGuard } from "../../context/ActiveBranchContext";
import { ownershipLabel, ownershipOptions, ownershipValue, branchIdPayload } from "./branchOwnership.mjs";
import { DISCARD_MESSAGES, cancelAddTarget, recordEditState, sameRecordValues, snapshotRecord } from "./recordEditMode.mjs";
import { useDiscardConfirm, useUnsavedNavigationGuard } from "../../components/UnsavedChangesDialog";
import { baseCurrencyConfig, documentLink, statementLink } from "../../utils/statementLinks.mjs";
import { formatCurrency } from "../../utils/currencyFormat.js";
import { agingReportLink } from "../../utils/dashboardModel.mjs";
import {
  PARTY_TYPE_TABS,
  typeLabel,
  typeCounts,
  nameLabelFor,
  branchScopeText,
  nextTabKey,
  ledgerForType,
  openBalanceFromAging,
  agingBreakdown,
  billingTrend,
  statementDocuments,
  typeFieldLabel,
  TREND_RANGES,
  chooseCompany,
  saveErrorField,
  deleteRefusalText,
  bulkResultText,
  statementWindow,
  statementSummary,
  compactAmount,
  niceCeiling,
  quickActionsFor,
  displayDate,
} from "./genlibWorkspace.mjs";
import "./GenLib.css";
import "../../components/RecurringTemplateModal.css";

const API_BASE = import.meta.env.VITE_API_URL || "";

const PARTY_TYPES = [
  "CUSTOMER",
  "SUPPLIER",
  "EMPLOYEE",
  "AFFILIATE",
  "BRANCH",
  "OTHER",
];

// Phase C2.4a: the identity card shows an icon for the record's actual party
// type (as in the reference) instead of initials.
const PARTY_TYPE_ICONS = { CUSTOMER: Users, SUPPLIER: Truck, EMPLOYEE: IdCard, AFFILIATE: Handshake, BRANCH: Building2 };
function PartyTypeIcon({ type, size = 28 }) {
  const Icon = PARTY_TYPE_ICONS[String(type || "").toUpperCase()] || UserRound;
  return <Icon size={size} aria-hidden="true" />;
}

const RECORD_TABS = [
  ["main", "Main Information"],
  ["additional", "Additional Information"],
  ["billing", "Billing & Tax"],
  // Phase C2.4c: the party's posted accounting documents (not uploaded files)
  ["documents", "Documents"],
];

const STATUS_OPTIONS = ["ACTIVE", "INACTIVE"];
const CATEGORY_OPTIONS = ["REGULAR", "VIP", "AFFILIATES", "WALK-IN", "OTHERS"];

const EMPTY_FORM = {
  id: null,
  code: "",
  type: "CUSTOMER",
  name: "",
  status: "ACTIVE",
  startDate: new Date().toISOString().slice(0, 10),
  address1: "",
  address2: "",
  address3: "",
  attention: "",
  position: "",
  telephone: "",
  fax: "",
  mobile: "",
  tin: "",
  email: "",
  atcCode: "",
  ewtCode: "",
  category: "REGULAR",
  branchCode: "",
  rdoCode: "",
  notes: "",
  isProspective: false,
  isClient: true,
  // Multi-Branch: null = Shared party (not the BIR "Branch Code" above).
  branchId: null,
};

// The rows of the record selector (Phase B2 correction: a compact searchable
// selector on the identity card instead of the side Records panel).
const RECORD_COLUMNS = [
  { key: "code", label: "Code" },
  { key: "name", label: "Name" },
  { key: "type", label: "Type" },
  { key: "branchName", label: "Branch" },
  {
    key: "status",
    label: "Status",
    render: (item) => {
      const b = statusBadge(item.status);
      return <span className={`gl-status-badge gl-status-badge--${b.tone}`}>{b.label}</span>;
    },
  },
];

const COMPANY_KEY = "astrea_genlib_company";
const NARROW_QUERY = "(max-width: 767px)";

// Phase C2.4e: amounts are formatted in the company's configured base currency
// (returned by the statement service with the amounts); never a hard-coded
// symbol, never a guessed one (unknown -> no symbol).
function moneyFormatter(config) {
  return (n) => formatCurrency(Number(n || 0), config);
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Phones / small tablets: bottom action bar + collapsible section cards.
function useNarrow(query = NARROW_QUERY) {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(query);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return narrow;
}

// Closes a popover on an outside click or Escape (Escape returns focus to its
// trigger so keyboard users are not lost).
function useDismiss(open, setOpen, boxRef, triggerRef) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef?.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, setOpen, boxRef, triggerRef]);
}

// Test Case 1 Phase B2 (visual correction) - the owner's General Libraries
// workspace, TEST CASE 1.docx p.20: breadcrumb + title with More / Delete /
// Print / Save at the top right; a full-width identity card (with the compact
// record selector); a tab strip; separate Basic / Address / Contact / Tax /
// Credit cards; and a right column of Quick Actions, Customer Summary, the
// Billings trend and Recent Activities. Real fields and existing,
// permission-checked endpoints only; every request names the company.
export default function GenLib() {
  const navigate = useNavigate();
  const { can } = usePermissions();
  const canCreate = can("FILESETUP.GENLIB", "CREATE");
  const canEditPerm = can("FILESETUP.GENLIB", "EDIT");
  const canDeletePerm = can("FILESETUP.GENLIB", "DELETE");
  const [records, setRecords] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  // Phase C2.4c: the record on screen now - a summary / statement reply for a
  // record the user has already left is dropped, never shown on another record
  const selectedIdRef = useRef(null);
  selectedIdRef.current = selectedId;
  const recordsCompanyRef = useRef(null); // Phase C2.2c: the company the last list request was for
  // Phase C2.4a-F1: "view" (read-only) | "edit" (after Edit) | "add" (new record)
  const [mode, setMode] = useState("view");
  // the record's values when the edit / add session began (Cancel restores them)
  const [sessionSnapshot, setSessionSnapshot] = useState(null);
  // the record that was selected before Add (Cancel on a new record returns to it)
  const beforeAddRef = useRef(null);
  // a save in flight: repeated clicks never send a second request
  const savingRef = useRef(false);
  // Phase C2.4a: on phones the action bar is fixed to the bottom of the
  // screen. A control that receives focus (keyboard Tab, a validation error,
  // a text area revealing its caret) is scrolled clear of the bar - browsers
  // reveal a text control by its caret, which ignores CSS scroll-margin.
  useEffect(() => {
    function onFocusIn(e) {
      const bar = document.querySelector(".gl-page .gl-ws-actions");
      const t = e.target;
      if (!bar || !(t instanceof HTMLElement) || bar.contains(t) || !t.closest(".gl-page")) return;
      if (getComputedStyle(bar).position !== "fixed") return;
      requestAnimationFrame(() => {
        const barTop = bar.getBoundingClientRect().top;
        const r = t.getBoundingClientRect();
        if (r.bottom > barTop - 8) window.scrollBy({ top: Math.min(r.bottom - barTop + 16, Math.max(r.top - 8, 0)), left: 0 });
      });
    }
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  const [search, setSearch] = useState("");
  const [activeTab, setActiveTab] = useState("main");
  const [form, setForm] = useState(EMPTY_FORM);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  // Display order (default Code ascending, natural). `records` is kept in this
  // order, so Previous / Next and the record opened first follow it.
  const [sortKey, setSortKey] = useState(DEFAULT_SORT);
  const importInputRef = useRef(null);
  // Company context, messages, field errors, row checkboxes, balance, statement.
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState("");
  const [companyError, setCompanyError] = useState("");
  // Multi-Branch Phase C-2A: Shared vs branch-only parties (server-enforced),
  // for the company this page works in (Phase B2).
  // Phase C2.2c: no branch request until the page has its company (a multi-company
  // user used to send a company-less request first - 400).
  const { branches } = useAuthorizedBranches(companyId, { skip: !companyId });
  // The header's Active Branch control follows the page's company (as on the
  // Dashboard and the transaction pages); switching is blocked while editing.
  const activeBranch = useActiveBranch();
  const setActiveCompany = activeBranch.setCompanyId;
  const headerCompanyRef = useRef(activeBranch.companyId);
  useEffect(() => {
    if (companyId && String(activeBranch.companyId || "") !== String(companyId)) setActiveCompany(companyId);
  }, [companyId, activeBranch.companyId, setActiveCompany]);
  const [notice, setNotice] = useState(null); // { tone, text, items? }
  const [fieldErrors, setFieldErrors] = useState({});
  const [checked, setChecked] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [balance, setBalance] = useState({ status: "idle" });
  const [statement, setStatement] = useState({ status: "idle" });
  // Phase C2.4c: Billings / Payables trend range (months), within the loaded 24
  const [trendSpan, setTrendSpan] = useState(12);
  // Popovers: More menu, Save options, record selector; mobile section state.
  const [moreOpen, setMoreOpen] = useState(false);
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);
  const [collapsed, setCollapsed] = useState({});
  const moreRef = useRef(null);
  const moreBtnRef = useRef(null);
  const saveRef = useRef(null);
  const saveBtnRef = useRef(null);
  const finderRef = useRef(null);
  const finderBtnRef = useRef(null);
  const searchRef = useRef(null);
  const narrow = useNarrow();
  useDismiss(moreOpen, setMoreOpen, moreRef, moreBtnRef);
  useDismiss(saveMenuOpen, setSaveMenuOpen, saveRef, saveBtnRef);
  useDismiss(finderOpen, setFinderOpen, finderRef, finderBtnRef);

  // Import is preview -> confirm (same flow as COA / Group Codes): choosing a
  // file only calls the READ-ONLY preview endpoint. The File is held so
  // "Confirm Import" resubmits the SAME file; the server re-parses and
  // re-validates it before inserting (the preview is never trusted).
  const [importFile, setImportFile] = useState(null);
  const [importPreview, setImportPreview] = useState(null);
  const [importPreviewLoading, setImportPreviewLoading] = useState(false);
  const [importError, setImportError] = useState("");
  const [importConfirming, setImportConfirming] = useState(false);
  const [importResult, setImportResult] = useState(null);

  // Phase C2.4a-F1 - View -> Edit -> Save / Cancel (recordEditMode.mjs):
  // inSession: an edit ("edit") or a new record ("add") is open.
  // isEditing: the fields accept input - only inside a session the user may
  //   run (EDIT for an existing record, CREATE for a new one). A selected
  //   record is read-only until Edit is clicked; focusing a field never edits.
  // hasChanges: the form differs from the session's snapshot - only then is a
  //   discard confirmation shown. The server re-checks every save.
  const editState = recordEditState({
    mode,
    canCreate,
    canEdit: canEditPerm,
    hasRecord: Boolean(form.id),
    changed: (mode === "add" || mode === "edit") && !sameRecordValues(form, sessionSnapshot),
    saving,
  });
  const inSession = editState.inSession;
  const isEditing = editState.fieldsEditable;
  const hasChanges = editState.hasChanges;
  // System-wide Active Branch: switching branch with unsaved changes asks first.
  useActiveBranchDirtyGuard("genlib-form", hasChanges);
  // Stay / Discard for record switches, Add, Cancel, Delete and leaving the page
  const discard = useDiscardConfirm();
  useUnsavedNavigationGuard(hasChanges, discard.ask, DISCARD_MESSAGES.leave);
  const companyQuery = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";

  // The companies this user may work in; the remembered one when still allowed.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/companies`, { credentials: "include", headers: authHeaders() });
        const data = await res.json().catch(() => []);
        if (!res.ok) {
          if (handleAuthError(res.status)) return;
          if (!cancelled) setCompanyError(data.message || "Unable to load your companies.");
          return;
        }
        const list = Array.isArray(data) ? data : [];
        if (cancelled) return;
        setCompanies(list);
        let remembered = "";
        try { remembered = localStorage.getItem(COMPANY_KEY) || ""; } catch { /* storage unavailable */ }
        // AB-RELEASE-04C: the company selected in the shared header comes first.
        const chosen = chooseCompany(list, headerCompanyRef.current || remembered);
        if (chosen) setCompanyId(chosen);
        else setCompanyError("You are not assigned to any company.");
      } catch {
        if (!cancelled) setCompanyError("Unable to connect to the server.");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (companyId) loadRecords();
    // loadRecords reads the current companyId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  useEffect(() => {
    setRecords((prev) => sortRecords(prev, sortKey, { titleField: "name" }));
  }, [sortKey]);

  useEffect(() => {
    if (finderOpen) searchRef.current?.focus();
  }, [finderOpen]);

  // Success messages clear themselves; errors stay until dismissed.
  useEffect(() => {
    if (notice?.tone !== "ok") return undefined;
    const t = setTimeout(() => setNotice((n) => (n === notice ? null : n)), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  // Resolves true when there is nothing to lose or the user chose Discard;
  // false (Stay) keeps the draft, the record and the session as they are.
  async function confirmDiscard(message = DISCARD_MESSAGES.cancel) {
    if (!hasChanges) return true;
    return discard.ask(message);
  }

  // Leaves the session: the form shows `record` read-only again.
  function endSession(record) {
    setForm(record ? { ...record } : { ...EMPTY_FORM });
    setSessionSnapshot(null);
    setFieldErrors({});
    setMode("view");
  }

  function chooseCompanyId(value) {
    // the company stays fixed while a record is being edited or created
    if (inSession) return;
    setCompanyId(value);
    setChecked(new Set());
    setNotice(null);
    // Phase C2.2c: nothing of the previous company stays listed or selected - its
    // selected party used to be looked up again under the new company (404).
    setSelectedId(null);
    setRecords([]);
    setForm({ ...EMPTY_FORM });
    try { localStorage.setItem(COMPANY_KEY, value); } catch { /* storage unavailable */ }
  }

  // keepId: the record to stay on after a save (otherwise the first record in
  // display order).
  async function loadRecords(keepId = null) {
    if (!companyId) return;
    const forCompany = companyId;
    recordsCompanyRef.current = forCompany;
    try {
      setLoading(true);
      setLoadError("");

      const res = await fetch(`${API_BASE}/api/genlib${companyQuery}`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();
      if (recordsCompanyRef.current !== forCompany) return; // a reply for a previous company is dropped

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setLoadError(data.message || "Failed to load General Libraries");
        setRecords([]);
        return;
      }

      const ordered = sortRecords(data, sortKey, { titleField: "name" });
      setRecords(ordered);
      setChecked((prev) => new Set([...prev].filter((id) => ordered.some((r) => r.id === id))));

      if (ordered.length > 0) {
        const first = ordered.find((r) => keepId !== null && Number(r.id) === Number(keepId)) || ordered[0];
        setSelectedId(first.id);
        setForm({ ...first });
      } else {
        setSelectedId(null);
        setForm({ ...EMPTY_FORM });
      }
    } catch (error) {
      console.error("LOAD GENLIB ERROR:", error);
      setLoadError("Unable to connect to the General Libraries server.");
    } finally {
      setLoading(false);
    }
  }

  // H7: search (code, name, type, email, mobile, telephone, TIN, category,
  // status) plus exact Party Type / Status filters - all client-side.
  const filteredRecords = useMemo(
    () => sortRecords(filterGenLibRecords(records, { search, type: typeFilter, status: statusFilter }), sortKey, { titleField: "name" }),
    [records, search, typeFilter, statusFilter, sortKey]
  );
  const listRecords = useMemo(() => filteredRecords.map((r) => ({ ...r, branchName: ownershipLabel(r, branches) })), [filteredRecords, branches]);
  const counts = useMemo(() => typeCounts(records), [records]);

  const currentIndex = records.findIndex((item) => item.id === selectedId);
  const toolbar = toolbarState({
    index: currentIndex,
    total: records.length,
    hasRecord: Boolean(form.id),
    isEditing: inSession,
    // no company resolved yet = nothing to import into
    busy: importPreviewLoading || importConfirming || !companyId,
  });
  const badge = statusBadge(form.status);
  const company = companies.find((c) => String(c.id) === String(companyId)) || null;

  // Opening another record (list, Previous / Next) ends the session; with
  // unsaved changes the user is asked first (Stay keeps everything).
  async function loadRecord(record) {
    if (mode === "edit" && record.id === selectedId) return; // already open for editing
    if (inSession && !(await confirmDiscard(DISCARD_MESSAGES.switchRecord))) return;
    setSelectedId(record.id);
    endSession(record);
  }

  const selectedRecord = records.find((item) => item.id === selectedId) || null;

  function getRecordDetails(record) {
    return [
      { label: "Code", value: record.code },
      { label: "Name", value: record.name },
      { label: "Type", value: typeLabel(record.type) },
      { label: "Branch", value: ownershipLabel(record, branches) },
      { label: "Status", value: record.status },
      { label: "Start Date", value: record.startDate },
      { label: "Created", value: record.createdAt },
    ];
  }

  // Customers -> AR, suppliers -> AP (ASTREABLUE's current transaction rule).
  // Balances and the trend are shown only to users who may open that report;
  // the server re-checks REPORTS.AR / REPORTS.AP.
  const recordLedger = selectedRecord && mode !== "add" ? ledgerForType(selectedRecord.type) : null;
  // Phase C2.4a-F1: the saved record's summary stays visible while it is edited
  // (it describes the saved record; nothing is re-requested on Edit / Cancel)
  const ledger = selectedRecord ? recordLedger : null;
  const canSeeBalance = ledger === "AR" ? can("REPORTS.AR", "VIEW") : ledger === "AP" ? can("REPORTS.AP", "VIEW") : false;
  const today = localToday();

  // Open balance: the existing aging report for this party (posted, base currency).
  const loadBalance = useCallback(async (record, kind) => {
    setBalance({ status: "loading", id: record.id });
    try {
      const qs = new URLSearchParams({ partyId: String(record.id), companyId: String(companyId), asOf: today });
      const res = await fetch(`${API_BASE}/api/reports/${kind === "AR" ? "ar" : "ap"}-aging?${qs}`, { credentials: "include", headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        if (selectedIdRef.current !== record.id) return;
        setBalance({ status: "error", id: record.id, message: data.message || "Unavailable" });
        return;
      }
      if (selectedIdRef.current !== record.id) return; // the user moved on
      const out = openBalanceFromAging(data);
      const aging = agingBreakdown(data);
      setBalance(out && aging ? { status: "ready", id: record.id, ...out, aging, asOf: data.asOfDate } : { status: "error", id: record.id, message: "Unavailable" });
    } catch {
      setBalance({ status: "error", id: record.id, message: "Unable to connect" });
    }
  }, [companyId, today]);

  // Billings / payables: ONE request - the party's statement of accounts for
  // the last 24 months (posted rows with dates), summarised client-side.
  const loadStatement = useCallback(async (record, kind) => {
    setStatement({ status: "loading", id: record.id });
    try {
      const win = statementWindow(today);
      const qs = new URLSearchParams({ partyId: String(record.id), companyId: String(companyId), from: win.from, to: win.to });
      const res = await fetch(`${API_BASE}/api/reports/${kind === "AR" ? "ar" : "ap"}-statement-of-accounts?${qs}`, { credentials: "include", headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        if (selectedIdRef.current !== record.id) return;
        setStatement({ status: "error", id: record.id, message: data.message || "Unavailable" });
        return;
      }
      if (selectedIdRef.current !== record.id) return; // the user moved on
      // the rows stay for the Documents tab and the 6 / 12 / 24-month trend
      setStatement({ status: "ready", id: record.id, kind, ...statementSummary(data, { kind, today }), body: { rows: Array.isArray(data.rows) ? data.rows : [], from: data.from, to: data.to }, baseCurrency: data.baseCurrency || null });
    } catch {
      setStatement({ status: "error", id: record.id, message: "Unable to connect" });
    }
  }, [companyId, today]);

  useEffect(() => {
    if (selectedRecord && ledger && canSeeBalance && companyId) {
      loadBalance(selectedRecord, ledger);
      loadStatement(selectedRecord, ledger);
    } else {
      setBalance({ status: "idle" });
      setStatement({ status: "idle" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRecord?.id, ledger, canSeeBalance, companyId]);

  // Phase C2.4a-F1: fields change only inside an edit / add session (the
  // inputs are disabled otherwise; this is the second line of defence).
  function updateField(key, value) {
    if (!isEditing) return;
    setForm((prev) => ({ ...prev, [key]: value }));
    if (fieldErrors[key]) setFieldErrors((prev) => ({ ...prev, [key]: "" }));
  }

  // New record (CREATE): a blank form; nothing is written until Save.
  async function handleAdd(opts) {
    if (!canCreate) return;
    if (!opts?.afterSave && inSession && !(await confirmDiscard(DISCARD_MESSAGES.add))) return;
    // after "Save & New" the saved record is the one to return to
    beforeAddRef.current = opts?.afterSave ? (opts.savedId ?? selectedId) : mode === "add" ? beforeAddRef.current : selectedId;
    const blank = {
      ...EMPTY_FORM,
      type: typeFilter || EMPTY_FORM.type,
      code: generateNextCode(records),
    };
    setMode("add");
    setSelectedId(null);
    setFieldErrors({});
    setNotice(null);
    setForm(blank);
    setSessionSnapshot(snapshotRecord(blank));
    setActiveTab("main");
  }

  // Edit (EDIT): unlocks the fields of the selected record and snapshots its
  // saved values for Cancel.
  function handleEdit() {
    if (!form.id || !canEditPerm || inSession) return;
    const saved = records.find((item) => item.id === selectedId) || form;
    setNotice(null);
    setForm({ ...saved });
    setSessionSnapshot(snapshotRecord(saved));
    setMode("edit");
    setActiveTab("main");
    setTimeout(() => document.getElementById("gl-name")?.focus(), 0);
  }

  async function handleDelete() {
    if (!form.id) return;
    // the SAVED record is deleted and named - never the unsaved edits. Unsaved
    // edits are discarded first (Stay keeps them) and the saved record is
    // shown again before the usual delete question.
    const target = records.find((item) => item.id === form.id) || form;
    if (inSession) {
      if (!(await confirmDiscard(DISCARD_MESSAGES.delete))) return;
      endSession(target);
    }

    const ok = window.confirm(`Delete "${target.code} - ${target.name}"?`);
    if (!ok) return;

    try {
      const res = await fetch(`${API_BASE}/api/genlib/${target.id}${companyQuery}`, {
        method: "DELETE",
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setNotice({ tone: "error", text: deleteRefusalText(data, target) });
        return;
      }

      setNotice({ tone: "ok", text: `${target.code} - ${target.name}: ${data.message || "Record deleted successfully"}` });
      await loadRecords();
      setSessionSnapshot(null);
      setMode("view");
    } catch (error) {
      console.error("DELETE GENLIB ERROR:", error);
      setNotice({ tone: "error", text: "Unable to delete the record. Nothing was changed." });
    }
  }

  async function deleteChecked() {
    const ids = [...checked];
    if (!ids.length || bulkBusy) return;
    if (!window.confirm(`Delete ${ids.length} selected record(s)? Records that are in use are not deleted.`)) return;
    setBulkBusy(true);
    try {
      const out = await postBulkDelete("/api/genlib/bulk-delete", ids, { companyId });
      setNotice(bulkResultText(out));
      if (!out.error) {
        setChecked(new Set());
        await loadRecords(selectedId);
      }
    } catch {
      setNotice({ tone: "error", text: "Unable to connect to the server. Nothing was deleted." });
    } finally {
      setBulkBusy(false);
    }
  }

  // Returns true when the record was saved.
  async function handleSave() {
    // only inside an authorised session; a save already running is never repeated
    if (!isEditing || savingRef.current) return false;
    if (!form.code.trim() || !form.name.trim()) {
      setFieldErrors({ code: form.code.trim() ? "" : "Code is required.", name: form.name.trim() ? "" : "Name is required." });
      setActiveTab("main");
      setCollapsed((c) => ({ ...c, basic: false }));
      setNotice({ tone: "error", text: "Code and Name are required." });
      return false;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const url =
        mode === "add"
          ? `${API_BASE}/api/genlib`
          : `${API_BASE}/api/genlib/${form.id}`;

      const method = mode === "add" ? "POST" : "PUT";

      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(),
        },
        credentials: "include",
        // the whole form, in the company the user works in
        body: JSON.stringify({ ...form, companyId }),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return false;
        const message = data.message || "Failed to save record";
        const field = saveErrorField(message);
        setFieldErrors(field ? { [field]: message } : {});
        if (field) {
          setActiveTab("main");
          setCollapsed((c) => ({ ...c, basic: false }));
        }
        setNotice({ tone: "error", text: message });
        return false;
      }

      setFieldErrors({});
      setNotice({ tone: "ok", text: `${form.code.trim()} - ${form.name.trim()}: ${data.message || "Record saved successfully"}` });
      await loadRecords(data.id || form.id || null);
      // saved: back to View Mode on the refreshed record
      setSessionSnapshot(null);
      setMode("view");
      return true;
    } catch (error) {
      console.error("SAVE GENLIB ERROR:", error);
      setNotice({ tone: "error", text: "Unable to save the record. Nothing was changed." });
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handleSaveAndNew() {
    if (await handleSave()) handleAdd({ afterSave: true });
  }

  // Cancel: no request is sent. Unsaved changes are confirmed first (Stay
  // keeps the draft). An edit returns to the record's last saved values; a
  // new record is dropped and the record selected before Add is shown again.
  async function handleCancel() {
    if (!inSession || saving) return;
    if (!(await confirmDiscard(DISCARD_MESSAGES.cancel))) return;
    if (mode === "edit") {
      endSession(records.find((item) => item.id === selectedId) || sessionSnapshot || form);
      return;
    }
    const back = cancelAddTarget(records, beforeAddRef.current);
    beforeAddRef.current = null;
    setSelectedId(back ? back.id : null);
    endSession(back);
  }

  function handlePrevious() {
    if (currentIndex > 0) {
      loadRecord(records[currentIndex - 1]);
    }
  }

  function handleNext() {
    if (currentIndex < records.length - 1) {
      loadRecord(records[currentIndex + 1]);
    }
  }

  async function downloadTemplate() {
    try {
      const res = await fetch(`${API_BASE}/api/genlib/template${companyQuery}`, {
        credentials: "include",
        headers: authHeaders(),
      });

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setNotice({ tone: "error", text: "Failed to generate the import template." });
        return;
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "General_Libraries_Template.xlsx";
      link.click();
      URL.revokeObjectURL(url);
      setNotice({ tone: "ok", text: "Import template downloaded (General_Libraries_Template.xlsx)." });
    } catch (error) {
      console.error("DOWNLOAD GENLIB TEMPLATE ERROR:", error);
      setNotice({ tone: "error", text: "Unable to download the import template." });
    }
  }

  function triggerImport() {
    importInputRef.current?.click();
  }

  // Step 1: READ-ONLY preview - no database write happens here.
  async function handleImportFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;

    setImportFile(file);
    setImportPreview(null);
    setImportResult(null);
    setImportError("");
    setImportPreviewLoading(true);

    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("companyId", companyId);

      const res = await fetch(`${API_BASE}/api/genlib/import/preview${companyQuery}`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: formData,
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setImportError(data.message || "Failed to read the file.");
        return;
      }

      setImportPreview(data);
    } catch (error) {
      console.error("GENLIB IMPORT PREVIEW ERROR:", error);
      setImportError("Unable to read the file.");
    } finally {
      setImportPreviewLoading(false);
      e.target.value = "";
    }
  }

  // Step 2: only on the explicit "Confirm Import" click - resubmits the SAME
  // file to the real import endpoint (the server re-validates against the
  // current database and inserts in one transaction).
  async function handleConfirmImport() {
    if (!importFile) return;
    setImportConfirming(true);

    try {
      const formData = new FormData();
      formData.append("file", importFile);
      formData.append("companyId", companyId);

      const res = await fetch(`${API_BASE}/api/genlib/import${companyQuery}`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: formData,
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setImportResult({ success: false, message: data.message || "Failed to import file.", skipped: data.skipped, warnings: data.warnings });
        return;
      }

      setImportResult({ success: true, imported: data.imported, skipped: data.skipped, warnings: data.warnings });
      await loadRecords();
    } catch (error) {
      console.error("IMPORT GENLIB ERROR:", error);
      setImportResult({ success: false, message: "Unable to import file." });
    } finally {
      setImportConfirming(false);
    }
  }

  function closeImport() {
    if (importConfirming) return;
    setImportFile(null);
    setImportPreview(null);
    setImportError("");
    setImportResult(null);
  }

  function toggleChecked(id) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSection(id) {
    setCollapsed((c) => ({ ...c, [id]: !c[id] }));
  }

  async function goTo(path) {
    if (!(await confirmDiscard(DISCARD_MESSAGES.leave))) return;
    navigate(path);
  }

  const selectableRows = canDeletePerm && !inSession;
  const filtersActive = Boolean(typeFilter || statusFilter || search.trim());
  const shownType = inSession ? form.type : selectedRecord?.type || typeFilter;
  const created = displayDate(form.createdAt);
  const partyWord = typeLabel(selectedRecord?.type || form.type) || "Party";
  // the form's own type (follows the Type field while editing); "Other" -> "party"
  const partyNoun = ["CUSTOMER", "SUPPLIER", "EMPLOYEE", "AFFILIATE", "BRANCH"].includes(String(form.type || "").toUpperCase()) ? typeLabel(form.type).toLowerCase() : "party";
  // Phase C2.4a: which branch the summary / trend report requests were scoped to
  const scopeText = branchScopeText({ activeBranchId: activeBranch.activeBranchId, label: activeBranch.label });
  const quick = recordLedger ? quickActionsFor(recordLedger, can) : [];
  const stmtReady = statement.status === "ready" && statement.id === selectedRecord?.id;
  const balReady = balance.status === "ready" && balance.id === selectedRecord?.id;
  // Phase C2.4e: the company base currency of this record's report figures -
  // known once the statement (which returns it) has answered for this record
  const stmtSettled = (statement.status === "ready" || statement.status === "error") && statement.id === selectedRecord?.id;
  const currency = baseCurrencyConfig(stmtReady ? statement.baseCurrency : null);
  const money = useMemo(() => moneyFormatter(currency.config), [currency.config.currencySymbol, currency.config.symbolPosition, currency.config.decimalPlaces, currency.config.decimalSeparator, currency.config.thousandSeparator, currency.config.spaceAfterSymbol]); // eslint-disable-line react-hooks/exhaustive-deps
  const currencyText = currency.known ? `${currency.code} (base currency)` : "currency not identified";
  // balances wait for the currency so they never change label after showing
  const balShown = balReady && stmtSettled;
  // Phase C2.4c: trend for the chosen range and the Documents list - both from
  // the statement already loaded for this record (no extra request)
  const trend = useMemo(() => (stmtReady ? billingTrend(statement.body, { kind: statement.kind, today, span: trendSpan }) : null), [stmtReady, statement, today, trendSpan]);
  const documents = useMemo(() => (stmtReady ? statementDocuments(statement.body, statement.kind) : []), [stmtReady, statement]);
  const docWindow = stmtReady && statement.body?.from ? `${displayDate(statement.body.from).date} - ${displayDate(statement.body.to || today).date}` : "";
  const billedWord = ledger === "AP" ? "Payables" : "Billings";
  const settledWord = ledger === "AP" ? "Payments" : "Collections";
  const sectionProps = (id) => ({ id, narrow, collapsed: Boolean(collapsed[id]) && !(id === "basic" && (fieldErrors.code || fieldErrors.name)), onToggle: toggleSection });

  return (
    <div className="gl-page gl-workspace">
      {discard.dialog}
      {/* ---- header: breadcrumb, title, More / Delete / Print / Save ---- */}
      <header className="gl-ws-header">
        <div className="gl-ws-heading">
          <nav className="gl-breadcrumb" aria-label="Breadcrumb">
            <Home size={12} aria-hidden="true" />
            <span>File Set-Up</span>
            <ChevronRight size={12} aria-hidden="true" />
            <span>General Libraries</span>
            {shownType ? (<><ChevronRight size={12} aria-hidden="true" /><span>{typeLabel(shownType, { plural: true })}</span></>) : null}
            {mode === "add" ? (<><ChevronRight size={12} aria-hidden="true" /><span aria-current="page">New record</span></>) : selectedRecord ? (<><ChevronRight size={12} aria-hidden="true" /><span aria-current="page">{selectedRecord.code}</span></>) : null}
          </nav>
          <h1>General Libraries</h1>
          <p className="gl-subtext">Maintain customers, suppliers, affiliates, branches, and other party records.</p>
        </div>

        <div className={`gl-toolbar gl-ws-actions${inSession ? " is-session" : ""}`}>
          <div className="gl-menu-wrap" ref={moreRef}>
            <button
              type="button"
              ref={moreBtnRef}
              className="btn gl-more-btn"
              aria-label="More actions"
              aria-expanded={moreOpen}
              aria-controls="gl-more-menu"
              onClick={() => { setMoreOpen((o) => !o); setSaveMenuOpen(false); }}
              data-testid="gl-more"
            >
              <MoreHorizontal size={16} aria-hidden="true" /> <span className="gl-btn-label">More</span> <ChevronDown size={14} aria-hidden="true" className="gl-more-caret" />
            </button>
            {moreOpen ? (
              <div className="gl-menu" id="gl-more-menu" onClick={() => setMoreOpen(false)}>
                {canCreate ? (
                  <button type="button" className="btn btn-primary" onClick={handleAdd}>
                    <Plus size={15} aria-hidden="true" /> Add Record
                  </button>
                ) : null}
                {canEditPerm ? (
                  <button type="button" className="btn" onClick={handleEdit} disabled={!toolbar.canEdit}>
                    <Pencil size={15} aria-hidden="true" /> Edit Record
                  </button>
                ) : null}
                {canCreate ? (
                  <button type="button" className="btn" onClick={triggerImport} disabled={!toolbar.canImport} data-testid="gl-import">
                    <Upload size={15} aria-hidden="true" /> {importPreviewLoading ? "Reading file..." : "Import"}
                  </button>
                ) : null}
                <button type="button" className="btn" onClick={downloadTemplate} disabled={!companyId} data-testid="gl-template">
                  <FileSpreadsheet size={15} aria-hidden="true" /> Generate Template
                </button>
              </div>
            ) : null}
          </div>
          <input
            type="file"
            ref={importInputRef}
            accept=".csv,.xls,.xlsx"
            style={{ display: "none" }}
            onChange={handleImportFileChange}
            aria-label="Choose a General Libraries file to import"
          />
          {canDeletePerm ? (
            <button type="button" className="btn btn-danger" onClick={handleDelete} disabled={!toolbar.canDelete}>
              <Trash2 size={15} aria-hidden="true" /> Delete
            </button>
          ) : null}
          <button type="button" className="btn gl-print-btn" onClick={() => window.print()} aria-label="Print" data-testid="gl-print">
            <Printer size={15} aria-hidden="true" /> <span className="gl-btn-label">Print</span>
          </button>
          {/* Phase C2.4a-F1: View Mode shows Edit (EDIT permission); an edit /
              add session shows Cancel and Save (Save & New in the caret menu) */}
          {editState.showEdit ? (
            <button type="button" className="btn btn-primary gl-edit-btn" onClick={handleEdit} data-testid="gl-edit">
              <Pencil size={15} aria-hidden="true" /> Edit
            </button>
          ) : null}
          {editState.showSaveCancel ? (
            <button type="button" className="btn gl-cancel-btn" onClick={handleCancel} disabled={saving} data-testid="gl-cancel">
              <X size={15} aria-hidden="true" /> Cancel
            </button>
          ) : null}
          {editState.showSaveCancel && isEditing ? (
            <div className={canCreate ? "gl-split" : "gl-split gl-split-single"} ref={saveRef}>
              <button type="button" className="btn btn-primary gl-split-main" onClick={handleSave} disabled={!editState.canSave} aria-busy={saving || undefined} title={editState.canSave || saving ? undefined : "No changes to save"} data-testid="gl-save">
                <Save size={15} aria-hidden="true" /> {saving ? "Saving..." : "Save"}
              </button>
              {canCreate ? (
                <button
                  type="button"
                  ref={saveBtnRef}
                  className="btn btn-primary gl-split-caret"
                  aria-label="More save options"
                  aria-expanded={saveMenuOpen}
                  aria-controls="gl-save-menu"
                  onClick={() => { setSaveMenuOpen((o) => !o); setMoreOpen(false); }}
                  data-testid="gl-save-options"
                >
                  <ChevronDown size={15} aria-hidden="true" />
                </button>
              ) : null}
              {saveMenuOpen && canCreate ? (
                <div className="gl-menu gl-menu-right" id="gl-save-menu" onClick={() => setSaveMenuOpen(false)}>
                  <button type="button" className="btn gl-menu-item" onClick={handleSaveAndNew} disabled={!editState.canSave} data-testid="gl-save-new">
                    <Plus size={15} aria-hidden="true" /> Save &amp; New
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {companyError ? <div className="gl-notice gl-notice-error" role="alert">{companyError}</div> : null}
      {notice ? (
        <div className={`gl-notice gl-notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} data-testid="gl-notice">
          <span>{notice.text}</span>
          {notice.items?.length ? <ul>{notice.items.map((t, i) => <li key={i}>{t}</li>)}</ul> : null}
          <button type="button" className="gl-notice-close" onClick={() => setNotice(null)} aria-label="Dismiss message">×</button>
        </div>
      ) : null}

      {/* ---- identity card (full width) with the compact record selector ---- */}
      <section className="gl-identity" data-testid="gl-identity" aria-label="Selected record">
        <span className="gl-avatar" aria-hidden="true" data-testid="gl-avatar" data-party-type={mode === "add" ? "NEW" : String(form.type || "").toUpperCase()}>
          {mode === "add" ? <Plus size={24} /> : <PartyTypeIcon type={form.type} size={28} />}
        </span>
        <div className="gl-identity-main">
          <div className="gl-identity-code">{mode === "add" ? "New record" : form.code || "-"}</div>
          <div className="gl-identity-line">
            <span className="gl-identity-name" title={form.name || undefined}>{mode === "add" ? (form.name || "Not saved yet") : form.name || (loading ? "Loading..." : "No record selected")}</span>
            {form.id || mode === "add" ? <span className="gl-type-pill">{typeLabel(form.type)}</span> : null}
            {mode === "view" && form.id ? (
              <span className={`gl-status-badge gl-status-badge--${badge.tone}`} data-testid="gl-status-badge">
                {badge.label}
              </span>
            ) : null}
            {/* Phase C2.4a-F1: the session's state - Editing, then Unsaved changes after a change */}
            {mode === "edit" && !hasChanges ? <span className="gl-dirty-pill gl-editing-pill" data-testid="gl-editing">Editing</span> : null}
            {hasChanges ? <span className="gl-dirty-pill" data-testid="gl-dirty">Unsaved changes</span> : null}
          </div>
        </div>
        <dl className="gl-identity-meta">
          <div>
            <dt>{typeFieldLabel(form.type)}</dt>
            <dd>{typeLabel(form.type) || "-"}</dd>
          </div>
          <div>
            <dt>Date Created</dt>
            <dd><CalendarDays size={14} aria-hidden="true" /> {mode === "add" ? "On save" : created.date}</dd>
            {created.time && mode !== "add" ? <dd className="gl-meta-sub">at {created.time}</dd> : null}
          </div>
          <div>
            <dt><label htmlFor="gl-owning-branch">Owning Branch</label></dt>
            <dd>
              <select
                id="gl-owning-branch"
                value={ownershipValue(form)}
                disabled={!isEditing}
                onChange={(e) => updateField("branchId", branchIdPayload(e.target.value))}
              >
                {ownershipOptions(branches).map((o) => (
                  <option key={o.value || "shared"} value={o.value}>{o.label}</option>
                ))}
              </select>
            </dd>
          </div>
        </dl>

        <div className="gl-finder" ref={finderRef}>
          <button type="button" className="btn btn-icon" onClick={handlePrevious} disabled={!toolbar.canPrevious} aria-label="Previous record" title="Previous record">
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            ref={finderBtnRef}
            className="btn gl-finder-toggle"
            aria-expanded={finderOpen}
            aria-controls="gl-finder-pop"
            onClick={() => setFinderOpen((o) => !o)}
            data-testid="gl-finder-toggle"
          >
            <Search size={14} aria-hidden="true" />
            <span>Records</span>
            <span className="gl-finder-count">{currentIndex >= 0 ? `${currentIndex + 1} / ${records.length}` : records.length}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <button type="button" className="btn btn-icon" onClick={handleNext} disabled={!toolbar.canNext} aria-label="Next record" title="Next record">
            <ChevronRight size={16} aria-hidden="true" />
          </button>

          {finderOpen ? (
            <div className="gl-finder-pop" id="gl-finder-pop" role="dialog" aria-label="Find a record" data-testid="gl-records">
              {companies.length > 1 ? (
                <label className="gl-filter-field">
                  Company
                  <select value={companyId} onChange={(e) => chooseCompanyId(e.target.value)} disabled={inSession} data-testid="gl-company">
                    {companies.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
                  </select>
                </label>
              ) : company ? (
                <p className="gl-company-line">Company: <strong>{company.name}</strong></p>
              ) : null}

              <label className="gl-search">
                <Search size={15} aria-hidden="true" />
                <span className="gl-sr-only">Search code, name, TIN, phone, email</span>
                <input ref={searchRef} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code, name, TIN, phone, email..." data-testid="gl-search" />
              </label>

              <div className="gl-filter-row">
                <label className="gl-filter-field">
                  Type
                  <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} aria-label="Filter by party type" data-testid="gl-type-filter">
                    <option value="">All types ({counts.total})</option>
                    {PARTY_TYPE_TABS.map((t) => (
                      <option key={t.key} value={t.key}>{t.label} ({counts[t.key]})</option>
                    ))}
                  </select>
                </label>
                <label className="gl-filter-field">
                  Status
                  <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter by status" data-testid="gl-status-filter">
                    <option value="">All statuses</option>
                    {STATUS_OPTIONS.map((item) => (
                      <option key={item} value={item}>{item}</option>
                    ))}
                  </select>
                </label>
                <label className="gl-filter-field">
                  Sort
                  <select value={sortKey} onChange={(e) => setSortKey(e.target.value)} aria-label="Sort records" data-testid="genlib-sort">
                    {sortOptions("Name").map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="gl-records-bar">
                <span role="status" data-testid="gl-result-count">{listRecords.length} of {records.length} record(s)</span>
                <button type="button" className="btn btn-ghost btn-small gl-clear" onClick={() => { setTypeFilter(""); setStatusFilter(""); setSearch(""); }} disabled={!filtersActive} data-testid="gl-clear-filters">
                  Clear Filters
                </button>
                {selectableRows && checked.size ? (
                  <button type="button" className="btn btn-danger btn-small" onClick={deleteChecked} disabled={bulkBusy} data-testid="gl-delete-selected">
                    <Trash2 size={14} aria-hidden="true" /> {bulkBusy ? "Deleting..." : `Delete selected (${checked.size})`}
                  </button>
                ) : null}
              </div>

              <div className="gl-record-list" role="listbox" aria-label="General Libraries records" aria-busy={loading} tabIndex={-1} data-testid="gl-record-list">
                {loadError ? (
                  <p className="gl-muted" role="alert">{loadError} <button type="button" className="btn btn-small" onClick={() => loadRecords(selectedId)}>Try again</button></p>
                ) : loading && !records.length ? (
                  <p className="gl-muted" role="status">Loading records...</p>
                ) : !listRecords.length ? (
                  <p className="gl-muted">{records.length ? "No matching records." : "No records yet."}</p>
                ) : (
                  listRecords.map((item) => {
                    const isSel = item.id === selectedId && mode !== "add";
                    return (
                      <div key={item.id} className={isSel ? "gl-record is-selected" : "gl-record"} data-testid="gl-record" data-code={item.code}>
                        {selectableRows ? (
                          <input type="checkbox" checked={checked.has(item.id)} onChange={() => toggleChecked(item.id)} aria-label={`Select ${item.code} ${item.name}`} />
                        ) : null}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSel}
                          className="gl-record-btn"
                          onClick={() => { loadRecord(item); setFinderOpen(false); }}
                        >
                          <span className="gl-record-top">
                            <strong>{item.code}</strong>
                            {RECORD_COLUMNS.find((c) => c.key === "status").render(item)}
                          </span>
                          <span className="gl-record-name">{item.name}</span>
                          <span className="gl-record-meta">{typeLabel(item.type)} · {item.branchName}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      <div className="gl-ws-body">
        <section className="gl-ws-main" aria-label="Record">
          {/* ---- tab strip (its own card, as in the reference) ---- */}
          <div className="gl-tabs gl-tabstrip" role="tablist" aria-label="Record details">
            {RECORD_TABS.map(([key, label]) => (
              <button
                key={key}
                id={`gl-tab-${key}`}
                role="tab"
                aria-selected={activeTab === key}
                aria-controls={`gl-panel-${key}`}
                tabIndex={activeTab === key ? 0 : -1}
                className={activeTab === key ? "gl-tab active" : "gl-tab"}
                onClick={(e) => { setActiveTab(key); e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }}
                onKeyDown={(e) => {
                  const next = nextTabKey(RECORD_TABS.map(([k]) => k), key, e.key);
                  if (!next) return;
                  e.preventDefault();
                  setActiveTab(next);
                  const el = document.getElementById(`gl-tab-${next}`);
                  el?.focus();
                  el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                }}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>

          {activeTab === "main" && (
            <div className="tab-panel" role="tabpanel" id="gl-panel-main" aria-labelledby="gl-tab-main">
              <GlSection {...sectionProps("basic")} icon={UserRound} title="Basic Information" sub={`Enter the basic details for this ${partyNoun}.`}>
                <div className="gl-grid gl-grid-3">
                  <div className="field">
                    <label htmlFor="gl-code">
                      Code <span className="fs-required" aria-hidden="true">*</span>
                    </label>
                    <input
                      id="gl-code"
                      aria-required="true"
                      aria-invalid={fieldErrors.code ? "true" : undefined}
                      aria-describedby={fieldErrors.code ? "gl-code-error" : undefined}
                      value={form.code}
                      placeholder="Enter code"
                      disabled={!isEditing}
                      onChange={(e) => updateField("code", e.target.value)}
                    />
                    {fieldErrors.code ? <span id="gl-code-error" className="gl-field-error">{fieldErrors.code}</span> : null}
                  </div>

                  <div className="field field-span-2">
                    <label htmlFor="gl-name">
                      {nameLabelFor(form.type)} <span className="fs-required" aria-hidden="true">*</span>
                    </label>
                    <AutoResizeTextarea
                      id="gl-name"
                      aria-required="true"
                      aria-invalid={fieldErrors.name ? "true" : undefined}
                      aria-describedby={fieldErrors.name ? "gl-name-error" : undefined}
                      value={form.name}
                      placeholder="Enter party name"
                      disabled={!isEditing}
                      onChange={(e) => updateField("name", e.target.value)}
                    />
                    {fieldErrors.name ? <span id="gl-name-error" className="gl-field-error">{fieldErrors.name}</span> : null}
                  </div>

                  <div className="field">
                    <label htmlFor="gl-type">
                      Type <span className="fs-required" aria-hidden="true">*</span>
                    </label>
                    <select
                      id="gl-type"
                      aria-required="true"
                      value={form.type}
                      disabled={!isEditing}
                      onChange={(e) => updateField("type", e.target.value)}
                    >
                      {PARTY_TYPES.map((item) => (
                        <option key={item}>{item}</option>
                      ))}
                    </select>
                  </div>

                  <div className="field">
                    <label htmlFor="gl-status">Status</label>
                    <div className={`gl-status-select gl-status-select--${badge.tone}`}>
                      <select
                        id="gl-status"
                        value={form.status}
                        disabled={!isEditing}
                        onChange={(e) => updateField("status", e.target.value)}
                      >
                        {STATUS_OPTIONS.map((item) => (
                          <option key={item}>{item}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="field">
                    <label htmlFor="gl-start-date">Start Date</label>
                    <input
                      id="gl-start-date"
                      type="date"
                      value={form.startDate || ""}
                      disabled={!isEditing}
                      onChange={(e) => updateField("startDate", e.target.value)}
                    />
                  </div>
                </div>
              </GlSection>

              <GlSection {...sectionProps("address")} icon={MapPin} title="Address Information" sub={`Enter the ${partyNoun}'s address details.`}>
                <div className="gl-grid">
                  <div className="field">
                    <label htmlFor="gl-address1">Address Line 1</label>
                    <AutoResizeTextarea
                      id="gl-address1"
                      value={form.address1 || ""}
                      placeholder="Enter address line 1"
                      disabled={!isEditing}
                      onChange={(e) => updateField("address1", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-address2">Address Line 2</label>
                    <AutoResizeTextarea
                      id="gl-address2"
                      value={form.address2 || ""}
                      placeholder="Enter address line 2"
                      disabled={!isEditing}
                      onChange={(e) => updateField("address2", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-address3">Address Line 3</label>
                    <AutoResizeTextarea
                      id="gl-address3"
                      value={form.address3 || ""}
                      placeholder="Enter address line 3"
                      disabled={!isEditing}
                      onChange={(e) => updateField("address3", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-attention">Attention</label>
                    <input
                      id="gl-attention"
                      value={form.attention || ""}
                      placeholder="Enter contact person or attention"
                      disabled={!isEditing}
                      onChange={(e) => updateField("attention", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-position">Position</label>
                    <input
                      id="gl-position"
                      value={form.position || ""}
                      placeholder="Enter position"
                      disabled={!isEditing}
                      onChange={(e) => updateField("position", e.target.value)}
                    />
                  </div>

                  <div className="field checkbox-field gl-checks">
                    <label className="checkbox-wrap">
                      <input
                        type="checkbox"
                        checked={!!form.isProspective}
                        disabled={!isEditing}
                        onChange={(e) => updateField("isProspective", e.target.checked)}
                      />
                      <span>
                        Prospective Client
                        <small>Mark if this is a prospective client</small>
                      </span>
                    </label>
                    <label className="checkbox-wrap">
                      <input
                        type="checkbox"
                        checked={!!form.isClient}
                        disabled={!isEditing}
                        onChange={(e) => updateField("isClient", e.target.checked)}
                      />
                      <span>
                        Client
                        <small>Mark if this party is a client</small>
                      </span>
                    </label>
                  </div>
                </div>
              </GlSection>

              <GlSection {...sectionProps("contact")} icon={Phone} title="Contact Information">
                <div className="gl-grid gl-grid-3">
                  <div className="field">
                    <label htmlFor="gl-mobile">Mobile Number</label>
                    <input
                      id="gl-mobile"
                      value={form.mobile || ""}
                      placeholder="Enter mobile number"
                      disabled={!isEditing}
                      onChange={(e) => updateField("mobile", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-telephone">Telephone Number</label>
                    <input
                      id="gl-telephone"
                      value={form.telephone || ""}
                      placeholder="Enter telephone number"
                      disabled={!isEditing}
                      onChange={(e) => updateField("telephone", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-fax">Fax Number</label>
                    <input
                      id="gl-fax"
                      value={form.fax || ""}
                      placeholder="Enter fax number"
                      disabled={!isEditing}
                      onChange={(e) => updateField("fax", e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gl-email">Email Address</label>
                    <input
                      id="gl-email"
                      type="email"
                      value={form.email || ""}
                      placeholder="Enter email address"
                      disabled={!isEditing}
                      onChange={(e) => updateField("email", e.target.value)}
                    />
                  </div>
                </div>
              </GlSection>

              <div className="gl-sec-pair">
                <GlSection {...sectionProps("tax")} icon={Receipt} title="Tax Information" sub="Enter tax and compliance information.">
                  <div className="gl-grid gl-grid-tax">
                    <div className="field">
                      <label htmlFor="gl-tin">TIN</label>
                      <input
                        id="gl-tin"
                        value={form.tin || ""}
                        placeholder="Enter TIN"
                        disabled={!isEditing}
                        onChange={(e) => updateField("tin", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-branch-code">Branch Code</label>
                      <input
                        id="gl-branch-code"
                        value={form.branchCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("branchCode", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-rdo-code" title="RDO Code">RDO</label>
                      <input
                        id="gl-rdo-code"
                        value={form.rdoCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("rdoCode", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-atc-code" title="ATC Code">ATC</label>
                      <input
                        id="gl-atc-code"
                        value={form.atcCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("atcCode", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-ewt-code">Withholding Tax</label>
                      <input
                        id="gl-ewt-code"
                        value={form.ewtCode || ""}
                        placeholder="EWT code"
                        disabled={!isEditing}
                        onChange={(e) => updateField("ewtCode", e.target.value)}
                      />
                    </div>
                  </div>
                </GlSection>

                {/* Phase C2.4c: real outstanding / overdue balances from the AR / AP
                    aging the page already reads (posted, base currency, branch
                    scope; REPORTS.AR / AP only). Credit limits and risk ratings
                    are not stored for parties, so none is shown or estimated. */}
                <GlSection {...sectionProps("credit")} icon={CreditCard} title="Credit Management" sub="Outstanding and overdue balances." >
                  {mode === "add" ? (
                    <p className="gl-unavailable">Save the record to see its balances.</p>
                  ) : !recordLedger ? (
                    <p className="gl-unavailable">{partyWord} records carry no AR / AP balances.</p>
                  ) : !canSeeBalance ? (
                    <p className="gl-unavailable" data-testid="gl-credit-denied">Needs access to the {recordLedger} reports.</p>
                  ) : balShown ? (
                    <>
                      <dl className="gl-stat-grid gl-credit-grid" data-testid="gl-credit">
                        <div data-testid="gl-credit-outstanding"><dt>Outstanding Balance</dt><dd>{money(balance.aging.total)}</dd><small>{balance.aging.documents} open document{balance.aging.documents === 1 ? "" : "s"}</small></div>
                        <div data-testid="gl-credit-overdue"><dt>Overdue Balance</dt><dd className={balance.aging.overdue > 0 ? "gl-amount-warn" : undefined}>{money(balance.aging.overdue)}</dd><small>past due date</small></div>
                        <div data-testid="gl-credit-current"><dt>Not Yet Due</dt><dd>{money(balance.aging.current)}</dd><small>due today or later</small></div>
                      </dl>
                      <p className="gl-scope-note" data-testid="gl-credit-scope">{scopeText ? `${scopeText} · ` : ""}Posted {recordLedger} documents as of {displayDate(balance.aging.asOf || today).date}, {currencyText}.</p>
                      <p className="gl-muted gl-credit-note" data-testid="gl-credit-unavailable">Credit limit, available credit and risk rating are not recorded for parties.</p>
                    </>
                  ) : (
                    <p className="gl-muted" role={balance.status === "error" ? "alert" : "status"} data-testid="gl-credit-state">{balance.status === "error" ? `Unavailable: ${balance.message}` : "Loading..."}</p>
                  )}
                </GlSection>
              </div>
            </div>
          )}

          {activeTab === "additional" && (
            <div className="tab-panel" role="tabpanel" id="gl-panel-additional" aria-labelledby="gl-tab-additional">
              <GlSection {...sectionProps("additional")} icon={Info} title="Additional Information" sub="Classification and notes.">
                <div className="gl-grid">
                  <div className="field">
                    <label htmlFor="gl-category">Category</label>
                    <select
                      id="gl-category"
                      value={form.category}
                      disabled={!isEditing}
                      onChange={(e) => updateField("category", e.target.value)}
                    >
                      {CATEGORY_OPTIONS.map((item) => (
                        <option key={item}>{item}</option>
                      ))}
                    </select>
                  </div>

                  <div className="field field-span-2">
                    <label htmlFor="gl-notes">Notes</label>
                    <textarea
                      id="gl-notes"
                      rows="5"
                      value={form.notes || ""}
                      placeholder="Enter notes"
                      disabled={!isEditing}
                      onChange={(e) => updateField("notes", e.target.value)}
                    />
                  </div>
                </div>
              </GlSection>
            </div>
          )}

          {activeTab === "billing" && (
            <div className="tab-panel" role="tabpanel" id="gl-panel-billing" aria-labelledby="gl-tab-billing">
              <GlSection {...sectionProps("billing")} icon={Wallet} title="Billing (Year to Date)" sub={ledger ? `Posted ${ledger} documents from January 1 to ${displayDate(today).date}.` : "Customers (AR) and suppliers (AP) only."}>
                {!ledger || !canSeeBalance ? (
                  <p className="gl-unavailable">{mode === "add" ? "Save the record to see its billing." : ledger ? `Needs access to the ${ledger} reports.` : `${partyWord} records carry no AR / AP documents.`}</p>
                ) : stmtReady ? (
                  <dl className="gl-stat-grid" data-testid="gl-billing-ytd">
                    <div><dt>{billedWord}</dt><dd>{money(statement.ytd.billed)}</dd></div>
                    <div><dt>{settledWord}</dt><dd>{money(statement.ytd.settled)}</dd></div>
                    <div><dt>Memos and reversals</dt><dd>{money(statement.ytd.other)}</dd></div>
                    <div><dt>Net change</dt><dd>{money(statement.ytd.net)}</dd></div>
                  </dl>
                ) : (
                  <p className="gl-muted" role={statement.status === "error" ? "alert" : "status"}>{statement.status === "error" ? statement.message : "Loading..."}</p>
                )}
              </GlSection>
              <GlSection {...sectionProps("taxreg")} icon={Receipt} title="Tax Registration" sub="Edit these on Main Information.">
                <dl className="gl-stat-grid gl-stat-grid--plain">
                  <div><dt>TIN</dt><dd>{form.tin || "-"}</dd></div>
                  <div><dt>Branch Code</dt><dd>{form.branchCode || "-"}</dd></div>
                  <div><dt>RDO Code</dt><dd>{form.rdoCode || "-"}</dd></div>
                  <div><dt>ATC Code</dt><dd>{form.atcCode || "-"}</dd></div>
                  <div><dt>Withholding Tax</dt><dd>{form.ewtCode || "-"}</dd></div>
                </dl>
              </GlSection>
            </div>
          )}

          {activeTab === "documents" && (
            <div className="tab-panel" role="tabpanel" id="gl-panel-documents" aria-labelledby="gl-tab-documents">
              <GlSection {...sectionProps("documents")} icon={FileText} title="Accounting Documents" sub={recordLedger ? `Posted ${recordLedger} documents for this ${partyNoun} - transactions, not uploaded files.` : "Customers (AR) and suppliers (AP) only."}>
                {mode === "add" ? (
                  <p className="gl-unavailable">Save the record to see its documents.</p>
                ) : !recordLedger ? (
                  <p className="gl-unavailable">{partyWord} records carry no AR / AP documents.</p>
                ) : !canSeeBalance ? (
                  <p className="gl-unavailable" data-testid="gl-docs-denied">Needs access to the {recordLedger} reports.</p>
                ) : stmtReady ? (
                  <>
                    <p className="gl-scope-note" data-testid="gl-docs-scope">{scopeText ? `${scopeText} · ` : ""}Statement of Account, {docWindow} · posted only · {currencyText}.</p>
                    {documents.length ? (
                      <div className="gl-docs-wrap" tabIndex={0} role="region" aria-label="Posted accounting documents">
                        <table className="gl-docs" data-testid="gl-docs">
                          <thead>
                            <tr>
                              <th scope="col">Date</th>
                              <th scope="col">Document</th>
                              <th scope="col">Reference</th>
                              <th scope="col" className="gl-docs-particulars">Particulars</th>
                              <th scope="col">Due</th>
                              <th scope="col" className="gl-num">{recordLedger === "AP" ? "Payable" : "Charge"}</th>
                              <th scope="col" className="gl-num">{recordLedger === "AP" ? "Payment" : "Collection"}</th>
                              <th scope="col" className="gl-num">Balance</th>
                            </tr>
                          </thead>
                          <tbody>
                            {documents.map((d) => (
                              <tr key={d.key} data-testid="gl-doc-row">
                                <td>{displayDate(d.date).date}</td>
                                <td>{d.type}</td>
                                <td className="gl-docs-ref">
                                  {/* Phase C2.4e: the genuine record (id from the statement service), only with that module's VIEW */}
                                  {documentLink(d, can) ? <Link to={documentLink(d, can)} className="gl-docs-link" data-testid="gl-doc-link">{d.reference}</Link> : d.reference}
                                </td>
                                <td className="gl-docs-particulars" title={d.particulars || undefined}>{d.particulars || "-"}</td>
                                <td>{d.dueDate ? displayDate(d.dueDate).date : "-"}</td>
                                <td className="gl-num">{d.charge ? money(d.charge) : "-"}</td>
                                <td className="gl-num">{d.settlement ? money(d.settlement) : "-"}</td>
                                <td className="gl-num">{money(d.balance)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="gl-muted" data-testid="gl-docs-empty">No posted {recordLedger} documents for this {partyNoun} in this period.</p>
                    )}
                    <p className="gl-muted gl-docs-note">{documents.length} document{documents.length === 1 ? "" : "s"} · open the Statement of Account report for other periods.</p>
                  </>
                ) : (
                  <p className="gl-muted" role={statement.status === "error" ? "alert" : "status"} data-testid="gl-docs-state">{statement.status === "error" ? `Unavailable: ${statement.message}` : "Loading..."}</p>
                )}
              </GlSection>
            </div>
          )}
        </section>

        {/* ---- right column: Quick Actions, Summary, Billings trend, Recent Activities ---- */}
        <aside className="gl-ws-side" aria-label="Quick actions and summary">
          <section className="gl-panel" aria-labelledby="gl-quick-title" data-testid="gl-quick">
            <h2 id="gl-quick-title"><Zap size={16} aria-hidden="true" /> Quick Actions</h2>
            {quick.length ? (
              <>
                <div className="gl-quick-grid">
                  {quick.map((a) => (
                    <button
                      key={a.key}
                      type="button"
                      className={`gl-quick gl-quick--${a.tone}`}
                      onClick={() => goTo(a.key === "aging" ? agingReportLink({ kind: recordLedger, asOf: today, companyId }) : a.key === "transactions" ? statementLink({ kind: recordLedger, companyId, partyId: selectedRecord?.id }) : a.path)}
                      data-testid={`gl-quick-${a.key}`}
                    >
                      {a.key === "aging" ? <CalendarDays size={18} aria-hidden="true" /> : a.key === "transactions" ? <ClipboardList size={18} aria-hidden="true" /> : a.key === "po" ? <ShoppingCart size={18} aria-hidden="true" /> : <FileText size={18} aria-hidden="true" />}
                      <span>{a.label}</span>
                    </button>
                  ))}
                </div>
                <p className="gl-quick-note">View Transactions opens this {recordLedger === "AR" ? "customer" : "supplier"}'s statement.</p>
              </>
            ) : (
              <p className="gl-muted">{mode === "add" ? "Save the record first." : recordLedger ? "You have no access to the related pages." : `No transaction shortcuts for ${partyWord.toLowerCase()} records.`}</p>
            )}
          </section>

          <section className="gl-panel" aria-labelledby="gl-summary-title" data-testid="gl-summary">
            <h2 id="gl-summary-title"><BarChart3 size={16} aria-hidden="true" /> {ledger ? `${partyWord} Summary` : "Record Summary"}</h2>
            {!selectedRecord || mode === "add" ? (
              <p className="gl-muted">{mode === "add" ? "Save the record to see its summary." : "Select a record."}</p>
            ) : ledger && canSeeBalance ? (
              <>
              {scopeText ? <p className="gl-scope-note" data-testid="gl-sum-scope">{scopeText} · posted amounts only</p> : null}
              <dl className="gl-summary-grid">
                <div data-testid="gl-sum-billed">
                  <dt>{billedWord} (YTD)</dt>
                  <dd>{stmtReady ? money(statement.ytd.billed) : statement.status === "error" ? "Unavailable" : "..."}</dd>
                </div>
                <div data-testid="gl-balance">
                  <dt>Outstanding {ledger}</dt>
                  <dd>{balShown ? money(balance.total) : balance.status === "error" ? "Unavailable" : "..."}</dd>
                </div>
                <div data-testid="gl-sum-docs">
                  <dt>Open Documents</dt>
                  <dd>{balShown ? balance.documents : "..."}</dd>
                </div>
                <div data-testid="gl-sum-since">
                  <dt>{partyWord} Since</dt>
                  <dd>{displayDate(selectedRecord.startDate || selectedRecord.createdAt).date}</dd>
                </div>
              </dl>
              </>
            ) : (
              <dl className="gl-summary-grid">
                {getRecordDetails(selectedRecord).filter((d) => ["Type", "Branch", "Status", "Start Date"].includes(d.label)).map((d) => (
                  <div key={d.label}><dt>{d.label}</dt><dd>{d.value || "-"}</dd></div>
                ))}
              </dl>
            )}
          </section>

          <section className="gl-panel" aria-labelledby="gl-trend-title" data-testid="gl-trend">
            <div className="gl-panel-head">
              <h2 id="gl-trend-title"><BarChart3 size={16} aria-hidden="true" /> {billedWord} Trend</h2>
              {/* Phase C2.4c: 6 / 12 / 24 months - all inside the 24-month statement already loaded */}
              <label className="gl-trend-range">
                <span className="gl-sr-only">Trend range</span>
                <select value={trendSpan} onChange={(e) => setTrendSpan(Number(e.target.value))} data-testid="gl-trend-range">
                  {TREND_RANGES.map((n) => <option key={n} value={n}>Last {n} months</option>)}
                </select>
              </label>
            </div>
            {ledger && canSeeBalance && stmtReady && trend ? (
              <>
                {scopeText ? <p className="gl-scope-note" data-testid="gl-trend-scope">{scopeText}</p> : null}
                <TrendBars months={trend.months} label={billedWord} span={trend.span} money={money} />
                <dl className="gl-trend-foot" data-testid="gl-trend-foot">
                  <div><dt>{billedWord} ({trend.span} mo)</dt><dd>{money(trend.total)}</dd></div>
                  <div>
                    <dt>vs. prior {trend.span} mo</dt>
                    <dd title={trend.priorTotal === null ? "The earlier period is outside the loaded 24 months" : undefined}>{trend.priorTotal === null ? "n/a" : trend.changePct === null ? "-" : `${trend.changePct > 0 ? "+" : ""}${trend.changePct}%`}</dd>
                  </div>
                  <div><dt>Avg. Monthly</dt><dd>{money(trend.avgMonthly)}</dd></div>
                </dl>
              </>
            ) : (
              <p className="gl-muted" role={statement.status === "error" ? "alert" : undefined}>
                {mode === "add" || !selectedRecord ? "Select a saved record." : !ledger ? `Billings apply to customers (AR) and suppliers (AP) only.` : !canSeeBalance ? `Needs access to the ${ledger} reports.` : statement.status === "error" ? statement.message : "Loading..."}
              </p>
            )}
          </section>

          <section className="gl-panel" aria-labelledby="gl-activity-title" data-testid="gl-activity">
            <h2 id="gl-activity-title"><History size={16} aria-hidden="true" /> Recent Activities</h2>
            <p className="gl-unavailable">Not recorded yet: changes to party records are not written to the activity log, so there is no history to show.</p>
          </section>
        </aside>
      </div>

      {importFile && (
        <div className="rtm-overlay" onClick={(e) => e.target === e.currentTarget && closeImport()}>
          <div className="rtm-modal gl-import-modal" role="dialog" aria-modal="true" aria-labelledby="gl-import-title">
            <div className="rtm-header">
              <div>
                <h2 id="gl-import-title">Import General Libraries</h2>
                <p className="rtm-subtitle">{importFile.name}{company ? ` - ${company.name}` : ""}</p>
              </div>
              <button type="button" className="rtm-close" onClick={closeImport} disabled={importConfirming} aria-label="Close">
                &times;
              </button>
            </div>

            <div className="rtm-body">
              {importPreviewLoading && <div className="rtm-loading">Reading file...</div>}

              {!importPreviewLoading && importError && <div className="rtm-error-banner">{importError}</div>}

              {!importPreviewLoading && !importError && importPreview && !importResult && (
                <>
                  <p>
                    <strong>{importPreview.totalRows}</strong> row(s) detected &mdash;{" "}
                    <strong>{importPreview.readyCount}</strong> ready to import,{" "}
                    <strong>{importPreview.skipped?.length || 0}</strong> will be skipped
                    {importPreview.warnings?.length ? (
                      <>
                        , <strong>{importPreview.warnings.length}</strong> warning(s)
                      </>
                    ) : null}
                    .
                  </p>
                  <p className="rtm-hint">Nothing has been saved yet. Review the rows below, then confirm to import.</p>

                  {/* Owning Branch column present: where each ready row will go. */}
                  {importPreview.ownership?.length > 0 && (
                    <p className="import-ownership-summary" data-testid="genlib-import-ownership">
                      Owning branch:{" "}
                      {importPreview.ownership.map((o, i) => (
                        <span key={o.owner}>{i > 0 ? ", " : ""}<strong>{o.owner}</strong> {o.count}</span>
                      ))}
                    </p>
                  )}

                  {importPreview.ready?.length > 0 && (
                    <div className="gl-import-section">
                      <h4>Ready to import ({importPreview.ready.length})</h4>
                      <ul className="gl-import-list" tabIndex={0} aria-label="Ready to import">
                        {importPreview.ready.map((r) => (
                          <li key={r.row}>
                            Row {r.row} | {r.code} | {r.name} ({r.type}, {r.status}){r.owningBranch ? ` → ${r.owningBranch}` : ""}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <GenLibImportIssues skipped={importPreview.skipped} warnings={importPreview.warnings} />
                </>
              )}

              {importResult &&
                (importResult.success ? (
                  <>
                    <p className="gl-import-summary">
                      Imported: <strong>{importResult.imported}</strong> &nbsp;|&nbsp; Skipped:{" "}
                      <strong>{importResult.skipped?.length || 0}</strong> &nbsp;|&nbsp; Warnings:{" "}
                      <strong>{importResult.warnings?.length || 0}</strong>
                    </p>
                    <GenLibImportIssues skipped={importResult.skipped} warnings={importResult.warnings} />
                  </>
                ) : (
                  <>
                    <div className="rtm-error-banner">{importResult.message}</div>
                    <GenLibImportIssues skipped={importResult.skipped} warnings={importResult.warnings} />
                  </>
                ))}
            </div>

            <div className="rtm-footer">
              {!importResult ? (
                <>
                  <button type="button" className="rtm-btn-secondary" onClick={closeImport} disabled={importConfirming}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="rtm-btn-primary"
                    onClick={handleConfirmImport}
                    disabled={importPreviewLoading || !!importError || !importPreview || importPreview.readyCount === 0 || importConfirming}
                  >
                    {importConfirming ? "Importing..." : "Confirm Import"}
                  </button>
                </>
              ) : (
                <button type="button" className="rtm-btn-primary" onClick={closeImport}>
                  Close
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// A section card (the reference's Basic / Address / Contact / Tax / Credit
// cards). On phones the header gets a collapse toggle (TEST CASE 1: "Collapsible
// cards on mobile"); a section holding a field error is always open.
function GlSection({ id, icon: Icon, title, sub, narrow, collapsed, onToggle, className = "", children }) {
  const open = !(narrow && collapsed);
  return (
    <section className={`gl-sec ${className}`.trim()} aria-labelledby={`gl-sec-${id}`}>
      <div className="gl-sec-head">
        <span className="gl-sec-icon" aria-hidden="true"><Icon size={14} /></span>
        <div className="gl-sec-titles">
          <h2 id={`gl-sec-${id}`} className="gl-section-title">{title}</h2>
          {sub ? <p className="gl-section-sub">{sub}</p> : null}
        </div>
        {narrow ? (
          <button
            type="button"
            className="gl-sec-toggle"
            aria-expanded={open}
            aria-controls={`gl-sec-body-${id}`}
            aria-label={`${open ? "Collapse" : "Expand"} ${title}`}
            onClick={() => onToggle(id)}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="gl-sec-body" id={`gl-sec-body-${id}`} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

// 12 monthly bars (one series: the title names it, no legend). Each bar is
// focusable and named; hover / focus shows its value; a table view is provided
// for screen readers.
function TrendBars({ months, label, span = 12, money }) {
  const [active, setActive] = useState(null);
  const max = Math.max(0, ...months.map((m) => m.total));
  const top = niceCeiling(max);
  const shown = active === null ? null : months[active];
  return (
    <div className={span > 12 ? "gl-trend-chart is-dense" : "gl-trend-chart"} data-span={span}>
      <div className="gl-trend-tip" aria-live="polite">{shown ? `${shown.label} ${shown.year}: ${money(shown.total)}` : ""}</div>
      <div className="gl-trend-plot">
        <div className="gl-trend-axis" aria-hidden="true">
          <span>{compactAmount(top)}</span>
          <span>{compactAmount(top / 2)}</span>
          <span>0</span>
        </div>
        <div className="gl-trend-bars">
          {months.map((m, i) => (
            <div
              key={m.key}
              className="gl-trend-col"
              tabIndex={0}
              aria-label={`${m.label} ${m.year}: ${money(m.total)}`}
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive(null)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
            >
              <span className="gl-trend-bar" style={{ height: top ? `${(m.total / top) * 100}%` : 0 }} />
              <span className="gl-trend-month" aria-hidden="true">{m.label}</span>
            </div>
          ))}
          {max === 0 ? <p className="gl-trend-empty">No posted {label.toLowerCase()} in the last {span} months.</p> : null}
        </div>
      </div>
      <div className="gl-sr-only">
        <table>
          <caption>{label} by month, last {span} months</caption>
          <thead><tr><th scope="col">Month</th><th scope="col">Amount</th></tr></thead>
          <tbody>{months.map((m) => <tr key={m.key}><td>{m.label} {m.year}</td><td>{money(m.total)}</td></tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}

// Row-numbered skipped reasons ("Row X | Code | reason") + warnings, shared by
// the preview and the result. Each list scrolls inside the dialog.
function GenLibImportIssues({ skipped, warnings }) {
  return (
    <>
      {skipped?.length > 0 && (
        <div className="gl-import-section">
          <h4>Skipped rows ({skipped.length})</h4>
          <ul className="gl-import-list" tabIndex={0} aria-label="Skipped rows">
            {skipped.map((s, i) => (
              <li key={i}>
                Row {s.row} | {s.code || "-"} | {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {warnings?.length > 0 && (
        <div className="gl-import-section">
          <h4>Warnings ({warnings.length})</h4>
          <ul className="gl-import-list" tabIndex={0} aria-label="Warnings">
            {warnings.map((w, i) => (
              <li key={i}>
                Row {w.row}: {w.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
