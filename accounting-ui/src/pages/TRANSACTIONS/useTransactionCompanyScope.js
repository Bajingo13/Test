// Phase C2.1 - the company a transaction page works in (generalised from the
// Phase C1 Journal Voucher hook, useJvCompanyScope.js, which now delegates here).
//
// The page waits for GET /api/companies (the caller's own companies; every
// company for a Super Admin), then picks one: the header's Active Branch company
// -> the one remembered for this page family -> the first the server allows.
// Users with one company never see a selector; users with several get one
// (TransactionCompanyPicker). The chosen company is pushed to the header's
// Active Branch context so the branch selector and the X-Active-Branch header
// follow it. The server re-checks company access on every request.
import { useCallback, useEffect, useState } from "react";
import { authHeaders, handleAuthError, USER_KEY } from "../../utils/authSession";
import { useActiveBranch } from "../../context/ActiveBranchContext";
import { chooseTransactionCompany } from "./transactionCompany.mjs";

const API_BASE = import.meta.env.VITE_API_URL || "";
export const TX_COMPANY_STORAGE = "astrea_tx_company";

function signedInUserId() {
  try {
    return String(JSON.parse(localStorage.getItem(USER_KEY) || "{}")?.id || "");
  } catch {
    return "";
  }
}
function readRemembered(prefix) {
  try {
    return localStorage.getItem(`${prefix}.${signedInUserId() || "anon"}`) || "";
  } catch {
    return "";
  }
}
function remember(prefix, id) {
  try {
    localStorage.setItem(`${prefix}.${signedInUserId() || "anon"}`, String(id));
  } catch {
    /* storage unavailable - the choice is just not remembered */
  }
}

export default function useTransactionCompanyScope(enabled = true, { storageKey = TX_COMPANY_STORAGE, syncActiveBranch = true } = {}) {
  const activeBranch = useActiveBranch();
  const [state, setState] = useState({ status: enabled ? "loading" : "off", companies: [], companyId: "", message: "" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    setState((s) => (s.status === "loading" ? s : { ...s, status: "loading", message: "" }));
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
        const companyId = chooseTransactionCompany({ companies, active: activeBranch.companyId, remembered: readRemembered(storageKey) });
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
    // the company list is read once per mount (and on retry); the header's
    // company only seeds the first choice
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, attempt]);

  // The header's Active Branch control follows this page's company.
  const setActiveCompany = activeBranch.setCompanyId;
  useEffect(() => {
    if (!enabled || !syncActiveBranch || !state.companyId) return;
    if (String(activeBranch.companyId || "") !== String(state.companyId)) setActiveCompany(state.companyId);
  }, [enabled, syncActiveBranch, state.companyId, activeBranch.companyId, setActiveCompany]);

  const choose = useCallback(
    (id) => {
      if (!id) return;
      remember(storageKey, id);
      setState((s) => (s.companies.some((c) => String(c.id) === String(id)) ? { ...s, companyId: String(id) } : s));
    },
    [storageKey]
  );
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  return { ...state, choose, reload };
}
