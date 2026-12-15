import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { authHeaders, getToken, USER_KEY } from "../utils/authSession";
import { setActiveBranchHeader, setActiveCompanyHeader } from "../utils/activeBranchHeader";
import { ALL, activeBranchId, buildOptions, headerValue, isAll, labelFor, lastKey, resolveValue, storageKey } from "../utils/activeBranch.mjs";

const API_URL = import.meta.env.VITE_API_URL || "";
const PUBLIC_PATHS = ["/login", "/accept-invite", "/verify-email"];

// System-wide Active Branch - ONE shared selection for the whole app.
//
// The Dashboard's Branch selector and the sidebar selector both drive it; the
// global fetch wrapper sends it to the server as X-Active-Branch, so lists,
// posting and reports follow it (the server only ever narrows with it).
//
//   - options = the signed-in user's ACTUAL assigned branches in the selected
//     company (GET /api/branch-scope/branches), plus an aggregate option when
//     there are several ("All Branches" / "All Assigned Branches");
//   - re-read on every navigation, so changed assignments are picked up and a
//     branch that is no longer allowed falls back to the aggregate;
//   - reset on logout / login (the token / user changes);
//   - a per-user, per-company saved choice is a convenience only;
//   - changing it remounts the current page (App keys the page by
//     `renderKey`), so no data, selection or cache from the previous branch
//     survives; pages with unsaved edits can ask for a confirmation first.
const ActiveBranchContext = createContext(null);

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
function signedInUserId() {
  try {
    return String(JSON.parse(storage()?.getItem(USER_KEY) || "null")?.id || "");
  } catch {
    return "";
  }
}
function readSaved(key) {
  try {
    return storage()?.getItem(key) || "";
  } catch {
    return "";
  }
}
// Phase C2.2: the company this user last worked in (per user; a convenience -
// the server re-validates it on every request).
const companyKey = (userId) => `astrea_active_company.${userId}`;
function writeSaved(key, value) {
  try {
    storage()?.setItem(key, value);
  } catch {
    /* storage unavailable - the choice lasts for this visit only */
  }
}

