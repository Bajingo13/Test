// Test Case 1 Phase B1 - pure helpers for the Chart of Accounts workspace
// (COA.jsx): classification groups, summary counts, the account tree, header
// sort toggling and plain-language messages for delete results. No React, no
// requests; unit-tested in utils/__tests__/coaWorkspaceB1.test.js. They only
// arrange the accounts the page already loaded from GET /api/coa.

// The five account classes, in statement order. `card` is the summary-card
// label, `label` the tree heading (owner's reference: "ASSETS", ...).
export const CLASS_GROUPS = [
  { key: "ASSET", label: "ASSETS", card: "Assets", tone: "asset" },
  { key: "LIABILITY", label: "LIABILITIES", card: "Liabilities", tone: "liability" },
  { key: "EQUITY", label: "EQUITY", card: "Equity", tone: "equity" },
  { key: "INCOME", label: "INCOME", card: "Income", tone: "income" },
  { key: "EXPENSE", label: "EXPENSES", card: "Expenses", tone: "expense" },
];

// Counts per class over the accounts the user can see (never invented).
export function classCounts(accounts) {
  const out = { total: 0, ASSET: 0, LIABILITY: 0, EQUITY: 0, INCOME: 0, EXPENSE: 0 };
  for (const a of Array.isArray(accounts) ? accounts : []) {
    out.total += 1;
    const k = String(a?.accountClass || "").toUpperCase();
    if (k in out && k !== "total") out[k] += 1;
  }
  return out;
}

// The account tree. `rows` are already filtered and sorted; the order inside
// a group is kept.
//   view "class": one group per class (statement order; empty classes are
//     left out; an unknown class goes to a final "OTHER" group so no account
//     is ever dropped).
//   view "group": one group per assigned Group Code (an account with several
//     codes appears under each), then "No group code". Codes sort naturally.
//     (Phase C2.4a: shown as the "By Account Type" tab - the account's Group
//     Code is this system's account-type classification.)
//   view "all" (Phase C2.4a): every account in ONE list, in the given order
//     (default Code ascending, numeric). No parent hierarchy is invented: the
//     chart stores none.
//   view "section" (Phase C2.4a): one group per Report Section, from each
//     account's `reportSections` (annotateReportSections below) in section
//     display order; accounts without one go to a final "Unassigned" group,
//     and with `sectionsUnavailable` everything is in one honest group.
export function groupAccounts(rows, view = "class") {
  const list = Array.isArray(rows) ? rows : [];
  if (view === "all") {
    return list.length ? [{ key: "all", code: "", label: "ALL ACCOUNTS", tone: "none", rows: list }] : [];
  }
  if (view === "section") {
    if (list.some((a) => a?.reportSectionsUnavailable)) {
      return list.length ? [{ key: "section:unavailable", code: "", label: "Report sections unavailable (needs Group Codes view access)", tone: "none", rows: list }] : [];
    }
    const map = new Map();
    const none = [];
    for (const a of list) {
      const secs = Array.isArray(a?.reportSections) ? a.reportSections : [];
      if (!secs.length) none.push(a);
      for (const s of secs) {
        if (!map.has(s.code)) map.set(s.code, { key: `section:${s.code}`, code: "", label: s.name, tone: "group", order: s.order, rows: [] });
        const bucket = map.get(s.code);
        if (!bucket.rows.includes(a)) bucket.rows.push(a);
      }
    }
    const out = [...map.values()].sort((x, y) => x.order - y.order || x.label.localeCompare(y.label));
    if (none.length) out.push({ key: "section:none", code: "", label: "Unassigned (no report section)", tone: "none", rows: none });
    return out.map(({ order, ...g }) => g);
  }
  if (view === "group") {
    const map = new Map();
    const none = [];
    for (const a of list) {
      const groups = Array.isArray(a?.groups) ? a.groups : [];
      if (!groups.length) none.push(a);
      for (const g of groups) {
        const code = String(g?.code ?? "").trim();
        if (!code) continue;
        if (!map.has(code)) map.set(code, { key: `group:${code}`, code, label: g?.description || "", tone: "group", rows: [] });
        const bucket = map.get(code);
        if (!bucket.rows.includes(a)) bucket.rows.push(a);
      }
    }
    const out = [...map.values()].sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true, sensitivity: "base" }));
    if (none.length) out.push({ key: "group:none", code: "", label: "No group code", tone: "none", rows: none });
    return out;
  }
  const out = CLASS_GROUPS.map((g) => ({ key: `class:${g.key}`, code: "", label: g.label, tone: g.tone, rows: list.filter((a) => String(a?.accountClass || "").toUpperCase() === g.key) }));
  const known = new Set(CLASS_GROUPS.map((g) => g.key));
  const other = list.filter((a) => !known.has(String(a?.accountClass || "").toUpperCase()));
  if (other.length) out.push({ key: "class:OTHER", code: "", label: "OTHER", tone: "none", rows: other });
  return out.filter((g) => g.rows.length);
}

