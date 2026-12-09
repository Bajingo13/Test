// Phase C2.4e - the accounting record behind each AR / AP Statement of Accounts
// row, so the UI can open it. Read-only and additive: the statement queries are
// unchanged; each UNION branch already selects the genuine id of the row it
// reads (`transaction_id`), and its `source_type` is a fixed string written in
// that same branch's SQL, so the pair identifies the record exactly:
//
//   INV / OR / APV / CV        -> that header's own id
//   DEBIT / CREDIT MEMO        -> memo_headers.id
//   ... MEMO REVERSAL          -> the reversing jv_headers.id (memoReversalSql)
//   APV / CV REVERSAL          -> the reversing jv_headers.id (apReversalSql)
//   AR / AP BEGINNING          -> no record page (beginning-balance lines)
//
// Nothing here widens access: the statement rows are already filtered to the
// requested party, company and branch scope, and every record page re-checks
// its module permission, company and branch (transactionBranchEnforcement).
const DOCUMENT_MODULES = {
  INV: "INV",
  OR: "OR",
  APV: "APV",
  CV: "CV",
  "DEBIT MEMO": "DM",
  "CREDIT MEMO": "CM",
  "DEBIT MEMO REVERSAL": "JV",
  "CREDIT MEMO REVERSAL": "JV",
  "APV REVERSAL": "JV",
  "CV REVERSAL": "JV",
};

// { documentModule, transactionId } for a statement row; both null when the
// row has no record page (beginning balances) or the id is not a positive
// integer.
function documentRef(sourceType, transactionId) {
  const documentModule = DOCUMENT_MODULES[String(sourceType || "").toUpperCase()] || null;
  const id = Number(transactionId);
  if (!documentModule || !Number.isInteger(id) || id <= 0) return { documentModule: null, transactionId: null };
  return { documentModule, transactionId: id };
}

module.exports = { documentRef, DOCUMENT_MODULES };
