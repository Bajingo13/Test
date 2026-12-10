const pool = require("../db");
const { HttpError } = require("../lib/httpError");
const { maskedAccountNoSql, redactedLabelSql, redactedBankCodeSql } = require("../lib/bankAccountMask"); // C2.5-2B / C2.5-2G
const { scopeSql } = require("./transactionBranchEnforcement"); // Multi-Branch Phase C-3
const TransactionCurrencyService = require("./transactionCurrencyService");
const TaxEntryService = require("./taxEntryService");

// Shared and configurable printing framework (Phase 1 = invoice, Phase 2
// adds or/apv/cv) - one query builder driven by this table/column config
// instead of a copy-pasted service per module. Adding a module later is a
// new MODULE_CONFIG entry, not new query code.
//
// *_lines doubles as both the item list and the GL entries for every one
// of these modules (no separate qty/unit-price/discount/VAT/EWT columns
// exist today) - see transaction_print_permissions_migration.sql and the
// Phase 1 plan for why "without entries" strips account code/title/debit/
// credit down to a single customer-facing amount per line.
const MODULE_CONFIG = {
  invoice: {
    moduleKey: "TRANSACTIONS.INVOICE",
    headerTable: "invoice_headers",
    lineTable: "invoice_lines",
    lineIdCol: "invoice_id",
    hasParty: true,
    partyIdCol: "customer_id",
    partyNameCol: "customer_name",
    hasDueDate: true,
    hasPaidBalance: true,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: true,
    hasCurrency: true,
    currencyTxnType: "INV",
    // Phase 7C1: Invoice-only, deliberately not extended to OR/APV/CV/PO/
    // JV (see the Phase 7C decision audit) - reads real transaction_tax_
    // entries OUTPUT_VAT rows for the printed Tax Summary block.
    hasOutputVat: true,
    // invoice_headers.terms is invoice-only (see invoice_terms_migration.sql).
    extraCols: ["terms"],
  },
  or: {
    moduleKey: "TRANSACTIONS.OR",
    headerTable: "or_headers",
    lineTable: "or_lines",
    lineIdCol: "or_id",
    hasParty: true,
    partyIdCol: "customer_id",
    partyNameCol: "customer_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: true,
    hasPaymentMethod: true,
    hasEwt: true,
    hasCurrency: true,
    currencyTxnType: "OR",
    // Phase 1 print-completeness checkpoint: an OR that settles one or more
    // Invoices should print the applied-invoice breakdown (see
    // getAppliedInvoices below) - scoped to OR only per the approved plan,
    // not extended to CV/APV's own settlement tables in this checkpoint.
    hasAppliedInvoices: true,
  },
  apv: {
    moduleKey: "TRANSACTIONS.APV",
    headerTable: "apv_headers",
    lineTable: "apv_lines",
    lineIdCol: "apv_id",
    hasParty: true,
    partyIdCol: "supplier_id",
    partyNameCol: "supplier_name",
    hasDueDate: true,
    hasPaidBalance: true,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: true,
    hasPayeeTin: true,
    hasCurrency: true,
    currencyTxnType: "APV",
  },
  cv: {
    moduleKey: "TRANSACTIONS.CV",
    headerTable: "cv_headers",
    lineTable: "cv_lines",
    lineIdCol: "cv_id",
    hasParty: true,
    partyIdCol: "payee_id",
    partyNameCol: "payee_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: true,
    hasPaymentMethod: true,
    hasEwt: true,
    hasPayeeTin: true,
    hasCurrency: true,
    currencyTxnType: "CV",
  },
  // JV has no party at all (it's a pure double-entry accounting document,
  // not a customer/supplier-facing one) - prepared_for is a free-text
  // field, carried through via extraCols instead of the party machinery.
  jv: {
    moduleKey: "TRANSACTIONS.JV",
    headerTable: "jv_headers",
    lineTable: "jv_lines",
    lineIdCol: "jv_id",
    hasParty: false,
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: false,
    hasPaymentMethod: false,
    hasCurrency: true,
    currencyTxnType: "JV",
    extraCols: ["prepared_for AS preparedFor"],
  },
  po: {
    moduleKey: "TRANSACTIONS.PURCHASE_ORDER",
    headerTable: "purchase_order_headers",
    lineTable: "purchase_order_lines",
    lineIdCol: "po_id",
    hasParty: true,
    partyIdCol: "supplier_id",
    partyNameCol: "supplier_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: true,
    hasPayeeTin: true,
    hasCurrency: true,
    currencyTxnType: "PO",
  },
  // Checkpoint 6 - previously fell through to apv, printing indistinguishably
  // from a real Accounts Payable Voucher. Shaped like cv (payee_id/payee_name,
  // no aging), no check/tax fields since a petty cash voucher isn't a check
  // payment.
  pettyCash: {
    moduleKey: "TRANSACTIONS.PETTY_CASH",
    headerTable: "petty_cash_headers",
    lineTable: "petty_cash_lines",
    lineIdCol: "petty_cash_id",
    hasParty: true,
    partyIdCol: "payee_id",
    partyNameCol: "payee_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: false,
    hasCurrency: true,
    currencyTxnType: "PETTY_CASH",
  },
  // Checkpoint 6 - debitMemo/creditMemo share memo_headers/memo_lines
  // (memoType distinguishes them, enforced server-side in server.js's
  // route registration, never client-controlled) - see the Checkpoint 6
  // completion report for the approved design.
  debitMemo: {
    moduleKey: "TRANSACTIONS.DEBIT_CREDIT_MEMO",
    headerTable: "memo_headers",
    lineTable: "memo_lines",
    lineIdCol: "memo_id",
    extraWhere: "h.memo_type = 'DEBIT'",
    hasParty: true,
    partyIdCol: "party_id",
    partyNameCol: "party_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: false,
    hasCurrency: true,
    currencyTxnType: "MEMO_DEBIT",
    extraCols: ["source_type AS sourceType", "source_id AS sourceId"],
  },
  creditMemo: {
    moduleKey: "TRANSACTIONS.DEBIT_CREDIT_MEMO",
    headerTable: "memo_headers",
    lineTable: "memo_lines",
    lineIdCol: "memo_id",
    extraWhere: "h.memo_type = 'CREDIT'",
    hasParty: true,
    partyIdCol: "party_id",
    partyNameCol: "party_name",
    hasDueDate: false,
    hasPaidBalance: false,
    hasCheck: false,
    hasPaymentMethod: false,
    hasEwt: false,
    hasCurrency: true,
    currencyTxnType: "MEMO_CREDIT",
    extraCols: ["source_type AS sourceType", "source_id AS sourceId"],
  },
};

