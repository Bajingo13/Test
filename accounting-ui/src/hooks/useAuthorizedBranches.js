import { useEffect, useState } from "react";
import { authHeaders } from "../utils/authSession";

const API_BASE = import.meta.env.VITE_API_URL || "";

// Multi-Branch Phase C-2A: the branches the signed-in user may use in their
// company, straight from the server (GET /api/branch-scope/branches). Display
// only - every write is re-validated by the server.
// Test Case 1 Phase B2: an optional companyId (a page with its own company
// selector, e.g. General Libraries) asks for that company's branches - a
// multi-company user otherwise gets none. Without it the request is unchanged.
// Test Case 1 Phase C1: an optional { skip } (opt-in, default false) holds the
// request until the caller has resolved its company (the Journal Voucher page),
// so a multi-company user never sends the company-less request that 400s.
// Phase C2.1: the state also says which company its branches belong to
// (forCompanyId, additive) so a page that switches company can ignore the
// previous company's branches until the new list arrives.
export default function useAuthorizedBranches(companyId, { skip = false } = {}) {
  const [state, setState] = useState({ branches: [], canConsolidate: false, loaded: false, forCompanyId: null });

  useEffect(() => {
    if (skip) return undefined;
    let alive = true;
    (async () => {
      try {
        const query = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";
        const res = await fetch(`${API_BASE}/api/branch-scope/branches${query}`, { credentials: "include", headers: authHeaders() });
        const body = await res.json().catch(() => ({}));
        if (alive) setState({ branches: res.ok && Array.isArray(body.branches) ? body.branches : [], canConsolidate: !!body.canConsolidate, loaded: true, forCompanyId: companyId ?? null });
      } catch {
        // a failed request never relabels another company's branches as this company's
        if (alive) setState((s) => ({ ...s, branches: String(s.forCompanyId ?? "") === String(companyId ?? "") ? s.branches : [], loaded: true, forCompanyId: companyId ?? null }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [companyId, skip]);

  return state;
}
