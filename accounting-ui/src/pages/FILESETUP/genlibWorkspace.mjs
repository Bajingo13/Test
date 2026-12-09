// Test Case 1 Phase B2 - pure helpers for the General Libraries workspace
// (GenLib.jsx). No React, no requests; unit-tested in
// utils/__tests__/genlibWorkspaceB2.test.js. They only arrange records the
// page already loaded from GET /api/genlib and the aging totals it read.

// The party types the server accepts (server.js GENLIB_PARTY_TYPES - the
// same six, same order), with the labels of the owner's type navigation.
export const PARTY_TYPE_TABS = [
  { key: "CUSTOMER", label: "Customers", one: "Customer" },
  { key: "SUPPLIER", label: "Suppliers", one: "Supplier" },
  { key: "EMPLOYEE", label: "Employees", one: "Employee" },
  { key: "AFFILIATE", label: "Affiliates", one: "Affiliate" },
  { key: "BRANCH", label: "Branches", one: "Branch" },
  { key: "OTHER", label: "Other Parties", one: "Other" },
];

export function typeLabel(type, { plural = false } = {}) {
  const t = PARTY_TYPE_TABS.find((x) => x.key === String(type || "").toUpperCase());
  if (!t) return String(type || "");
  return plural ? t.label : t.one;
}

// Phase C2.4a: the name field's label follows the record's party type
// ("Customer Name", "Supplier Name", ...); "Other" and unknown types read
// "Party Name". Only the label changes - the stored field is still `name`.
export function nameLabelFor(type) {
  const t = PARTY_TYPE_TABS.find((x) => x.key === String(type || "").toUpperCase());
  return t && t.key !== "OTHER" ? `${t.one} Name` : "Party Name";
}

// Phase C2.4a: the summary scope line - the branch the summary's report
// requests were scoped to (the X-Active-Branch header). A specific branch ->
// "Branch: <label>"; the aggregate -> "Scope: <its label>"; no label -> "".
export function branchScopeText({ activeBranchId = null, label = "" } = {}) {
  const name = String(label || "").trim();
  if (!name) return "";
  return activeBranchId ? `Branch: ${name}` : `Scope: ${name}`;
}

// Phase C2.4a: roving tab-strip keys (WAI-ARIA tabs pattern) - the tab key to
// activate for a key press, or null when the key is not a tab-navigation key.
export function nextTabKey(keys, current, key) {
  const list = Array.isArray(keys) ? keys : [];
  if (!list.length) return null;
  const i = Math.max(0, list.indexOf(current));
  if (key === "ArrowRight") return list[(i + 1) % list.length];
  if (key === "ArrowLeft") return list[(i - 1 + list.length) % list.length];
  if (key === "Home") return list[0];
  if (key === "End") return list[list.length - 1];
  return null;
}

// Counts per type over the records the user can see (never invented).
export function typeCounts(records) {
  const out = { total: 0 };
  for (const t of PARTY_TYPE_TABS) out[t.key] = 0;
  for (const r of Array.isArray(records) ? records : []) {
    out.total += 1;
    const k = String(r?.type || "").toUpperCase();
    if (k in out && k !== "total") out[k] += 1;
  }
  return out;
}