function getModuleConfig(transactionType) {
  const cfg = MODULE_CONFIG[transactionType];
  if (!cfg) throw new HttpError(400, `Unsupported print module: ${transactionType}`);
  return cfg;
}

// Company-scoped (Checkpoint: Companies Contact/BIR Fields). Used to read
// company_profile unconditionally at id = 1 - every company printed every
// document with the SAME letterhead/TIN/address/BIR data regardless of
// which company actually issued it. `companies` (already the join target
// for every other piece of this system's isolation layer) is now the
// single source of truth for both identity and letterhead/BIR print
// data; company_profile is deprecated (renamed, not dropped - see
// companies_contact_bir_fields_migration.sql). companyId is required, not
// defaulted, so a caller can never silently fall back to the old global
// behavior.
async function getCompanyProfile(companyId) {
  if (!companyId) throw new HttpError(400, "companyId is required to resolve the company profile.");
  const [rows] = await pool.execute(
    `SELECT name, tin, address, zip,
            telephone, email, vat_registered AS vatRegistered, branch_code AS branchCode,
            logo_url AS logoUrl, bir_permit_no AS birPermitNo,
            DATE_FORMAT(atp_date, '%Y-%m-%d') AS atpDate,
            approved_serial_from AS approvedSerialFrom, approved_serial_to AS approvedSerialTo
       FROM companies WHERE id = ?`,
    [companyId]
  );
  return (
    rows[0] || {
      name: "",
      tin: "",
      address: "",
      zip: "",
      telephone: null,
      email: null,
      vatRegistered: null,
      branchCode: null,
      logoUrl: null,
      birPermitNo: null,
      atpDate: null,
      approvedSerialFrom: null,
      approvedSerialTo: null,
    }
  );
}

