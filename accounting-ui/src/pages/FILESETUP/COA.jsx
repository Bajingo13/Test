import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  History,
  MoreHorizontal,
  FileSpreadsheet,
  Folder,
  FolderOpen,
  Layers,
  Pencil,
  Plus,
  Printer,
  Receipt,
  Scale,
  Search,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  Upload,
  Wallet,
  X,
} from "lucide-react";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import usePermissions from "../../hooks/usePermissions";
import PermissionStatus from "./PermissionStatus";
import { matchesDateRange } from "../../utils/dateRangeFilter.mjs";
import AutoResizeTextarea from "../../components/AutoResizeTextarea";
import { DEFAULT_SORT, sortOptions, sortRecords, toolbarState } from "./fileSetupRecords.mjs";
import { postBulkDelete } from "../../utils/fileSetupBulkDelete";
import useAuthorizedBranches from "../../hooks/useAuthorizedBranches";
import { useActiveBranch, useActiveBranchDirtyGuard } from "../../context/ActiveBranchContext";
import { ownershipLabel, ownershipOptions, ownershipValue, branchIdPayload } from "./branchOwnership.mjs";
import { DISCARD_MESSAGES, cancelAddTarget, recordEditState, sameRecordValues, snapshotRecord } from "./recordEditMode.mjs";
import { useDiscardConfirm, useUnsavedNavigationGuard } from "../../components/UnsavedChangesDialog";
import { CLASS_GROUPS, classCounts, groupAccounts, toggleSortKey, deleteRefusalText, bulkResultText, annotateReportSections, accountTypeText, COA_VIEW_TABS } from "./coaWorkspace.mjs";
// Phase C2.3: app-wide base textarea styles (formerly inside COA.css). Must
// stay imported immediately before COA.css - their original cascade position.
import "../../styles/baseTextarea.css";
import "./COA.css";
import "../../components/RecurringTemplateModal.css";

const API_BASE = import.meta.env.VITE_API_URL || "";

const CLASS_OPTIONS = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

const VALIDATION_OPTIONS = [
  "BANK / CASH",
  "OTHER ACCOUNTS",
  "PREPAYMENT",
  "ALLOCATION",
  "AR CODE",
  "EXPANDED TAX",
  "FIXED ASSET",
  "BEG. INVENTORY",
  "AP CODE",
  "FINAL TAX",
  "GAIN OR LOSS",
  "END INVENTORY",
  "INCOME",
  "INPUT VAT",
  "RESTATEMENT",
  "EXPENSE",
  "OUTPUT VAT",
];

const EMPTY_FORM = {
  id: null,
  code: "",
  date: new Date().toISOString().slice(0, 10),
  title: "",
  accountClass: "ASSET",
  description: "",
  validations: [],
  groups: [],
  branchId: null, // Multi-Branch: null = Shared account
};

// Test Case 1 Phase B1 - the owner's Chart of Accounts workspace: summary
// cards, a hierarchical account table and an Account Details panel. The
// table shows real fields only (the chart stores no account type, status or
// normal balance, and no per-account activity is audited - see the Phase B1
// report); every action below calls the existing, permission-checked API.
const TABLE_COLUMNS = [
  { key: "code", label: "Code", sort: "code" },
  { key: "title", label: "Account Title", sort: "title" },
  { key: "accountClass", label: "Class" },
  // Phase C2.4a: the account's Group Code description(s) - the system's
  // account-type classification (no separate account-type field exists)
  { key: "accountType", label: "Account Type" },
  { key: "branchName", label: "Branch" },
  { key: "validations", label: "Validation Rules" },
];

const KPI_ICONS = { ALL: Layers, ASSET: Wallet, LIABILITY: CreditCard, EQUITY: Scale, INCOME: TrendingUp, EXPENSE: Receipt };

