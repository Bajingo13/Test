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
