import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import "./BankReconciliation.css";
import { useBankReconDialogs } from "../../components/BankReconDialogs.jsx";

const API_BASE = import.meta.env.VITE_API_URL || "";

function todayIso() {
  return new Date().toISOString().split("T")[0];
}

function emptySessionForm() {
  return {
    companyId: "",
    bankAccountId: "",
    periodStart: todayIso(),
    periodEnd: todayIso(),
    statementBeginningBalance: "",
    statementEndingBalance: "",
    dateToleranceDays: 3,
    amountVarianceType: "FIXED",
    amountVarianceValue: 1,
    notes: "",
  };
}

export default function BankReconciliation() {
  const navigate = useNavigate();
  // R8.4-C: in-app messages instead of notify().
  const { notify, element: dialogElement } = useBankReconDialogs();

  const [sessions, setSessions] = useState([]);
  const [bankAccounts, setBankAccounts] = useState([]);
  // Companies the user may reconcile for (server-scoped). A session belongs
  // to exactly one; the picker only appears when there is a real choice.
  const [companies, setCompanies] = useState([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [showNewForm, setShowNewForm] = useState(false);
  const [form, setForm] = useState(emptySessionForm());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    loadSessions();
    loadCompanies();
  }, []);

  // C2.5-2B (FS-10): bank accounts belong to one company - the picker lists
  // only the chosen company's accounts (masked numbers); switching company
  // clears the selection and drops replies for the previous company.
  const bankCompany = form.companyId || (companies.length === 1 ? String(companies[0].id) : "");
  const bankCompanyRef = useRef("");
  useEffect(() => {
    bankCompanyRef.current = bankCompany;
    setBankAccounts([]);
    setForm((prev) => (prev.bankAccountId ? { ...prev, bankAccountId: "" } : prev));
    if (bankCompany) loadBankAccounts(bankCompany);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bankCompany]);

  async function loadCompanies() {
    try {
      const res = await fetch(`${API_BASE}/api/companies`, {
        credentials: "include",
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data)) {
        if (handleAuthError(res.status)) return;
        return;
      }
      setCompanies(data);
    } catch (err) {
      console.error("LOAD COMPANIES ERROR:", err);
    }
  }

  async function loadSessions() {
    try {
      const res = await fetch(`${API_BASE}/api/bank-recon/sessions`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        notify(data.message || "Failed to load reconciliation sessions");
        return;
      }

      setSessions(data);
    } catch (err) {
      console.error("LOAD BANK RECON SESSIONS ERROR:", err);
    }
  }

  async function loadBankAccounts(forCompany) {
    try {
      const res = await fetch(`${API_BASE}/api/bank-codes?companyId=${encodeURIComponent(forCompany)}`, {
        credentials: "include",
        headers: authHeaders(),
      });

      const data = await res.json();
      if (bankCompanyRef.current !== forCompany) return;

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        return;
      }

      setBankAccounts(Array.isArray(data) ? data.filter((b) => b.status === "ACTIVE") : []);
    } catch (err) {
      console.error("LOAD BANK CODES ERROR:", err);
    }
  }

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();

    return sessions.filter((s) => {
      const matchesSearch =
        !q ||
        [s.companyName, s.bankName, s.bankCode, s.bankAccountNo, s.notes]
          .join(" ")
          .toLowerCase()
          .includes(q);

      const matchesStatus = statusFilter === "All" || s.status === statusFilter;

      return matchesSearch && matchesStatus;
    });
  }, [sessions, search, statusFilter]);

  function formatMoney(value) {
    return Number(value || 0).toLocaleString("en-PH", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  // R8.4-A: what this new session would open with - carried from the
  // previous finalized reconciliation of the same company + bank account,
  // or to be entered by the accountant. The server decides; this only shows it.
  const [openingInfo, setOpeningInfo] = useState(null);
  useEffect(() => {
    if (!showNewForm || !form.bankAccountId || !form.periodStart || (companies.length > 1 && !form.companyId)) {
      setOpeningInfo(null);
      return;
    }
    let cancelled = false;
    const params = new URLSearchParams({ bankAccountId: form.bankAccountId, periodStart: form.periodStart });
    if (form.companyId) params.set("companyId", form.companyId);
    fetch(`${API_BASE}/api/bank-recon/sessions/opening-balance?${params}`, { credentials: "include", headers: authHeaders() })
      .then(async (res) => {
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          handleAuthError(res.status);
          setOpeningInfo(null);
          return;
        }
        setOpeningInfo(data);
        if (data.source === "CARRIED") {
          setForm((f) => ({ ...f, statementBeginningBalance: String(data.amount) }));
        }
      })
      .catch(() => !cancelled && setOpeningInfo(null));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNewForm, form.companyId, form.bankAccountId, form.periodStart, companies.length]);

  const openingCarried = openingInfo?.source === "CARRIED";

  function openNewForm() {
    setForm({ ...emptySessionForm(), companyId: companies.length === 1 ? String(companies[0].id) : "" });
    setShowNewForm(true);
  }

  async function createSession() {
    if (companies.length > 1 && !form.companyId) {
      return notify("Select the company this reconciliation belongs to.");
    }
    if (!form.bankAccountId) return notify("Bank account is required.");
    if (!form.periodStart || !form.periodEnd) {
      return notify("Period start and end are required.");
    }
    if (new Date(form.periodEnd) < new Date(form.periodStart)) {
      return notify("Period end cannot be before period start.");
    }
    if (!openingCarried && String(form.statementBeginningBalance).trim() === "") {
      return notify("Enter the opening balance for this first reconciliation of the bank account.");
    }

    setSaving(true);

    try {
      const res = await fetch(`${API_BASE}/api/bank-recon/sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(),
        },
        credentials: "include",
        body: JSON.stringify(form),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        notify(data.message || "Failed to create reconciliation session.");
        return;
      }

      setShowNewForm(false);
      navigate(`/reports/bank-reconciliation/${data.id}`);
    } catch (err) {
      console.error("CREATE BANK RECON SESSION ERROR:", err);
      notify("Unable to connect to server.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="brc-page">
      {dialogElement}
      <div className="brc-header-card">
        <div>
          <h1>Bank Reconciliation</h1>
          <p>Reconcile bank statements against CV, OR, Invoice, and JV records.</p>
        </div>

        <div className="brc-header-actions">
          <button onClick={() => navigate("/reports/bank-reconciliation/history")} className="brc-btn">
            Statement History
          </button>
          <button onClick={() => navigate("/reports/bank-reconciliation/deposits")} className="brc-btn">
            Deposit Slips
          </button>
          <button onClick={openNewForm} className="brc-btn primary">
            + New Session
          </button>
        </div>
      </div>

      {showNewForm && (
        <div className="brc-card">
          <h2>New Reconciliation Session</h2>

          <div className="brc-grid">
            {companies.length > 1 && (
              <div>
                <label htmlFor="brc-company">Company</label>
                <select
                  id="brc-company"
                  value={form.companyId}
                  onChange={(e) => setForm({ ...form, companyId: e.target.value })}
                >
                  <option value="">Select company</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label>Bank Account</label>
              <select
                value={form.bankAccountId}
                onChange={(e) => setForm({ ...form, bankAccountId: e.target.value })}
              >
                <option value="">{bankCompany ? "Select bank account" : "Select a company first"}</option>
                {bankAccounts.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.bankCode} - {b.bankName}
                    {b.accountNo ? ` (${b.accountNo})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label>Period Start</label>
              <input
                type="date"
                value={form.periodStart}
                onChange={(e) => setForm({ ...form, periodStart: e.target.value })}
              />
            </div>

            <div>
              <label>Period End</label>
              <input
                type="date"
                value={form.periodEnd}
                onChange={(e) => setForm({ ...form, periodEnd: e.target.value })}
              />
            </div>

            <div>
              <label>{openingCarried ? "Opening Balance (carried)" : "Opening Balance (manually entered)"}</label>
              <input
                type="number"
                step="0.01"
                value={form.statementBeginningBalance}
                disabled={openingCarried}
                onChange={(e) =>
                  setForm({ ...form, statementBeginningBalance: e.target.value })
                }
                placeholder="0.00"
              />
              {openingInfo && (
                <small className="brc-opening-note" data-testid="opening-note">
                  {openingCarried
                    ? `Carried from Bank Recon — ${openingInfo.fromSession.periodStart} to ${openingInfo.fromSession.periodEnd} (session #${openingInfo.fromSession.id})${openingInfo.gapDays ? `. Gap of ${openingInfo.gapDays} day(s) since that period.` : "."}`
                    : openingInfo.reason === "PREVIOUS_NOT_FINALIZED"
                    ? `Manually entered opening balance - the previous reconciliation (session #${openingInfo.previousSession.id}, ${openingInfo.previousSession.periodStart} to ${openingInfo.previousSession.periodEnd}) is not finalized.`
                    : "Manually entered opening balance - no earlier finalized reconciliation for this bank account."}
                </small>
              )}
            </div>

            <div>
              <label>Statement Ending Balance</label>
              <input
                type="number"
                step="0.01"
                value={form.statementEndingBalance}
                onChange={(e) =>
                  setForm({ ...form, statementEndingBalance: e.target.value })
                }
                placeholder="0.00"
              />
            </div>

            <div>
              <label>Date Tolerance (days)</label>
              <input
                type="number"
                min="0"
                value={form.dateToleranceDays}
                onChange={(e) =>
                  setForm({ ...form, dateToleranceDays: e.target.value })
                }
              />
            </div>

            <div>
              <label>Amount Variance Type</label>
              <select
                value={form.amountVarianceType}
                onChange={(e) =>
                  setForm({ ...form, amountVarianceType: e.target.value })
                }
              >
                <option value="FIXED">Fixed (₱)</option>
                <option value="PERCENT">Percent (%)</option>
              </select>
            </div>

            <div>
              <label>
                Amount Variance Value
                {form.amountVarianceType === "PERCENT" ? " (%)" : " (₱)"}
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={form.amountVarianceValue}
                onChange={(e) =>
                  setForm({ ...form, amountVarianceValue: e.target.value })
                }
              />
            </div>

            <div className="brc-grid-full">
              <label>Notes</label>
              <input
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Optional"
              />
            </div>
          </div>

          <div className="brc-actions">
            <button onClick={() => setShowNewForm(false)}>Cancel</button>
            <button onClick={createSession} className="brc-btn primary" disabled={saving}>
              {saving ? "Creating..." : "Create Session"}
            </button>
          </div>
        </div>
      )}

      <div className="brc-card">
        <h2>Reconciliation Sessions</h2>

        <div className="brc-list-toolbar">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search bank, account no., or notes..."
            className="brc-search-input"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="brc-status-select"
          >
            <option value="All">All Statuses</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="FINALIZED">Finalized</option>
          </select>
        </div>

        <div className="brc-table-wrap">
          <table className="brc-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Bank Account</th>
                <th>Period</th>
                <th>Statement Beginning</th>
                <th>Statement Ending</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>

            <tbody>
              {filteredSessions.length === 0 ? (
                <tr>
                  <td colSpan="7" className="brc-empty">
                    {sessions.length === 0
                      ? "No reconciliation sessions yet."
                      : "No sessions match your search/filter."}
                  </td>
                </tr>
              ) : (
                filteredSessions.map((s) => (
                  <tr key={s.id}>
                    <td>{s.companyName || "Unassigned"}</td>
                    <td>
                      {s.bankCode} - {s.bankName}
                      {s.bankAccountNo ? ` (${s.bankAccountNo})` : ""}
                    </td>
                    <td>
                      {s.periodStart} to {s.periodEnd}
                    </td>
                    <td className="amount">₱ {formatMoney(s.statementBeginningBalance)}</td>
                    <td className="amount">₱ {formatMoney(s.statementEndingBalance)}</td>
                    <td>
                      <span className={`brc-status-badge ${s.status.toLowerCase()}`}>
                        {s.status === "IN_PROGRESS" ? "In Progress" : "Finalized"}
                      </span>
                    </td>
                    <td>
                      <button onClick={() => navigate(`/reports/bank-reconciliation/${s.id}`)}>
                        Open
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
