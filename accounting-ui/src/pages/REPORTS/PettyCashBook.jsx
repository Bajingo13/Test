import BookReport from "./BookReport.jsx";

// Reports Phase L.6: Books of Accounts - Petty Cash Book. Posted-only,
// company-scoped Petty Cash Voucher lines (source_type = 'PETTY CASH' from
// the canonical LedgerReportService union - "Petty Cash Voucher" is this
// repository's own terminology, confirmed via transactionsMenuConfig.js /
// PettyCashVoucher.jsx's title, not guessed) - the same shared BookReport
// renderer Journal Book / Income Book / Cash Receipt Book / Cash
// Disbursement Book / Accounts Payable Book use, configured with Petty Cash
// Book's own literal title/endpoint/labels. Payee, replenishment reference,
// receipt number, and approval data are intentionally NOT shown - none of
// those are authoritative fields on the canonical union; they are not
// independently joined here. Document as a future enhancement if useful.
//
// Petty Cash lifecycle needs no special handling here. Draft is freely
// editable/deletable and Posted is immutable. Phase 4E added Void (Posted ->
// Void: the canonical union's Posted-only filter drops it from this Book)
// and Reverse (the PCV stays Posted and listed here; its separate reversing
// JV, source_module PCV_REVERSAL, appears in the Journal Book).
export default function PettyCashBook() {
  return (
    <BookReport
      title="Petty Cash Book"
      apiPath="/api/reports/books/petty-cash"
      referenceLabel="PCV Number"
      filenamePrefix="Petty_Cash_Book"
      emptyMessage="No Posted Petty Cash Vouchers found for the selected dates."
    />
  );
}
