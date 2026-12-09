// Test Case 1 Phase C1 - Journal Voucher workspace (owner's references: JV Entry
// image7 / JV List image8). Pure helpers only: every figure comes from the
// JV list / detail / posting-eligibility / audit-log APIs; nothing is invented.
//
// The real Maker-Checker workflow (lib/postingControl.js) is Prepared (maker)
// -> Last edited -> Posted by another authorized user. There is no
// "Submitted", "Reviewed", "Approved" or "Pending Approval" state, so none
// is shown.
import { chooseTransactionCompany } from "./transactionCompany.mjs";

export const JV_PAGE_SIZES = [10, 25, 50];
export const EMPTY_JV_FILTERS = Object.freeze({ q: "", status: "", branchId: "", preparedFor: "", currency: "", from: "", to: "", min: "", max: "", unbalanced: "" });
// Optional list columns the user may hide (Column Settings); the voucher
// number, status and actions always stay.
export const JV_OPTIONAL_COLUMNS = Object.freeze([
  { id: "date", label: "Posting Date" },
  { id: "branch", label: "Branch" },
  { id: "description", label: "Description" },
  { id: "debit", label: "Total Debit" },
  { id: "credit", label: "Total Credit" },
  { id: "preparedFor", label: "Prepared For" },
]);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const up = (s) => String(s ?? "").trim().toUpperCase();
const isVoid = (s) => up(s) === "VOID" || up(s) === "VOIDED";

export function isUnbalanced(row) {
  return r2(row?.totalDebit) !== r2(row?.totalCredit);
}

export function monthKey(dateStr) {
  return String(dateStr || "").slice(0, 7);
}

// KPI cards. "This Month" = total debit (base currency) of the JVs POSTED
// with a posting date in the current calendar month.
export function jvKpis(rows, today) {
  const list = Array.isArray(rows) ? rows : [];
  const month = monthKey(today);
  const k = { total: list.length, draft: 0, posted: 0, voided: 0, unbalanced: 0, monthTotal: 0, monthCount: 0 };
  for (const r of list) {
    const s = up(r.status);
    if (s === "DRAFT") k.draft += 1;
    else if (s === "POSTED") k.posted += 1;
    else if (isVoid(s)) k.voided += 1;
    if (isUnbalanced(r)) k.unbalanced += 1;
    if (s === "POSTED" && monthKey(r.date) === month) {
      k.monthTotal += Number(r.totalDebit) || 0;
      k.monthCount += 1;
    }
  }
  k.monthTotal = r2(k.monthTotal);
  return k;
}

