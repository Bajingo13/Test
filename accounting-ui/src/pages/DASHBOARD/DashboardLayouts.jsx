import { useCallback, useEffect, useRef, useState } from "react";
import { authHeaders, handleAuthError } from "../../utils/authSession";

// Test Case 1 - Dashboard Phase A8 (DB-14): the signed-in user's named layouts
// for one company, from GET/POST/PUT/DELETE /api/dashboard/layouts. The server
// is the source of truth whenever it can be reached; the page keeps the A7
// browser copy as a cache and as the fallback when it cannot.
//
// Every response is tied to the user + company it was requested for: a reply
// that arrives after a company or user switch is dropped.

const API_URL = import.meta.env.VITE_API_URL || "";

async function call(method, path, body) {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      credentials: "include",
      headers: { ...authHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (handleAuthError(res.status)) return { ok: false, status: 401, message: "Your session has ended." };
    const data = await res.json().catch(() => null);
    if (res.ok) return { ok: true, status: res.status, data };
    return {
      ok: false,
      status: res.status,
      code: data?.code || "",
      current: data?.current || null,
      message: res.status < 500 && data?.message ? data.message : "Saved layouts could not be reached - try again.",
    };
  } catch {
    return { ok: false, status: 0, message: "Unable to reach the server." };
  }
}

export function useSavedLayouts({ userId, companyId }) {
  const key = `${userId}|${companyId}`;
  const [state, setState] = useState({ key: "", status: "idle", layouts: [], message: "" });
  const current = useRef(key);
  current.current = key;

  const reload = useCallback(async () => {
    const myKey = key;
    if (!companyId || !userId) {
      setState({ key: myKey, status: "idle", layouts: [], message: "" });
      return null;
    }
    // "loading" only for a new user / company; a refresh keeps the list shown
    setState((s) => (s.key === myKey && s.status === "ready" ? s : { key: myKey, status: "loading", layouts: [], message: "" }));
    const r = await call("GET", `/api/dashboard/layouts?companyId=${encodeURIComponent(companyId)}`);
    if (current.current !== myKey) return null;
    if (r.ok) {
      setState({ key: myKey, status: "ready", layouts: r.data?.layouts || [], message: "" });
      return r.data?.layouts || [];
    }
    setState({ key: myKey, status: "error", layouts: [], message: r.message });
    return null;
  }, [key, companyId, userId]);

  useEffect(() => {
    reload();
  }, [reload]);

  // A change, then the list re-read (another tab or device may also have
  // changed it). A reply for a user / company no longer selected is dropped.
  const mutate = useCallback(
    async (method, path, body) => {
      const myKey = key;
      const r = await call(method, path, body);
      if (current.current !== myKey) return { ok: false, status: 0, dropped: true, message: "The company changed - nothing was applied." };
      if (r.ok || r.status === 409) await reload();
      return r;
    },
    [key, reload]
  );

  const cid = Number(companyId);
  return {
    key: state.key,
    status: state.status,
    layouts: state.status === "ready" && state.key === key ? state.layouts : [],
    message: state.message,
    reload,
    create: (body) => mutate("POST", "/api/dashboard/layouts", { companyId: cid, ...body }),
    update: (id, body) => mutate("PUT", `/api/dashboard/layouts/${id}`, { companyId: cid, ...body }),
    setDefault: (id) => mutate("PUT", `/api/dashboard/layouts/${id}/default`, { companyId: cid }),
    remove: (id, version) => mutate("DELETE", `/api/dashboard/layouts/${id}?companyId=${cid}&version=${version}`),
  };
}

// The text a failed layout change shows (the server's message, with the
// conflict cases spelled out).
export function layoutErrorText(r) {
  if (!r) return "";
  if (r.code === "LAYOUT_STALE") return "This layout was changed in another tab or on another device. Load the latest version, or save yours as a new layout.";
  if (r.code === "NAME_TAKEN") return "You already have a layout with that name - choose another.";
  if (r.code === "LAYOUT_LIMIT") return r.message;
  if (r.status === 0) return "Unable to reach the server - your changes are still on screen; try again.";
  return r.message || "The layout could not be saved.";
}