// Phase C2.4a: the account table's tabs (owner's reference image5). Each is a
// real grouping of the loaded accounts (groupAccounts views above).
export const COA_VIEW_TABS = Object.freeze([
  { key: "all", label: "All Accounts", hint: "Every account, in code order" },
  { key: "class", label: "By Class", hint: "Grouped by account class" },
  { key: "group", label: "By Account Type", hint: "Grouped by Group Code (the account-type classification)" },
  { key: "section", label: "By Report Section", hint: "Grouped by the Report Section of each account's Group Code" },
]);

// Phase C2.4a: an account's Report Section(s), resolved ONLY from stored
// data: account.groups[].code -> the Group Code catalog's reportSection
// (GET /api/group-codes) -> the section's name and display order
// (GET /api/report-sections; without it the stored section code is shown).
// groupCodes === null means the catalog could not be read (no Group Codes
// VIEW): every account is marked `reportSectionsUnavailable` - nothing is
// guessed from the class.
export function annotateReportSections(account, groupCodes, sections = null) {
  if (!Array.isArray(groupCodes)) return { ...account, reportSections: [], reportSectionsUnavailable: true };
  const byCode = new Map(groupCodes.map((g) => [String(g?.groupCode ?? "").trim(), g]));
  const secList = Array.isArray(sections) ? sections : [];
  // the API already returns sections in display order (NULLs last, then name)
  const secByCode = new Map(secList.map((s, i) => [String(s?.code ?? ""), { name: s?.name || String(s?.code ?? ""), order: i }]));
  const out = [];
  for (const g of Array.isArray(account?.groups) ? account.groups : []) {
    const code = String(byCode.get(String(g?.code ?? "").trim())?.reportSection ?? "").trim();
    if (!code || out.some((s) => s.code === code)) continue;
    const meta = secByCode.get(code);
    out.push({ code, name: meta?.name || code, order: meta ? meta.order : 9999 });
  }
  return { ...account, reportSections: out, reportSectionsUnavailable: false };
}

// Phase C2.4a: the account-type text for the table / details - the account's
// Group Code description(s) (code when it has no description); "" when none.
export function accountTypeText(account) {
  const groups = Array.isArray(account?.groups) ? account.groups : [];
  return groups.map((g) => String(g?.description || g?.code || "").trim()).filter(Boolean).join(", ");
}

// Clicking a sortable header: first click ascending, again descending; a
// different column starts ascending. Keys match fileSetupRecords.sortRecords.
export function toggleSortKey(current, column) {
  if (current === `${column}-asc`) return `${column}-desc`;
  return `${column}-asc`;
}

const REFERENCE_LABELS = {
  jv_lines: "journal voucher lines",
  apv_lines: "APV lines",
  cv_lines: "check voucher lines",
  invoice_lines: "invoice lines",
  or_lines: "official receipt lines",
  memo_lines: "debit / credit memo lines",
  petty_cash_lines: "petty cash lines",
  purchase_order_lines: "purchase order lines",
  arap_beginning_balance_lines: "AR / AP beginning balances",
  company_fx_accounts: "company FX account settings",
  bank_codes: "bank codes",
};

function describeReferences(references) {
  if (!references || typeof references !== "object") return "";
  const parts = Object.entries(references)
    .filter(([, n]) => Number(n) > 0)
    .map(([k, n]) => `${n} ${REFERENCE_LABELS[k] || REFERENCE_LABELS[k.split(".")[0]] || k.split(".")[0].replace(/_/g, " ")}`);
  return parts.length ? ` In use by: ${parts.join(", ")}.` : "";
}

// The server's refusal of a single delete, in plain words (409 COA_IN_USE
// lists what still uses the account).
export function deleteRefusalText(data, account) {
  const who = account?.code ? `${account.code} - ${account.title || ""}`.trim() : "This account";
  const base = data?.message || "The account could not be deleted.";
  return `${who}: ${base}${data?.code === "COA_IN_USE" ? describeReferences(data.references) : ""} Nothing was deleted.`;
}

// POST /api/coa/bulk-delete result ({ summary, results } or { error }) as a
// notice: counts plus one line per account that was not deleted.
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