// Compact peso figure for a KPI card (P8.5M, P120.5K, P950.00).
export function compactMoney(value, symbol = "₱") {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}${symbol}${trim1(abs / 1e9)}B`;
  if (abs >= 1e6) return `${sign}${symbol}${trim1(abs / 1e6)}M`;
  if (abs >= 1e4) return `${sign}${symbol}${trim1(abs / 1e3)}K`;
  return `${sign}${symbol}${abs.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function trim1(n) {
  return (Math.round(n * 10) / 10).toFixed(1).replace(/\.0$/, "");
}

export function money(value, symbol = "₱") {
  const n = Number(value) || 0;
  return `${n < 0 ? "-" : ""}${symbol}${Math.abs(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function hasActiveFilters(f = EMPTY_JV_FILTERS) {
  return Object.keys(EMPTY_JV_FILTERS).some((k) => String(f?.[k] ?? "") !== "");
}

// The list filters (applied with "Apply Filters"). Amount range = total debit
// (base currency); currency = the JV's own currency (a JV with no stored
// currency is a base-currency JV).
export function applyJvFilters(rows, f = EMPTY_JV_FILTERS, { baseCurrencyCode = "" } = {}) {
  const q = String(f.q || "").trim().toLowerCase();
  const min = f.min === "" || f.min == null || !Number.isFinite(Number(f.min)) ? null : Number(f.min);
  const max = f.max === "" || f.max == null || !Number.isFinite(Number(f.max)) ? null : Number(f.max);
  return (Array.isArray(rows) ? rows : []).filter((r) => {
    if (q && ![r.referenceNo, r.supportingReference, r.description, r.party].some((v) => String(v ?? "").toLowerCase().includes(q))) return false;
    if (f.status && up(r.status) !== up(f.status)) return false;
    if (f.branchId === "none") {
      if (r.branchId != null && r.branchId !== "") return false;
    } else if (f.branchId && String(r.branchId ?? "") !== String(f.branchId)) return false;
    if (f.preparedFor && String(r.party ?? "") !== String(f.preparedFor)) return false;
    if (f.currency && up(r.currencyCode || baseCurrencyCode) !== up(f.currency)) return false;
    if (f.from && String(r.date || "") < f.from) return false;
    if (f.to && String(r.date || "") > f.to) return false;
    const amount = Number(r.totalDebit) || 0;
    if (min !== null && amount < min) return false;
    if (max !== null && amount > max) return false;
    if (f.unbalanced && !isUnbalanced(r)) return false;
    return true;
  });
}

// Choices offered by the filter selects - only values present in the data.
export function filterChoices(rows, { baseCurrencyCode = "" } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const uniq = (xs) => [...new Set(xs.filter((x) => x !== "" && x != null))].sort((a, b) => String(a).localeCompare(String(b)));
  return {
    statuses: uniq(list.map((r) => r.status)),
    preparedFor: uniq(list.map((r) => r.party)),
    currencies: uniq(list.map((r) => r.currencyCode || baseCurrencyCode)),
  };
}

export function pageOf(rows, page, size) {
  const list = Array.isArray(rows) ? rows : [];
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, Number(page) || 1), pages);
  const start = (p - 1) * size;
  return { page: p, pages, total, from: total ? start + 1 : 0, to: Math.min(start + size, total), items: list.slice(start, start + size) };
}

// At most `max` page buttons around the current page.
export function pageWindow(page, pages, max = 5) {
  const count = Math.min(max, pages);
  let first = Math.max(1, page - Math.floor(count / 2));
  first = Math.min(first, pages - count + 1);
  return Array.from({ length: count }, (_, i) => first + i);
}

// The company the JV page works in: the shared Active Branch company when the
// user may use it, else the one remembered here, else the first allowed.
// Phase C2.1: the same rule now serves every transaction page.
export function chooseJvCompany(args) {
  return chooseTransactionCompany(args);
}

const ACTION_LABEL = {
  CREATE: "Created Journal",
  UPDATE: "Modified Journal",
  POST: "Posted Journal",
  VOID: "Voided Journal",
  REVERSE: "Reversed Journal",
  DELETE: "Deleted Journal",
  PRINT: "Printed Journal",
};

// Audit-log rows (GET /api/audit-logs?entityType=JV&entityId=) as a short
// activity list, oldest first (the reference reads top to bottom).
export function activityFromAudit(rows, limit = 5) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.createdAt)
    .map((r) => ({
      id: r.id,
      action: up(r.action),
      label: ACTION_LABEL[up(r.action)] || titleCase(r.action),
      user: r.username || "Unknown user",
      at: r.createdAt,
    }))
    .sort((a, b) => new Date(a.at) - new Date(b.at) || Number(a.id) - Number(b.id));
  return list.slice(Math.max(0, list.length - limit));
}
function titleCase(s) {
  return String(s || "").toLowerCase().replace(/(^|[_\s])(\w)/g, (_, sep, c) => `${sep ? " " : ""}${c.toUpperCase()}`);
}

// The real posting workflow of one JV, from GET /api/posting/eligibility
// (maker / last editor / poster) and its audit activity (times).
// state: "done" | "current" | "pending" | "none" | "void"
// Phase C2.4a: an unsaved JV has no preparer yet - the server records the
// maker when it is saved - so no identity (not even the signed-in user) is
// shown for it. `signedInUser` is accepted for compatibility and ignored.
export function workflowSteps({ status, eligibility = null, activity = [], isNew = false } = {}) {
  const s = up(status || "DRAFT");
  const firstAt = (action) => activity.find((a) => a.action === action)?.at || null;
  const lastAt = (action) => [...activity].reverse().find((a) => a.action === action)?.at || null;
  if (isNew) {
    return [
      { key: "prepared", label: "Prepared By", who: null, note: "Recorded when saved (the user who saves it)", state: "current", at: null },
      { key: "edited", label: "Last Edited By", who: null, note: "-", state: "pending", at: null },
      { key: "posted", label: "Posted By", who: null, note: "After saving, another authorized user posts it", state: "pending", at: null },
    ];
  }
  const maker = eligibility?.maker || null;
  const editor = eligibility?.lastEditor || null;
  const edited = activity.some((a) => a.action === "UPDATE") || (editor && maker && editor !== maker);
  const posted = s === "POSTED" || isVoid(s) || !!eligibility?.postedBy;
  const steps = [
    { key: "prepared", label: "Prepared By", who: maker, note: maker ? null : "Maker not recorded", state: maker ? "done" : "pending", at: firstAt("CREATE") },
    { key: "edited", label: "Last Edited By", who: edited ? editor : null, note: edited ? null : "No edits after preparation", state: edited ? "done" : "none", at: edited ? lastAt("UPDATE") : null },
    {
      key: "posted",
      label: "Posted By",
      who: eligibility?.postedBy || null,
      note: posted ? null : "Awaiting an authorized poster (not the preparer or last editor)",
      state: posted ? "done" : "current",
      at: firstAt("POST"),
    },
  ];
  if (isVoid(s)) steps.push({ key: "voided", label: "Voided By", who: [...activity].reverse().find((a) => a.action === "VOID")?.user || null, note: null, state: "void", at: lastAt("VOID") });
  return steps;
}

// Related documents of one JV, from GET /api/jv/:id (reversal + origin).
export function relatedFromDetail(detail) {
  if (!detail) return [];
  const out = [];
  if (detail.reversal?.reversed) {
    out.push({ key: "reversal", label: "Reversed by", voucher: detail.reversal.reversedByVoucher, jvId: detail.reversal.reversalJvId || null, date: detail.reversal.reversalDate || null });
  }
  if (detail.sourceModule) {
    const origin = String(detail.sourceModule).replace(/_REVERSAL$/, "");
    out.push({
      key: "source",
      label: /_REVERSAL$/.test(detail.sourceModule) ? `Reversal of ${origin}` : `Generated from ${origin}`,
      voucher: detail.sourceReferenceId ? `${origin} #${detail.sourceReferenceId}` : origin,
      jvId: origin === "JV" && detail.sourceReferenceId ? detail.sourceReferenceId : null,
      date: null,
    });
  }
  return out;
}

