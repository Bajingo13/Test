// ALAS hotfix - which General Library party types may be selected on the
// Accounts Receivable side and on the Accounts Payable side.
//
//   type        AR (Invoice, OR, Quotation, AR reports / beginning balances)
//               AP (APV, Check Voucher, PO, RFP, AP reports / beginning balances)
//   CUSTOMER    AR only
//   SUPPLIER    AP only
//   BRANCH, OTHER, EMPLOYEE, AFFILIATE (every other General Library type)
//               AR and AP
//
// Expressed as an EXCLUSION (AR excludes SUPPLIER, AP excludes CUSTOMER) so
// every non-customer / non-supplier type is eligible on both sides. Before
// this rule AR accepted CUSTOMER only and AP SUPPLIER only, which hid BRANCH /
// OTHER (and EMPLOYEE / AFFILIATE) parties from every AR / AP selection.
//
// This decides WHICH party type may be picked - nothing else. A party typed
// BRANCH is a counterparty record; it grants no access to another accounting
// branch. Company and branch visibility of the record are still enforced by
// the existing queries (company_id, setupVisibilitySql, branchPartySql).
//
// Debit / Credit Memos are NOT governed by this rule: a memo's party_type is
// copied from the library row and is what routes the memo to AR (CUSTOMER)
// or AP (SUPPLIER), so memos keep accepting CUSTOMER or SUPPLIER only.
//
// The same rule exists for the browser in utils/partyFilter.mjs
// (partyAllowedForLedger) - partyEligibility.test.js keeps them identical.

const EXCLUDED = { AR: "SUPPLIER", AP: "CUSTOMER" };

function normalizeLedger(ledger) {
  const l = String(ledger || "").toUpperCase();
  if (!EXCLUDED[l]) throw new Error(`partyEligibility: unknown ledger ${ledger}`);
  return l;
}

function normalizeType(type) {
  return String(type || "").trim().toUpperCase();
}

// true when a party of this type may be selected for the ledger ("AR" / "AP").
// A record without a type is not eligible anywhere.
function isPartyTypeAllowed(ledger, type) {
  const l = normalizeLedger(ledger);
  const t = normalizeType(type);
  return t !== "" && t !== EXCLUDED[l];
}

// SQL condition for a general_libraries party_type column (no user input is
// interpolated: the ledger is validated and the excluded value is a constant).
function partyTypeSql(ledger, column = "party_type") {
  const l = normalizeLedger(ledger);
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(column)) throw new Error("partyEligibility: invalid column");
  return `(${column} IS NOT NULL AND TRIM(${column}) <> '' AND UPPER(${column}) <> '${EXCLUDED[l]}')`;
}

// Human text for messages: "any party except suppliers".
function describeLedger(ledger) {
  const l = normalizeLedger(ledger);
  return l === "AR" ? "a customer or another non-supplier party (branch, other, employee, affiliate)" : "a supplier or another non-customer party (branch, other, employee, affiliate)";
}

module.exports = { EXCLUDED, isPartyTypeAllowed, partyTypeSql, describeLedger };
