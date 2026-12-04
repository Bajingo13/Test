// Which General Library parties a transaction module may pick (header party
// and the per-line Gen Ref / Gen Name). The module's explicit partyType prop
// is authoritative:
//   SUPPLIER -> the AP side: every type except CUSTOMER (APV, Check Voucher,
//               Purchase Order)
//   CUSTOMER -> the AR side: every type except SUPPLIER (Invoice, Official
//               Receipt, Quotation)
//   BOTH     -> customers + suppliers (Debit / Credit Memo: the memo's
//               party type routes it to AR or AP, so memos stay CUSTOMER /
//               SUPPLIER only)
// Modules that pass no partyType (Journal Voucher "Prepared For", Petty Cash
// "Payee") fall back to the field label - and when the label names neither
// a customer nor a supplier, every party type is allowed, as before.
//
// ALAS hotfix: BRANCH, OTHER, EMPLOYEE and AFFILIATE parties are eligible on
// BOTH the AR and the AP side (previously AR accepted CUSTOMER only and AP
// SUPPLIER only). Same rule as backend/services/partyEligibility.js - the
// server enforces it on save; this only decides what the pickers list.

const EXCLUDED = { AR: "SUPPLIER", AP: "CUSTOMER" };

// true when a party of this General Library type may be picked for "AR" / "AP".
export function partyAllowedForLedger(type, ledger) {
  const l = String(ledger || "").toUpperCase();
  const t = String(type || "").trim().toUpperCase();
  if (!EXCLUDED[l] || t === "") return false;
  return t !== EXCLUDED[l];
}

// The AR / AP report and beginning-balance pickers: eligible AND active.
export function activePartiesForLedger(parties, ledger) {
  const list = Array.isArray(parties) ? parties : [];
  return list.filter((p) => partyAllowedForLedger(p?.type, ledger) && p?.status === "ACTIVE");
}

export function filterPartiesForModule(parties, { partyType = null, partyLabel = "" } = {}) {
  const list = Array.isArray(parties) ? parties : [];
  const type = String(partyType || "").toUpperCase();
  let rule = null; // "AR" | "AP" | "BOTH"
  if (type === "SUPPLIER") rule = "AP";
  else if (type === "CUSTOMER") rule = "AR";
  else if (type === "BOTH") rule = "BOTH";
  else {
    const label = String(partyLabel || "").toLowerCase();
    const s = label.includes("supplier");
    const c = label.includes("customer");
    if (s && c) rule = "BOTH";
    else if (s) rule = "AP";
    else if (c) rule = "AR";
  }
  if (!rule) return list;
  if (rule === "BOTH") return list.filter((p) => ["CUSTOMER", "SUPPLIER"].includes(String(p?.type || "").toUpperCase()));
  return list.filter((p) => partyAllowedForLedger(p?.type, rule));
}
