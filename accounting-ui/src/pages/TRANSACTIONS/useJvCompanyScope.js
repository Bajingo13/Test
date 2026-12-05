// Test Case 1 Phase C1 - the company the Journal Voucher workspace works in.
//
// Every JV route resolves its company with CurrencyService.resolveCompanyIdForWrite:
// a user with access to more than one company must name it (companyId), or the
// route refuses ("companyId is required - you have access to multiple
// companies"). The JV page used to send none, so for such a user the list
// failed and the form opened a blocking alert. This hook picks the company
// (shared Active Branch company -> the one remembered here -> the first one the
// server allows, from GET /api/companies) and the JV workspace passes it on
// every request. The server re-checks access on every call.
import { useCallback, useEffect, useState } from "react";
import { authHeaders, handleAuthError, USER_KEY } from "../../utils/authSession";
import { chooseJvCompany } from "./jvWorkspace.mjs";

const API_BASE = import.meta.env.VITE_API_URL || "";
const storageKey = (userId) => `astrea_jv_company.${userId || "anon"}`;

function signedInUserId() {
  try {
    return String(JSON.parse(localStorage.getItem(USER_KEY) || "{}")?.id || "");
  } catch {
    return "";
  }
}
function readRemembered() {
  try {
    return localStorage.getItem(storageKey(signedInUserId())) || "";
  } catch {
    return "";
  }
}
function remember(id) {
  try {
    localStorage.setItem(storageKey(signedInUserId()), String(id));
  } catch {
    /* storage unavailable - the choice is just not remembered */
  }
}

export default function useJvCompanyScope(enabled, activeCompanyId) {
  const [state, setState] = useState({ status: enabled ? "loading" : "off", companies: [], companyId: "", message: "" });

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/companies`, { credentials: "include", headers: authHeaders() });
        const data = await res.json().catch(() => null);
        if (!alive) return;
        if (!res.ok) {
          if (!handleAuthError(res.status)) setState({ status: "error", companies: [], companyId: "", message: data?.message || "Unable to load your companies." });
          return;
        }
        const companies = Array.isArray(data) ? data : [];
        const companyId = chooseJvCompany({ companies, active: activeCompanyId, remembered: readRemembered() });
        setState(
          companyId
            ? { status: "ready", companies, companyId, message: "" }
            : { status: "error", companies, companyId: "", message: "You are not assigned to any company." }
        );
      } catch {
        if (alive) setState({ status: "error", companies: [], companyId: "", message: "Unable to connect to the server." });
      }
    })();
    return () => {
      alive = false;
    };
    // the company list is read once per mount; activeCompanyId only seeds the first choice
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const choose = useCallback((id) => {
    if (!id) return;
    remember(id);
    setState((s) => (s.companies.some((c) => String(c.id) === String(id)) ? { ...s, companyId: String(id) } : s));
  }, []);

  return { ...state, choose };
}