// Phase 7C1: the one authoritative Output VAT source for print - reuses
// TaxEntryService.loadTaxEntries(), the exact same function GET /api/
// invoices/:id already uses, so there is no second query shape to drift
// out of sync with. No GL-account-title heuristics, no query against
// vat_rate_codes - every value here is the already-validated, already-
// snapshotted figure recorded at save time (spec section 2/3). Works
// identically for Draft, Posted, and historical/reprinted Invoices,
// since saveTaxEntries() is called unconditionally on every save
// regardless of status (confirmed in the Phase 7C audit) - there is
// nothing Draft/Posted-specific to special-case here.
async function getOutputVatSummary(taxEntryTransactionType, transactionId) {
  const entries = await TaxEntryService.loadTaxEntries(taxEntryTransactionType, transactionId);
  const outputVatEntries = entries.filter((e) => e.entryType === "OUTPUT_VAT");

  // No fabricated 0.00 - a document with no Output VAT entries gets no
  // Tax Summary VAT subsection at all (spec section 15), not a summary
  // implying VAT classification was evaluated and happened to be zero.
  if (outputVatEntries.length === 0) return null;

  // Phase 7E: split by the stored treatment SNAPSHOT, never re-derived
  // from the rate. A pre-7E row has no snapshot and counts as STANDARD.
  const treatmentOf = (e) => {
    const t = String(e.vatTreatment == null ? "" : e.vatTreatment).trim().toUpperCase();
    return t === "ZERO_RATED" || t === "EXEMPT" ? t : "STANDARD";
  };
  const sumWhere = (field, pred) =>
    TaxEntryService.roundMoney(
      outputVatEntries.reduce((total, e) => total + (pred(e) ? Number(e[field]) || 0 : 0), 0)
    );

  const isStandard = (e) => treatmentOf(e) === "STANDARD";
  const isZeroRated = (e) => treatmentOf(e) === "ZERO_RATED";
  const isExempt = (e) => treatmentOf(e) === "EXEMPT";

  // VATable Sales counts only STANDARD net; zero-rated and exempt each get
  // their own bucket. VAT Amount can only come from STANDARD entries.
  const vatableSales = sumWhere("netAmount", isStandard);
  const zeroRatedSales = sumWhere("netAmount", isZeroRated);
  const exemptSales = sumWhere("netAmount", isExempt);
  const vatAmount = sumWhere("vatAmount", isStandard);
  const grossTaxable = sumWhere("grossAmount", isStandard);

  // Accounting consistency check (spec section 5), STANDARD only -
  // grossTaxable should equal vatableSales + vatAmount by the "VAT is the
  // remainder" identity. Zero-rated/exempt have no VAT component so they
  // are excluded from this check. Never rewrites stored rows.
  const reconciles = Math.abs(grossTaxable - (vatableSales + vatAmount)) < 0.01;

  return {
    vatableSales,
    zeroRatedSales,
    exemptSales,
    vatAmount,
    grossTaxable,
    entryCount: outputVatEntries.length,
    reconciles,
  };
}

