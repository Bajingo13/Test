import TransactionImport from "./TransactionImport";

// Phase 5B.1: Accounts Payable Voucher import (the shared import page).
export default function APVImport() {
  return <TransactionImport type="apv" />;
}
