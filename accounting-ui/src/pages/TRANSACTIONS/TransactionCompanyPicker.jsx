// Phase C2.1 - company selector for transaction pages (shown only to users who
// can work in more than one company; a single-company user sees nothing new).
// Uses the page's existing input styles; the server re-checks access on every
// request, so the list here only offers what GET /api/companies returned.
import React from "react";
import { companyLabel } from "./transactionCompany.mjs";
import "./TransactionCompanyPicker.css";

export default function TransactionCompanyPicker({ scope, disabled = false }) {
  if (!scope || !Array.isArray(scope.companies) || scope.companies.length < 2) return null;
  return (
    <label className="transaction-company-picker" data-testid="tx-company">
      <span className="transaction-company-picker-label">Company</span>
      <select
        className="transaction-input"
        value={scope.companyId}
        onChange={(e) => scope.choose(e.target.value)}
        disabled={disabled || scope.status !== "ready"}
        aria-label="Company"
      >
        {scope.companies.map((c) => (
          <option key={c.id} value={String(c.id)}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

// Read-only reminder of the company an open document belongs to (multi-company users only).
export function TransactionCompanyNote({ scope }) {
  const name = companyLabel(scope?.companies, scope?.companyId);
  if (!name) return null;
  return (
    <p className="transaction-company-note" data-testid="tx-company-note">
      Company: <strong>{name}</strong>
    </p>
  );
}
