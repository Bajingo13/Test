import { useEffect, useState } from "react";
import { authHeaders } from "../utils/authSession";

const API_BASE = import.meta.env.VITE_API_URL || "";

// Multi-Branch Phase C-2A: the branches the signed-in user may use in their
// company, straight from the server (GET /api/branch-scope/branches). Display
// only - every write is re-validated by the server.
// Test Case 1 Phase B2: an optional companyId (a page with its own company
// selector, e.g. General Libraries) asks for that company's branches - a
// multi-company user otherwise gets none. Without it the request is unchanged.
export default function useAuthorizedBranches(companyId) {
  const [state, setState] = useState({ branches: [], canConsolidate: false, loaded: false });

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const query = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";
        const res = await fetch(`${API_BASE}/api/branch-scope/branches${query}`, { credentials: "include", headers: authHeaders() });
        const body = await res.json().catch(() => ({}));
        if (alive) setState({ branches: res.ok && Array.isArray(body.branches) ? body.branches : [], canConsolidate: !!body.canConsolidate, loaded: true });
      } catch {
        if (alive) setState((s) => ({ ...s, loaded: true }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [companyId]);

  return state;
}
