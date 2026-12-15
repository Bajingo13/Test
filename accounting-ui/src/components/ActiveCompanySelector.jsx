import { useEffect, useId, useState } from "react";
import { useActiveBranch } from "../context/ActiveBranchContext";
import { authHeaders } from "../utils/authSession";
import "./ActiveBranchSelector.css";

const API_URL = import.meta.env.VITE_API_URL || "";

// AB-RELEASE-04C: the company every page works in, shown in the shared header.
//   - one company: its name (nothing to choose);
//   - several companies (Super Admin included): a Company field; until one is
//     chosen it reads "Select a company" and no page runs (App shows the prompt);
//   - switching asks before discarding unsaved edits, then remounts the page
//     under the new company (ActiveBranchContext renderKey).
// The list is what GET /api/companies returns for this user; the server still
// validates the chosen company on every request (X-Active-Company).
export default function ActiveCompanySelector() {
  const ab = useActiveBranch();
  const id = useId();
  const [companies, setCompanies] = useState(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/companies`, { credentials: "include", headers: authHeaders() });
        const list = res.ok ? await res.json().catch(() => []) : [];
        if (alive) setCompanies(Array.isArray(list) ? list.filter((c) => Number(c.id) > 0) : []);
      } catch {
        if (alive) setCompanies([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (!companies || !companies.length) return null;
  const current = String(ab.companyId || "");
  const nameOf = (c) => c.name || c.companyName || `Company ${c.id}`;

  if (companies.length === 1) {
    return (
      <div className="abs abs-header" data-testid="active-company-header">
        <span className="abs-label">Company</span>
        <strong className="abs-single" data-testid="active-company-name">{nameOf(companies[0])}</strong>
      </div>
    );
  }

  const choose = (value) => {
    if (!value || value === current) return;
    if (ab.hasUnsavedChanges() && !window.confirm("You have unsaved changes. Discard them and switch company?")) return;
    ab.setCompanyId(value);
  };
  return (
    <div className="abs abs-header" data-testid="active-company-header">
      <label htmlFor={id} className="abs-label">Company</label>
      <select id={id} className="abs-select" value={current} onChange={(e) => choose(e.target.value)} data-testid="active-company-select" aria-invalid={!current || undefined}>
        {current ? null : <option value="">Select a company</option>}
        {companies.map((c) => (
          <option key={c.id} value={String(c.id)}>{nameOf(c)}</option>
        ))}
      </select>
    </div>
  );
}
