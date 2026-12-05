// Test Case 1 Phase C1 - Journal Voucher side panels (owner's references
// image7 / image8): Selected JV Summary, Voucher Summary, Approval Workflow,
// Recent Activities and Related Transactions. Every value comes from a
// permission-checked API:
//   GET /api/jv/:id?companyId=           totals, reversal, origin
//   GET /api/posting/eligibility          maker / last editor / poster (Maker-Checker R1)
//   GET /api/audit-logs?entityType=JV     activity times (ADMIN.AUDIT_LOGS VIEW only)
import { useEffect, useState } from "react";
import { CheckCircle2, Clock, FileText, Link2, PieChart, UserRound, XCircle } from "lucide-react";
import { authHeaders } from "../../utils/authSession";
import { activityFromAudit, displayDate, formatStamp, money, relatedFromDetail, workflowSteps } from "./jvWorkspace.mjs";

const API_BASE = import.meta.env.VITE_API_URL || "";

async function getJson(url) {
  const res = await fetch(`${API_BASE}${url}`, { credentials: "include", headers: authHeaders() });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

// One JV's detail, posting roles and audit activity. refreshKey re-reads after
// a save / post / void.
export function useJvRecordInsight({ id, companyId, canAudit, refreshKey = 0 }) {
  const [state, setState] = useState({ status: "idle", detail: null, eligibility: null, activity: [], audit: "idle" });
  useEffect(() => {
    if (!id || !companyId) {
      setState({ status: "idle", detail: null, eligibility: null, activity: [], audit: "idle" });
      return undefined;
    }
    let alive = true;
    setState((s) => ({ ...s, status: "loading" }));
    (async () => {
      const company = encodeURIComponent(companyId);
      const [detail, elig, audit] = await Promise.all([
        getJson(`/api/jv/${encodeURIComponent(id)}?companyId=${company}`).catch(() => ({ ok: false })),
        getJson(`/api/posting/eligibility?module=JV&id=${encodeURIComponent(id)}`).catch(() => ({ ok: false })),
        canAudit
          ? getJson(`/api/audit-logs?entityType=JV&entityId=${encodeURIComponent(id)}&companyId=${company}&limit=50`).catch(() => ({ ok: false, status: 0 }))
          : Promise.resolve({ ok: false, status: 403 }),
      ]);
      if (!alive) return;
      setState({
        status: detail.ok ? "ready" : "error",
        detail: detail.ok ? detail.data : null,
        eligibility: elig.ok ? elig.data : null,
        activity: audit.ok && Array.isArray(audit.data) ? activityFromAudit(audit.data) : [],
        audit: audit.ok ? "ok" : audit.status === 403 ? "denied" : "error",
      });
    })();
    return () => {
      alive = false;
    };
  }, [id, companyId, canAudit, refreshKey]);
  return state;
}

function Panel({ icon: Icon, title, testid, children, className = "" }) {
  return (
    <section className={`jv-panel ${className}`} data-testid={testid} aria-label={title}>
      <h2 className="jv-panel-title">
        <Icon className="jv-panel-icon" aria-hidden="true" />
        {title}
      </h2>
      {children}
    </section>
  );
}

function StatusBadge({ status }) {
  const s = String(status || "").toLowerCase();
  return (
    <span className={`jv-status jv-status-${s || "unknown"}`}>
      {s === "posted" ? <CheckCircle2 aria-hidden="true" /> : s === "void" ? <XCircle aria-hidden="true" /> : <span className="jv-status-dot" aria-hidden="true" />}
      {status || "-"}
    </span>
  );
}
export { StatusBadge };

export function JvSelectedSummary({ row, detail, branchLabel, symbol }) {
  return (
    <Panel icon={FileText} title="Selected JV Summary" testid="jv-selected-summary">
      {!row ? (
        <p className="jv-panel-empty">Select a journal voucher to see its summary.</p>
      ) : (
        <dl className="jv-kv">
          <dt>JV Number</dt>
          <dd>{row.referenceNo || "-"}</dd>
          <dt>Posting Date</dt>
          <dd>{displayDate(row.date)}</dd>
          <dt>Branch</dt>
          <dd>{branchLabel || "-"}</dd>
          <dt>Description</dt>
          <dd className="jv-kv-wrap">{(detail?.description ?? row.description) || "-"}</dd>
          <dt>Total Debit</dt>
          <dd className="jv-kv-strong">{money(detail?.totalDebit ?? row.totalDebit, symbol)}</dd>
          <dt>Total Credit</dt>
          <dd className="jv-kv-strong">{money(detail?.totalCredit ?? row.totalCredit, symbol)}</dd>
          <dt>Difference</dt>
          <dd className="jv-kv-strong">{money((Number(detail?.totalDebit ?? row.totalDebit) || 0) - (Number(detail?.totalCredit ?? row.totalCredit) || 0), symbol)}</dd>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={row.status} />
          </dd>
        </dl>
      )}
    </Panel>
  );
}

export function JvVoucherSummary({ totals, symbol }) {
  const difference = Math.round(((Number(totals?.totalDebit) || 0) - (Number(totals?.totalCredit) || 0)) * 100) / 100;
  const balanced = !!totals?.balanced;
  return (
    <Panel icon={PieChart} title="Voucher Summary" testid="jv-voucher-summary">
      <dl className="jv-kv jv-kv-summary">
        <dt>Total Debit</dt>
        <dd className="jv-kv-strong" data-testid="jv-sum-debit">{money(totals?.totalDebit, symbol)}</dd>
        <dt>Total Credit</dt>
        <dd className="jv-kv-strong" data-testid="jv-sum-credit">{money(totals?.totalCredit, symbol)}</dd>
        <dt>Difference</dt>
        <dd className="jv-kv-strong" data-testid="jv-sum-difference">{money(difference, symbol)}</dd>
        <dt>Status</dt>
        <dd>
          <span className={`jv-balance-pill ${balanced ? "is-balanced" : "is-unbalanced"}`} data-testid="jv-sum-balance" role="status">
            {balanced ? <CheckCircle2 aria-hidden="true" /> : <XCircle aria-hidden="true" />}
            {balanced ? "Balanced" : "Not balanced"}
          </span>
        </dd>
      </dl>
    </Panel>
  );
}

export function JvApprovalWorkflow({ status, insight, isNew, signedInUser }) {
  const steps = workflowSteps({ status, eligibility: insight?.eligibility, activity: insight?.activity || [], isNew, signedInUser });
  const loading = !isNew && insight?.status === "loading";
  return (
    <Panel icon={UserRound} title="Approval Workflow" testid="jv-workflow">
      {!isNew && !insight ? (
        <p className="jv-panel-empty">Select a journal voucher to see who prepared and posted it.</p>
      ) : loading ? (
        <p className="jv-panel-empty" role="status">Loading workflow...</p>
      ) : (
        <ol className="jv-steps">
          {steps.map((step) => (
            <li key={step.key} className={`jv-step is-${step.state}`} data-testid={`jv-step-${step.key}`}>
              <span className="jv-step-mark" aria-hidden="true">
                {step.state === "done" ? <CheckCircle2 /> : step.state === "void" ? <XCircle /> : null}
              </span>
              <span className="jv-step-label">{step.label}</span>
              <span className="jv-step-who">
                <strong>{step.who || (step.state === "none" ? "-" : "Pending")}</strong>
                <small>{step.at ? formatStamp(step.at) : step.note || ""}</small>
              </span>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

export function JvRecentActivity({ insight, isNew }) {
  const activity = insight?.activity || [];
  return (
    <Panel icon={Clock} title="Recent Activities" testid="jv-activity">
      {isNew ? (
        <p className="jv-panel-empty">Activity is recorded once this voucher is saved.</p>
      ) : !insight ? (
        <p className="jv-panel-empty">Select a journal voucher to see its activity.</p>
      ) : insight?.status === "loading" ? (
        <p className="jv-panel-empty" role="status">Loading activity...</p>
      ) : insight?.audit === "denied" ? (
        <p className="jv-panel-empty">Activity history needs the Audit Logs (view) permission.</p>
      ) : insight?.audit === "error" ? (
        <p className="jv-panel-empty" role="alert">Activity history could not be loaded.</p>
      ) : activity.length === 0 ? (
        <p className="jv-panel-empty">No recorded activity for this voucher.</p>
      ) : (
        <ol className="jv-timeline">
          {activity.map((a) => (
            <li key={a.id} className={`jv-timeline-item is-${a.action.toLowerCase()}`}>
              <span className="jv-timeline-dot" aria-hidden="true" />
              <span className="jv-timeline-text">
                <strong>{a.label}</strong>
                <small>{a.user}</small>
              </span>
              <time className="jv-timeline-time" dateTime={new Date(a.at).toISOString()}>{formatStamp(a.at)}</time>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

export function JvRelatedTransactions({ insight, onOpen }) {
  const related = relatedFromDetail(insight?.detail);
  return (
    <Panel icon={Link2} title="Related Transactions" testid="jv-related">
      {insight?.status === "loading" ? (
        <p className="jv-panel-empty" role="status">Loading...</p>
      ) : related.length === 0 ? (
        <p className="jv-panel-empty jv-panel-center">No related transactions found.</p>
      ) : (
        <ul className="jv-related">
          {related.map((r) => (
            <li key={r.key}>
              <span>{r.label}</span>
              {r.jvId && onOpen ? (
                <button type="button" className="jv-link" onClick={() => onOpen(r.jvId)}>{r.voucher}</button>
              ) : (
                <strong>{r.voucher}</strong>
              )}
              {r.date ? <small>{displayDate(r.date)}</small> : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