// Phase 1 print-completeness checkpoint: resolves the applied-Invoice
// breakdown for an OR from transaction_applications - the authoritative
// settlement relationship (never inferred from journal lines, which don't
// carry a per-source-document amount at all). company-scoped twice over:
// the OR itself was already confirmed to belong to `companyId` by the
// caller's own header query (WHERE id = ? AND company_id = ?), and this
// query re-verifies the JOINED invoice also belongs to the same company -
// defense in depth matching the same re-check pattern
// paymentApplicationService.js's applyInvoicePayment() already does at
// application-creation time (a cross-company application should never
// exist, but the print path re-verifies rather than trusting that).
// AR_BEGINNING-sourced applications (settling a beginning balance, not a
// real Invoice row) are intentionally excluded - source_type = 'INV' only,
// per the approved scope ("Invoice No./Date/Description/Amount").
async function getAppliedInvoices(companyId, orId) {
  const [rows] = await pool.execute(
    `SELECT
      ta.id,
      ta.source_id AS invoiceId,
      ta.amount AS amountPaid,
      DATE_FORMAT(ta.application_date, '%Y-%m-%d') AS applicationDate,
      ih.voucher_no AS invoiceNo,
      DATE_FORMAT(ih.transaction_date, '%Y-%m-%d') AS invoiceDate,
      ih.total_debit AS invoiceAmount
    FROM transaction_applications ta
    JOIN invoice_headers ih ON ih.id = ta.source_id AND ih.company_id = ?
    WHERE ta.applied_type = 'OR' AND ta.applied_id = ? AND ta.source_type = 'INV'
    ORDER BY ta.id ASC`,
    [companyId, orId]
  );
  // Description is a print-only label, not a stored accounting fact -
  // mirrors the plain "Payment for invoice {voucherNo}" convention already
  // visible on this system's own generated payment records elsewhere, so
  // nothing here is invented data, just a presentation-layer string.
  return rows.map((r) => ({
    invoiceId: r.invoiceId,
    invoiceNo: r.invoiceNo,
    invoiceDate: r.invoiceDate,
    description: `Payment for invoice ${r.invoiceNo}`,
    invoiceAmount: Number(r.invoiceAmount) || 0,
    amountPaid: Number(r.amountPaid) || 0,
  }));
}

// Phase 1 print-completeness checkpoint: previously only built when the
// transaction was foreign-denominated (isForeign), leaving base-currency
// documents with a null doc.currency and no currency line printed at all.
// Now always resolves a display-ready currency object - for a foreign
// transaction, from its own snapshot; for a base-currency transaction
// (snapshot exists but currencyId === baseCurrencyId, or no snapshot row
// at all for a pre-currency-feature legacy transaction), from the
// company's CURRENT base currency. This is a metadata lookup for display
// only (code/name/symbol) - never a rate re-resolution, so it doesn't
// conflict with the "never re-resolve a rate at render time" rule; a
// legacy transaction's exchange rate is never guessed, only its currency
// label, which is fine to source from the company's current setup.
async function resolveCurrencyForDisplay(companyId, currencyTxnType, transactionId) {
  const snapshot = await TransactionCurrencyService.getSnapshot(currencyTxnType, transactionId);

  if (snapshot) {
    const isForeign = snapshot.currencyId !== snapshot.baseCurrencyId;
    const [symRows] = await pool.execute(
      "SELECT id, currency_name AS name, currency_symbol AS symbol FROM currencies WHERE id IN (?, ?)",
      [snapshot.currencyId, snapshot.baseCurrencyId]
    );
    const byId = new Map(symRows.map((r) => [r.id, r]));
    return {
      ...snapshot,
      isForeign,
      currencyName: byId.get(snapshot.currencyId)?.name || "",
      currencySymbol: byId.get(snapshot.currencyId)?.symbol || snapshot.currencyCode,
      baseCurrencyName: byId.get(snapshot.baseCurrencyId)?.name || "",
      baseCurrencySymbol: byId.get(snapshot.baseCurrencyId)?.symbol || "P",
    };
  }

  // No snapshot row at all - a legacy transaction saved before the
  // currency-snapshot feature existed. Falls back to the company's current
  // base currency for a LABEL only (every pre-currency-feature transaction
  // was implicitly base-currency, since foreign entry didn't exist yet) -
  // no rate is invented, and isForeign is always false on this path.
  const [baseRows] = await pool.execute(
    "SELECT id, currency_code AS currencyCode, currency_name AS currencyName, currency_symbol AS currencySymbol FROM currencies WHERE company_id = ? AND is_base_currency = 1 LIMIT 1",
    [companyId]
  );
  if (!baseRows.length) return null;
  const base = baseRows[0];
  return {
    isForeign: false,
    currencyId: base.id,
    currencyCode: base.currencyCode,
    currencyName: base.currencyName,
    currencySymbol: base.currencySymbol,
    baseCurrencyId: base.id,
    baseCurrencyCode: base.currencyCode,
    baseCurrencyName: base.currencyName,
    baseCurrencySymbol: base.currencySymbol,
    exchangeRate: 1,
    rateDate: null,
  };
}

