import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import usePermissions from "../../hooks/usePermissions";
import useTransactionCompanyScope from "../TRANSACTIONS/useTransactionCompanyScope";
import TransactionCompanyPicker from "../TRANSACTIONS/TransactionCompanyPicker";
import { withCompanyParam } from "../TRANSACTIONS/transactionCompany.mjs";
import "./FileSetupPages.css";

const API_BASE = import.meta.env.VITE_API_URL || "";

const STATUS_OPTIONS = ["ACTIVE", "INACTIVE"];

const EMPTY_FORM = {
  id: null,
  bankCode: "",
  bankName: "",
  accountNo: "",
  accountName: "",
  status: "ACTIVE",
};

// Phase C2.5-2B (FS-10): bank configurations belong to ONE company.
//   - the page works in an explicit company (selector for multi-company users
//     and Super Admin; the server re-checks access on every request);
//   - account numbers arrive MASKED from the server ("****1234"); the full
//     number is fetched only on an explicit "Show" by a user holding
//     FILESETUP.BANK_CODES / VIEW_SENSITIVE (audited server-side) and is kept
//     only in memory for that row until hidden, the company changes or the
//     list reloads;
//   - editing never sends the masked value back as the number: the stored
//     number changes only through "Replace";
//   - nothing is synced from the Chart of Accounts automatically: "Sync from
//     Chart of Accounts" previews the changes for this company and applies
//     them only after confirmation.
export default function BankCodes() {
  const [records, setRecords] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [mode, setMode] = useState("add");
  const [replaceNumber, setReplaceNumber] = useState(false);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [listError, setListError] = useState("");
  const [revealed, setRevealed] = useState({});
  const [revealing, setRevealing] = useState(null);
  // R7-1: Accountants hold VIEW only (they need the list for the OR/CV and
  // Bank Reconciliation bank-account selectors). Sync / add / edit are
  // CONFIGURE actions, so a VIEW-only user just gets the read-only list.
  const { can, loading: permsLoading } = usePermissions();
  const canConfigure = can("FILESETUP.BANK_CODES", "CONFIGURE");
  const canReveal = can("FILESETUP.BANK_CODES", "VIEW_SENSITIVE");

  const scope = useTransactionCompanyScope(true, { storageKey: "astrea_fs_company" });
  const companyId = scope.companyId || "";
  const currentCompanyRef = useRef("");
  const requestSeq = useRef(0);

  const loadBankCodes = useCallback(async (forCompany) => {
    if (!forCompany) return;
    const seq = ++requestSeq.current;
    try {
      setLoading(true);
      setListError("");
      const res = await fetch(withCompanyParam(`${API_BASE}/api/bank-codes`, forCompany), {
        credentials: "include",
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => null);
      // a reply for a previous company (or an older request) is dropped
      if (seq !== requestSeq.current || currentCompanyRef.current !== forCompany) return;
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setRecords([]);
        setListError(data?.message || "Failed to load bank codes.");
        return;
      }
      setRecords(Array.isArray(data) ? data : []);
    } catch {
      if (seq === requestSeq.current) setListError("Unable to connect to the server.");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  // Company switch: everything shown for the previous company is cleared first.
  useEffect(() => {
    if (permsLoading || !companyId) return;
    currentCompanyRef.current = companyId;
    setRecords([]);
    setRevealed({});
    setForm({ ...EMPTY_FORM });
    setMode("add");
    setReplaceNumber(false);
    loadBankCodes(companyId);
  }, [permsLoading, companyId, loadBankCodes]);

  async function reload() {
    setRevealed({});
    await loadBankCodes(currentCompanyRef.current);
  }

  async function syncFromCoa() {
    const forCompany = currentCompanyRef.current;
    if (!forCompany) return;
    try {
      setSyncing(true);
      const previewRes = await fetch(withCompanyParam(`${API_BASE}/api/bank-codes/sync/preview`, forCompany), {
        credentials: "include",
        headers: authHeaders(),
      });
      const preview = await previewRes.json().catch(() => null);
      if (currentCompanyRef.current !== forCompany) return;
      if (!previewRes.ok) {
        if (handleAuthError(previewRes.status)) return;
        alert(preview?.message || "Failed to preview the sync from Chart of Accounts.");
        return;
      }
      const s = preview.summary || {};
      const changes = (s.create || 0) + (s.updateCode || 0) + (s.reactivate || 0) + (s.deactivate || 0);
      const lines = [
        `Sync Bank Configuration from Chart of Accounts for ${companyName(scope, forCompany)}:`,
        `  ${s.create || 0} to add`,
        `  ${s.updateCode || 0} COA code update(s)`,
        `  ${s.reactivate || 0} to reactivate`,
        `  ${s.deactivate || 0} to deactivate (no longer BANK / CASH)`,
        `  ${s.skipped || 0} skipped (needs review)`,
      ];
      if (changes === 0) {
        alert(`${lines.join("\n")}\n\nNothing to change.`);
        return;
      }
      if (!window.confirm(`${lines.join("\n")}\n\nApply these changes?`)) return;

      const res = await fetch(`${API_BASE}/api/bank-codes/sync`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ companyId: Number(forCompany) }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        alert(data?.message || "Failed to sync from Chart of Accounts.");
        return;
      }
      alert(data?.message || "Bank codes synced.");
      if (currentCompanyRef.current === forCompany) await reload();
    } catch {
      alert("Unable to connect to server.");
    } finally {
      setSyncing(false);
    }
  }

  async function revealNumber(item) {
    const forCompany = currentCompanyRef.current;
    try {
      setRevealing(item.id);
      const res = await fetch(`${API_BASE}/api/bank-codes/${item.id}/reveal`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ companyId: Number(forCompany) }),
      });
      const data = await res.json().catch(() => null);
      if (currentCompanyRef.current !== forCompany) return;
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        alert(data?.message || "Unable to show the account number.");
        return;
      }
      setRevealed((prev) => ({ ...prev, [item.id]: data?.accountNo || "" }));
    } catch {
      alert("Unable to connect to server.");
    } finally {
      setRevealing(null);
    }
  }

  function hideNumber(id) {
    setRevealed((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function handleNew() {
    setForm({ ...EMPTY_FORM });
    setMode("add");
    setReplaceNumber(false);
  }

  function handleEdit(item) {
    // the masked number is shown read-only; it is never sent back
    setForm({ ...item, accountNo: "" });
    setMode("edit");
    setReplaceNumber(false);
  }

  const editingRecord = mode === "edit" ? records.find((r) => r.id === form.id) : null;

  async function handleSave() {
    if (!form.bankCode.trim() || !form.bankName.trim()) {
      alert("Bank Code and Bank Name are required.");
      return;
    }
    const forCompany = currentCompanyRef.current;
    if (!forCompany) return;

    const payload = {
      companyId: Number(forCompany),
      bankCode: form.bankCode,
      bankName: form.bankName,
      accountName: form.accountName,
      status: form.status,
    };
    if (mode === "add") payload.accountNo = form.accountNo;
    else if (replaceNumber) {
      payload.replaceAccountNo = true;
      payload.accountNo = form.accountNo;
    }

    try {
      const url = mode === "add" ? `${API_BASE}/api/bank-codes` : `${API_BASE}/api/bank-codes/${form.id}`;
      const res = await fetch(url, {
        method: mode === "add" ? "POST" : "PUT",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        alert(data?.message || "Failed to save bank code.");
        return;
      }
      alert(data?.message || "Bank code saved successfully.");
      handleNew();
      if (currentCompanyRef.current === forCompany) await reload();
    } catch {
      alert("Unable to save bank code.");
    }
  }

  const sortedRecords = useMemo(
    () => [...records].sort((a, b) => (a.bankCode || "").localeCompare(b.bankCode || "")),
    [records]
  );

  const colSpan = canConfigure ? 7 : 6;
  const scopeBlocked = scope.status === "error";

  return (
    <div className="fs-page bank-codes-page">
      <div className="fs-header">
        <div className="bank-codes-heading">
          <h1>Bank Codes</h1>
          <p>
            Maintain this company&apos;s bank accounts &mdash; used for receipts, vouchers, deposits and Bank
            Reconciliation. Use &ldquo;Sync from Chart of Accounts&rdquo; to add accounts tagged &ldquo;BANK / CASH&rdquo;.
          </p>
          <TransactionCompanyPicker scope={scope} disabled={syncing || mode === "edit"} />
        </div>
        {canConfigure ? (
        <div style={{ display: "flex", gap: "10px" }}>
          <button className="fs-btn" onClick={syncFromCoa} disabled={syncing || !companyId}>
            {syncing ? "Syncing..." : "Sync from Chart of Accounts"}
          </button>
          <button className="fs-btn primary" onClick={handleNew} disabled={!companyId}>
            + Add Bank
          </button>
        </div>
        ) : null}
      </div>

      <div className="fs-card">
        <table className="fs-table">
          <thead>
            <tr>
              <th>Bank Code</th>
              <th>Bank Name</th>
              <th>Account No.</th>
              <th>Account Name</th>
              <th>Source</th>
              <th>Status</th>
              {canConfigure ? <th>Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {scopeBlocked ? (
              <tr><td colSpan={colSpan} className="fs-empty">{scope.message || "Unable to load your companies."}</td></tr>
            ) : loading || scope.status === "loading" ? (
              <tr><td colSpan={colSpan} className="fs-empty">Loading bank codes...</td></tr>
            ) : listError ? (
              <tr><td colSpan={colSpan} className="fs-empty">{listError}</td></tr>
            ) : sortedRecords.length === 0 ? (
              <tr><td colSpan={colSpan} className="fs-empty">No bank codes for this company yet.</td></tr>
            ) : (
              sortedRecords.map((item) => {
                const shown = Object.prototype.hasOwnProperty.call(revealed, item.id);
                return (
                  <tr key={item.id}>
                    <td>{item.bankCode}</td>
                    <td>{item.bankName}</td>
                    <td>
                      <span data-testid="bank-account-no">{shown ? revealed[item.id] || "-" : item.accountNo || "-"}</span>
                      {canReveal && item.accountNo ? (
                        shown ? (
                          <button className="fs-btn" style={{ marginLeft: 8 }} onClick={() => hideNumber(item.id)}>Hide</button>
                        ) : (
                          <button className="fs-btn" style={{ marginLeft: 8 }} onClick={() => revealNumber(item)} disabled={revealing === item.id}>
                            {revealing === item.id ? "..." : "Show"}
                          </button>
                        )
                      ) : null}
                    </td>
                    <td>{item.accountName}</td>
                    <td>{item.coaCode ? `COA (${item.coaCode})` : "Manual"}</td>
                    <td>{item.status}</td>
                    {canConfigure ? (
                      <td>
                        <button className="fs-btn" onClick={() => handleEdit(item)}>Edit</button>
                      </td>
                    ) : null}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {canConfigure && companyId ? (
      <div className="fs-card">
        <h2>{mode === "add" ? "Add Bank" : "Edit Bank"}</h2>
        <div className="fs-grid">
          <div className="fs-field">
            <label>Bank Code</label>
            <input
              value={form.bankCode}
              onChange={(e) => updateField("bankCode", e.target.value)}
              placeholder="BPI"
            />
          </div>

          <div className="fs-field">
            <label>Bank Name</label>
            <input
              value={form.bankName}
              onChange={(e) => updateField("bankName", e.target.value)}
              placeholder="Bank name"
            />
          </div>

          <div className="fs-field">
            <label>Account No.</label>
            {mode === "add" || replaceNumber ? (
              <input
                value={form.accountNo}
                onChange={(e) => updateField("accountNo", e.target.value)}
                placeholder={mode === "add" ? "0000-0000-0000" : "Enter the new account number"}
                autoComplete="off"
              />
            ) : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
                <input value={editingRecord?.accountNo || "-"} readOnly aria-label="Current account number (masked)" style={{ flex: 1, minWidth: 0, width: "auto" }} />
                <button type="button" className="fs-btn" style={{ flexShrink: 0 }} onClick={() => { updateField("accountNo", ""); setReplaceNumber(true); }}>
                  Replace
                </button>
              </div>
            )}
          </div>

          <div className="fs-field">
            <label>Account Name</label>
            <input
              value={form.accountName}
              onChange={(e) => updateField("accountName", e.target.value)}
              placeholder="Company name"
            />
          </div>

          <div className="fs-field">
            <label>Status</label>
            <select value={form.status} onChange={(e) => updateField("status", e.target.value)}>
              {STATUS_OPTIONS.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="fs-actions">
          <button className="fs-btn" onClick={handleNew}>Cancel</button>
          <button className="fs-btn primary" onClick={handleSave}>
            {mode === "add" ? "Save Bank" : "Update Bank"}
          </button>
        </div>
      </div>
      ) : null}
    </div>
  );
}

function companyName(scope, id) {
  const c = (scope?.companies || []).find((x) => String(x.id) === String(id));
  return c?.name || "this company";
}
