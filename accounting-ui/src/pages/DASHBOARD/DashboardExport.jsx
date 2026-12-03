import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Download } from "lucide-react";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import { EXPORT_FORMATS, dashboardExportQuery, exportFilename, formatClock, sameExportScope } from "../../utils/dashboardModel.mjs";

// Test Case 1 - Dashboard Phase A5 (DB-16): Export as CSV or Excel.
//
// The file is built by the server (GET /api/dashboard/export) for the scope of
// the summary on screen - company, branch, period. Nothing on the page is sent
// except that scope; the server re-authorizes it and leaves out every section
// the user may not view. One export at a time; an export whose company,
// branch or period is no longer the one selected is cancelled and never
// downloaded. PDF / Power BI are not offered (not supported).

const API_URL = import.meta.env.VITE_API_URL || "";
const LABEL = { csv: "CSV", xlsx: "Excel" };

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useDashboardExport(scope) {
  const [state, setState] = useState({ status: "idle", format: "", message: "", filename: "", generatedAt: "" });
  const job = useRef(null); // { controller, scope }
  const scopeKey = scope ? `${scope.companyId}|${scope.branch}|${scope.from}|${scope.to}` : "";

  // A scope change cancels the export in flight (DB-19: never a file of the
  // previous company / branch / period).
  useEffect(() => {
    const j = job.current;
    if (j && !sameExportScope(j.scope, scope)) {
      job.current = null;
      j.controller.abort();
      setState({ status: "cancelled", format: "", filename: "", message: "Export cancelled - the company, branch or period changed. Export again for the current selection." });
    }
    // scopeKey stands for scope
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  useEffect(() => () => job.current?.controller.abort(), []);

  const run = useCallback(
    async (format) => {
      if (!scope || job.current || !EXPORT_FORMATS.some((f) => f.id === format)) return;
      const controller = new AbortController();
      const mine = { controller, scope };
      job.current = mine;
      setState({ status: "working", format, message: "", filename: "" });
      try {
        const res = await fetch(`${API_URL}/api/dashboard/export?${dashboardExportQuery({ ...scope, format })}`, {
          credentials: "include",
          headers: authHeaders(),
          signal: controller.signal,
        });
        if (handleAuthError(res.status)) return;
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw Object.assign(new Error("export"), { userMessage: res.status < 500 && body?.message ? body.message : "The export could not be created." });
        }
        const blob = await res.blob();
        if (job.current !== mine) return; // cancelled meanwhile
        if (!blob.size) throw Object.assign(new Error("empty"), { userMessage: "The server returned an empty file." });
        const filename = exportFilename(res.headers.get("Content-Disposition"), `Dashboard_${scope.from}_to_${scope.to}.${format}`);
        saveBlob(blob, filename);
        // Test Case 1 A6: the file holds the figures as read at download time
        setState({ status: "done", format, message: "", filename, generatedAt: res.headers.get("X-Export-Generated-At") || "" });
      } catch (err) {
        if (job.current !== mine) return; // cancelled: already reported
        setState({ status: "error", format, filename: "", message: err.userMessage || "Unable to reach the server." });
      } finally {
        if (job.current === mine) job.current = null;
      }
    },
    [scope]
  );

  const dismiss = useCallback(() => setState({ status: "idle", format: "", message: "", filename: "" }), []);
  return { state, run, dismiss };
}

// The Export menu button (in the dashboard's existing header actions).
export function DashboardExportMenu({ exporter, disabled }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const itemsRef = useRef([]);
  const menuId = useId();
  const working = exporter.state.status === "working";
  const off = disabled || working;

  useEffect(() => {
    if (!open) return undefined;
    itemsRef.current[0]?.focus();
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (off) setOpen(false);
  }, [off]);

  const close = (focusTrigger) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const onMenuKey = (e) => {
    const items = itemsRef.current.filter(Boolean);
    const i = items.indexOf(document.activeElement);
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const choose = (format) => {
    close(true);
    exporter.run(format);
  };

  return (
    <div className="dx-export" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="dx-btn"
        data-testid="dash-export"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        // while exporting the button stays focusable (aria-disabled) so keyboard
        // focus is not lost; it starts nothing until the export ends
        disabled={disabled}
        aria-disabled={working ? "true" : undefined}
        title={disabled ? "Available once the dashboard has loaded for the selected company, branch and period" : undefined}
        onClick={() => {
          if (!off) setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !off) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Download size={16} aria-hidden="true" /> {working ? `Exporting ${LABEL[exporter.state.format]}...` : "Export"}
      </button>
      {open && !off ? (
        <div className="dx-export-menu" id={menuId} role="menu" aria-label="Export dashboard" onKeyDown={onMenuKey}>
          {EXPORT_FORMATS.map((f, i) => (
            <button
              key={f.id}
              ref={(el) => {
                itemsRef.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="dx-export-item"
              data-testid={`dash-export-${f.id}`}
              onClick={() => choose(f.id)}
            >
              {f.label}
            </button>
          ))}
          <p className="dx-export-note">
            Every section you may view for this company, branch and period - including widgets hidden from your layout - read from the accounting records at the time of download. Bank names and account numbers are not included.
          </p>
        </div>
      ) : null}
    </div>
  );
}

// Progress, result and failure (with Retry), under the header.
export function DashboardExportStatus({ exporter, canRetry }) {
  const { state, run, dismiss } = exporter;
  if (state.status === "idle") return null;
  if (state.status === "error") {
    return (
      <div className="dash-banner dx-export-status" role="alert" data-testid="dash-export-error">
        Export failed: {state.message}{" "}
        <button type="button" onClick={() => run(state.format)} disabled={!canRetry}>Retry</button>{" "}
        <button type="button" onClick={dismiss}>Dismiss</button>
      </div>
    );
  }
  return (
    <div className="dash-banner dash-banner-info dx-export-status" role="status" data-testid="dash-export-status">
      {state.status === "working"
        ? `Preparing the ${LABEL[state.format]} export...`
        : state.status === "done"
        ? `Downloaded ${state.filename}${state.generatedAt ? ` - figures as of ${formatClock(state.generatedAt)}` : ""}.`
        : state.message}
      {state.status !== "working" ? (
        <>
          {" "}
          <button type="button" onClick={dismiss}>Dismiss</button>
        </>
      ) : null}
    </div>
  );
}
