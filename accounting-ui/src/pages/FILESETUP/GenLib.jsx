import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  BarChart3,
  Building2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Info,
  MapPin,
  Pencil,
  Phone,
  Plus,
  Printer,
  Receipt,
  Search,
  Trash2,
  Upload,
  UserRound,
  Zap,
} from "lucide-react";
import { generateNextCode } from "../../utils/genLibCode";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import usePermissions from "../../hooks/usePermissions";
import AutoResizeTextarea from "../../components/AutoResizeTextarea";
import { DEFAULT_SORT, filterGenLibRecords, sortOptions, sortRecords, statusBadge, toolbarState } from "./fileSetupRecords.mjs";
import { postBulkDelete } from "../../utils/fileSetupBulkDelete";
import useAuthorizedBranches from "../../hooks/useAuthorizedBranches";
import { useActiveBranchDirtyGuard } from "../../context/ActiveBranchContext";
import { ownershipLabel, ownershipOptions, ownershipValue, branchIdPayload } from "./branchOwnership.mjs";
import { agingReportLink } from "../../utils/dashboardModel.mjs";
import {
  PARTY_TYPE_TABS,
  typeLabel,
  typeCounts,
  initialsOf,
  ledgerForType,
  openBalanceFromAging,
  chooseCompany,
  saveErrorField,
  deleteRefusalText,
  bulkResultText,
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

// The record list in the Records panel (Phase B2; formerly the View dialog).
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

function money(n) {
  return `₱${Number(n || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Test Case 1 Phase B2 - the owner's General Libraries workspace (TEST CASE
// 1.docx p.20): breadcrumb + title + actions, party-type navigation, an
// identity card, tabbed sections (Basic / Address / Contact, Billing & Tax,
// Additional), and a right column with the record browser, a summary and
// quick actions. Real fields and existing, permission-checked endpoints only;
// every request names the company the user works in (GET /api/companies),
// so users with several companies are served too.
export default function GenLib() {
  const navigate = useNavigate();
  const { can } = usePermissions();
  const canCreate = can("FILESETUP.GENLIB", "CREATE");
  const canEditPerm = can("FILESETUP.GENLIB", "EDIT");
  const canDeletePerm = can("FILESETUP.GENLIB", "DELETE");
  const [records, setRecords] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [mode, setMode] = useState("view");
  // System-wide Active Branch: switching branch while adding/editing asks first.
  useActiveBranchDirtyGuard("genlib-form", mode === "add" || mode === "edit");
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
  // Phase B2: company context, messages, field errors, row checkboxes, balance.
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState("");
  const [companyError, setCompanyError] = useState("");
  // Multi-Branch Phase C-2A: Shared vs branch-only parties (server-enforced),
  // for the company this page works in (Phase B2).
  const { branches } = useAuthorizedBranches(companyId);
  const [notice, setNotice] = useState(null); // { tone, text, items? }
  const [fieldErrors, setFieldErrors] = useState({});
  const [checked, setChecked] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [balance, setBalance] = useState({ status: "idle" });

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

  const isEditing = mode === "add" || mode === "edit";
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
        const chosen = chooseCompany(list, remembered);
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

  function chooseCompanyId(value) {
    if (isEditing) return;
    setCompanyId(value);
    setChecked(new Set());
    setNotice(null);
    try { localStorage.setItem(COMPANY_KEY, value); } catch { /* storage unavailable */ }
  }

  // keepId: the record to stay on after a save (otherwise the first record in
  // display order).
  async function loadRecords(keepId = null) {
    if (!companyId) return;
    try {
      setLoading(true);
      setLoadError("");

      const res = await fetch(`${API_BASE}/api/genlib${companyQuery}`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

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
    isEditing,
    // no company resolved yet = nothing to import into
    busy: importPreviewLoading || importConfirming || !companyId,
  });
  const badge = statusBadge(form.status);
  const company = companies.find((c) => String(c.id) === String(companyId)) || null;

  function loadRecord(record) {
    setSelectedId(record.id);
    setForm({ ...record });
    setFieldErrors({});
    setMode("view");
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

  // Open AR / AP balance of the selected party: the existing aging report for
  // this party (posted documents, base currency) - shown only to users who may
  // open that report; the server re-checks REPORTS.AR / REPORTS.AP.
  const ledger = selectedRecord && !isEditing ? ledgerForType(selectedRecord.type) : null;
  const canSeeBalance = ledger === "AR" ? can("REPORTS.AR", "VIEW") : ledger === "AP" ? can("REPORTS.AP", "VIEW") : false;
  const loadBalance = useCallback(async (record, kind) => {
    setBalance({ status: "loading", id: record.id });
    try {
      const qs = new URLSearchParams({ partyId: String(record.id), companyId: String(companyId), asOf: new Date().toISOString().slice(0, 10) });
      const res = await fetch(`${API_BASE}/api/reports/${kind === "AR" ? "ar" : "ap"}-aging?${qs}`, { credentials: "include", headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setBalance({ status: "error", id: record.id, message: data.message || "Unavailable" });
        return;
      }
      const out = openBalanceFromAging(data);
      setBalance(out ? { status: "ready", id: record.id, ...out, asOf: data.asOfDate } : { status: "error", id: record.id, message: "Unavailable" });
    } catch {
      setBalance({ status: "error", id: record.id, message: "Unable to connect" });
    }
  }, [companyId]);
  useEffect(() => {
    if (selectedRecord && ledger && canSeeBalance && companyId) loadBalance(selectedRecord, ledger);
    else setBalance({ status: "idle" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRecord?.id, ledger, canSeeBalance, companyId]);

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (fieldErrors[key]) setFieldErrors((prev) => ({ ...prev, [key]: "" }));
  }

  function handleAdd() {
    setMode("add");
    setSelectedId(null);
    setFieldErrors({});
    setNotice(null);
    setForm({
      ...EMPTY_FORM,
      type: typeFilter || EMPTY_FORM.type,
      code: generateNextCode(records),
    });
    setActiveTab("main");
  }

  function handleEdit() {
    if (!form.id) return;
    setNotice(null);
    setMode("edit");
  }

  async function handleDelete() {
    if (!form.id) return;

    const ok = window.confirm(`Delete "${form.code} - ${form.name}"?`);
    if (!ok) return;

    try {
      const res = await fetch(`${API_BASE}/api/genlib/${form.id}${companyQuery}`, {
        method: "DELETE",
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setNotice({ tone: "error", text: deleteRefusalText(data, form) });
        return;
      }

      setNotice({ tone: "ok", text: `${form.code} - ${form.name}: ${data.message || "Record deleted successfully"}` });
      await loadRecords();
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

  async function handleSave() {
    if (!form.code.trim() || !form.name.trim()) {
      setFieldErrors({ code: form.code.trim() ? "" : "Code is required.", name: form.name.trim() ? "" : "Name is required." });
      setActiveTab("main");
      setNotice({ tone: "error", text: "Code and Name are required." });
      return;
    }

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
        if (handleAuthError(res.status)) return;
        const message = data.message || "Failed to save record";
        const field = saveErrorField(message);
        setFieldErrors(field ? { [field]: message } : {});
        if (field) setActiveTab("main");
        setNotice({ tone: "error", text: message });
        return;
      }

      setFieldErrors({});
      setNotice({ tone: "ok", text: `${form.code.trim()} - ${form.name.trim()}: ${data.message || "Record saved successfully"}` });
      await loadRecords(data.id || form.id || null);
      setMode("view");
    } catch (error) {
      console.error("SAVE GENLIB ERROR:", error);
      setNotice({ tone: "error", text: "Unable to save the record. Nothing was changed." });
    }
  }

  function handleCancel() {
    if (selectedId) {
      const original = records.find((item) => item.id === selectedId);
      if (original) setForm({ ...original });
    } else if (records[0]) {
      setSelectedId(records[0].id);
      setForm({ ...records[0] });
    } else {
      setForm({ ...EMPTY_FORM });
    }
    setFieldErrors({});
    setMode("view");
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

  const selectableRows = canDeletePerm && !isEditing;
  const filtersActive = Boolean(typeFilter || statusFilter || search.trim());
  const shownType = isEditing ? form.type : selectedRecord?.type || typeFilter;

  return (
    <div className="gl-page gl-workspace">
      {/* ---- header: breadcrumb, title, actions (owner's reference) ---- */}
      <header className="gl-ws-header">
        <div className="gl-ws-heading">
          <nav className="gl-breadcrumb" aria-label="Breadcrumb">
            <span>File Set-Up</span>
            <ChevronRight size={13} aria-hidden="true" />
            <span>General Libraries</span>
            {shownType ? (<><ChevronRight size={13} aria-hidden="true" /><span>{typeLabel(shownType, { plural: true })}</span></>) : null}
            {mode === "add" ? (<><ChevronRight size={13} aria-hidden="true" /><span aria-current="page">New record</span></>) : selectedRecord ? (<><ChevronRight size={13} aria-hidden="true" /><span aria-current="page">{selectedRecord.code}</span></>) : null}
          </nav>
          <h1>General Libraries</h1>
          <p className="gl-subtext">Maintain customers, suppliers, affiliates, branches, and other party records.</p>
        </div>

        <div className="gl-toolbar gl-ws-actions">
          <button type="button" className="btn btn-ghost" onClick={() => window.print()} data-testid="gl-print">
            <Printer size={15} aria-hidden="true" /> Print
          </button>
          <button type="button" className="btn" onClick={downloadTemplate} disabled={!companyId} data-testid="gl-template">
            <FileSpreadsheet size={15} aria-hidden="true" /> Generate Template
          </button>
          {canCreate ? (
            <button type="button" className="btn" onClick={triggerImport} disabled={!toolbar.canImport} data-testid="gl-import">
              <Upload size={15} aria-hidden="true" /> {importPreviewLoading ? "Reading file..." : "Import"}
            </button>
          ) : null}
          <input
            type="file"
            ref={importInputRef}
            accept=".csv,.xls,.xlsx"
            style={{ display: "none" }}
            onChange={handleImportFileChange}
            aria-label="Choose a General Libraries file to import"
          />
          {isEditing ? (
            <>
              <button type="button" className="btn" onClick={handleCancel} data-testid="gl-cancel">Cancel</button>
              <button type="button" className="btn btn-primary" onClick={handleSave} data-testid="gl-save">Save Record</button>
            </>
          ) : (
            <>
              {canDeletePerm ? (
                <button type="button" className="btn btn-danger" onClick={handleDelete} disabled={!toolbar.canDelete}>
                  <Trash2 size={15} aria-hidden="true" /> Delete
                </button>
              ) : null}
              {canEditPerm ? (
                <button type="button" className="btn" onClick={handleEdit} disabled={!toolbar.canEdit}>
                  <Pencil size={15} aria-hidden="true" /> Edit
                </button>
              ) : null}
              {canCreate ? (
                <button type="button" className="btn btn-primary" onClick={handleAdd}>
                  <Plus size={15} aria-hidden="true" /> Add Record
                </button>
              ) : null}
            </>
          )}
        </div>
      </header>

      {/* ---- party-type navigation (owner's Customers / Suppliers / ... menu) ---- */}
      <nav className="gl-type-nav" aria-label="Party types">
        {[{ key: "", label: "All", count: counts.total }, ...PARTY_TYPE_TABS.map((t) => ({ key: t.key, label: t.label, count: counts[t.key] }))].map((t) => (
          <button
            key={t.key || "all"}
            type="button"
            className={typeFilter === t.key ? "gl-type-chip is-active" : "gl-type-chip"}
            aria-pressed={typeFilter === t.key}
            onClick={() => setTypeFilter(t.key)}
            data-testid={`gl-type-${(t.key || "all").toLowerCase()}`}
          >
            {t.label} <span className="gl-type-count">{t.count}</span>
          </button>
        ))}
      </nav>

      {companyError ? <div className="gl-notice gl-notice-error" role="alert">{companyError}</div> : null}
      {notice ? (
        <div className={`gl-notice gl-notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} data-testid="gl-notice">
          <span>{notice.text}</span>
          {notice.items?.length ? <ul>{notice.items.map((t, i) => <li key={i}>{t}</li>)}</ul> : null}
          <button type="button" className="gl-notice-close" onClick={() => setNotice(null)} aria-label="Dismiss message">×</button>
        </div>
      ) : null}

      <div className="gl-ws-body">
        <section className="gl-ws-main" aria-label="Record">
          {/* ---- identity card ---- */}
          <div className="gl-identity" data-testid="gl-identity">
            <span className="gl-avatar" aria-hidden="true">{mode === "add" ? <Plus size={22} /> : initialsOf(form.name, form.code)}</span>
            <div className="gl-identity-main">
              <div className="gl-identity-code">{mode === "add" ? "New record" : form.code || "-"}</div>
              <div className="gl-identity-name">{mode === "add" ? (form.name || "Not saved yet") : form.name || (loading ? "Loading..." : "No record selected")}</div>
              <div className="gl-identity-chips">
                {form.id || mode === "add" ? <span className="gl-type-pill">{typeLabel(form.type)}</span> : null}
                {mode === "view" && form.id ? (
                  <span className={`gl-status-badge gl-status-badge--${badge.tone}`} data-testid="gl-status-badge">
                    {badge.label}
                  </span>
                ) : null}
              </div>
            </div>
            <dl className="gl-identity-meta">
              <div><dt>Party Type</dt><dd>{typeLabel(form.type) || "-"}</dd></div>
              <div><dt>Owning Branch</dt><dd>{ownershipLabel(form, branches)}</dd></div>
              <div><dt>Date Created</dt><dd>{form.createdAt || (mode === "add" ? "On save" : "-")}</dd></div>
            </dl>
          </div>

          {/* ---- tabbed sections ---- */}
          <div className="gl-card">
            <div className="gl-tabs" role="tablist" aria-label="Record details">
              {[
                ["main", "Main Information"],
                ["billing", "Billing & Tax"],
                ["additional", "Additional Information"],
              ].map(([key, label]) => (
                <button
                  key={key}
                  id={`gl-tab-${key}`}
                  role="tab"
                  aria-selected={activeTab === key}
                  aria-controls={`gl-panel-${key}`}
                  className={activeTab === key ? "gl-tab active" : "gl-tab"}
                  onClick={() => setActiveTab(key)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>

            {activeTab === "main" && (
              <div className="tab-panel" role="tabpanel" id="gl-panel-main" aria-labelledby="gl-tab-main">
                <section className="gl-section" aria-labelledby="gl-sec-basic">
                  <h2 id="gl-sec-basic" className="gl-section-title"><UserRound size={16} aria-hidden="true" /> Basic Information</h2>
                  <p className="gl-section-sub">The party&apos;s identity and type.</p>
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
                        disabled={!isEditing}
                        onChange={(e) => updateField("code", e.target.value)}
                      />
                      {fieldErrors.code ? <span id="gl-code-error" className="gl-field-error">{fieldErrors.code}</span> : null}
                    </div>

                    <div className="field field-span-2">
                      <label htmlFor="gl-name">
                        Name <span className="fs-required" aria-hidden="true">*</span>
                      </label>
                      <AutoResizeTextarea
                        id="gl-name"
                        aria-required="true"
                        aria-invalid={fieldErrors.name ? "true" : undefined}
                        aria-describedby={fieldErrors.name ? "gl-name-error" : undefined}
                        value={form.name}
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

                    <div className="field">
                      <label htmlFor="gl-owning-branch">Owning Branch</label>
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
                    </div>
                  </div>
                </section>

                <section className="gl-section" aria-labelledby="gl-sec-address">
                  <h2 id="gl-sec-address" className="gl-section-title"><MapPin size={16} aria-hidden="true" /> Address Information</h2>
                  <p className="gl-section-sub">Where the party is reached.</p>
                  <div className="gl-grid">
                    <div className="field">
                      <label htmlFor="gl-address1">Address Line 1</label>
                      <AutoResizeTextarea
                        id="gl-address1"
                        value={form.address1 || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("address1", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-address2">Address Line 2</label>
                      <AutoResizeTextarea
                        id="gl-address2"
                        value={form.address2 || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("address2", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-address3">Address Line 3</label>
                      <AutoResizeTextarea
                        id="gl-address3"
                        value={form.address3 || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("address3", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-attention">Attention</label>
                      <input
                        id="gl-attention"
                        value={form.attention || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("attention", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-position">Position</label>
                      <input
                        id="gl-position"
                        value={form.position || ""}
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
                        <span>Prospective Client</span>
                      </label>
                      <label className="checkbox-wrap">
                        <input
                          type="checkbox"
                          checked={!!form.isClient}
                          disabled={!isEditing}
                          onChange={(e) => updateField("isClient", e.target.checked)}
                        />
                        <span>Client</span>
                      </label>
                    </div>
                  </div>
                </section>

                <section className="gl-section" aria-labelledby="gl-sec-contact">
                  <h2 id="gl-sec-contact" className="gl-section-title"><Phone size={16} aria-hidden="true" /> Contact Information</h2>
                  <p className="gl-section-sub">Phone and email.</p>
                  <div className="gl-grid gl-grid-4">
                    <div className="field">
                      <label htmlFor="gl-telephone">Telephone No.</label>
                      <input
                        id="gl-telephone"
                        value={form.telephone || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("telephone", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-mobile">Mobile No.</label>
                      <input
                        id="gl-mobile"
                        value={form.mobile || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("mobile", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-fax">Fax No.</label>
                      <input
                        id="gl-fax"
                        value={form.fax || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("fax", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-email">Email</label>
                      <input
                        id="gl-email"
                        type="email"
                        value={form.email || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("email", e.target.value)}
                      />
                    </div>
                  </div>
                </section>
              </div>
            )}

            {activeTab === "billing" && (
              <div className="tab-panel" role="tabpanel" id="gl-panel-billing" aria-labelledby="gl-tab-billing">
                <section className="gl-section" aria-labelledby="gl-sec-tax">
                  <h2 id="gl-sec-tax" className="gl-section-title"><Receipt size={16} aria-hidden="true" /> Tax Information</h2>
                  <p className="gl-section-sub">BIR registration and withholding codes.</p>
                  <div className="gl-grid gl-grid-3">
                    <div className="field">
                      <label htmlFor="gl-tin">TIN</label>
                      <input
                        id="gl-tin"
                        value={form.tin || ""}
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
                      <label htmlFor="gl-rdo-code">RDO Code</label>
                      <input
                        id="gl-rdo-code"
                        value={form.rdoCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("rdoCode", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-atc-code">ATC Code</label>
                      <input
                        id="gl-atc-code"
                        value={form.atcCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("atcCode", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="gl-ewt-code">EWT Code</label>
                      <input
                        id="gl-ewt-code"
                        value={form.ewtCode || ""}
                        disabled={!isEditing}
                        onChange={(e) => updateField("ewtCode", e.target.value)}
                      />
                    </div>
                  </div>
                </section>
              </div>
            )}

            {activeTab === "additional" && (
              <div className="tab-panel" role="tabpanel" id="gl-panel-additional" aria-labelledby="gl-tab-additional">
                <section className="gl-section" aria-labelledby="gl-sec-additional">
                  <h2 id="gl-sec-additional" className="gl-section-title"><Info size={16} aria-hidden="true" /> Additional Information</h2>
                  <p className="gl-section-sub">Classification and notes.</p>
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
                        disabled={!isEditing}
                        onChange={(e) => updateField("notes", e.target.value)}
                      />
                    </div>
                  </div>
                </section>
              </div>
            )}

            {isEditing && (
              <div className="gl-actions">
                <button className="btn" type="button" onClick={handleCancel}>
                  Cancel
                </button>
                <button className="btn btn-primary" type="button" onClick={handleSave}>
                  Save Record
                </button>
              </div>
            )}
          </div>
        </section>

        {/* ---- right column: records, summary, quick actions ---- */}
        <aside className="gl-ws-side" aria-label="Records and summary">
          <section className="gl-panel gl-records" aria-labelledby="gl-records-title" data-testid="gl-records">
            <div className="gl-panel-head">
              <h2 id="gl-records-title"><Building2 size={16} aria-hidden="true" /> Records</h2>
              <div className="gl-panel-nav">
                <button type="button" className="btn btn-icon" onClick={handlePrevious} disabled={!toolbar.canPrevious} aria-label="Previous record" title="Previous record">
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
                <button type="button" className="btn btn-icon" onClick={handleNext} disabled={!toolbar.canNext} aria-label="Next record" title="Next record">
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            </div>

            {companies.length > 1 ? (
              <label className="gl-filter-field">
                Company
                <select value={companyId} onChange={(e) => chooseCompanyId(e.target.value)} disabled={isEditing} data-testid="gl-company">
                  {companies.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
                </select>
              </label>
            ) : company ? (
              <p className="gl-company-line">Company: <strong>{company.name}</strong></p>
            ) : null}

            <label className="gl-search">
              <Search size={15} aria-hidden="true" />
              <span className="gl-sr-only">Search code, name, TIN, phone, email</span>
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code, name, TIN, phone, email..." data-testid="gl-search" />
            </label>

            <div className="gl-filter-row">
              <label className="gl-filter-field">
                Type
                <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} aria-label="Filter by party type" data-testid="gl-type-filter">
                  <option value="">All types</option>
                  {PARTY_TYPES.map((item) => (
                    <option key={item} value={item}>{item}</option>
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
            {filtersActive ? (
              <button type="button" className="btn btn-ghost btn-small gl-clear" onClick={() => { setTypeFilter(""); setStatusFilter(""); setSearch(""); }} data-testid="gl-clear-filters">
                Clear Filters
              </button>
            ) : null}

            <div className="gl-records-bar">
              <span role="status" data-testid="gl-result-count">{listRecords.length} of {records.length} record(s)</span>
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
                  const isSel = item.id === selectedId && !isEditing;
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
                        onClick={() => loadRecord(item)}
                        disabled={isEditing}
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
          </section>

          <section className="gl-panel" aria-labelledby="gl-summary-title" data-testid="gl-summary">
            <h2 id="gl-summary-title"><BarChart3 size={16} aria-hidden="true" /> Record Summary</h2>
            {selectedRecord && !isEditing ? (
              <>
                <dl className="gl-summary-grid">
                  {getRecordDetails(selectedRecord).filter((d) => !["Code", "Name"].includes(d.label)).map((d) => (
                    <div key={d.label}><dt>{d.label}</dt><dd>{d.value || "-"}</dd></div>
                  ))}
                  {company ? <div><dt>Company</dt><dd>{company.name}</dd></div> : null}
                </dl>
                {ledger && canSeeBalance ? (
                  <div className="gl-balance" data-testid="gl-balance">
                    <span className="gl-balance-label">{ledger === "AR" ? "Open receivable" : "Open payable"} (posted, as of {balance.asOf || "today"})</span>
                    {balance.status === "ready" && balance.id === selectedRecord.id ? (
                      <>
                        <strong className="gl-balance-value">{money(balance.total)}</strong>
                        <span className="gl-muted">{balance.documents} open document(s)</span>
                      </>
                    ) : balance.status === "error" ? (
                      <span className="gl-muted" role="alert">{balance.message}</span>
                    ) : (
                      <span className="gl-muted" role="status">Loading...</span>
                    )}
                  </div>
                ) : null}
              </>
            ) : (
              <p className="gl-muted">{isEditing ? "Save the record to see its summary." : "Select a record."}</p>
            )}
          </section>

          {ledger && canSeeBalance && selectedRecord && !isEditing ? (
            <section className="gl-panel" aria-labelledby="gl-quick-title" data-testid="gl-quick">
              <h2 id="gl-quick-title"><Zap size={16} aria-hidden="true" /> Quick Actions</h2>
              <div className="gl-quick-grid">
                <button type="button" className="gl-quick" onClick={() => navigate(agingReportLink({ kind: ledger, asOf: new Date().toISOString().slice(0, 10), companyId }))} data-testid="gl-quick-aging">
                  <CalendarDays size={18} aria-hidden="true" />
                  <span>Open {ledger} Aging</span>
                </button>
              </div>
              <p className="gl-muted">Opens the {ledger} Aging report for this company; choose the {ledger === "AR" ? "customer" : "supplier"} there.</p>
            </section>
          ) : null}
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
