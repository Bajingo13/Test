import TransactionImport from "./TransactionImport";

// Phase 5C.1: Sales Invoice import with structured Output VAT (the shared import page).
export default function InvoiceImport() {
  return <TransactionImport type="invoice" />;
}
