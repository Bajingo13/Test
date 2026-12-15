import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Settings } from "lucide-react";
import { authHeaders } from "../../utils/authSession";
import { accessFromMe, canOpen, initials, profileFromMe, SETTINGS_PATH } from "../../utils/dashboardModel.mjs";
import ActiveBranchSelector, { ActiveBranchConfirm } from "../ActiveBranchSelector";
import ActiveCompanySelector from "../ActiveCompanySelector";
import ThemeToggle from "../ThemeToggle";
import { useHeaderSlotRefs } from "./HeaderSlots";
import "./GlobalHeader.css";

const API_URL = import.meta.env.VITE_API_URL || "";

// Pages that put their own working company / branch / period / user controls
// into the header slots (see HeaderSlots.jsx). Everywhere else the header shows
// the shared Active Branch control and the signed-in user itself.
const PAGES_WITH_OWN_HEADER = new Set(["/dashboard"]);

// Test Case 1 Phase A: the slim header shared by every application page
// (owner's reference). Only working controls: no search, notification,
// support, task or approval shortcut exists in the system, so none is shown.
export default function GlobalHeader() {
  const location = useLocation();
  const refs = useHeaderSlotRefs();
  const ownHeader = PAGES_WITH_OWN_HEADER.has(location.pathname);
  return (
    <header className="app-header" aria-label="Application header" data-testid="app-header">
      <div className="app-header-start" ref={refs?.start} />
      <div className="app-header-end">
        <div className="app-header-slot" ref={refs?.tools} />
        {/* AB-RELEASE-04C: the company every page works in - always visible */}
        {ownHeader ? null : <ActiveCompanySelector />}
        {ownHeader ? null : <ActiveBranchSelector variant="header" />}
        <ThemeToggle className="app-header-theme" />
        <div className="app-header-slot" ref={refs?.user} />
        {ownHeader ? null : <HeaderIdentity />}
      </div>
      {/* A branch switch waiting for "discard unsaved changes?" - shown on
          every page, whichever control asked for the switch. */}
      <ActiveBranchConfirm />
    </header>
  );
}

// Settings shortcut + signed-in user for pages without their own header
// controls - the same source (GET /api/me/permissions) and the same rules as
// the Dashboard's: effective role as the server reports it, Settings only for
// users who may open the existing User Settings page.
function HeaderIdentity() {
  const navigate = useNavigate();
  const [state, setState] = useState({ status: "loading", profile: null, access: null });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, status: "loading" }));
    try {
      const res = await fetch(`${API_URL}/api/me/permissions`, { credentials: "include", headers: authHeaders() });
      if (!res.ok) throw new Error(String(res.status));
      const me = await res.json();
      setState({ status: "ready", profile: profileFromMe(me), access: accessFromMe(me) });
    } catch {
      setState({ status: "error", profile: null, access: null });
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const p = state.profile;
  return (
    <>
      {state.status === "ready" && canOpen(state.access, SETTINGS_PATH) ? (
        <button type="button" onClick={() => navigate(SETTINGS_PATH)} className="dx-icon-button" aria-label="Settings" title="Settings" data-testid="app-settings">
          <Settings size={17} aria-hidden="true" />
        </button>
      ) : null}
      <div className="dash-identity" role="group" aria-label="Signed-in user" data-testid="app-identity">
        <span className="dx-avatar" aria-hidden="true">{initials(p?.username)}</span>
        <span className="dx-identity-text">
          {state.status === "loading" ? (
            <span className="dash-identity-role" role="status">Loading your profile...</span>
          ) : state.status === "error" ? (
            <span className="dash-identity-role" role="alert">
              Profile unavailable. <button type="button" className="dash-identity-retry" onClick={load}>Retry</button>
            </span>
          ) : (
            <>
              <span className="dash-identity-name">{p.username || "Unknown user"}</span>
              <span className="dash-identity-role">Role: {p.roleName || "No role assigned"}</span>
            </>
          )}
        </span>
      </div>
    </>
  );
}