export function ActiveBranchProvider({ children }) {
  const location = useLocation();
  const isPublic = PUBLIC_PATHS.includes(location.pathname) || location.pathname.startsWith("/print/") || location.pathname.startsWith("/verify/");
  // Re-read on every navigation: a login / logout changes these.
  const token = getToken();
  const userId = signedInUserId();
  const sessionKey = token ? `${userId}:${token.slice(-16)}` : "";

  // The company a page asked for (Dashboard, transaction pages); "" = none.
  const [requestedCompanyId, setRequestedCompanyId] = useState("");
  // Phase C2.2: the company the header works in when no page names one - so a
  // multi-company user never sends the company-less branch request the server
  // refuses (400). Resolved once per session: the company this user last worked
  // in (saved, re-validated by the server), else GET /api/companies ->
  // AB-RELEASE-04C: a user with several companies (Super Admin included) is NOT
  // given the lowest company - `choice` is set and the header asks them to pick
  // one (no page runs until then); a single-company user keeps the company-less
  // request, as before (the server resolves their only company).
  const [auto, setAuto] = useState({ key: "", companyId: "", status: "pending", fromSaved: false, choice: false });
  const [retryTick, setRetryTick] = useState(0);
  const retryRef = useRef({ target: null, count: 0 });
  const sessionRef = useRef(sessionKey);
  const [state, setState] = useState(() => {
    // Apply the last choice at once so the very first requests carry it (the
    // server re-validates it; the branch list below confirms or replaces it).
    const last = userId ? readSaved(lastKey(userId)) : "";
    setActiveBranchHeader(token ? headerValue(last) : null);
    return { status: "idle", sessionKey: "", companyId: "", branches: [], canConsolidate: false, totalBranches: 0, value: last };
  });
  const dirtyRef = useRef(new Map());
  const [pending, setPending] = useState(null); // a switch waiting for confirmation

  const options = useMemo(() => buildOptions(state), [state]);

  // A different signed-in user never inherits the previous session's company.
  useEffect(() => {
    if (sessionRef.current !== sessionKey) {
      sessionRef.current = sessionKey;
      setRequestedCompanyId("");
    }
  }, [sessionKey]);

  // Phase C2.2: resolve the header's own company (see `auto` above).
  useEffect(() => {
    if (!token || isPublic || !sessionKey) return undefined;
    if (auto.key !== sessionKey) {
      const saved = userId ? readSaved(companyKey(userId)) : "";
      setAuto(/^[1-9]\d*$/.test(saved)
        ? { key: sessionKey, companyId: saved, status: "ready", fromSaved: true, choice: false }
        : { key: sessionKey, companyId: "", status: "network", fromSaved: false, choice: false });
      return undefined;
    }
    if (auto.status !== "network") return undefined;
    let alive = true;
    (async () => {
      let companyId = "";
      let choice = false;
      try {
        const res = await fetch(`${API_URL}/api/companies`, { credentials: "include", headers: authHeaders() });
        const list = res.ok ? await res.json().catch(() => null) : null;
        const ids = (Array.isArray(list) ? list : []).map((c) => Number(c.id)).filter((n) => n > 0).sort((a, b) => a - b);
        // AB-RELEASE-04C: several companies -> the user chooses; never the first.
        if (ids.length > 1) choice = true;
      } catch {
        /* unavailable: the request stays company-less (the previous behaviour) */
      }
      if (alive) setAuto((a) => (a.key === sessionKey ? { ...a, companyId, status: "ready", fromSaved: false, choice } : a));
    })();
    return () => {
      alive = false;
    };
  }, [token, isPublic, sessionKey, userId, auto.key, auto.status]);

  // AB-RELEASE-04C: the saved company (validated by the server when it was saved,
  // and again on every request) applies already during the FIRST render, so the
  // first requests of a remounted page carry it - not only after the effect above.
  const savedNow = token && !isPublic && sessionKey && auto.key !== sessionKey && userId ? readSaved(companyKey(userId)) : "";
  const autoNow = auto.key === sessionKey ? auto
    : /^[1-9]\d*$/.test(savedNow) ? { key: sessionKey, companyId: savedNow, status: "ready", fromSaved: true, choice: false }
    : auto;
  const autoReady = autoNow.key === sessionKey && autoNow.status === "ready";
  // The company the header works in: the page's, else its own (once resolved).
  const target = requestedCompanyId || (autoReady ? autoNow.companyId : "");
  // AB-RELEASE-04C: a user who must choose a company loads nothing until they do.
  const choiceRequired = !requestedCompanyId && autoReady && !!autoNow.choice;
  const canLoad = !!requestedCompanyId || (autoReady && !autoNow.choice);

  // AB-RELEASE-04C: the company shown in the shared header is THE company of every
  // company-less request (global fetch wrapper -> X-Active-Company; the server
  // validates it like an explicit ?companyId=). Set during render, not in an
  // effect, so a page remounted for a new company (renderKey below) never fetches
  // with the previous company: React runs child effects before parent effects.
  // A /print/* tab (opened from a page) has no shared header of its own: it works
  // in the company that page last worked in (saved only after the server accepted
  // it), and the server re-validates it. Login / verification pages send none.
  const isPrintTab = location.pathname.startsWith("/print/");
  setActiveCompanyHeader(
    !token ? null
      : !isPublic ? target || state.companyId || null
      : isPrintTab && userId ? readSaved(companyKey(userId)) || null
      : null
  );

  // Load / revalidate the branch list (company + session + navigation).
  useEffect(() => {
    if (!token || isPublic) {
      if (!token) {
        setActiveBranchHeader(null);
        setState((s) => (s.status === "idle" && !s.value ? s : { status: "idle", sessionKey: "", companyId: "", branches: [], canConsolidate: false, totalBranches: 0, value: "" }));
      }
      return undefined;
    }
    // Phase C2.2: wait until the company is known - never a company-less request
    // for a user who has several companies.
    if (!canLoad) return undefined;
    let alive = true;
    let retryTimer = null;
    if (retryRef.current.target !== target) retryRef.current = { target, count: 0 };
    const failed = (status) => {
      // a saved company the user can no longer use: forget it and resolve again
      if (!requestedCompanyId && autoNow.fromSaved && (status === 400 || status === 403)) {
        if (userId) writeSaved(companyKey(userId), "");
        setAuto({ key: sessionKey, companyId: "", status: "network", fromSaved: false, choice: false });
        return;
      }
      // a server / network failure is retried once; the next navigation retries again
      if ((!status || status >= 500) && retryRef.current.count < 1) {
        retryRef.current.count += 1;
        retryTimer = setTimeout(() => alive && setRetryTick((n) => n + 1), 1500);
      }
    };
    (async () => {
      try {
        const qs = target ? `?${new URLSearchParams({ companyId: target })}` : "";
        const res = await fetch(`${API_URL}/api/branch-scope/branches${qs}`, { credentials: "include", headers: { ...authHeaders(), "X-Active-Branch": ALL } });
        const body = await res.json().catch(() => ({}));
        if (!alive) return;
        if (!res.ok) {
          failed(res.status);
          return;
        }
        const companyId = String(body.companyId || "");
        // only the company asked for (a reply for another one is ignored)
        if (target && companyId !== String(target)) return;
        retryRef.current = { target, count: 0 };
        if (userId && companyId) writeSaved(companyKey(userId), companyId);
        const next = { branches: Array.isArray(body.branches) ? body.branches : [], canConsolidate: !!body.canConsolidate, totalBranches: Number(body.totalBranches || 0) };
        const nextOptions = buildOptions(next);
        setState((s) => {
          const sameSession = s.sessionKey === sessionKey && s.companyId === companyId;
          const saved = sameSession ? s.value : readSaved(storageKey(userId, companyId)) || s.value;
          const value = resolveValue(nextOptions, saved);
          setActiveBranchHeader(headerValue(value));
          if (userId) writeSaved(lastKey(userId), value);
          return { status: "ready", sessionKey, companyId, ...next, value };
        });
      } catch {
        /* keep the current selection; the server still applies the user's own scope */
        if (alive) failed(0);
      }
    })();
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
    // location.pathname: revalidate on every navigation
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, sessionKey, userId, target, canLoad, isPublic, location.pathname, retryTick]);

  // Phase C2.2: while another company's branches are still in state (a switch
  // in progress, or its load failed) nothing of the previous company is offered.
  const stale = !!target && !!state.companyId && String(state.companyId) !== String(target);

  const apply = useCallback(
    (value) => {
      setState((s) => {
        const v = resolveValue(buildOptions(s), value);
        setActiveBranchHeader(headerValue(v));
        if (userId) {
          writeSaved(storageKey(userId, s.companyId), v);
          writeSaved(lastKey(userId), v);
        }
        return { ...s, value: v };
      });
      setPending(null);
    },
    [userId]
  );

  // Pages with unsaved edits register here; a switch then waits for a
  // confirmation (shown by the selector) instead of discarding them silently.
  const registerDirty = useCallback((key, dirty) => {
    if (dirty) dirtyRef.current.set(key, true);
    else dirtyRef.current.delete(key);
  }, []);

  const requestChange = useCallback(
    (value) => {
      if (String(value) === String(state.value)) return;
      if (dirtyRef.current.size > 0) {
        setPending(String(value));
        return;
      }
      apply(value);
    },
    [apply, state.value]
  );

  const ctx = useMemo(
    () => ({
      // ready only for the company the header now works in
      ready: state.status === "ready" && !stale,
      // Phase C2.2: the company the header works in (known before its branches load)
      companyId: target || state.companyId,
      setCompanyId: (id) => setRequestedCompanyId(id ? String(id) : ""),
      branches: stale ? [] : state.branches,
      canConsolidate: stale ? false : state.canConsolidate,
      totalBranches: stale ? 0 : state.totalBranches,
      options: stale ? [] : options,
      value: state.value,
      isAll: isAll(state.value),
      activeBranchId: activeBranchId(state.value),
      label: labelFor(options, state.value),
      requestChange,
      pending,
      pendingLabel: pending ? labelFor(options, pending) : "",
      confirmPending: () => pending && (dirtyRef.current.clear(), apply(pending)),
      cancelPending: () => setPending(null),
      registerDirty,
      // AB-RELEASE-04C: the header's company switch asks before discarding edits.
      hasUnsavedChanges: () => dirtyRef.current.size > 0,
      // App keys the routed page by this: a new branch remounts the page.
      // (Only the value: the first branch-list load confirming the saved
      // choice must not remount the page a second time.)
      // AB-RELEASE-04C: and a new COMPANY remounts it too (resolved or switched).
      renderKey: `${target || ""}|${state.value || ""}`,
      // AB-RELEASE-04C: signed in, on an app page, company not yet known - App
      // waits instead of letting the page send company-less requests.
      companyResolving: !!token && !isPublic && !canLoad,
      // AB-RELEASE-04C: several companies, none chosen yet - the header asks.
      companyChoiceRequired: !!token && !isPublic && choiceRequired,
    }),
    [state, options, requestChange, pending, apply, registerDirty, stale, target, token, isPublic, canLoad, choiceRequired]
  );

  return <ActiveBranchContext.Provider value={ctx}>{children}</ActiveBranchContext.Provider>;
}

const FALLBACK = {
  ready: false, companyId: "", setCompanyId: () => {}, branches: [], canConsolidate: false, totalBranches: 0, options: [], value: "",
  isAll: true, activeBranchId: null, label: "", requestChange: () => {}, pending: null, pendingLabel: "", confirmPending: () => {},
  cancelPending: () => {}, registerDirty: () => {}, renderKey: "", companyResolving: false, companyChoiceRequired: false, hasUnsavedChanges: () => false,
};

export function useActiveBranch() {
  return useContext(ActiveBranchContext) || FALLBACK;
}

// A page with unsaved edits: a branch switch asks for confirmation first.
export function useActiveBranchDirtyGuard(key, dirty) {
  const { registerDirty } = useActiveBranch();
  useEffect(() => {
    registerDirty(key, !!dirty);
    return () => registerDirty(key, false);
  }, [key, dirty, registerDirty]);
}
