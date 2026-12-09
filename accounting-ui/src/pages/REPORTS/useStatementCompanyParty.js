import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import { createRequestGuard, isCompanyLocked, pickInitialCompany } from "../../utils/trialBalanceCompany.mjs";
import { parseStatementDeepLink, validateStatementParty } from "../../utils/statementLinks.mjs";

const API_URL = import.meta.env.VITE_API_URL || "";

// Phase C2.4e - company context and the optional deep link of the AR / AP
// Statement of Accounts pages.
//
// Company: the user's authorized companies (GET /api/companies) - a one-company
// user works in it; a multi-company user (Super Admin included) must choose -
// never a silent "lowest company" default (same rule as the Trial Balance,
// utils/trialBalanceCompany.mjs). Every party / report request names it.
//
// Deep link (?companyId=&partyId=, from General Libraries "View Transactions"):
// the company must be one of the user's companies and the party must be in the
// party list the server returns for that company (company + branch visibility
// enforced server-side) with the statement's type and ACTIVE. Until that check
// passes no report is requested; when it fails, one generic message is shown,
// no party is selected and no report is requested - never a fallback to another
// party or an unfiltered report.
//
// `enabled`: false while the user's report permission is unknown or missing -
// then nothing is requested (fail closed); the page shows why.
export default function useStatementCompanyParty(kind, { enabled = true } = {}) {
  const [searchParams] = useSearchParams();
  // read once: later URL changes never re-open a different statement silently
  const deepLink = useMemo(() => parseStatementDeepLink(searchParams), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [companyState, setCompanyState] = useState({ status: "loading", companies: [], isSuperAdmin: false });
  const [companyId, setCompanyId] = useState("");
  const [partyState, setPartyState] = useState({ status: "idle", companyId: "", list: [] });
  const [link, setLink] = useState(deepLink.requested ? { status: "pending", party: null } : { status: "none", party: null });
  const partyGuard = useRef(createRequestGuard());

  // the user's companies
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    (async () => {
      try {
        const [meRes, companiesRes] = await Promise.all([
          fetch(`${API_URL}/api/me/permissions`, { credentials: "include", headers: authHeaders() }),
          fetch(`${API_URL}/api/companies`, { credentials: "include", headers: authHeaders() }),
        ]);
        if (!meRes.ok || !companiesRes.ok) {
          if (handleAuthError(meRes.ok ? companiesRes.status : meRes.status)) return;
          throw new Error("companies");
        }
        const me = await meRes.json();
        const list = await companiesRes.json();
        if (!alive) return;
        const companies = Array.isArray(list) ? list : [];
        const isSuperAdmin = me?.user?.roleCode === "SUPER_ADMIN";
        setCompanyState({ status: "ready", companies, isSuperAdmin });
        const linkCompanyOk = deepLink.valid && companies.some((c) => String(c.id) === deepLink.companyId);
        if (deepLink.requested && !linkCompanyOk) setLink({ status: "invalid", party: null });
        setCompanyId(linkCompanyOk ? deepLink.companyId : pickInitialCompany({ companies, isSuperAdmin, current: "" }));
      } catch {
        if (!alive) return;
        setCompanyState({ status: "error", companies: [], isSuperAdmin: false });
        if (deepLink.requested) setLink({ status: "invalid", party: null });
      }
    })();
    return () => { alive = false; };
  }, [deepLink, enabled]);

  // the parties of the selected company (a reply for a previous company is dropped)
  useEffect(() => {
    if (!companyId || !enabled) {
      partyGuard.current.invalidate();
      setPartyState({ status: "idle", companyId: "", list: [] });
      return;
    }
    const ticket = partyGuard.current.next();
    setPartyState({ status: "loading", companyId, list: [] });
    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/genlib?companyId=${encodeURIComponent(companyId)}`, { credentials: "include", headers: authHeaders() });
        const data = await res.json().catch(() => []);
        if (!partyGuard.current.isCurrent(ticket)) return;
        if (!res.ok) {
          if (handleAuthError(res.status)) return;
          setPartyState({ status: "error", companyId, list: [] });
          return;
        }
        setPartyState({ status: "ready", companyId, list: Array.isArray(data) ? data : [] });
      } catch {
        if (partyGuard.current.isCurrent(ticket)) setPartyState({ status: "error", companyId, list: [] });
      }
    })();
  }, [companyId, enabled]);

  // the deep link's party, once the parties of ITS company are known
  useEffect(() => {
    if (!enabled || link.status !== "pending" || partyState.companyId !== deepLink.companyId) return;
    if (partyState.status === "error") setLink({ status: "invalid", party: null });
    if (partyState.status !== "ready") return;
    const party = validateStatementParty({ parties: partyState.list, partyId: deepLink.partyId, kind });
    setLink(party ? { status: "valid", party } : { status: "invalid", party: null });
  }, [link.status, partyState, deepLink, kind, enabled]);

  function changeCompany(value) {
    partyGuard.current.invalidate();
    setCompanyId(value);
    // a company change ends any deep-linked selection
    if (link.status === "pending" || link.status === "valid") setLink({ status: "none", party: null });
  }

  return {
    companies: companyState.companies,
    companyStatus: companyState.status,
    companyLocked: isCompanyLocked(companyState),
    companyId,
    changeCompany,
    parties: partyState.status === "ready" && partyState.companyId === companyId ? partyState.list : [],
    partiesStatus: partyState.status,
    deepLink: link,
  };
}