export default function COA() {
  const { can, loading: permsLoading, status: permStatus, error: permError, refetch: refetchPermissions } = usePermissions();
  // Phase C2.2c: the account list (GET /api/coa, FILESETUP.COA VIEW) is requested
  // only once the permissions are known and grant it.
  const canView = can("FILESETUP.COA", "VIEW");
  const canCreate = can("FILESETUP.COA", "CREATE");
  const canEditPerm = can("FILESETUP.COA", "EDIT");
  const canDeletePerm = can("FILESETUP.COA", "DELETE");
  // Phase C2.2b: the account editor's Group Code picker reads GET /api/group-codes
  // (FILESETUP.GROUP_CODES VIEW) - requested only once the permissions are known
  // and grant it; without it the picker simply stays empty, as before.
  const canViewGroupCodes = can("FILESETUP.GROUP_CODES", "VIEW");
  // Multi-Branch Phase C-2A: Shared vs branch-only accounts (server-enforced).
  // Phase C2.2c: the branches of the company the header works in - a
  // multi-company user used to send a company-less request (400).
  const activeBranch = useActiveBranch();
  const branchCompanyId = activeBranch.companyId || "";
  const { branches } = useAuthorizedBranches(branchCompanyId || undefined, { skip: !branchCompanyId });
  const [accounts, setAccounts] = useState([]);
  const [groupCodeOptions, setGroupCodeOptions] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  // Phase C2.4a-F1: "view" (read-only details) | "edit" (after Edit) | "add"
  const [mode, setMode] = useState("view");
  // the account's values when the edit / add session began (Cancel restores them)
  const [sessionSnapshot, setSessionSnapshot] = useState(null);
  // the account selected before Add (Cancel on a new account returns to it)
  const beforeAddRef = useRef(null);
  // a save in flight: repeated clicks never send a second request
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  // Phase 5: filters the account's own account_date (a required, genuine
  // business field on chart_of_accounts - NOT a technical created_at/
  // updated_at timestamp).
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // Phase B1: classification filter (cards + Filters), owning-branch filter,
  // table view (by class / by group code), collapsed groups, row checkboxes.
  const [classFilter, setClassFilter] = useState("");
  const [ownerFilter, setOwnerFilter] = useState("");
  // Phase C2.4a: "all" | "class" | "group" (By Account Type) | "section"
  const [view, setView] = useState("all");
  // Phase C2.4a: the Group Code catalog was read (null catalog = unavailable,
  // never guessed) and the Report Section names (REPORT_SECTIONS VIEW only).
  const [groupCodesLoaded, setGroupCodesLoaded] = useState(false);
  const [reportSections, setReportSections] = useState(null);
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [checked, setChecked] = useState(() => new Set());
  const [showFilters, setShowFilters] = useState(false);
  const [notice, setNotice] = useState(null); // { tone: "ok" | "error", text, items? }
  const [fieldErrors, setFieldErrors] = useState({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [groupCode, setGroupCode] = useState("");
  // Display order (default Account Code ascending, natural). `accounts` is
  // kept in this order, so Previous / Next and the account opened first
  // follow it - never the import / insertion order.
  const [sortKey, setSortKey] = useState(DEFAULT_SORT);
  const importInputRef = useRef(null);
  const detailsRef = useRef(null);

  // Preview/confirm import flow: selecting a file only ever calls the
  // read-only /preview endpoint. The File object is held here so
  // "Confirm Import" can resubmit the SAME file to the real import
  // endpoint - nothing is written to the database until that explicit
  // confirmation.
  const [previewFile, setPreviewFile] = useState(null);
  const [previewResult, setPreviewResult] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [importResult, setImportResult] = useState(null);

  useEffect(() => {
    if (canView) loadAccounts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canView]);

  useEffect(() => {
    if (canViewGroupCodes) loadGroupCodes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewGroupCodes]);

  // Phase C2.4a: Report Section names for the "By Report Section" tab - read
  // only with FILESETUP.REPORT_SECTIONS VIEW (otherwise the stored section
  // code is shown). A failed read is silent: codes are shown instead.
  const canViewReportSections = can("FILESETUP.REPORT_SECTIONS", "VIEW");
  useEffect(() => {
    if (!canViewReportSections) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/report-sections`, { credentials: "include", headers: authHeaders() });
        if (!res.ok) {
          handleAuthError(res.status);
          return;
        }
        const data = await res.json().catch(() => null);
        if (!cancelled && Array.isArray(data)) setReportSections(data);
      } catch {
        /* codes are shown instead of names */
      }
    })();
    return () => { cancelled = true; };
  }, [canViewReportSections]);

  useEffect(() => {
    setAccounts((prev) => sortRecords(prev, sortKey));
  }, [sortKey]);

  async function loadGroupCodes() {
    try {
      const res = await fetch(`${API_BASE}/api/group-codes`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        // Group codes only feed the account editor (COA CREATE / EDIT). A view-only
        // user (ACCOUNTANT, R1) has no Group Codes VIEW - no alert for that.
        if (res.status === 403) return;
        alert(data.message || "Failed to load group codes");
        return;
      }

      setGroupCodeOptions(data);
      setGroupCodesLoaded(Array.isArray(data));
    } catch (error) {
      console.error("LOAD GROUP CODES ERROR:", error);
    }
  }

  // keepId: the account to stay on after a save (otherwise the first account
  // in display order).
  async function loadAccounts(keepId = null) {
    try {
      setLoading(true);
      setLoadError("");

      const res = await fetch(`${API_BASE}/api/coa`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setLoadError(data.message || "Failed to load accounts");
        return;
      }

      const ordered = sortRecords(data, sortKey);
      setAccounts(ordered);
      setChecked((prev) => new Set([...prev].filter((id) => ordered.some((a) => a.id === id))));

      if (ordered.length > 0) {
        const first = ordered.find((a) => keepId !== null && Number(a.id) === Number(keepId)) || ordered[0];
        setSelectedId(first.id);
        setForm({
          ...first,
          validations: first.validations || [],
          groups: first.groups || [],
        });
      } else {
        setSelectedId(null);
        setForm({ ...EMPTY_FORM });
      }
    } catch (error) {
      console.error("LOAD COA ERROR:", error);
      setLoadError("Unable to connect to the Chart of Accounts server.");
    } finally {
      setLoading(false);
    }
  }

  const filteredAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();

    return accounts.filter((account) => {
      const matchesText =
        !q ||
        [account.code, account.title, account.accountClass]
          .join(" ")
          .toLowerCase()
          .includes(q);
      const matchesClass = !classFilter || account.accountClass === classFilter;
      const matchesOwner = !ownerFilter || ownershipValue(account) === (ownerFilter === "shared" ? "" : ownerFilter);
      return matchesText && matchesClass && matchesOwner && matchesDateRange(account.date, { from: dateFrom, to: dateTo });
    });
  }, [accounts, search, classFilter, ownerFilter, dateFrom, dateTo]);

  // The table lists accounts in the selected order (default account code,
  // natural); `accounts` - which Previous / Next walk - is kept in the same
  // order. Client-side only: the API order is unchanged.
  // Phase C2.4a: each row also carries its account type (Group Code text) and
  // its Report Section(s), resolved from stored data only.
  const groupCatalog = groupCodesLoaded ? groupCodeOptions : null;
  const viewAccounts = useMemo(() => sortRecords(filteredAccounts, sortKey).map((a) => ({ ...annotateReportSections(a, groupCatalog, reportSections), branchName: ownershipLabel(a, branches), accountType: accountTypeText(a) })), [filteredAccounts, branches, sortKey, groupCatalog, reportSections]);
  const tableGroups = useMemo(() => groupAccounts(viewAccounts, view), [viewAccounts, view]);
  const counts = useMemo(() => classCounts(accounts), [accounts]);

  const currentIndex = accounts.findIndex((item) => item.id === selectedId);
  // Phase C2.4a-F1 - View -> Edit -> Save / Cancel (recordEditMode.mjs). The
  // form is shown only inside a session, and a session starts only from Add
  // (CREATE) or Edit (EDIT). hasChanges: the form differs from the snapshot.
  const isEditing = mode === "add" || mode === "edit";
  const editState = recordEditState({
    mode,
    canCreate,
    canEdit: canEditPerm,
    hasRecord: Boolean(form.id),
    changed: isEditing && !sameRecordValues(form, sessionSnapshot),
    saving,
  });
  const hasChanges = editState.hasChanges;
  // System-wide Active Branch: switching branch with unsaved changes asks first.
  useActiveBranchDirtyGuard("coa-form", hasChanges);
  // Stay / Discard for Previous / Next, Add, Cancel and leaving the page
  const discard = useDiscardConfirm();
  useUnsavedNavigationGuard(hasChanges, discard.ask, DISCARD_MESSAGES.leave);
  // A form control that receives focus (Tab, a validation error) is scrolled
  // clear of the sticky Save / Cancel footer (COA.css scroll-margin-bottom).
  useEffect(() => {
    function onFocusIn(e) {
      const t = e.target;
      if (!(t instanceof HTMLElement) || !t.closest(".coa-page .coa-edit-form") || t.closest(".coa-actions")) return;
      requestAnimationFrame(() => {
        const foot = document.querySelector(".coa-page .coa-edit-form .coa-actions");
        if (!foot) return;
        const f = foot.getBoundingClientRect();
        const r = t.getBoundingClientRect();
        if (r.bottom > f.top && r.top < f.bottom) t.scrollIntoView({ block: "nearest" });
      });
    }
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  async function confirmDiscard(message = DISCARD_MESSAGES.cancel) {
    if (!hasChanges) return true;
    return discard.ask(message);
  }
  const toolbar = toolbarState({
    index: currentIndex,
    total: accounts.length,
    hasRecord: Boolean(form.id),
    isEditing,
    busy: previewLoading,
  });

  function accountForm(account) {
    return {
      ...account,
      validations: [...(account.validations || [])],
      groups: [...(account.groups || [])],
    };
  }

  // Shows `account` read-only (View Mode) and ends any session.
  function showAccount(account) {
    setSelectedId(account ? account.id : null);
    setForm(account ? accountForm(account) : { ...EMPTY_FORM, validations: [], groups: [] });
    setSessionSnapshot(null);
    setGroupCode("");
    setFieldErrors({});
    setMode("view");
  }

  // Opening another account (rows, Previous / Next) ends the session; with
  // unsaved changes the user is asked first (Stay keeps everything).
  async function loadAccount(account) {
    if (isEditing && !(await confirmDiscard(DISCARD_MESSAGES.switchRecord))) return;
    showAccount(account);
  }

  // New account (CREATE): a blank form; nothing is written until Save.
  async function handleAdd() {
    if (!canCreate) return;
    if (isEditing && !(await confirmDiscard(DISCARD_MESSAGES.add))) return;
    beforeAddRef.current = mode === "add" ? beforeAddRef.current : selectedId;
    const blank = { ...EMPTY_FORM, validations: [], groups: [] };
    setMode("add");
    setSelectedId(null);
    setFieldErrors({});
    setNotice(null);
    setGroupCode("");
    setForm(blank);
    setSessionSnapshot(snapshotRecord(blank));
    focusDetails();
  }

  // Edit (EDIT): opens the account's form with its saved values snapshotted.
  function editAccount(account) {
    if (!account?.id || !canEditPerm || isEditing) return;
    const saved = accountForm(account);
    setSelectedId(account.id);
    setNotice(null);
    setFieldErrors({});
    setGroupCode("");
    setForm(saved);
    setSessionSnapshot(snapshotRecord(saved));
    setMode("edit");
    focusDetails();
  }

  function handleEdit() {
    if (!form.id) return;
    editAccount(accounts.find((item) => item.id === form.id) || form);
  }

  // On narrow screens the details panel sits under the table - bring it into view.
  function focusDetails() {
    requestAnimationFrame(() => detailsRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }));
  }

  async function handleDelete() {
    if (!form.id) return;
    await deleteAccount(form);
  }

  // Test Case 1 COA visual correction: the panel's Delete and the row ⋯ menu
  // use the same server call (the server decides; in-use accounts stay).
  async function deleteAccount(target) {
    const form = target;
    if (!form?.id) return;

    const confirmDelete = window.confirm(`Delete account ${form.code} - ${form.title}?`);
    if (!confirmDelete) return;

    try {
      const res = await fetch(`${API_BASE}/api/coa/${form.id}`, {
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

      setNotice({ tone: "ok", text: `${form.code} - ${form.title}: ${data.message || "Account deleted successfully"}` });
      await loadAccounts();
      setMode("view");
    } catch (error) {
      console.error("DELETE COA ERROR:", error);
      setNotice({ tone: "error", text: "Unable to delete the account. Nothing was changed." });
    }
  }

  async function deleteChecked() {
    const ids = [...checked];
    if (!ids.length || bulkBusy) return;
    if (!window.confirm(`Delete ${ids.length} selected account(s)? Accounts that are in use are not deleted.`)) return;
    setBulkBusy(true);
    try {
      const out = await postBulkDelete("/api/coa/bulk-delete", ids);
      setNotice(bulkResultText(out));
      if (!out.error) {
        setChecked(new Set());
        await loadAccounts(selectedId);
      }
    } catch {
      setNotice({ tone: "error", text: "Unable to connect to the server. Nothing was deleted." });
    } finally {
      setBulkBusy(false);
    }
  }

  const selectedAccount = accounts.find((item) => item.id === selectedId) || null;

  function reportSectionText(account) {
    const a = annotateReportSections(account, groupCatalog, reportSections);
    if (a.reportSectionsUnavailable) return "Unavailable (needs Group Codes view access)";
    return a.reportSections.map((s) => s.name).join(", ") || "Unassigned";
  }

  function getAccountDetails(account) {
    return [
      { label: "Code", value: account.code },
      { label: "Title", value: account.title },
      { label: "Class", value: account.accountClass },
      // Phase C2.4a: stored data only. Account type = the Group Code(s);
      // Report Section = via the Group Code catalog; Normal Balance is not a
      // stored field (deriving it from the class would misstate contra
      // accounts such as Accumulated Depreciation), so it reads "Not configured".
      { label: "Account Type", value: accountTypeText(account) || "Not assigned" },
      { label: "Report Section", value: reportSectionText(account) },
      { label: "Normal Balance", value: "Not configured" },
      { label: "Branch", value: ownershipLabel(account, branches) },
      { label: "Account Date", value: account.date },
      { label: "Created", value: account.createdAt },
      { label: "Description", value: account.description, wide: true },
    ];
  }

  async function handleSave() {
    // only inside an authorised session; a save already running is never repeated
    if (!editState.canSave || savingRef.current) return;
    if (!form.code.trim() || !form.title.trim()) {
      setFieldErrors({
        code: form.code.trim() ? "" : "Code is required.",
        title: form.title.trim() ? "" : "Title is required.",
      });
      setNotice({ tone: "error", text: "Code and Title are required." });
      return;
    }

    try {
      const payload = {
        code: form.code.trim(),
        date: form.date,
        title: form.title.trim(),
        accountClass: form.accountClass,
        description: form.description,
        validations: form.validations,
        groups: form.groups,
        branchId: branchIdPayload(ownershipValue(form)),
      };
      savingRef.current = true;
      setSaving(true);

      const url =
        mode === "add"
          ? `${API_BASE}/api/coa`
          : `${API_BASE}/api/coa/${form.id}`;

      const method = mode === "add" ? "POST" : "PUT";

      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(),
        },
        credentials: "include",
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        const message = data.message || "Failed to save account";
        setFieldErrors(/code/i.test(message) && /exist|duplicate|already/i.test(message) ? { code: message } : {});
        setNotice({ tone: "error", text: message });
        return;
      }

      setFieldErrors({});
      setNotice({ tone: "ok", text: `${payload.code} - ${payload.title}: ${data.message || "Account saved successfully"}` });

      await loadAccounts(data.id || form.id || null);
      // saved: back to View Mode on the refreshed account
      setSessionSnapshot(null);
      setMode("view");
    } catch (error) {
      console.error("SAVE COA ERROR:", error);
      setNotice({ tone: "error", text: "Unable to save the account. Nothing was changed." });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // Cancel: no request is sent. Unsaved changes are confirmed first (Stay
  // keeps the draft). An edit returns to the account's last saved values; a
  // new account is dropped and the account selected before Add is shown.
  async function handleCancel() {
    if (!isEditing || savingRef.current) return;
    if (!(await confirmDiscard(DISCARD_MESSAGES.cancel))) return;
    if (mode === "edit") {
      showAccount(accounts.find((item) => item.id === selectedId) || sessionSnapshot);
      return;
    }
    const back = cancelAddTarget(accounts, beforeAddRef.current);
    beforeAddRef.current = null;
    showAccount(back);
  }

  function handlePrevious() {
    if (currentIndex > 0) {
      loadAccount(accounts[currentIndex - 1]);
    }
  }

  function handleNext() {
    if (currentIndex < accounts.length - 1) {
      loadAccount(accounts[currentIndex + 1]);
    }
  }

  function toggleValidation(value) {
    if (!isEditing) return;

    setForm((prev) => {
      const exists = prev.validations.includes(value);

      return {
        ...prev,
        validations: exists
          ? prev.validations.filter((item) => item !== value)
          : [...prev.validations, value],
      };
    });
  }

  function addGroupCode() {
    if (!isEditing) return;
    if (!groupCode) return;

    const selectedGroup = groupCodeOptions.find(
      (item) => item.groupCode === groupCode
    );

    if (!selectedGroup) return;

    const alreadyExists = form.groups.some(
      (item) => item.code === selectedGroup.groupCode
    );

    if (alreadyExists) {
      setNotice({ tone: "error", text: `Group code ${selectedGroup.groupCode} is already added to this account.` });
      return;
    }

    setForm((prev) => ({
      ...prev,
      groups: [
        ...prev.groups,
        {
          id: crypto.randomUUID(),
          code: selectedGroup.groupCode,
          description: selectedGroup.groupDescription,
        },
      ],
    }));

    setGroupCode("");
  }

  function removeGroupCode(id) {
    if (!isEditing) return;

    setForm((prev) => ({
      ...prev,
      groups: prev.groups.filter((item) => item.id !== id),
    }));
  }

  async function downloadTemplate() {
    try {
      const res = await fetch(`${API_BASE}/api/coa/template`, {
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
      link.download = "Chart_of_Accounts_Template.xlsx";
      link.click();
      URL.revokeObjectURL(url);
      setNotice({ tone: "ok", text: "Import template downloaded (Chart_of_Accounts_Template.xlsx)." });
    } catch (error) {
      console.error("DOWNLOAD COA TEMPLATE ERROR:", error);
      setNotice({ tone: "error", text: "Unable to download the import template." });
    }
  }

  function triggerImport() {
    importInputRef.current?.click();
  }

  // Step 1: file selection only ever triggers a READ-ONLY preview - no
  // database write happens here. The chosen file is kept in state so the
  // exact same file can be resubmitted on explicit confirmation.
  async function handleImportFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;

    setPreviewFile(file);
    setPreviewResult(null);
    setImportResult(null);
    setPreviewError("");
    setPreviewLoading(true);

    try {
      const formData = new FormData();
      formData.append("file", file);

      const res = await fetch(`${API_BASE}/api/coa/import/preview`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: formData,
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setPreviewError(data.message || "Failed to read the file.");
        return;
      }

      setPreviewResult(data);
    } catch (error) {
      console.error("COA IMPORT PREVIEW ERROR:", error);
      setPreviewError("Unable to read the file.");
    } finally {
      setPreviewLoading(false);
      e.target.value = "";
    }
  }

  // Step 2: only fires on the user's explicit "Confirm Import" click.
  // Resubmits the SAME file to the real import endpoint, which re-parses
  // and re-validates it server-side (never trusts the earlier preview as
  // the source of truth for what gets written) and performs the actual
  // batch-transaction insert.
  async function handleConfirmImport() {
    if (!previewFile) return;
    setConfirming(true);

    try {
      const formData = new FormData();
      formData.append("file", previewFile);

      const res = await fetch(`${API_BASE}/api/coa/import`, {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: formData,
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setImportResult({ success: false, message: data.message || "Failed to import file", skipped: data.skipped, warnings: data.warnings });
        return;
      }

      setImportResult({ success: true, imported: data.imported, skipped: data.skipped, warnings: data.warnings });
      await loadAccounts();
    } catch (error) {
      console.error("IMPORT COA ERROR:", error);
      setImportResult({ success: false, message: "Unable to import file." });
    } finally {
      setConfirming(false);
    }
  }

  function closeImportPreview() {
    setPreviewFile(null);
    setPreviewResult(null);
    setPreviewError("");
    setImportResult(null);
  }

  function toggleGroup(key) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleChecked(id) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const visibleIds = viewAccounts.map((a) => a.id);
  const [moreOpen, setMoreOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState(null);
  const moreRef = useRef(null);
  const moreBtnRef = useRef(null);
  const rowMenuRef = useRef(null);
  const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => checked.has(id));
  const filtersActive = Boolean(classFilter || ownerFilter || dateFrom || dateTo || search.trim());
  const selectableRows = canDeletePerm && !isEditing;
  const sortDir = (col) => (sortKey === `${col}-asc` ? "ascending" : sortKey === `${col}-desc` ? "descending" : "none");

  // More menu / row ⋯ menu: close on an outside click or Escape (Escape
  // returns focus to the More button).
  useEffect(() => {
    if (!moreOpen && rowMenu === null) return undefined;
    const onDown = (e) => {
      if (moreOpen && moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false);
      if (rowMenu !== null && rowMenuRef.current && !rowMenuRef.current.contains(e.target)) setRowMenu(null);
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      if (moreOpen) { setMoreOpen(false); moreBtnRef.current?.focus(); }
      if (rowMenu !== null) setRowMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen, rowMenu]);

  function clearFilters() {
    setSearch("");
    setClassFilter("");
    setOwnerFilter("");
    setDateFrom("");
    setDateTo("");
  }

  // Phase C2.2c: nothing is requested or shown until the permissions are known;
  // a permission request that failed is an error with Retry, not a denial.
  if (permsLoading || permStatus === "error") {
    return <PermissionStatus layout="fs" status={permStatus} title="the Chart of Accounts" error={permError} onRetry={refetchPermissions} />;
  }
  if (!canView) {
    return (
      <div className="fs-page">
        <div className="fs-card" role="alert">You do not have permission to view the Chart of Accounts.</div>
      </div>
    );
  }

  return (
    <div className="coa-page coa-workspace">
      {discard.dialog}
      {/* ---- page header: breadcrumb, title, actions (owner's reference) ---- */}
      <header className="coa-ws-header">
        <div className="coa-ws-heading">
          <h1>Chart of Accounts</h1>
          <p className="coa-subtext">Manage your account structure and classification.</p>
          <nav className="coa-breadcrumb" aria-label="Breadcrumb">
            <span>Accounting</span>
            <ChevronRight size={13} aria-hidden="true" />
            <span aria-current="page">Chart of Accounts</span>
          </nav>
        </div>

        <div className="coa-toolbar coa-ws-actions">
          {/* More: Print and the tree controls (owner's reference: More / Import / Generate Template / Add Account) */}
          <div className="coa-menu-wrap" ref={moreRef}>
            <button type="button" ref={moreBtnRef} className="btn coa-more-btn" aria-expanded={moreOpen} aria-controls="coa-more-menu" onClick={() => setMoreOpen((o) => !o)} data-testid="coa-more">
              <MoreHorizontal size={16} aria-hidden="true" /> More <ChevronDown size={14} aria-hidden="true" />
            </button>
            {moreOpen ? (
              <div className="coa-menu" id="coa-more-menu" onClick={() => setMoreOpen(false)}>
                <button type="button" className="btn btn-ghost" onClick={() => window.print()} data-testid="coa-print">
                  <Printer size={15} aria-hidden="true" /> Print
                </button>
                <button type="button" className="btn btn-ghost btn-small" onClick={() => setCollapsed(new Set())} disabled={!collapsed.size} data-testid="coa-expand-all">Expand all</button>
                <button type="button" className="btn btn-ghost btn-small" onClick={() => setCollapsed(new Set(tableGroups.map((g) => g.key)))} disabled={!tableGroups.length || collapsed.size === tableGroups.length} data-testid="coa-collapse-all">Collapse all</button>
              </div>
            ) : null}
          </div>
          {canCreate ? (
            <button type="button" className="btn" onClick={triggerImport} disabled={!toolbar.canImport} data-testid="coa-import">
              <Upload size={15} aria-hidden="true" /> {previewLoading ? "Reading file..." : "Import"}
            </button>
          ) : null}
          <button type="button" className="btn" onClick={downloadTemplate} data-testid="coa-template">
            <FileSpreadsheet size={15} aria-hidden="true" /> Generate Template
          </button>
          {canCreate ? (
            <button type="button" className="btn btn-primary" onClick={handleAdd}>
              <Plus size={15} aria-hidden="true" /> Add Account
            </button>
          ) : null}
          <input
            type="file"
            ref={importInputRef}
            accept=".csv,.xlsx"
            style={{ display: "none" }}
            onChange={handleImportFileChange}
            aria-label="Choose a Chart of Accounts file to import"
          />
        </div>
      </header>

      {/* ---- classification summary cards (real counts; a card filters the table) ---- */}
      <section className="coa-kpis" aria-label="Accounts by classification">
        {[{ key: "ALL", label: "Total Accounts", count: counts.total }, ...CLASS_GROUPS.map((g) => ({ key: g.key, label: g.card, count: counts[g.key] || 0 }))].map((c) => {
          const Icon = KPI_ICONS[c.key];
          const active = c.key === "ALL" ? !classFilter : classFilter === c.key;
          return (
            <button
              key={c.key}
              type="button"
              className={`coa-kpi coa-kpi-${c.key.toLowerCase()}${active ? " is-active" : ""}`}
              aria-pressed={active}
              onClick={() => setClassFilter(c.key === "ALL" ? "" : classFilter === c.key ? "" : c.key)}
              data-testid={`coa-kpi-${c.key.toLowerCase()}`}
              title={c.key === "ALL" ? "Show every class" : `Show only ${c.label}`}
            >
              <span className="coa-kpi-icon" aria-hidden="true"><Icon size={18} /></span>
              <span className="coa-kpi-text">
                <span className="coa-kpi-label">{c.label}</span>
                <strong className="coa-kpi-value">{loading && !accounts.length ? "-" : c.count}</strong>
              </span>
            </button>
          );
        })}
      </section>

      {notice ? (
        <div className={`coa-notice coa-notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} data-testid="coa-notice">
          <span>{notice.text}</span>
          {notice.items?.length ? (
            <ul>
              {notice.items.map((t, i) => <li key={i}>{t}</li>)}
            </ul>
          ) : null}
          <button type="button" className="coa-notice-close" onClick={() => setNotice(null)} aria-label="Dismiss message">×</button>
        </div>
      ) : null}

      <div className="coa-ws-body">
        {/* ---- the account table ---- */}
        <section className="coa-table-card" aria-label="Accounts" data-testid="coa-table-card">
          <div className="coa-table-top">
            <div className="coa-tabs" role="tablist" aria-label="Group accounts">
              {COA_VIEW_TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  id={`coa-tab-${t.key}`}
                  aria-selected={view === t.key}
                  tabIndex={view === t.key ? 0 : -1}
                  className={view === t.key ? "is-active" : ""}
                  title={t.hint}
                  onClick={() => { setView(t.key); setCollapsed(new Set()); }}
                  onKeyDown={(e) => {
                    const keys = COA_VIEW_TABS.map((x) => x.key);
                    const i = keys.indexOf(t.key);
                    const next = e.key === "ArrowRight" ? keys[(i + 1) % keys.length] : e.key === "ArrowLeft" ? keys[(i - 1 + keys.length) % keys.length] : e.key === "Home" ? keys[0] : e.key === "End" ? keys[keys.length - 1] : null;
                    if (!next) return;
                    e.preventDefault();
                    setView(next);
                    setCollapsed(new Set());
                    document.getElementById(`coa-tab-${next}`)?.focus();
                  }}
                  data-testid={`coa-tab-${t.key}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="coa-table-tools">
              <label className="coa-search">
                <Search size={15} aria-hidden="true" />
                <span className="coa-sr-only">Search accounts by code, title or class</span>
                <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search accounts..." data-testid="coa-search" />
              </label>
              <button type="button" className={`btn coa-filter-btn${showFilters || filtersActive ? " is-active" : ""}`} onClick={() => setShowFilters((v) => !v)} aria-expanded={showFilters} aria-controls="coa-filters" data-testid="coa-filters-toggle">
                <SlidersHorizontal size={15} aria-hidden="true" /> Filters
              </button>
            </div>
          </div>

          {showFilters ? (
            <div className="coa-filters" id="coa-filters" data-testid="coa-filters">
              <label className="coa-filter-field">
                Class
                <select value={classFilter} onChange={(e) => setClassFilter(e.target.value)} data-testid="coa-class-filter">
                  <option value="">All classes</option>
                  {CLASS_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
              <label className="coa-filter-field">
                Branch
                <select value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value)} data-testid="coa-owner-filter">
                  <option value="">All branches</option>
                  <option value="shared">Shared</option>
                  {ownershipOptions(branches).filter((o) => o.value).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              <label className="coa-filter-field">
                Sort
                <select value={sortKey} onChange={(e) => setSortKey(e.target.value)} aria-label="Sort accounts" data-testid="coa-sort">
                  {sortOptions("Title").map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </label>
              <label className="coa-filter-field">
                From
                <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} aria-label="Filter from account date" />
              </label>
              <label className="coa-filter-field">
                To
                <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} aria-label="Filter to account date" />
              </label>
              <button type="button" className="btn btn-ghost" onClick={clearFilters} disabled={!filtersActive} data-testid="coa-clear-filters">Clear</button>
            </div>
          ) : null}

          {selectableRows && checked.size ? (
          <div className="coa-table-bar">
            <span className="coa-table-bar-actions">
              {selectableRows && checked.size ? (
                <button type="button" className="btn btn-danger btn-small" onClick={deleteChecked} disabled={bulkBusy} data-testid="coa-delete-selected">
                  <Trash2 size={14} aria-hidden="true" /> {bulkBusy ? "Deleting..." : `Delete selected (${checked.size})`}
                </button>
              ) : null}
            </span>
          </div>
          ) : null}

          <div className="coa-tree-wrap" tabIndex={-1}>
            <table className="coa-tree" aria-label="Chart of Accounts" aria-busy={loading}>
              <thead>
                <tr>
                  {selectableRows ? (
                    <th className="coa-col-check">
                      <input type="checkbox" checked={allVisibleChecked} onChange={() => setChecked(allVisibleChecked ? new Set() : new Set(visibleIds))} aria-label="Select every listed account" data-testid="coa-check-all" />
                    </th>
                  ) : null}
                  {TABLE_COLUMNS.map((col) => (
                    <th key={col.key} className={`coa-col-${col.key}`} aria-sort={col.sort ? sortDir(col.sort) : undefined}>
                      {col.sort ? (
                        <button type="button" className="coa-sort-btn" onClick={() => setSortKey((k) => toggleSortKey(k, col.sort))} data-testid={`coa-sort-${col.sort}`}>
                          {col.label}
                          <span className="coa-sort-mark" aria-hidden="true">{sortDir(col.sort) === "ascending" ? "▲" : sortDir(col.sort) === "descending" ? "▼" : "↕"}</span>
                        </button>
                      ) : (
                        col.label
                      )}
                    </th>
                  ))}
                  <th className="coa-col-menu"><span className="coa-sr-only">Actions</span></th>
                </tr>
              </thead>
              {loadError ? (
                <tbody>
                  <tr><td colSpan={TABLE_COLUMNS.length + 2} className="coa-empty" role="alert">{loadError} <button type="button" className="btn btn-small" onClick={() => loadAccounts(selectedId)}>Try again</button></td></tr>
                </tbody>
              ) : loading && !accounts.length ? (
                <tbody>
                  <tr><td colSpan={TABLE_COLUMNS.length + 2} className="coa-empty" role="status">Loading accounts...</td></tr>
                </tbody>
              ) : !viewAccounts.length ? (
                <tbody>
                  <tr>
                    <td colSpan={TABLE_COLUMNS.length + 2} className="coa-empty">
                      {accounts.length ? <>No accounts match the search or filters. <button type="button" className="btn btn-small" onClick={clearFilters}>Clear filters</button></> : "No accounts yet."}
                    </td>
                  </tr>
                </tbody>
              ) : (
                tableGroups.map((group) => {
                  const open = !collapsed.has(group.key);
                  const FolderIcon = open ? FolderOpen : Folder;
                  return (
                    <tbody key={group.key} className="coa-group" data-testid="coa-group" data-group={group.key}>
                      <tr className="coa-group-row">
                        <td colSpan={TABLE_COLUMNS.length + 1 + (selectableRows ? 1 : 0)}>
                          <button type="button" className="coa-group-toggle" onClick={() => toggleGroup(group.key)} aria-expanded={open} data-testid="coa-group-toggle">
                            {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
                            <FolderIcon size={15} className={`coa-folder coa-folder-${group.tone}`} aria-hidden="true" />
                            <span className="coa-group-code">{group.code}</span>
                            <span className="coa-group-label">{group.label}</span>
                            <span className="coa-group-count">{group.rows.length}</span>
                          </button>
                        </td>
                      </tr>
                      {open
                        ? group.rows.map((account) => {
                            const isSelected = account.id === selectedId && !isEditing;
                            return (
                              <tr
                                key={`${group.key}-${account.id}`}
                                className={`coa-row${isSelected ? " is-selected" : ""}`}
                                aria-selected={isSelected}
                                onClick={() => !isEditing && loadAccount(account)}
                                data-testid="coa-row"
                                data-code={account.code}
                              >
                                {selectableRows ? (
                                  <td className="coa-col-check" onClick={(e) => e.stopPropagation()}>
                                    <input type="checkbox" checked={checked.has(account.id)} onChange={() => toggleChecked(account.id)} aria-label={`Select ${account.code} ${account.title}`} />
                                  </td>
                                ) : null}
                                <td className="coa-col-code">
                                  <button type="button" className="coa-code-btn" onClick={(e) => { e.stopPropagation(); loadAccount(account); }} disabled={isEditing} aria-label={`Show details of ${account.code} ${account.title}`}>
                                    {account.code}
                                  </button>
                                </td>
                                <td className="coa-col-title">{account.title}</td>
                                <td className="coa-col-accountClass"><span className={`coa-class-chip coa-class-${String(account.accountClass).toLowerCase()}`}>{account.accountClass}</span></td>
                                <td className="coa-col-accountType" title={account.accountType || "No group code assigned"}>
                                  {account.accountType ? <span className="coa-type-chip">{account.accountType}</span> : <span className="coa-muted">Not assigned</span>}
                                </td>
                                <td className="coa-col-branchName"><span className={account.branchId ? "coa-owner-chip is-branch" : "coa-owner-chip"}>{account.branchName}</span></td>
                                <td className="coa-col-validations">
                                  {account.validations?.length ? (
                                    <span className="coa-rule-chips">
                                      {account.validations.slice(0, 2).map((v) => <span key={v} className="coa-rule-chip">{v}</span>)}
                                      {account.validations.length > 2 ? <span className="coa-rule-more" title={account.validations.slice(2).join(", ")}>+{account.validations.length - 2}</span> : null}
                                    </span>
                                  ) : <span className="coa-muted">-</span>}
                                </td>
                                <td className="coa-col-menu" onClick={(e) => e.stopPropagation()}>
                                  <div className="coa-row-menu-wrap" ref={rowMenu === account.id ? rowMenuRef : undefined}>
                                    <button
                                      type="button"
                                      className="coa-row-menu-btn"
                                      aria-label={`Actions for ${account.code} ${account.title}`}
                                      aria-expanded={rowMenu === account.id}
                                      onClick={() => setRowMenu((m) => (m === account.id ? null : account.id))}
                                      disabled={isEditing}
                                      data-testid="coa-row-menu"
                                    >
                                      <MoreHorizontal size={16} aria-hidden="true" />
                                    </button>
                                    {rowMenu === account.id ? (
                                      <div className="coa-menu coa-row-menu" role="group" aria-label={`Actions for ${account.code}`} onClick={() => setRowMenu(null)}>
                                        <button type="button" className="btn btn-ghost" onClick={() => loadAccount(account)} data-testid="coa-row-view">View details</button>
                                        {canEditPerm ? (
                                          <button type="button" className="btn btn-ghost" onClick={() => editAccount(account)} data-testid="coa-row-edit">Edit account</button>
                                        ) : null}
                                        {canDeletePerm ? (
                                          <button type="button" className="btn btn-ghost coa-menu-danger" onClick={() => deleteAccount(account)} data-testid="coa-row-delete">Delete account</button>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        : null}
                    </tbody>
                  );
                })
              )}
            </table>
          </div>
          <div className="coa-table-foot">
            <span className="coa-result-count" role="status" data-testid="coa-result-count">
              {viewAccounts.length} of {accounts.length} account(s){filtersActive ? " match the filters" : ""}
            </span>
          </div>
        </section>

        {/* ---- Account Details (view) / Add-Edit form ---- */}
        <aside className="coa-details" ref={detailsRef} aria-label={isEditing ? (mode === "add" ? "Add account" : "Edit account") : "Account details"} data-testid="coa-details">
          <div className="coa-details-head">
            <h2>{mode === "add" ? "Add Account" : mode === "edit" ? "Edit Account" : "Account Details"}</h2>
            <div className="coa-details-nav">
              <button type="button" className="btn btn-icon" onClick={handlePrevious} disabled={!toolbar.canPrevious} aria-label="Previous account" title="Previous account">
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <button type="button" className="btn btn-icon" onClick={handleNext} disabled={!toolbar.canNext} aria-label="Next account" title="Next account">
                <ChevronRight size={16} aria-hidden="true" />
              </button>
              {canEditPerm ? (
                <button type="button" className="btn" onClick={handleEdit} disabled={!toolbar.canEdit}>
                  <Pencil size={14} aria-hidden="true" /> Edit
                </button>
              ) : null}
            </div>
          </div>

          {!isEditing ? (
            selectedAccount ? (
              <>
                <div className="coa-identity">
                  <span className="coa-identity-code">{selectedAccount.code}</span>
                  <span className="coa-identity-title">{selectedAccount.title}</span>
                  <span className={selectedAccount.branchId ? "coa-owner-chip is-branch" : "coa-owner-chip"}>{ownershipLabel(selectedAccount, branches)}</span>
                </div>
                <dl className="coa-facts" data-testid="coa-facts">
                  {getAccountDetails(selectedAccount).map((d) => (
                    <div key={d.label} className={d.wide ? "is-wide" : ""}>
                      <dt>{d.label}</dt>
                      <dd>{d.value || <span className="coa-muted">-</span>}</dd>
                    </div>
                  ))}
                </dl>

                <div className="coa-panel-section">
                  <div className="coa-section-head">
                    <h3>Validation Rules <span className="coa-count">{selectedAccount.validations?.length || 0}</span></h3>
                    {canEditPerm ? (
                      <button type="button" className="btn btn-ghost btn-small" onClick={handleEdit} disabled={!toolbar.canEdit} data-testid="coa-rules-edit">
                        <Pencil size={13} aria-hidden="true" /> Edit
                      </button>
                    ) : null}
                  </div>
                  {/* every rule, the account's own highlighted (owner's reference) */}
                  <ul className="coa-rule-list" data-testid="coa-detail-rules" aria-label="Validation rules (highlighted = assigned)">
                    {VALIDATION_OPTIONS.map((v) => {
                      const on = (selectedAccount.validations || []).includes(v);
                      return (
                        <li key={v} className={on ? "coa-rule-chip is-on" : "coa-rule-chip is-off"} data-on={on ? "true" : "false"}>
                          {on ? <span className="coa-sr-only">Assigned: </span> : null}
                          {v}
                        </li>
                      );
                    })}
                  </ul>
                  {(selectedAccount.validations || []).some((v) => !VALIDATION_OPTIONS.includes(v)) ? (
                    <p className="coa-muted">Also assigned: {(selectedAccount.validations || []).filter((v) => !VALIDATION_OPTIONS.includes(v)).join(", ")}</p>
                  ) : null}
                </div>

                <div className="coa-panel-section">
                  <h3>Group Codes <span className="coa-count">{selectedAccount.groups?.length || 0}</span></h3>
                  {selectedAccount.groups?.length ? (
                    <ul className="coa-group-list">
                      {selectedAccount.groups.map((g) => (
                        <li key={g.id}><strong>{g.code}</strong>{g.description ? ` - ${g.description}` : ""}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="coa-muted">No group codes.</p>
                  )}
                </div>

                {/* the reference's activity list: COA changes are not written to the
                    audit log (server), so nothing is shown - never invented */}
                <div className="coa-panel-section coa-activity" data-testid="coa-activity">
                  <h3><History size={14} aria-hidden="true" /> Recent Activity</h3>
                  <p className="coa-unavailable">Not recorded yet: account changes are not written to the activity log, so there is no history to show.</p>
                </div>

                <div className="coa-panel-foot">
                  {canDeletePerm ? (
                    <button type="button" className="btn btn-danger" onClick={handleDelete} disabled={!toolbar.canDelete}>
                      <Trash2 size={14} aria-hidden="true" /> Delete account
                    </button>
                  ) : null}
                  <span className="coa-muted">Accounts used by transactions, beginning balances or setup records cannot be deleted.</span>
                </div>
              </>
            ) : (
              <p className="coa-muted coa-details-empty">{loading ? "Loading..." : accounts.length ? "Select an account to see its details." : "No accounts yet."}</p>
            )
          ) : (
            <form className="coa-card coa-edit-form" onSubmit={(e) => { e.preventDefault(); handleSave(); }} noValidate>
              <div className="coa-grid">
                <div className="field">
                  <label htmlFor="coa-code">
                    Code <span className="fs-required" aria-hidden="true">*</span>
                  </label>
                  <input
                    id="coa-code"
                    aria-required="true"
                    aria-invalid={fieldErrors.code ? "true" : undefined}
                    aria-describedby={fieldErrors.code ? "coa-code-error" : undefined}
                    value={form.code}
                    disabled={!isEditing}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, code: e.target.value }))
                    }
                  />
                  {fieldErrors.code ? <span id="coa-code-error" className="coa-field-error">{fieldErrors.code}</span> : null}
                </div>

                <div className="field">
                  <label htmlFor="coa-date">Date</label>
                  <input
                    id="coa-date"
                    type="date"
                    value={form.date}
                    disabled={!isEditing}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, date: e.target.value }))
                    }
                  />
                </div>

                <div className="field field-wide">
                  <label htmlFor="coa-title">
                    Title <span className="fs-required" aria-hidden="true">*</span>
                  </label>
                  <AutoResizeTextarea
                    id="coa-title"
                    aria-required="true"
                    aria-invalid={fieldErrors.title ? "true" : undefined}
                    aria-describedby={fieldErrors.title ? "coa-title-error" : undefined}
                    value={form.title}
                    disabled={!isEditing}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, title: e.target.value }))
                    }
                  />
                  {fieldErrors.title ? <span id="coa-title-error" className="coa-field-error">{fieldErrors.title}</span> : null}
                </div>

                <div className="field">
                  <label htmlFor="coa-class">Class</label>
                  <select
                    id="coa-class"
                    value={form.accountClass}
                    disabled={!isEditing}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        accountClass: e.target.value,
                      }))
                    }
                  >
                    {CLASS_OPTIONS.map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="coa-branch">Branch</label>
                  <select
                    id="coa-branch"
                    value={ownershipValue(form)}
                    disabled={!isEditing}
                    onChange={(e) => setForm((prev) => ({ ...prev, branchId: branchIdPayload(e.target.value) }))}
                  >
                    {ownershipOptions(branches).map((o) => (
                      <option key={o.value || "shared"} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="section-block">
                <div className="section-title-row">
                  <h3>Validation Rules</h3>
                  <span>{form.validations.length} selected</span>
                </div>

                <div className="validation-grid">
                  {VALIDATION_OPTIONS.map((item) => {
                    const checked = form.validations.includes(item);

                    return (
                      <button
                        key={item}
                        type="button"
                        disabled={!isEditing}
                        aria-pressed={checked}
                        className={
                          checked ? "validation-chip active" : "validation-chip"
                        }
                        onClick={() => toggleValidation(item)}
                      >
                        {item}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="section-block">
                <h3 id="coa-description-label">Description</h3>
                <textarea
                  aria-labelledby="coa-description-label"
                  rows="3"
                  value={form.description}
                  disabled={!isEditing}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      description: e.target.value,
                    }))
                  }
                  placeholder="Enter account description"
                />
              </div>

              <div className="section-block group-section">
                <div className="section-title-row">
                  <div>
                    <h3>Group Codes</h3>
                    <p className="group-subtext">
                      Assign group codes from the database to the selected account.
                    </p>
                  </div>
                </div>

                <div className="group-form">
                  <select
                    aria-label="Group Code"
                    value={groupCode}
                    disabled={!isEditing}
                    onChange={(e) => setGroupCode(e.target.value)}
                  >
                    <option value="">Select Group Code</option>

                    {groupCodeOptions
                      .filter((item) => item.status === "ACTIVE")
                      .map((item) => (
                        <option key={item.id} value={item.groupCode}>
                          {item.groupCode} - {item.groupDescription}
                        </option>
                      ))}
                  </select>

                  <button
                    className="btn btn-dark"
                    type="button"
                    disabled={!isEditing || !groupCode}
                    onClick={addGroupCode}
                  >
                    Insert
                  </button>
                </div>

                <div className="table-wrap">
                  <table className="coa-table">
                    <thead>
                      <tr>
                        <th>Group Code</th>
                        <th>Description</th>
                        <th>Action</th>
                      </tr>
                    </thead>

                    <tbody>
                      {form.groups.length > 0 ? (
                        form.groups.map((item) => (
                          <tr key={item.id}>
                            <td>{item.code}</td>
                            <td>{item.description}</td>
                            <td>
                              <button
                                className="btn btn-danger btn-small"
                                type="button"
                                disabled={!isEditing}
                                onClick={() => removeGroupCode(item.id)}
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        ))
                      ) : (
                        <tr>
                          <td colSpan="3" className="empty-cell">
                            No group codes yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Phase C2.4a-F1: Cancel restores the saved account (asks first
                  when something changed); Save is enabled once a change is
                  made (a new account: at once) and never runs twice */}
              <div className="coa-actions">
                <button className="btn" type="button" onClick={handleCancel} disabled={saving} data-testid="coa-cancel">
                  <X size={14} aria-hidden="true" /> Cancel
                </button>
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={!editState.canSave}
                  aria-busy={saving || undefined}
                  title={editState.canSave || saving ? undefined : "No changes to save"}
                  data-testid="coa-save"
                >
                  {saving ? "Saving..." : "Save Account"}
                </button>
              </div>
            </form>
          )}
        </aside>
      </div>

      <p className="coa-print-note">Chart of Accounts - {viewAccounts.length} account(s){filtersActive ? " (filtered view)" : ""}.</p>

      {previewFile && (
        <div className="rtm-overlay" onClick={(e) => e.target === e.currentTarget && !confirming && closeImportPreview()}>
          <div className="rtm-modal" style={{ width: "min(680px, 96vw)" }} role="dialog" aria-modal="true" aria-label="Import Chart of Accounts">
            <div className="rtm-header">
              <div>
                <h2>Import Chart of Accounts</h2>
                <p className="rtm-subtitle">{previewFile.name}</p>
              </div>
              <button type="button" className="rtm-close" onClick={closeImportPreview} disabled={confirming}>&times;</button>
            </div>

            <div className="rtm-body">
              {previewLoading && (
                <div className="rtm-loading">Reading file...</div>
              )}

              {!previewLoading && previewError && (
                <div className="rtm-error-banner">{previewError}</div>
              )}

              {!previewLoading && !previewError && previewResult && !importResult && (
                <>
                  <p>
                    <strong>{previewResult.totalRows}</strong> row(s) detected &mdash;{" "}
                    <strong>{previewResult.readyCount}</strong> ready to import,{" "}
                    <strong>{previewResult.skipped?.length || 0}</strong> will be skipped.
                  </p>
                  <p className="rtm-hint">
                    No accounts have been created yet. Review the rows below, then confirm to import.
                  </p>

                  {/* Owning Branch column present: where each ready row will go. */}
                  {previewResult.ownership?.length > 0 && (
                    <p className="import-ownership-summary" data-testid="coa-import-ownership">
                      Owning branch:{" "}
                      {previewResult.ownership.map((o, i) => (
                        <span key={o.owner}>{i > 0 ? ", " : ""}<strong>{o.owner}</strong> {o.count}</span>
                      ))}
                    </p>
                  )}
                  {previewResult.ready?.length > 0 && (
                    <div className="coa-import-preview-section">
                      <h4>Ready to import ({previewResult.ready.length})</h4>
                      <ul className="coa-import-preview-list" tabIndex={0} aria-label="Ready to import">
                        {previewResult.ready.map((r) => (
                          <li key={r.row}>Row {r.row}: {r.code} {r.title} ({r.accountClass}) &rarr; {r.owningBranch}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {previewResult.skipped?.length > 0 && (
                    <div className="coa-import-preview-section">
                      <h4>Skipped rows ({previewResult.skipped.length})</h4>
                      <ul className="coa-import-preview-list" tabIndex={0} aria-label="Skipped rows">
                        {previewResult.skipped.map((s, i) => (
                          <li key={i}>Row {s.row}: {s.reason}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {previewResult.warnings?.length > 0 && (
                    <div className="coa-import-preview-section">
                      <h4>Warnings ({previewResult.warnings.length})</h4>
                      <ul className="coa-import-preview-list" tabIndex={0} aria-label="Warnings">
                        {previewResult.warnings.map((w, i) => (
                          <li key={i}>Row {w.row}: {w.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}

              {importResult && (
                importResult.success ? (
                  <div>
                    <p><strong>Imported {importResult.imported} account(s) successfully.</strong></p>
                    {importResult.skipped?.length > 0 && (
                      <div className="coa-import-preview-section">
                        <h4>Skipped rows ({importResult.skipped.length})</h4>
                        <ul className="coa-import-preview-list" tabIndex={0} aria-label="Skipped rows">
                          {importResult.skipped.map((s, i) => (
                            <li key={i}>Row {s.row}: {s.reason}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {importResult.warnings?.length > 0 && (
                      <div className="coa-import-preview-section">
                        <h4>Warnings ({importResult.warnings.length})</h4>
                        <ul className="coa-import-preview-list" tabIndex={0} aria-label="Warnings">
                          {importResult.warnings.map((w, i) => (
                            <li key={i}>Row {w.row}: {w.message}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="rtm-error-banner">{importResult.message}</div>
                )
              )}
            </div>

            <div className="rtm-footer">
              {!importResult ? (
                <>
                  <button className="rtm-btn-secondary" onClick={closeImportPreview} disabled={confirming}>
                    Cancel
                  </button>
                  <button
                    className="rtm-btn-primary"
                    onClick={handleConfirmImport}
                    disabled={previewLoading || !!previewError || !previewResult || previewResult.readyCount === 0 || confirming}
                  >
                    {confirming ? "Importing..." : "Confirm Import"}
                  </button>
                </>
              ) : (
                <button className="rtm-btn-primary" onClick={closeImportPreview}>Close</button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
