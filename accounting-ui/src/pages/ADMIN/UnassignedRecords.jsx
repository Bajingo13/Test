import { useCallback, useEffect, useMemo, useState } from "react";
import { authHeaders } from "../../utils/authSession";
import "./AccessRestrictions.css";

const API_URL = import.meta.env.VITE_API_URL || "";

// AB-RELEASE-04E (FS-11): SUPER_ADMIN "Unassigned Records" - fixed assets and
// prepaid expenses that have no owning company. They appear ONLY here (every
// company list and report excludes them) until an owner is assigned.
//
// Category (server-side, deterministic): A single company, B branch-specific chart
// evidence - both come with a proposal; C ambiguous, D orphan account code - the
// Super Admin decides after review. Assigning needs an explicit confirmation and
// is logged (who, when, old -> new owner) on the server.
const CATEGORY = {
  A: "A - only one company exists",
  B: "B - account codes belong to one company's branch",
  C: "C - ambiguous: review needed",
  D: "D - account code not found: review needed",
};
const TABLE_LABEL = { fixed_assets: "Fixed asset", prepaid_accounts: "Prepaid expense" };
const money = (v) => Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function UnassignedRecords() {
  const [state, setState] = useState({ status: "loading", data: null, message: "" });
  const [choice, setChoice] = useState({}); // key -> { companyId, branchId }
  const [confirming, setConfirming] = useState(null); // record awaiting confirmation
  const [reviewed, setReviewed] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, status: "loading" }));
    try {
      const res = await fetch(`${API_URL}/api/admin/unassigned-records`, { credentials: "include", headers: authHeaders() });
      const body = await res.json().catch(() => ({}));
      if (res.status === 403) return setState({ status: "denied", data: null, message: body.message || "" });
      if (!res.ok) return setState({ status: "error", data: null, message: body.message || "Unable to load unassigned records." });
      setState({ status: "ready", data: body, message: "" });
      const next = {};
      for (const r of body.records || []) {
        next[`${r.table}:${r.id}`] = r.proposal ? { companyId: String(r.proposal.companyId), branchId: r.proposal.branchId ? String(r.proposal.branchId) : "" } : { companyId: "", branchId: "" };
      }
      setChoice(next);
    } catch {
      setState({ status: "error", data: null, message: "Unable to connect to the server." });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const companies = useMemo(() => state.data?.companies || [], [state.data]);
  const companyName = (id) => companies.find((c) => String(c.id) === String(id))?.name || "";
  const branchesOf = (id) => companies.find((c) => String(c.id) === String(id))?.branches || [];

  function openConfirm(r) {
    setNotice(null);
    setReviewed(false);
    setReason("");
    setConfirming(r);
  }

  async function assign() {
    const key = `${confirming.table}:${confirming.id}`;
    const c = choice[key] || {};
    setBusy(true);
    try {
      const res = await fetch(`${API_URL}/api/admin/unassigned-records/assign`, {
        method: "POST",
        credentials: "include",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ table: confirming.table, id: confirming.id, companyId: Number(c.companyId), branchId: c.branchId ? Number(c.branchId) : null, confirm: true, reason: reason.trim() || null }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ tone: "error", text: body.message || "The assignment was refused." });
      } else {
        setNotice({ tone: "ok", text: `${TABLE_LABEL[confirming.table]} ${confirming.code || `#${confirming.id}`} now belongs to ${companyName(c.companyId)}.` });
        setConfirming(null);
        await load();
      }
    } catch {
      setNotice({ tone: "error", text: "Unable to connect to the server." });
    } finally {
      setBusy(false);
    }
  }

  if (state.status === "loading" && !state.data) return <div className="ar-page"><p className="ar-muted">Loading...</p></div>;
  if (state.status === "denied") {
    return (
      <div className="ar-page">
        <div className="ar-card">
          <h2>Unassigned Records</h2>
          <div className="ar-error-banner">Only the Super Admin can review and assign unassigned records.</div>
        </div>
      </div>
    );
  }

  const records = state.data?.records || [];
  const counts = state.data?.counts || { A: 0, B: 0, C: 0, D: 0 };
  const sel = confirming ? choice[`${confirming.table}:${confirming.id}`] || {} : {};

  return (
    <div className="ar-page" data-testid="unassigned-records">
      <h1>Unassigned Records</h1>
      <p className="ar-intro">
        Fixed assets and prepaid expenses that have no owning company. They are hidden from every company list and report until an owner is
        assigned here. Choose the owner only after reviewing the record; every assignment is logged.
      </p>
      {state.status === "error" ? <div className="ar-error-banner">{state.message}</div> : null}
      {notice ? <div className={notice.tone === "ok" ? "ar-muted" : "ar-error-banner"} role={notice.tone === "ok" ? "status" : "alert"}>{notice.text}</div> : null}

      <div className="ar-card">
        <h2>
          {records.length} unassigned record{records.length === 1 ? "" : "s"}
          <span className="ar-muted" style={{ fontWeight: 400, marginLeft: 12 }}>A {counts.A} · B {counts.B} · C {counts.C} · D {counts.D}</span>
        </h2>
        {!records.length ? (
          <p className="ar-muted">No unassigned records.</p>
        ) : (
          <div className="ar-table-wrap">
            <table className="ar-table">
              <thead>
                <tr>
                  <th>Type</th><th>Code</th><th>Name</th><th>Amount</th><th>Evidence</th><th>Company</th><th>Branch</th><th />
                </tr>
              </thead>
              <tbody>
                {records.map((r) => {
                  const key = `${r.table}:${r.id}`;
                  const c = choice[key] || { companyId: "", branchId: "" };
                  return (
                    <tr key={key} data-testid={`unassigned-${key}`}>
                      <td>{TABLE_LABEL[r.table]}</td>
                      <td>{r.code || `#${r.id}`}</td>
                      <td>{r.name}</td>
                      <td style={{ textAlign: "right" }}>{money(r.amount)}</td>
                      <td><strong>{CATEGORY[r.category]}</strong><br /><span className="ar-muted">{r.reason}</span></td>
                      <td>
                        <select aria-label={`Company for ${r.code || r.id}`} value={c.companyId} onChange={(e) => setChoice((m) => ({ ...m, [key]: { companyId: e.target.value, branchId: "" } }))}>
                          <option value="">Select a company</option>
                          {companies.map((co) => <option key={co.id} value={String(co.id)}>{co.name}</option>)}
                        </select>
                      </td>
                      <td>
                        <select aria-label={`Branch for ${r.code || r.id}`} value={c.branchId} disabled={!c.companyId} onChange={(e) => setChoice((m) => ({ ...m, [key]: { ...c, branchId: e.target.value } }))}>
                          <option value="">Company level (no branch)</option>
                          {branchesOf(c.companyId).map((b) => <option key={b.id} value={String(b.id)}>{b.code} - {b.name}</option>)}
                        </select>
                      </td>
                      <td>
                        <button type="button" className="ar-btn-primary" disabled={!c.companyId || busy} onClick={() => openConfirm(r)}>Assign…</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirming ? (
        <div className="ar-card" role="alertdialog" aria-label="Confirm ownership" data-testid="unassigned-confirm">
          <h2>Confirm owner</h2>
          <p>
            {TABLE_LABEL[confirming.table]} <strong>{confirming.code || `#${confirming.id}`}</strong> ({confirming.name}) will belong to{" "}
            <strong>{companyName(sel.companyId)}</strong>
            {sel.branchId ? <> - branch <strong>{branchesOf(sel.companyId).find((b) => String(b.id) === sel.branchId)?.code}</strong></> : " (company level)"}.
            It will then appear in that company's lists and reports only.
          </p>
          <div className="ar-field">
            <label htmlFor="ur-reason">Reason (recorded)</label>
            <input id="ur-reason" value={reason} maxLength={255} onChange={(e) => setReason(e.target.value)} placeholder="e.g. confirmed with the asset register" />
          </div>
          <label style={{ display: "block", margin: "8px 0" }}>
            <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} data-testid="unassigned-reviewed" /> I reviewed this record and the company is correct.
          </label>
          <button type="button" className="ar-btn-primary" disabled={!reviewed || busy} onClick={assign} data-testid="unassigned-confirm-assign">Confirm assignment</button>{" "}
          <button type="button" className="ar-link-btn" onClick={() => setConfirming(null)} disabled={busy}>Cancel</button>
        </div>
      ) : null}
    </div>
  );
}