// When the transaction was saved in a foreign currency, `without_entries`
// (customer/supplier-facing) copies show the amount the party actually
// agreed to - the stored foreign_debit/foreign_credit - not the converted
// base-currency debit/credit those columns hold for GL purposes. The
// `with_entries` (internal accounting) copy always shows debit/credit
// as-is, since that IS the base-currency ledger.
function mapLines(lineRows, withEntries, useForeignAmount) {
  return lineRows.map((l) => {
    const debit = Number(l.debit) || 0;
    const credit = Number(l.credit) || 0;
    const foreignDebit = useForeignAmount ? Number(l.foreignDebit) || 0 : debit;
    const foreignCredit = useForeignAmount ? Number(l.foreignCredit) || 0 : credit;
    const amount = useForeignAmount
      ? (foreignDebit > 0 ? foreignDebit : foreignCredit)
      : (debit > 0 ? debit : credit);
    if (withEntries) {
      return {
        particulars: l.particulars,
        amount,
        accountCode: l.accountCode,
        accountTitle: l.accountTitle,
        debit,
        credit,
        genRef: l.genRef,
        genName: l.genName,
      };
    }
    return { particulars: l.particulars, amount };
  });
}

function buildEntriesSummary(lineRows) {
  const totalDebit = lineRows.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const totalCredit = lineRows.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  return { totalDebit, totalCredit, balanced: Math.abs(totalDebit - totalCredit) < 0.01 };
}