export function formatStamp(at) {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
  return `${date} ${time}`;
}

// The date as the reference shows it (11/17/2026) - display only.
export function displayDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${m[2]}/${m[3]}/${m[1]}` : String(iso || "");
}

// CSV of the filtered list (Export CSV). Text cells that a spreadsheet would
// read as a formula (= + - @) are prefixed with an apostrophe.
export function jvListCsv(rows, { branchLabel = () => "" } = {}) {
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ["JV Number", "Posting Date", "Branch", "Description", "Total Debit", "Total Credit", "Currency", "Status", "Prepared For"];
  const body = (Array.isArray(rows) ? rows : []).map((r) => [
    cell(r.referenceNo),
    cell(r.date),
    cell(branchLabel(r.branchId)),
    cell(r.description),
    (Number(r.totalDebit) || 0).toFixed(2),
    (Number(r.totalCredit) || 0).toFixed(2),
    cell(r.currencyCode || ""),
    cell(r.status),
    cell(r.party),
  ].join(","));
  return [head.join(","), ...body].join("\r\n");
}

export function balanceState(totals) {
  const debit = r2(totals?.totalDebit);
  const credit = r2(totals?.totalCredit);
  const difference = r2(debit - credit);
  return { debit, credit, difference, balanced: difference === 0 && debit > 0, empty: debit === 0 && credit === 0 };
}
