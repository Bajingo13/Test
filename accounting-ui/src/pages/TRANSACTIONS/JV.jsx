import React from "react";
import TransactionFormLayout from "./TransactionFormLayout";

export default function JV() {
  return (
    <TransactionFormLayout
      title="Journal Voucher"
      code="JV"
      partyLabel="Prepared For"
      printModuleType="jv"
      recurringModuleType="jv"
      // Test Case 1 Phase C1: the Journal Voucher reference workspace (List /
      // Entry, owner's references image8 / image7) and the company scope for
      // users with access to several companies. JV only.
      variant="jv-reference"
      defaultDescription="Manual journal entry"
      defaultLines={[
        {
          id: crypto.randomUUID(),
          accountId: "",
          particulars: "Debit entry",
          debit: "",
          credit: "",
        },
        {
          id: crypto.randomUUID(),
          accountId: "",
          particulars: "Credit entry",
          debit: "",
          credit: "",
        },
      ]}
    />
  );
}