import { useEffect, useRef, useState } from "react";
import usePermissions from "../../hooks/usePermissions";
import useAuthorizedBranches from "../../hooks/useAuthorizedBranches";
import { useActiveBranch } from "../../context/ActiveBranchContext";
import { authHeaders } from "../../utils/authSession";
import "./TransactionImport.css";
// Phase C2.1: the company the import goes into (multi-company users pick it).
import useTransactionCompanyScope from "./useTransactionCompanyScope";
import TransactionCompanyPicker from "./TransactionCompanyPicker";
import { withCompanyParam, isStaleForCompany } from "./transactionCompany.mjs";

// Phase 5B.1: one import page for every importable document type.
export const IMPORT_TYPES = {
  jv: { slug: "jv", moduleKey: "TRANSACTIONS.JV", title: "Journal Voucher Import", noun: "Journal Voucher", nounPlural: "Journal Vouchers", party: null },
  apv: {
    slug: "apv", moduleKey: "TRANSACTIONS.APV", title: "Accounts Payable Voucher Import", noun: "APV", nounPlural: "APVs", party: "Supplier",
    note: "Each APV must credit an Accounts Payable account. VAT and withholding tax (EWT) are not imported yet - enter tax-bearing APVs in the APV form.",
  },
  // Phase 5B.2
  cv: {
    slug: "cv", moduleKey: "TRANSACTIONS.CV", title: "Check Voucher Import", noun: "CV", nounPlural: "CVs", party: "Supplier",
    note: "LINE rows are the CV's accounting lines; APPLY rows allocate the payment to APVs / AP beginning balances. Imported CVs settle nothing until another user posts them. Base currency only; no VAT / EWT.",
  },
  // Phase 5C.1
  invoice: {
    slug: "invoice", moduleKey: "TRANSACTIONS.INVOICE", title: "Sales Invoice Import", noun: "Invoice", nounPlural: "Invoices", party: "Customer",
    note: "One row per sales line with its VAT Code and Amount Basis - the server builds the receivable, revenue and Output VAT lines with the structured VAT entries. VAT-registered companies, base currency only; no EWT or discounts. Invoice numbers must be inside the approved serial range.",
  },
};

const API_BASE = import.meta.env.VITE_API_URL || "";