// Avatar letters for the identity card: first letters of the first two words.
export function initialsOf(name, code = "") {
  const words = String(name || "").replace(/[^A-Za-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return String(code || "?").slice(0, 2).toUpperCase();
}

// Which ledger an open balance is shown for. This follows ASTREABLUE's CURRENT
// transaction rule (utils/partyFilter.mjs, transactionPartyService RULES):
// invoices / receipts take CUSTOMER parties, APV / CV / PO take SUPPLIER
// parties. Other types carry no AR / AP documents today, so no balance is
// shown for them (nothing implied).
export function ledgerForType(type) {
  const t = String(type || "").toUpperCase();
  if (t === "CUSTOMER") return "AR";
  if (t === "SUPPLIER") return "AP";
  return null;
}

// GET /api/reports/{ar|ap}-aging?partyId= -> { total, documents } (posted,
// base currency) or null when the response has no totals.
export function openBalanceFromAging(body) {
  const total = Number(body?.bucketTotals?.base?.total);
  if (!Number.isFinite(total)) return null;
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  return { total: Math.round(total * 100) / 100, documents: rows.filter((r) => Math.abs(Number(r?.baseBalance) || 0) >= 0.005).length };
}

// The company list a user may work in (GET /api/companies): the page works in
// the remembered one when it is still allowed, else the first.
export function chooseCompany(companies, remembered) {
  const list = Array.isArray(companies) ? companies : [];
  if (!list.length) return "";
  const keep = list.find((c) => String(c.id) === String(remembered ?? ""));
  return String((keep || list[0]).id);
}

// A server refusal of a save, routed to the field it concerns (duplicate code
// -> the Code field), otherwise a page message only.
export function saveErrorField(message) {
  const m = String(message || "");
  if (/code/i.test(m) && /(exist|duplicate|already|used by)/i.test(m)) return "code";
  if (/name/i.test(m) && /required/i.test(m)) return "name";
  return null;
}

const PARTY_REFERENCE_LABELS = {
  apv_headers: "APVs",
  cv_headers: "check vouchers",
  invoice_headers: "invoices",
  or_headers: "official receipts",
  memo_headers: "debit / credit memos",
  petty_cash_headers: "petty cash vouchers",
  purchase_order_headers: "purchase orders",
  quotation_headers: "quotations",
  rfp_headers: "requests for payment",
  recurring_transaction_templates: "recurring templates",
  transaction_tax_entries: "tax entries",
  arap_beginning_balance_lines: "AR / AP beginning balances",
  jv_lines: "journal voucher lines",
};

function describeReferences(references) {
  if (!references || typeof references !== "object") return "";
  const parts = Object.entries(references)
    .filter(([, n]) => Number(n) > 0)
    .map(([k, n]) => `${n} ${PARTY_REFERENCE_LABELS[k] || PARTY_REFERENCE_LABELS[k.split(".")[0]] || k.split(".")[0].replace(/_/g, " ")}`);
  return parts.length ? ` In use by: ${parts.join(", ")}.` : "";
}

export function deleteRefusalText(data, record) {
  const who = record?.code ? `${record.code} - ${record.name || ""}`.trim() : "This record";
  const base = data?.message || "The record could not be deleted.";
  return `${who}: ${base}${describeReferences(data?.references)} Nothing was deleted.`;
}

export function bulkResultText(out) {
  if (!out || out.error) return { tone: "error", text: out?.error || "Delete failed. Nothing was deleted." };
  const s = out.summary || {};
  const parts = [`Deleted ${s.deleted ?? 0} of ${s.requested ?? 0}.`];
  if (s.blocked) parts.push(`Blocked (in use): ${s.blocked}.`);
  if (s.skipped) parts.push(`Skipped: ${s.skipped}.`);
  if (s.failed) parts.push(`Failed: ${s.failed}.`);
  const items = (out.results || []).filter((r) => r.status !== "deleted").map((r) => `${r.label || `#${r.id}`} (${r.status}): ${r.reason || ""}${describeReferences(r.references)}`.trim());
  return { tone: s.deleted === s.requested ? "ok" : "error", text: parts.join(" "), items };
}

// ---- Phase B2 visual correction: summary, trend and quick actions -------
// One request per selected customer / supplier: GET /api/reports/{ar|ap}-
// statement-of-accounts for the last 24 months (posted rows, base currency,
// each with its date). Everything below is computed from those rows - no
// figure is estimated or invented.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// The n calendar months ending with today's month, oldest first ("YYYY-MM").
export function monthKeys(today, n = 12, offset = 0) {
  const [y, m] = String(today).split("-").map(Number);
  const out = [];
  for (let i = n - 1 + offset; i >= offset; i -= 1) {
    const d = new Date(y, m - 1 - i, 1);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

// From the first day of the month 23 months ago through today: the last 12
// months plus the 12 before them (for the "vs prior 12 months" change).
export function statementWindow(today) {
  const [y, m] = String(today).split("-").map(Number);
  return { from: ymd(new Date(y, m - 1 - 23, 1)), to: String(today) };
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// AR: billings = posted invoices and AR beginning balances (the debit side, the
// same rule as the AR Billings & Collections report), collections = official
// receipts. AP: payables = posted APVs and AP beginning balances (credit side),
// payments = check vouchers. "Other" = memos and memo reversals, so
// billed - settled + other equals the statement's net movement.
export function statementSummary(body, { kind, today }) {
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const ar = kind !== "AP";
  const billedOf = (r) => (ar ? (r.sourceType === "INV" || r.sourceType === "AR BEGINNING" ? Number(r.debit) || 0 : 0) : (r.sourceType === "APV" || r.sourceType === "AP BEGINNING" ? Number(r.credit) || 0 : 0));
  const settledOf = (r) => (ar ? (r.sourceType === "OR" ? Number(r.credit) || 0 : 0) : (r.sourceType === "CV" ? Number(r.debit) || 0 : 0));
  const netOf = (r) => (ar ? (Number(r.debit) || 0) - (Number(r.credit) || 0) : (Number(r.credit) || 0) - (Number(r.debit) || 0));
  const last = monthKeys(today, 12);
  const prior = monthKeys(today, 12, 12);
  const byMonth = {};
  const yearStart = `${String(today).slice(0, 4)}-01-01`;
  const ytd = { billed: 0, settled: 0, net: 0 };
  for (const r of rows) {
    const date = String(r.transactionDate || "");
    const key = date.slice(0, 7);
    byMonth[key] = (byMonth[key] || 0) + billedOf(r);
    if (date >= yearStart && date <= String(today)) {
      ytd.billed += billedOf(r);
      ytd.settled += settledOf(r);
      ytd.net += netOf(r);
    }
  }
  const months = last.map((k) => ({ key: k, label: MONTHS[Number(k.slice(5)) - 1], year: k.slice(0, 4), total: round2(byMonth[k] || 0) }));
  const last12 = round2(months.reduce((s, x) => s + x.total, 0));
  const prior12 = round2(prior.reduce((s, k) => s + (byMonth[k] || 0), 0));
  return {
    months,
    ytd: { billed: round2(ytd.billed), settled: round2(ytd.settled), other: round2(ytd.net - (ytd.billed - ytd.settled)), net: round2(ytd.net) },
    last12,
    prior12,
    avgMonthly: round2(last12 / 12),
    changePct: prior12 > 0 ? Math.round(((last12 - prior12) / prior12) * 100) : null,
  };
}

// Short axis label: 1,250,000 -> "1.3M", 45,000 -> "45K".
export function compactAmount(n) {
  const v = Math.abs(Number(n) || 0);
  const sign = Number(n) < 0 ? "-" : "";
  if (v >= 1e6) return `${sign}${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (v >= 1e3) return `${sign}${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1).replace(/\.0$/, "")}K`;
  return `${sign}${Math.round(v)}`;
}

// Quick Actions: navigation to existing pages the user may open. Only "View
// Transactions" opens a page for THIS party (the Statement of Accounts deep
// link, validated by that page - Phase C2.4e); the others open for the company.
const QUICK = {
  AR: [
    { key: "invoices", label: "Invoice List", path: "/transactions/invoice", perm: ["TRANSACTIONS.INVOICE", "VIEW"], tone: "green" },
    { key: "quotations", label: "Quotation List", path: "/transactions/quotation", perm: ["TRANSACTIONS.QUOTATION", "VIEW"], tone: "blue" },
    { key: "aging", label: "AR Aging", path: null, perm: ["REPORTS.AR", "VIEW"], tone: "violet" },
    // Phase C2.4e: opens THIS customer's Statement of Accounts (statementLink)
    { key: "transactions", label: "View Transactions", path: null, perm: ["REPORTS.AR", "VIEW"], tone: "orange" },
  ],
  AP: [
    { key: "apv", label: "APV List", path: "/transactions/apv", perm: ["TRANSACTIONS.APV", "VIEW"], tone: "green" },
    { key: "po", label: "Purchase Orders", path: "/transactions/purchase-order", perm: ["TRANSACTIONS.PURCHASE_ORDER", "VIEW"], tone: "blue" },
    { key: "aging", label: "AP Aging", path: null, perm: ["REPORTS.AP", "VIEW"], tone: "violet" },
    { key: "transactions", label: "View Transactions", path: null, perm: ["REPORTS.AP", "VIEW"], tone: "orange" },
  ],
};

export function quickActionsFor(ledger, can) {
  const list = QUICK[ledger] || [];
  return list.filter((a) => (typeof can === "function" ? can(a.perm[0], a.perm[1]) : false));
}

// "2026-11-27 18:10:14" -> { date: "Nov 27, 2026", time: "18:10" }; blank -> dashes.
export function displayDate(value) {
  const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return { date: "-", time: "" };
  return { date: `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`, time: m[4] ? `${m[4]}:${m[5]}` : "" };
}

// A round axis top at or above n (1, 2, 2.5, 5 x 10^k).
export function niceCeiling(n) {
  const v = Number(n) || 0;
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * p >= v) return f * p;
  return 10 * p;
}

// ---------------------------------------------------------------------------
// Phase C2.4c - General Libraries frontend completion (existing data only).
// ---------------------------------------------------------------------------

// Identity header label for the record's own party type ("Customer Type", ...);
// Other / unknown -> "Party Type". The type itself is never changed here.
export function typeFieldLabel(type) {
  const t = PARTY_TYPE_TABS.find((x) => x.key === String(type || "").toUpperCase());
  return t && t.key !== "OTHER" ? `${t.one} Type` : "Party Type";
}

// Outstanding vs overdue from the AR / AP aging response the page already
// requests (GET /api/reports/{ar|ap}-aging?partyId&companyId&asOf). The
// aging engine (AgingReportService) ages POSTED documents only, in the
// company's base currency, branch-scoped by the reports middleware. Its
// "current" bucket is "not yet past due" (due today or later); every other
// bucket is past due. null when the response is not a usable aging body -
// a failed or malformed reply is never shown as a zero balance.
export function agingBreakdown(body) {
  const base = body?.bucketTotals?.base;
  const total = Number(base?.total);
  if (!base || !Number.isFinite(total)) return null;
  const n = (k) => Number(base[k]) || 0;
  const r2 = (x) => Math.round(x * 100) / 100;
  const overdue = n("days1to30") + n("days31to60") + n("days61to90") + n("over90");
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const open = rows.filter((r) => Math.abs(Number(r?.baseBalance) || 0) >= 0.005);
  return {
    total: r2(total),
    current: r2(n("current")),
    overdue: r2(overdue),
    documents: open.length,
    overdueDocuments: open.filter((r) => r.bucket && r.bucket !== "current").length,
    asOf: String(body?.asOfDate || ""),
  };
}

// The statement window the page loads (statementWindow: 24 calendar months).
export const STATEMENT_MONTHS = 24;
export const TREND_RANGES = [6, 12, 24];

// Billings / payables trend for the last `span` months (6 / 12 / 24) from the
// statement rows already loaded - the same "billed" rule as statementSummary.
// The comparison with the previous `span` months is given only when that
// period lies inside the loaded 24-month window (otherwise priorTotal and
// changePct are null - "not available", never a misleading zero).
export function billingTrend(body, { kind, today, span = 12 } = {}) {
  const months = TREND_RANGES.includes(Number(span)) ? Number(span) : 12;
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const ar = kind !== "AP";
  const billedOf = (r) => (ar ? (r.sourceType === "INV" || r.sourceType === "AR BEGINNING" ? Number(r.debit) || 0 : 0) : (r.sourceType === "APV" || r.sourceType === "AP BEGINNING" ? Number(r.credit) || 0 : 0));
  const byMonth = {};
  for (const r of rows) {
    const key = String(r.transactionDate || "").slice(0, 7);
    byMonth[key] = (byMonth[key] || 0) + billedOf(r);
  }
  const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
  const list = monthKeys(today, months).map((k) => ({ key: k, label: MONTHS[Number(k.slice(5)) - 1], year: k.slice(0, 4), total: r2(byMonth[k] || 0) }));
  const total = r2(list.reduce((s, x) => s + x.total, 0));
  const priorAvailable = months * 2 <= STATEMENT_MONTHS;
  const priorTotal = priorAvailable ? r2(monthKeys(today, months, months).reduce((s, k) => s + (byMonth[k] || 0), 0)) : null;
  return {
    span: months,
    months: list,
    total,
    priorTotal,
    changePct: priorTotal !== null && priorTotal > 0 ? Math.round(((total - priorTotal) / priorTotal) * 100) : null,
    avgMonthly: r2(total / months),
  };
}

const DOC_TYPE_LABELS = {
  INV: "Invoice",
  OR: "Official Receipt",
  APV: "AP Voucher",
  CV: "Check Voucher",
  "AR BEGINNING": "AR Beginning Balance",
  "AP BEGINNING": "AP Beginning Balance",
  "DEBIT MEMO": "Debit Memo",
  "CREDIT MEMO": "Credit Memo",
  "DEBIT MEMO REVERSAL": "Debit Memo Reversal",
  "CREDIT MEMO REVERSAL": "Credit Memo Reversal",
};
export function documentTypeLabel(sourceType) {
  const k = String(sourceType || "").toUpperCase();
  return DOC_TYPE_LABELS[k] || (k ? k.charAt(0) + k.slice(1).toLowerCase() : "-");
}

// Documents tab: the party's POSTED accounting documents from the statement of
// accounts already loaded (exact partyId, company, branch scope and REPORTS.AR
// / AP enforced by the server), newest first. `charge` raises the balance owed
// (AR debit / AP credit), `settlement` lowers it; `balance` is the statement's
// own running balance. Rows carry the statement's record reference (C2.4e).
export function statementDocuments(body, kind) {
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const ar = kind !== "AP";
  return rows
    .map((r, i) => ({
      key: `${r.transactionDate}-${r.sourceType}-${r.referenceNo}-${i}`,
      order: i,
      date: String(r.transactionDate || ""),
      type: documentTypeLabel(r.sourceType),
      reference: r.referenceNo || "-",
      particulars: r.particulars || "",
      dueDate: r.dueDate || "",
      charge: ar ? Number(r.debit) || 0 : Number(r.credit) || 0,
      settlement: ar ? Number(r.credit) || 0 : Number(r.debit) || 0,
      balance: Number(r.runningBalance) || 0,
      // Phase C2.4e: the genuine record behind the row (statement service), or null
      documentModule: r.documentModule || null,
      transactionId: r.transactionId ?? null,
    }))
    .sort((a, b) => (a.date === b.date ? b.order - a.order : a.date < b.date ? 1 : -1));
}
