import { useCallback, useEffect, useState } from "react";

const API_URL = import.meta.env.VITE_API_URL || "";

function authHeaders() {
  const token = localStorage.getItem("token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Fetches the current user's resolved effective permissions once per page
// load and exposes a can(moduleKey, action) lookup - the frontend's job is
// only to REFLECT what the backend already enforces (hide/disable), never
// to be the actual security boundary; every one of these permissions is
// independently re-checked server-side by authorizePermission middleware.
//
// Phase C2.2a: the permission state is explicit and FAILS CLOSED -
//   status "loading" (unknown) | "ready" (known) | "error" (could not be read).
// can() is true only once the permissions are known ("ready") and grant the
// action; while loading or after a failure nothing is treated as granted, so
// no privileged control is offered and no permission-gated request is sent
// before the answer arrives (it used to fail open while loading). `loading`
// keeps its meaning (true only while the request is in flight); refetch()
// retries after a failure.
export default function usePermissions() {
  const [state, setState] = useState({ status: "loading", permissions: null, roleCode: null, error: "" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState((s) => (s.status === "loading" ? s : { ...s, status: "loading", error: "" }));

    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/me/permissions`, { headers: authHeaders() });
        if (!res.ok) {
          if (!cancelled) setState({ status: "error", permissions: new Map(), roleCode: null, error: `Unable to check your permissions (HTTP ${res.status}).` });
          return;
        }
        const data = await res.json();
        if (cancelled) return;

        const map = new Map();
        (data.permissions || []).forEach((p) => {
          if (p.granted) map.set(`${p.moduleKey}.${p.action}`, true);
        });
        setState({ status: "ready", permissions: map, roleCode: data.user?.roleCode || null, error: "" });
      } catch (err) {
        console.error("LOAD PERMISSIONS ERROR:", err);
        if (!cancelled) setState({ status: "error", permissions: new Map(), roleCode: null, error: "Unable to check your permissions - check your connection." });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const refetch = useCallback(() => setAttempt((n) => n + 1), []);

  function can(moduleKey, action = "VIEW") {
    // unknown (loading) or unreadable (error) permissions grant nothing
    if (state.status !== "ready" || !state.permissions) return false;
    if (state.roleCode === "SUPER_ADMIN") return true;
    return state.permissions.has(`${moduleKey}.${action}`);
  }

  return { can, loading: state.status === "loading", status: state.status, error: state.error, roleCode: state.roleCode, refetch };
}