function money(v) {
  return Number(v || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Phase 5A / 5B.1 - transaction import. Upload -> server-side preview (nothing
// is saved) -> confirm (all vouchers or none, created as DRAFT). The server is
// the only authority: it re-validates everything at confirmation, refuses a
// second confirmation, and never posts. This page only reflects what it reports.
export default function TransactionImport({ type = "jv" }) {
  const T = IMPORT_TYPES[type] || IMPORT_TYPES.jv;
  const API = `${API_BASE}/api/transaction-import/${T.slug}`;
  const { can, loading: permsLoading, status: permStatus, error: permError, refetch: refetchPermissions } = usePermissions();
  // Phase C2.1: batches, preview, commit and error reports all name the
  // company (the routes refuse a multi-company user without one); the server
  // re-validates the company, the branch and every row at preview and commit.
  const scope = useTransactionCompanyScope(true);
  const companyId = scope.companyId || null;
  const branchState = useAuthorizedBranches(companyId || undefined, { skip: !companyId });
  const branchesForCompany = !isStaleForCompany(branchState.forCompanyId, companyId);
  const branches = branchesForCompany ? branchState.branches : [];
  const branchesLoaded = branchState.loaded && branchesForCompany && !!companyId;
  const { activeBranchId } = useActiveBranch();
  const [branchId, setBranchId] = useState("");
  const [file, setFile] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const commitInFlight = useRef(false);
  const inputRef = useRef(null);
  const resultRef = useRef(null);

  const allowed = can("TRANSACTIONS.IMPORT", "CREATE") && can(T.moduleKey, "CREATE");
  const activeBranches = (branches || []).filter((b) => String(b.status || "ACTIVE").toUpperCase() === "ACTIVE");

  // a company switch starts over: nothing previewed for the previous company can be confirmed
  const companyRef = useRef(null);
  useEffect(() => {
    if (!companyId) return;
    if (companyRef.current !== null && companyRef.current !== companyId) {
      setBranchId("");
      setPreview(null);
      setResult(null);
      setError("");
      setHistory([]);
    }
    companyRef.current = companyId;
  }, [companyId]);

  useEffect(() => {
    if (!branchesLoaded || branchId) return;
    if (activeBranchId && activeBranches.some((b) => Number(b.id) === Number(activeBranchId))) setBranchId(String(activeBranchId));
    else if (activeBranches.length === 1) setBranchId(String(activeBranches[0].id));
  }, [branchesLoaded, activeBranchId, companyId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function loadHistory() {
    try {
      if (!companyId) return;
      const forCompany = companyId;
      const res = await fetch(withCompanyParam(`${API}/batches`, forCompany), { credentials: "include", headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && companyRef.current === forCompany) setHistory(data.batches || []);
    } catch {
      /* history is a convenience only */
    }
  }
  useEffect(() => {
    if (allowed && companyId) loadHistory();
  }, [allowed, companyId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (result || (preview && !preview.canCommit)) resultRef.current?.focus();
  }, [result, preview]);

  function chooseFile(f) {
    setError("");
    setPreview(null);
    setResult(null);
    if (!f) return setFile(null);
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    if (!["xlsx", "csv"].includes(ext)) {
      setFile(null);
      setError(ext === "xls" ? "Legacy .xls files are not supported. Save the file as .xlsx or .csv." : "Choose an .xlsx or .csv file.");
      return;
    }
    setFile(f);
  }

  async function downloadTemplate(format) {
    setError("");
    try {
      const res = await fetch(`${API}/template?format=${format}`, { credentials: "include", headers: authHeaders() });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.message || "The template could not be downloaded.");
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `${T.slug}-import-template.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError("Unable to connect to the server.");
    }
  }

  // Phase 5A.1: the preview's problems as a CSV (built by the server, formula-safe)
  async function downloadErrors(batchId) {
    setError("");
    try {
      const res = await fetch(withCompanyParam(`${API}/batches/${batchId}/errors.csv`, companyId), { credentials: "include", headers: authHeaders() });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.message || "The error report could not be downloaded.");
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `${T.slug}-import-${batchId}-errors.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError("Unable to connect to the server.");
    }
  }

  async function runPreview() {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    setPreview(null);
    setResult(null);
    try {
      const form = new FormData();
      form.append("file", file);
      if (branchId) form.append("branchId", branchId);
      if (companyId) form.append("companyId", companyId);
      const res = await fetch(`${API}/preview`, { method: "POST", credentials: "include", headers: authHeaders(), body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setError(data.message || "The file could not be previewed.");
      setPreview(data);
      loadHistory();
    } catch {
      setError("Unable to connect to the server.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmImport() {
    if (!preview || !preview.canCommit || busy || commitInFlight.current) return;
    commitInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`${API}/commit`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ batchId: preview.batchId, ...(companyId ? { companyId } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.message || "The import could not be confirmed.");
        if (data.code === "IMPORT_BATCH_EXPIRED") setPreview(null);
        if (data.code === "IMPORT_BATCH_ALREADY_COMMITTED" || data.code === "IMPORT_BATCH_EXPIRED") loadHistory();
        return;
      }
      setResult(data);
      setPreview(null);
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
      loadHistory();
    } catch {
      setError("Unable to connect to the server. Check Recent imports before trying again.");
    } finally {
      commitInFlight.current = false;
      setBusy(false);
    }
  }

  if (permsLoading) return <div className="jvi-page"><p className="jvi-muted">Loading…</p></div>;
  // Phase C2.2a: permissions that could not be read are an error (with retry), not a denial
  if (permStatus === "error") {
    return (
      <div className="jvi-page">
        <h1 className="jvi-title">{T.title}</h1>
        <div className="jvi-banner jvi-banner--error" role="alert">
          {permError || "Unable to check your permissions."}{" "}
          <button type="button" className="jvi-link" onClick={refetchPermissions}>Retry</button>
        </div>
      </div>
    );
  }
  if (!allowed) {
    return (
      <div className="jvi-page">
        <h1 className="jvi-title">{T.title}</h1>
        <div className="jvi-banner jvi-banner--error" role="alert">
          You do not have permission to import transactions. Importing needs both {T.noun} Create and Transaction Import access - ask an administrator.
        </div>
      </div>
    );
  }

  const s = preview?.summary;
  return (
    <div className="jvi-page">
      <header className="jvi-header">
        <div>
          <h1 className="jvi-title">{T.title}</h1>
          <p className="jvi-muted">Every imported {T.noun} is saved as a <strong>Draft</strong>. Another authorized user reviews and posts it - you cannot post your own import.</p>
          {T.note && <p className="jvi-muted jvi-type-note">{T.note}</p>}
        </div>
        <div className="jvi-template">
          <span className="jvi-muted">Template:</span>
          <button type="button" className="jvi-link" onClick={() => downloadTemplate("xlsx")}>Excel (.xlsx)</button>
          <button type="button" className="jvi-link" onClick={() => downloadTemplate("csv")}>CSV</button>
        </div>
      </header>

      <section className="jvi-card" aria-labelledby="jvi-step1">
        <h2 id="jvi-step1" className="jvi-h2">1. Choose the file</h2>
        <TransactionCompanyPicker scope={scope} disabled={busy} />
        {scope.status === "error" && <div className="jvi-banner jvi-banner--error" role="alert">{scope.message}</div>}
        {activeBranches.length > 0 && (
          <label className="jvi-field">
            <span>Branch</span>
            <select value={branchId} onChange={(e) => { setBranchId(e.target.value); setPreview(null); setResult(null); }} disabled={busy}>
              <option value="">Select a branch…</option>
              {activeBranches.map((b) => (
                <option key={b.id} value={b.id}>{b.code ? `${b.code} - ${b.name}` : b.name}</option>
              ))}
            </select>
          </label>
        )}
        <div
          className={`jvi-drop${dragging ? " jvi-drop--over" : ""}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); chooseFile(e.dataTransfer.files?.[0] || null); }}
        >
          <input ref={inputRef} id="jvi-file" type="file" accept=".xlsx,.csv" className="jvi-file" onChange={(e) => chooseFile(e.target.files?.[0] || null)} disabled={busy} />
          <label htmlFor="jvi-file" className="jvi-drop-label">
            {file ? <><strong>{file.name}</strong> <span className="jvi-muted">({Math.ceil(file.size / 1024)} KB) - choose another</span></> : <>Drag an .xlsx or .csv file here, or <span className="jvi-link-text">browse</span></>}
          </label>
        </div>
        <div className="jvi-actions">
          <button type="button" className="jvi-btn jvi-btn--primary" onClick={runPreview} disabled={!file || busy || !companyId || (activeBranches.length > 1 && !branchId)}>
            {busy && !preview ? "Checking…" : "Preview"}
          </button>
        </div>
      </section>

      {error && <div className="jvi-banner jvi-banner--error" role="alert">{error}</div>}

      {result && (
        <div className="jvi-banner jvi-banner--success" role="status" tabIndex={-1} ref={resultRef}>
          <strong>{result.createdCount} Draft {T.nounPlural} created.</strong> They are waiting for another authorized user to post them.
          <ul className="jvi-created">
            {result.created.map((c) => <li key={c.id}>{c.voucherNo} <span className="jvi-muted">({c.transactionDate}, {money(c.totalDebit)})</span></li>)}
          </ul>
        </div>
      )}

      {preview && (
        <section className="jvi-card" aria-labelledby="jvi-step2">
          <h2 id="jvi-step2" className="jvi-h2">2. Review{preview.branch ? ` - branch ${preview.branch.code}` : ""}</h2>
          <div className="jvi-stats">
            <div><span>Vouchers</span><strong>{s.totalDocuments}</strong></div>
            <div><span>Ready</span><strong className="jvi-ok">{s.validDocuments}</strong></div>
            <div><span>With errors</span><strong className={s.invalidDocuments ? "jvi-bad" : ""}>{s.invalidDocuments}</strong></div>
            <div><span>Rows</span><strong>{s.totalRows}</strong></div>
            <div><span>Total debit</span><strong>{money(s.totalDebit)}</strong></div>
            <div><span>Total credit</span><strong>{money(s.totalCredit)}</strong></div>
          </div>
          {(preview.warnings || []).map((w) => <div key={w} className="jvi-banner jvi-banner--warning">{w}</div>)}
          {preview.canCommit && preview.expiresAt && (
            <p className="jvi-muted jvi-expiry">Nothing has been saved yet. This preview can be confirmed until {new Date(preview.expiresAt).toLocaleString()} ({preview.expiresInHours} hours); after that, upload the file again.</p>
          )}
          {!preview.canCommit && (
            <div className="jvi-banner jvi-banner--error" role="alert" tabIndex={-1} ref={resultRef}>
              {s.errorCount} problem(s) found. Nothing can be imported until the file is corrected - fix it and preview again.{" "}
              <button type="button" className="jvi-link" onClick={() => downloadErrors(preview.batchId)}>Download the error list (CSV)</button>
            </div>
          )}
          <div className="jvi-docs">
            {preview.documents.map((d) => (
              <details key={`${d.voucherNo}-${d.firstRow}`} className={`jvi-doc${d.status === "INVALID" ? " jvi-doc--bad" : ""}`} open={d.status === "INVALID"}>
                <summary>
                  <span className={`jvi-pill${d.status === "INVALID" ? " jvi-pill--bad" : d.warnings && d.warnings.length ? " jvi-pill--warn" : ""}`}>{d.status === "INVALID" ? "Errors" : d.warnings && d.warnings.length ? "Ready - check warnings" : "Ready"}</span>
                  <strong>{d.voucherNo || "(no voucher no)"}</strong>
                  <span className="jvi-muted">{d.transactionDate || "no date"}{T.party && (d.supplierCode || d.customerCode) ? ` · ${T.party} ${d.supplierCode || d.customerCode}${d.supplierName || d.customerName ? ` - ${d.supplierName || d.customerName}` : ""}` : ""}{d.dueDate && d.dueDate !== d.transactionDate ? ` · due ${d.dueDate}` : ""} · row {d.firstRow} · {d.lines.length} line(s)</span>
                  <span className="jvi-amount">{money(d.totalDebit)} / {money(d.totalCredit)}</span>
                </summary>
                {d.errors.length > 0 && (
                  <ul className="jvi-errors">{d.errors.map((e, i) => <li key={i}>Row {e.row} · {e.column}: {e.message}</li>)}</ul>
                )}
                {Array.isArray(d.warnings) && d.warnings.length > 0 && (
                  <ul className="jvi-warnings" aria-label="Warnings">{d.warnings.map((w, i) => <li key={i}>Row {w.row} · {w.column}: {w.message}</li>)}</ul>
                )}
                {Array.isArray(d.sales) && d.sales.length > 0 && (
                  <div className="jvi-table-wrap">
                    <table className="jvi-table">
                      <caption className="jvi-caption">Sales lines{d.vatSummary ? ` · Vatable ${money(d.vatSummary.vatable)} · Zero-rated ${money(d.vatSummary.zeroRated)} · Exempt ${money(d.vatSummary.exempt)} · VAT ${money(d.vatSummary.vat)} · Total ${money(d.vatSummary.gross)}` : ""}</caption>
                      <thead><tr><th scope="col">Row</th><th scope="col">Revenue account</th><th scope="col">VAT code</th><th scope="col">Basis</th><th scope="col" className="num">Amount</th><th scope="col" className="num">Net</th><th scope="col" className="num">VAT</th><th scope="col" className="num">Gross</th></tr></thead>
                      <tbody>
                        {d.sales.map((x) => (
                          <tr key={x.row} className={x.errors.length ? "jvi-row--bad" : ""}>
                            <td>{x.row}</td>
                            <td>{x.accountCode}
                              {x.errors.length > 0 && <ul className="jvi-errors jvi-errors--inline">{x.errors.map((e, i) => <li key={i}>{e.column}: {e.message}</li>)}</ul>}
                            </td>
                            <td>{x.vatCode}{x.treatment ? <span className="jvi-muted"> ({x.treatment})</span> : null}</td>
                            <td>{x.basis}</td>
                            <td className="num">{x.amount ? money(x.amount) : ""}</td>
                            <td className="num">{x.netAmount == null ? "" : money(x.netAmount)}</td>
                            <td className="num">{x.vatAmount == null ? "" : money(x.vatAmount)}</td>
                            <td className="num">{x.grossAmount == null ? "" : money(x.grossAmount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {Array.isArray(d.allocations) && d.allocations.length > 0 && (
                  <div className="jvi-table-wrap">
                    <table className="jvi-table">
                      <caption className="jvi-caption">Payment allocations{d.paymentMethod ? ` · ${d.paymentMethod}${d.bankCode ? ` (${d.bankCode})` : ""}` : ""}</caption>
                      <thead><tr><th scope="col">Row</th><th scope="col">Pays</th><th scope="col">Document</th><th scope="col" className="num">Open</th><th scope="col" className="num">Applied</th></tr></thead>
                      <tbody>
                        {d.allocations.map((a) => (
                          <tr key={a.row} className={a.errors.length ? "jvi-row--bad" : ""}>
                            <td>{a.row}</td>
                            <td>{a.applyTo === "AP_BEGINNING" ? "AP beginning balance" : a.applyTo || "-"}</td>
                            <td>{a.sourceRef}
                              {a.competing && <span className="jvi-pill jvi-pill--warn"> competing</span>}
                              {a.errors.length > 0 && <ul className="jvi-errors jvi-errors--inline">{a.errors.map((e, i) => <li key={i}>{e.column}: {e.message}</li>)}</ul>}
                            </td>
                            <td className="num">{a.openAmount == null ? "" : money(a.openAmount)}</td>
                            <td className="num">{a.amount ? money(a.amount) : ""}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="jvi-table-wrap">
                  <table className="jvi-table">
                    <thead><tr><th scope="col">Row</th><th scope="col">Account</th><th scope="col">Particulars</th><th scope="col">Gen Ref</th><th scope="col" className="num">Debit</th><th scope="col" className="num">Credit</th></tr></thead>
                    <tbody>
                      {(d.journalLines && d.journalLines.length ? d.journalLines.map((l, i) => ({ ...l, row: `gen-${i}`, genRef: l.vatEntry ? "VAT entry" : "", errors: [] })) : d.lines).map((l) => (
                        <tr key={l.row} className={l.errors.length ? "jvi-row--bad" : ""}>
                          <td>{l.row}</td>
                          <td>{l.accountCode}{l.accountTitle ? <span className="jvi-muted"> - {l.accountTitle}</span> : null}
                            {l.errors.length > 0 && <ul className="jvi-errors jvi-errors--inline">{l.errors.map((e, i) => <li key={i}>{e.column}: {e.message}</li>)}</ul>}
                          </td>
                          <td>{l.particulars}</td>
                          <td>{l.genRef}</td>
                          <td className="num">{l.debit ? money(l.debit) : ""}</td>
                          <td className="num">{l.credit ? money(l.credit) : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            ))}
          </div>
          <div className="jvi-actions">
            <button type="button" className="jvi-btn" onClick={() => { setPreview(null); inputRef.current?.click(); }} disabled={busy}>Choose another file</button>
            <button type="button" className="jvi-btn jvi-btn--primary" onClick={confirmImport} disabled={!preview.canCommit || busy}>
              {busy ? "Importing…" : `Import ${s.validDocuments} voucher(s) as Draft`}
            </button>
          </div>
        </section>
      )}

      <section className="jvi-card" aria-labelledby="jvi-history">
        <h2 id="jvi-history" className="jvi-h2">Recent imports</h2>
        {history.length === 0 ? <p className="jvi-muted">No JV imports yet.</p> : (
          <div className="jvi-table-wrap">
            <table className="jvi-table">
              <thead><tr><th scope="col">#</th><th scope="col">File</th><th scope="col">Branch</th><th scope="col">Status</th><th scope="col" className="num">Vouchers</th><th scope="col" className="num">Created</th><th scope="col">By</th><th scope="col">When</th></tr></thead>
              <tbody>
                {history.map((b) => (
                  <tr key={b.id}>
                    <td>{b.id}</td><td>{b.fileName}</td><td>{b.branchCode || "-"}</td>
                    <td><span className={`jvi-pill${b.status === "INVALID" ? " jvi-pill--bad" : b.status === "COMMITTED" ? " jvi-pill--ok" : ""}`}>{{ PREVIEWED: "Not confirmed", INVALID: "Had errors", EXPIRED: "Expired", COMMITTED: "Imported" }[b.status] || b.status}</span></td>
                    <td className="num">{b.totalDocuments}</td><td className="num">{b.createdCount}</td><td>{b.createdBy}</td>
                    <td>{b.committedAt || b.createdAt ? new Date(b.committedAt || b.createdAt).toLocaleString() : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