// Multi-Branch Phase C-3: branchScope (TransactionBranchEnforcement.printScope)
// restricts the document to the caller's authorized branches - another
// branch's document answers exactly like a missing one (404 "Transaction not
// found"). expectBranchId (a render token's own branch) must match the
// document's branch. Both omitted -> company scope only (public verification,
// internal callers).
async function getTransactionDocument(transactionType, id, { withEntries, companyId, branchScope = null, expectBranchId } = {}) {
  const cfg = getModuleConfig(transactionType);

  const metaCols = ["id", "voucher_no AS voucherNo", "branch_id AS branchId"];
  if (cfg.hasParty) metaCols.push(`${cfg.partyIdCol} AS partyId`, `${cfg.partyNameCol} AS partyName`);
  metaCols.push(
    "DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate",
    "reference_no AS referenceNo",
    "description",
    "remarks",
    "total_debit AS totalDebit",
    "total_credit AS totalCredit",
    "status"
  );
  if (cfg.hasDueDate) metaCols.push("DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate");
  if (cfg.hasPaidBalance) {
    metaCols.push("paid_amount AS paidAmount", "balance_amount AS balanceAmount", "payment_status AS paymentStatus");
  }
  if (cfg.hasCheck) metaCols.push("check_no AS checkNo", "DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate");
  if (cfg.hasPaymentMethod) metaCols.push("payment_method AS paymentMethod", "bank_account_id AS bankAccountId");
  if (cfg.hasEwt) {
    // Printed straight from the stored, backend-validated columns - never
    // recomputed here, so the printout always matches what was saved.
    metaCols.push(
      "atc_code AS atcCode",
      "tax_type AS taxType",
      "tax_rate AS taxRate",
      "tax_withheld_amount AS taxWithheldAmount",
      "taxable_base AS taxableBase"
    );
  }
  if (cfg.hasPayeeTin) metaCols.push("payee_tin AS payeeTin");
  if (cfg.extraCols) metaCols.push(...cfg.extraCols);

  // extraWhere (e.g. memo_type = 'DEBIT') scopes headerTable to the right
  // subtype when two print modules share one physical table (debitMemo/
  // creditMemo both read memo_headers) - without it, printing a credit
  // memo's id through the debit-memo module would succeed and mislabel it.
  const branchWhere = branchScope ? ` AND ${scopeSql("h", branchScope)}` : "";
  const headerWhere = (cfg.extraWhere ? `WHERE id = ? AND company_id = ? AND ${cfg.extraWhere}` : `WHERE id = ? AND company_id = ?`) + branchWhere;
  const [headers] = await pool.execute(
    `SELECT ${metaCols.join(", ")} FROM ${cfg.headerTable} h ${headerWhere}`,
    [id, companyId]
  );
  if (headers.length === 0) {
    throw new HttpError(404, "Transaction not found");
  }
  const doc = headers[0];
  if (expectBranchId !== undefined && (doc.branchId ?? null) !== (expectBranchId ?? null)) {
    throw new HttpError(404, "Transaction not found");
  }
  doc.branch = await getBranchProfile(doc.branchId);

  const lineCols = ["account_code AS accountCode", "account_title AS accountTitle", "particulars", "debit", "credit", "gen_ref AS genRef", "gen_name AS genName"];
  if (cfg.hasCurrency) lineCols.push("foreign_debit AS foreignDebit", "foreign_credit AS foreignCredit");

  const [lineRows] = await pool.execute(
    `SELECT ${lineCols.join(", ")}
    FROM ${cfg.lineTable}
    WHERE ${cfg.lineIdCol} = ?
    ORDER BY id ASC`,
    [id]
  );

  // Read-only: prints whatever rate/currency was already stored on save
  // (section 33/34) - never calls the resolver or recomputes a rate here.
  // Phase 1 print-completeness checkpoint: now always resolves a display
  // object (base-currency transactions used to leave doc.currency null and
  // print no currency line at all - see resolveCurrencyForDisplay's own
  // comment for why this is a metadata lookup, not a rate re-resolution).
  let currencyDisplay = null;
  if (cfg.hasCurrency) {
    currencyDisplay = await resolveCurrencyForDisplay(companyId, cfg.currencyTxnType, id);
  }
  const isForeign = !!currencyDisplay?.isForeign;

  // Checkpoint 3FX (section 27): the realized FX gain/loss line
  // (server.js's paymentApplicationService.applyForeignSettlementToLines)
  // is a base-currency-only internal adjustment - it has no
  // foreign_debit/foreign_credit (nothing was ever charged to the
  // customer/supplier in their own currency for it), so showing it on the
  // customer-facing "without entries" copy would print a stray ₱0.00 line.
  // The accounting copy still sees it like any other line, unchanged.
  const FX_LINE_PARTICULARS = ["Realized Foreign Exchange Gain", "Realized Foreign Exchange Loss"];
  const printableLineRows = withEntries
    ? lineRows
    : lineRows.filter((l) => !FX_LINE_PARTICULARS.includes(l.particulars));

  const lines = mapLines(printableLineRows, withEntries, isForeign);
  const entriesSummary = withEntries ? buildEntriesSummary(lineRows) : null;
  doc.currency = currencyDisplay;

  let appliedInvoices = null;
  if (cfg.hasAppliedInvoices) {
    appliedInvoices = await getAppliedInvoices(companyId, id);
  }

  let party = null;
  if (cfg.hasParty && doc.partyId) {
    const [partyRows] = await pool.execute(
      `SELECT name, address1, address2, address3, tin, telephone, mobile, email
      FROM general_libraries WHERE id = ?`,
      [doc.partyId]
    );
    party = partyRows[0] || null;
  }

  let bankAccount = null;
  if (cfg.hasPaymentMethod && doc.bankAccountId) {
    // C2.5-2B (FS-10): the document company's own bank configuration only,
    // number masked. A historical reference to another company's or an
    // unassigned bank prints no bank details (reported by the ownership
    // diagnostic - scripts/bankOwnership.js).
    const [bankRows] = await pool.execute(
      `SELECT ${redactedBankCodeSql("bank_code", "coa_code")} AS bankCode, ${redactedLabelSql("bank_name")} AS bankName, ${maskedAccountNoSql("account_no")} AS accountNo FROM bank_codes WHERE id = ? AND company_id = ?`,
      [doc.bankAccountId, companyId]
    );
    bankAccount = bankRows[0] || null;
  }

  const company = await getCompanyProfile(companyId);

  // Phase 7C1: Invoice-only (gated by cfg.hasOutputVat, true only for the
  // invoice module config above) - reuses cfg.currencyTxnType as the
  // polymorphic transaction-type code ("INV"), the same short code
  // convention transaction_tax_entries/transaction_currency_snapshots/
  // transaction_applications all already share across this codebase, not
  // a new coupling.
  let outputVat = null;
  if (cfg.hasOutputVat) {
    outputVat = await getOutputVatSummary(cfg.currencyTxnType, id);
  }

  // Phase 7K.1: a closed-period-reversed APV/CV keeps status 'Posted' but is
  // logically reversed by a linked Posted JV - surface it so the document
  // can show a "REVERSED BY <voucher>" banner. Header status is unchanged.
  let reversal = { reversed: false };
  // Phase 4E: + JV / Petty Cash (linked by JV_REVERSAL / PCV_REVERSAL).
  const REVERSAL_SOURCE = { APV: "APV_REVERSAL", CV: "CV_REVERSAL", JV: "JV_REVERSAL", PETTY_CASH: "PCV_REVERSAL", MEMO_DEBIT: "MEMO_REVERSAL", MEMO_CREDIT: "MEMO_REVERSAL" }; // 4F: + memos
  if (REVERSAL_SOURCE[cfg.currencyTxnType]) {
    const [[revRow]] = await pool.execute(
      `SELECT voucher_no AS voucherNo, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS reversalDate
         FROM jv_headers
        WHERE company_id = ? AND source_module = ? AND source_reference_id = ? AND UPPER(status) = 'POSTED'
        ORDER BY id DESC LIMIT 1`,
      [companyId, REVERSAL_SOURCE[cfg.currencyTxnType], id]
    );
    if (revRow) {
      reversal = { reversed: true, reversedByVoucher: revRow.voucherNo, reversalDate: revRow.reversalDate };
    }
  }

  return { doc, lines, entriesSummary, party, bankAccount, company, appliedInvoices, outputVat, reversal };
}

