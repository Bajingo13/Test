// Phase C2.4e - General Libraries <-> Statement of Accounts navigation, the
// accounting-record links of statement rows, and company-currency display.
// Pure helpers (no React), unit-tested directly.

// ---- record links ---------------------------------------------------------
// documentModule (returned by the statement service with the record's genuine
// id) -> the existing transaction page (opens a record with ?id=) and the
// module VIEW permission that page and its API require. Never built from a
// voucher number.
export const DOCUMENT_PAGES = {
  INV: { path: "/transactions/invoice", perm: ["TRANSACTIONS.INVOICE", "VIEW"], label: "Invoice" },
  OR: { path: "/transactions/or", perm: ["TRANSACTIONS.OR", "VIEW"], label: "Official Receipt" },
  APV: { path: "/transactions/apv", perm: ["TRANSACTIONS.APV", "VIEW"], label: "AP Voucher" },
  CV: { path: "/transactions/cv", perm: ["TRANSACTIONS.CV", "VIEW"], label: "Check Voucher" },
  DM: { path: "/transactions/debit-memo", perm: ["TRANSACTIONS.DEBIT_CREDIT_MEMO", "VIEW"], label: "Debit Memo" },
  CM: { path: "/transactions/credit-memo", perm: ["TRANSACTIONS.DEBIT_CREDIT_MEMO", "VIEW"], label: "Credit Memo" },
  JV: { path: "/transactions/jv", perm: ["TRANSACTIONS.JV", "VIEW"], label: "Journal Voucher" },
};

const POSITIVE_INT = /^[1-9]\d{0,9}$/;

// The link for a statement row, or null: no record page (beginning balances),
// an id that is not a positive integer, or no VIEW permission for that module
// (no actionable link is offered; the row stays read-only text).
export function documentLink(row, can) {
  const page = DOCUMENT_PAGES[row?.documentModule];
  const id = String(row?.transactionId ?? "");
  if (!page || !POSITIVE_INT.test(id)) return null;
  if (typeof can !== "function" || !can(page.perm[0], page.perm[1])) return null;
  return `${page.path}?id=${id}`;
}

// ---- Statement of Accounts deep link -------------------------------------
export const STATEMENT_PATHS = { AR: "/reports/ar-statement-of-accounts", AP: "/reports/ap-statement-of-accounts" };
export const STATEMENT_PARTY_TYPE = { AR: "CUSTOMER", AP: "SUPPLIER" };

// The "View Transactions" link for a party (company + party ids only).
export function statementLink({ kind, companyId, partyId }) {
  const path = STATEMENT_PATHS[kind];
  const c = String(companyId ?? "");
  const p = String(partyId ?? "");
  if (!path || !POSITIVE_INT.test(c) || !POSITIVE_INT.test(p)) return null;
  return `${path}?${new URLSearchParams({ companyId: c, partyId: p })}`;
}

// Parses ?companyId=&partyId= strictly. `requested` is true whenever either
// parameter is present (even malformed) - a malformed request is rejected,
// never silently ignored into an unfiltered report.
export function parseStatementDeepLink(search) {
  const get = (k) => (search && typeof search.get === "function" ? search.get(k) : null);
  const rawCompany = get("companyId");
  const rawParty = get("partyId");
  const requested = rawCompany !== null || rawParty !== null;
  const companyId = POSITIVE_INT.test(String(rawCompany ?? "").trim()) ? String(rawCompany).trim() : "";
  const partyId = POSITIVE_INT.test(String(rawParty ?? "").trim()) ? String(rawParty).trim() : "";
  return { requested, companyId, partyId, valid: requested && Boolean(companyId && partyId) };
}

// The requested party when it is in the party list the server returned for
// that company (server-side company + branch visibility), of the statement's
// party type, and ACTIVE (the same rule as the page's own drop-down); else
// null. One generic outcome for "unknown", "another company", "not visible"
// and "wrong type", so the page reveals nothing the user could not already see.
export function validateStatementParty({ parties, partyId, kind }) {
  const list = Array.isArray(parties) ? parties : [];
  const type = STATEMENT_PARTY_TYPE[kind];
  const p = list.find((x) => String(x?.id) === String(partyId));
  if (!p || !type || p.type !== type || p.status !== "ACTIVE") return null;
  return p;
}

// ---- company currency -------------------------------------------------------
// The shared formatter's config (utils/currencyFormat.js formatCurrency) for
// amounts expressed in the company's base currency, from the metadata the
// statement service returns WITH those amounts. Without it no currency is shown
// (never a guessed symbol): known = false and an empty symbol. The callers
// format with formatCurrency(amount, config) - amounts are never converted.
export function baseCurrencyConfig(baseCurrency, { symbol = true } = {}) {
  if (!baseCurrency || !baseCurrency.code) {
    return { known: false, code: "", symbol: "", config: { currencySymbol: "" } };
  }
  const sym = baseCurrency.symbol || "";
  return {
    known: true,
    code: baseCurrency.code,
    symbol: sym,
    config: {
      // a symbol-less currency shows its code ("USD 1,000.00")
      currencySymbol: symbol ? sym || baseCurrency.code : "",
      symbolPosition: baseCurrency.symbolPosition === "AFTER" ? "AFTER" : "BEFORE",
      spaceAfterSymbol: symbol ? (sym ? !!baseCurrency.spaceAfterSymbol : true) : false,
      decimalPlaces: Number.isInteger(baseCurrency.decimalPlaces) ? baseCurrency.decimalPlaces : 2,
      decimalSeparator: baseCurrency.decimalSeparator || ".",
      thousandSeparator: baseCurrency.thousandSeparator ?? ",",
    },
  };
}