// grouping: "number" | "date" | "due_date" | "check_number" | "reference"
// (flat sort) or "party" | "payment_method" | "bank_account" | "status"
// (subtotal groups).
const FLAT_ORDER_BY = {
  number: "voucher_no ASC",
  date: "transaction_date ASC, voucher_no ASC",
  due_date: "due_date ASC, voucher_no ASC",
  check_number: "check_no ASC, voucher_no ASC",
  reference: "reference_no ASC, voucher_no ASC",
};

const GROUP_ORDER_BY = {
  party: "partyName ASC, transaction_date ASC",
  payment_method: "paymentMethod ASC, transaction_date ASC",
  bank_account: "bankAccountId ASC, transaction_date ASC",
  status: "status ASC, transaction_date ASC",
};

const GROUP_KEY_FIELD = {
  party: { key: "partyId", label: "partyName", fallbackLabel: "(No Party)" },
  payment_method: { key: "paymentMethod", label: "paymentMethod", fallbackLabel: "(No Payment Method)" },
  bank_account: { key: "bankAccountId", label: "bankAccountId", fallbackLabel: "(No Bank Account)" },
  status: { key: "status", label: "status", fallbackLabel: "(No Status)" },
};

async function getTransactionList(transactionType, { from, to, grouping, companyId, branchScope = null }) {
  const cfg = getModuleConfig(transactionType);

  const cols = ["id", "voucher_no AS voucherNo", "branch_id AS branchId"];
  if (cfg.hasParty) cols.push(`${cfg.partyIdCol} AS partyId`, `${cfg.partyNameCol} AS partyName`);
  cols.push(
    "DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate",
    "reference_no AS referenceNo",
    "status",
    "total_debit AS totalAmount"
  );
  if (cfg.hasPaidBalance) cols.push("paid_amount AS paidAmount", "balance_amount AS balanceAmount");
  if (cfg.hasDueDate) cols.push("DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate");
  if (cfg.hasCheck) cols.push("check_no AS checkNo");
  if (cfg.hasPaymentMethod) cols.push("payment_method AS paymentMethod", "bank_account_id AS bankAccountId");
  if (cfg.extraCols) cols.push(...cfg.extraCols);

  const params = [companyId];
  let where = "WHERE company_id = ?";
  if (cfg.extraWhere) where += ` AND ${cfg.extraWhere}`;
  // Phase C-3: only the caller's authorized branches are listed.
  if (branchScope) where += ` AND ${scopeSql("h", branchScope)}`;
  if (from) {
    where += " AND transaction_date >= ?";
    params.push(from);
  }
  if (to) {
    where += " AND transaction_date <= ?";
    params.push(to);
  }

  const isGrouped = Object.prototype.hasOwnProperty.call(GROUP_ORDER_BY, grouping);
  const orderBy = isGrouped ? GROUP_ORDER_BY[grouping] : FLAT_ORDER_BY[grouping] || FLAT_ORDER_BY.number;

  const [rows] = await pool.execute(
    `SELECT ${cols.join(", ")} FROM ${cfg.headerTable} h ${where} ORDER BY ${orderBy}`,
    params
  );

  let bankLabels = null;
  if (grouping === "bank_account" || cfg.hasPaymentMethod) {
    // C2.5-2B (FS-10): the list company's own bank configurations, masked.
    const [bankRows] = await pool.execute(
      `SELECT id, ${redactedBankCodeSql("bank_code", "coa_code")} AS bankCode, ${redactedLabelSql("bank_name")} AS bankName, ${maskedAccountNoSql("account_no")} AS accountNo FROM bank_codes WHERE company_id = ?`,
      [companyId]
    );
    bankLabels = new Map(bankRows.map((b) => [b.id, `${b.bankCode} - ${b.bankName} (${b.accountNo})`]));
  }

  const company = await getCompanyProfile(companyId);

  if (isGrouped) {
    const { key, label, fallbackLabel } = GROUP_KEY_FIELD[grouping];
    const groupsMap = new Map();
    for (const row of rows) {
      const rawKey = row[key];
      const mapKey = rawKey ?? "UNASSIGNED";
      if (!groupsMap.has(mapKey)) {
        let groupLabel = row[label] || fallbackLabel;
        if (grouping === "bank_account") {
          groupLabel = (rawKey && bankLabels?.get(rawKey)) || fallbackLabel;
        }
        groupsMap.set(mapKey, { groupLabel, rows: [], subtotal: 0 });
      }
      const group = groupsMap.get(mapKey);
      group.rows.push(row);
      group.subtotal += Number(row.totalAmount) || 0;
    }
    const groups = [...groupsMap.values()];
    const grandTotal = groups.reduce((s, g) => s + g.subtotal, 0);
    return { company, grouping, groups, grandTotal, count: rows.length };
  }

  const grandTotal = rows.reduce((s, r) => s + (Number(r.totalAmount) || 0), 0);
  return { company, grouping, rows, grandTotal, count: rows.length };
}

// Branch shown on the printed document (code + name); null for a
// company-level document.
async function getBranchProfile(branchId) {
  if (branchId === null || branchId === undefined) return null;
  const [[b]] = await pool.execute("SELECT id, code, name FROM branches WHERE id = ?", [branchId]);
  return b ? { id: Number(b.id), code: b.code, name: b.name } : null;
}

module.exports = { getCompanyProfile, getTransactionDocument, getTransactionList, getBranchProfile, MODULE_CONFIG };
