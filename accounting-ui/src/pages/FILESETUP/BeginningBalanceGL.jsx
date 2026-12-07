import { useEffect, useMemo, useRef, useState } from "react";
import BeginningBalanceImportModal from "../../components/BeginningBalanceImportModal";
import BeginningBalanceBranchField from "../../components/BeginningBalanceBranchField";
import useAuthorizedBranches from "../../hooks/useAuthorizedBranches";
import { useActiveBranch } from "../../context/ActiveBranchContext";
import { defaultFormBranch } from "../../utils/activeBranch.mjs";
import { branchFieldMode, defaultTransactionBranch } from "../TRANSACTIONS/transactionBranch.mjs";
// Phase C2.3: app-wide base button/label/input styles (formerly inside
// BeginningBalanceGL.css). Must stay imported immediately before this page's
// stylesheet - that is the cascade position they have always had.
import "../../styles/baseControls.css";
import "./BeginningBalanceGL.css";
// Phase C2.2c: the company the balances belong to (multi-company users pick it).
import useTransactionCompanyScope from "../TRANSACTIONS/useTransactionCompanyScope";
import TransactionCompanyPicker from "../TRANSACTIONS/TransactionCompanyPicker";
import { withCompanyParam, isStaleForCompany } from "../TRANSACTIONS/transactionCompany.mjs";

const API_BASE = import.meta.env.VITE_API_URL || "";

function authHeaders() {
  const token = localStorage.getItem("token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const emptyEntry = {
  id: null,
  project: "MNL",
  dept: "OPS",
  code: "",
  title: "",
  otherDebit: "",
  otherCredit: "",
  debitBased: "",
  creditBased: "",
  debitOrigCurr: "",
  creditOrigCurr: "",
  // Checkpoint 3D: per-row currency (a GL beginning balance batch can mix
  // currencies - section 4). currencyId defaults to the base currency once
  // loaded, so a PHP-only user never has to think about this.
  currencyId: "",
  isManualRate: false,
  exchangeRate: "",
  rateDate: "",
};

export default function BeginningBalance() {
  const [header, setHeader] = useState({
    filterCode: "NON",
    date: "2023-09-30",
    currency: "PHP",
    currencyName: "PHILIPPINE PESO",
  });

  const [rows, setRows] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [entry, setEntry] = useState(emptyEntry);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [currencyOptions, setCurrencyOptions] = useState([]);
  const [baseCurrency, setBaseCurrency] = useState(null);
  // Multi-Branch Phase C-3: the branch these balances belong to.
  // Phase C2.2c: every company-scoped request names the company the page works in
  // (header company -> remembered -> first allowed); a multi-company user used to
  // send none (400 / 500 and blocking alerts). The server re-checks access.
  const scope = useTransactionCompanyScope(true, { storageKey: "astrea_fs_company" });
  const companyId = scope.companyId || null;
  const currentCompanyRef = useRef(null);
  const branchState = useAuthorizedBranches(companyId || undefined, { skip: !companyId });
  // the previous company's branches are never offered while the new list loads
  const userBranches = isStaleForCompany(branchState.forCompanyId, companyId) ? [] : branchState.branches;
  // System-wide Active Branch: a new balance defaults to the active branch.
  const activeBranch = useActiveBranch();
  const [branchId, setBranchId] = useState("");
  const [branchError, setBranchError] = useState("");
  useEffect(() => {
    setBranchId((current) => current || defaultFormBranch(activeBranch.value, userBranches) || defaultTransactionBranch(userBranches));
  }, [userBranches, activeBranch.value]);
  const branchQuery = branchId ? `&branchId=${encodeURIComponent(branchId)}` : "";

  useEffect(() => {
    if (!companyId) return;
    const forCompany = companyId;
    const switched = currentCompanyRef.current !== null && currentCompanyRef.current !== forCompany;
    currentCompanyRef.current = forCompany;
    if (switched) {
      // nothing entered for the previous company is carried over (switching is blocked while rows exist)
      setBranchId("");
      setBranchError("");
      setEntry(emptyEntry);
      setCurrencyOptions([]);
      setBaseCurrency(null);
    }
    (async () => {
      try {
        const res = await fetch(withCompanyParam(`${API_BASE}/api/currencies`, forCompany), { headers: authHeaders() });
        const data = await res.json();
        if (currentCompanyRef.current !== forCompany) return; // a reply for a previous company is dropped
        if (!res.ok) return;
        const active = Array.isArray(data) ? data.filter((c) => c.isActive) : [];
        setCurrencyOptions(active);
        const base = active.find((c) => c.isBaseCurrency) || null;
        setBaseCurrency(base);
        setEntry((prev) => ({ ...prev, currencyId: prev.currencyId || (base ? String(base.id) : "") }));
      } catch (err) {
        console.error("LOAD CURRENCIES ERROR:", err);
      }
    })();
  }, [companyId]);

  const selectedRow = rows.find((row) => row.id === selectedId);
  const isForeignEntry = entry.currencyId && baseCurrency && String(entry.currencyId) !== String(baseCurrency.id);

  const totals = useMemo(() => {
    return rows.reduce(
      (sum, row) => ({
        debit: sum.debit + Number(row.debitBased || 0),
        credit: sum.credit + Number(row.creditBased || 0),
      }),
      { debit: 0, credit: 0 }
    );
  }, [rows]);

  function formatAmount(value) {
    return Number(value || 0).toLocaleString("en-PH", {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    });
  }

  function handleEntryChange(field, value) {
    setEntry((prev) => ({
      ...prev,
      [field]: value,
      ...(field === "otherDebit"
        ? {
            debitBased: value,
            debitOrigCurr: value,
            otherCredit: "",
            creditBased: "",
            creditOrigCurr: "",
          }
        : {}),
      ...(field === "otherCredit"
        ? {
            creditBased: value,
            creditOrigCurr: value,
            otherDebit: "",
            debitBased: "",
            debitOrigCurr: "",
          }
        : {}),
    }));
  }

  function insertEntry() {
    setEntry({ ...emptyEntry, currencyId: baseCurrency ? String(baseCurrency.id) : "" });
    setEditing(true);
    setSelectedId(null);
  }

  function editEntry() {
    if (!selectedRow) {
      alert("Please select a row to edit.");
      return;
    }

    setEntry(selectedRow);
    setEditing(true);
  }

  function removeEntry() {
    if (!selectedRow) {
      alert("Please select a row to remove.");
      return;
    }

    if (!confirm("Remove selected beginning balance?")) return;

    setRows((prev) => prev.filter((row) => row.id !== selectedId));
    setSelectedId(null);
    setEntry(emptyEntry);
  }

  function saveEntry() {
    if (!entry.code.trim()) return alert("Account code is required.");
    if (!entry.title.trim()) return alert("Account title is required.");

    const debit = Number(entry.otherDebit || 0);
    const credit = Number(entry.otherCredit || 0);

    if (debit <= 0 && credit <= 0) {
      return alert("Enter either debit or credit amount.");
    }

    if (debit > 0 && credit > 0) {
      return alert("Debit and credit cannot both have amount.");
    }

    if (isForeignEntry && (!entry.exchangeRate || Number(entry.exchangeRate) <= 0)) {
      return alert("Opening Exchange Rate is required for a foreign currency entry.");
    }

    const finalEntry = { ...entry, isManualRate: isForeignEntry };

    if (finalEntry.id) {
      setRows((prev) =>
        prev.map((row) => (row.id === finalEntry.id ? finalEntry : row))
      );
    } else {
      const newRow = {
        ...finalEntry,
        id: crypto.randomUUID(),
      };

      setRows((prev) => [...prev, newRow]);
      setSelectedId(newRow.id);
    }

    setEditing(false);
    setEntry(emptyEntry);
  }

  function cancelEntry() {
    setEditing(false);
    setEntry(emptyEntry);
  }

  async function saveAll() {
    if (saving) return;
    if (rows.length === 0) return alert("Add at least one entry before saving.");
    if (branchFieldMode(userBranches) === "choose" && !branchId) {
      setBranchError("Select the branch this beginning balance belongs to.");
      return;
    }
    setBranchError("");

    setSaving(true);

    try {
      const res = await fetch(`${API_BASE}/api/gl-beginning-balances`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        credentials: "include",
        body: JSON.stringify({ header: { ...header, branchId: branchId ? Number(branchId) : undefined, ...(companyId ? { companyId: Number(companyId) } : {}) }, rows }),
      });

      const data = await res.json();

      if (!res.ok) {
        if (/^(BRANCH_|ACCOUNT_BRANCH|ACCOUNT_NOT_FOUND)/.test(data.code || "")) {
          setBranchError(data.message || "This branch cannot be used.");
          return;
        }
        alert(data.message || "Failed to save GL beginning balance");
        return;
      }

      alert(data.message || "GL beginning balance saved successfully");
      setRows([]);
      setSelectedId(null);
      setEntry(emptyEntry);
    } catch (error) {
      console.error("SAVE GL BB ERROR:", error);
      alert("Unable to connect to server.");
    } finally {
      setSaving(false);
    }
  }

  function handleImported() {
    setShowImportModal(false);
  }

  async function downloadTemplate() {
    try {
      if (branchFieldMode(userBranches) === "choose" && !branchId) {
        setBranchError("Select the branch this beginning balance belongs to.");
        return;
      }
      const res = await fetch(withCompanyParam(`${API_BASE}/api/beginning-balances/gl/template?format=xlsx${branchQuery}`, companyId), {
        credentials: "include",
        headers: authHeaders(),
      });

      if (!res.ok) {
        alert("Failed to generate template");
        return;
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "GL_Beginning_Balance_Template.xlsx";
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("DOWNLOAD GL BB TEMPLATE ERROR:", error);
      alert("Unable to download template.");
    }
  }

  return (
    <div className="glbb-page">
      <div className="glbb-card">
        <div className="glbb-header">
          <div>
            <h1>GL Beginning Balance</h1>
            <p>Manage opening general ledger balances before live transactions.</p>
            {/* Phase C2.2c: multi-company users only; locked while entries are unsaved */}
            <TransactionCompanyPicker scope={scope} disabled={saving || editing || rows.length > 0} />
          </div>

          <div className="glbb-header-actions">
            <button onClick={insertEntry}>+ Add Entry</button>
            <button onClick={saveAll} className="primary" disabled={saving}>
              {saving ? "Saving..." : "Save"}
            </button>
            <button onClick={downloadTemplate}>Download Template</button>
            <button onClick={() => {
              if (branchFieldMode(userBranches) === "choose" && !branchId) {
                setBranchError("Select the branch this beginning balance belongs to.");
                return;
              }
              setShowImportModal(true);
            }}>Import File</button>
          </div>
        </div>

        <div className="glbb-info-grid">
          <BeginningBalanceBranchField
            branches={userBranches}
            value={branchId}
            onChange={(v) => { setBranchId(v); setBranchError(""); }}
            error={branchError}
            id="glbb-branch"
          />

          <div>
            <label>Filter Code</label>
            <input
              value={header.filterCode}
              onChange={(e) =>
                setHeader({ ...header, filterCode: e.target.value })
              }
            />
          </div>

          <div>
            <label>Date</label>
            <input
              type="date"
              value={header.date}
              onChange={(e) => setHeader({ ...header, date: e.target.value })}
            />
          </div>

          <div>
            <label>Currency</label>
            <input
              value={header.currency}
              onChange={(e) =>
                setHeader({ ...header, currency: e.target.value })
              }
            />
          </div>

          <div>
            <label>Currency Name</label>
            <input
              value={header.currencyName}
              onChange={(e) =>
                setHeader({ ...header, currencyName: e.target.value })
              }
            />
          </div>
        </div>
      </div>

      <div className="glbb-card">
        <div className="glbb-section-title">
          <h2>Beginning Balance Entries</h2>

          <div className="glbb-actions">
            <button onClick={insertEntry}>Insert</button>
            <button onClick={editEntry}>Edit</button>
            <button onClick={removeEntry} className="danger">Remove</button>
          </div>
        </div>

        <div className="glbb-table-wrap">
          <table className="glbb-table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Title</th>
                <th>Project</th>
                <th>Dept</th>
                <th>Currency</th>
                <th>Foreign Debit</th>
                <th>Foreign Credit</th>
                <th>Debit Based</th>
                <th>Credit Based</th>
              </tr>
            </thead>

            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan="9" className="empty">
                    No beginning balance entries yet.
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const rowCurrency = currencyOptions.find((c) => String(c.id) === String(row.currencyId));
                  return (
                    <tr
                      key={row.id}
                      onClick={() => setSelectedId(row.id)}
                      className={selectedId === row.id ? "selected" : ""}
                    >
                      <td>{row.code}</td>
                      <td>{row.title}</td>
                      <td>{row.project}</td>
                      <td>{row.dept}</td>
                      <td>{rowCurrency?.currencyCode || baseCurrency?.currencyCode || "PHP"}</td>
                      <td className="amount">{formatAmount(row.otherDebit)}</td>
                      <td className="amount">{formatAmount(row.otherCredit)}</td>
                      <td className="amount">{formatAmount(row.debitBased)}</td>
                      <td className="amount">{formatAmount(row.creditBased)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>

            <tfoot>
              <tr>
                <td colSpan="6">Totals</td>
                <td className="amount">₱ {formatAmount(totals.debit)}</td>
                <td className="amount">₱ {formatAmount(totals.credit)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div className="glbb-card">
        <h2>{editing ? "Entry Form" : "Selected Entry Details"}</h2>

        {editing ? (
          <>
            <div className="glbb-form-grid">
              <div>
                <label>Project</label>
                <input
                  value={entry.project}
                  onChange={(e) => handleEntryChange("project", e.target.value)}
                />
              </div>

              <div>
                <label>Dept</label>
                <input
                  value={entry.dept}
                  onChange={(e) => handleEntryChange("dept", e.target.value)}
                />
              </div>

              <div>
                <label>Account Code</label>
                <input
                  value={entry.code}
                  onChange={(e) => handleEntryChange("code", e.target.value)}
                  placeholder="101001"
                />
              </div>

              <div>
                <label>Account Title</label>
                <input
                  value={entry.title}
                  onChange={(e) => handleEntryChange("title", e.target.value)}
                  placeholder="PETTY CASH FUND"
                />
              </div>

              <div>
                <label>Currency</label>
                <select
                  value={entry.currencyId}
                  onChange={(e) => handleEntryChange("currencyId", e.target.value)}
                >
                  {currencyOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.currencySymbol} {c.currencyCode}{c.isBaseCurrency ? " (Base)" : ""}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label>{isForeignEntry ? "Foreign Debit" : "Debit"}</label>
                <input
                  type="number"
                  value={entry.otherDebit}
                  onChange={(e) =>
                    handleEntryChange("otherDebit", e.target.value)
                  }
                  placeholder="0.0000"
                />
              </div>

              <div>
                <label>{isForeignEntry ? "Foreign Credit" : "Credit"}</label>
                <input
                  type="number"
                  value={entry.otherCredit}
                  onChange={(e) =>
                    handleEntryChange("otherCredit", e.target.value)
                  }
                  placeholder="0.0000"
                />
              </div>

              {isForeignEntry && (
                <>
                  <div>
                    <label>Opening Exchange Rate</label>
                    <input
                      type="number"
                      step="0.000001"
                      value={entry.exchangeRate}
                      onChange={(e) => handleEntryChange("exchangeRate", e.target.value)}
                      placeholder="e.g. 56.50"
                    />
                  </div>
                  <div>
                    <label>Rate Date</label>
                    <input
                      type="date"
                      value={entry.rateDate}
                      onChange={(e) => handleEntryChange("rateDate", e.target.value)}
                    />
                  </div>
                  <div>
                    <label>Base Equivalent</label>
                    <input
                      readOnly
                      value={
                        entry.exchangeRate
                          ? formatAmount((Number(entry.otherDebit || entry.otherCredit) || 0) * Number(entry.exchangeRate))
                          : "-"
                      }
                    />
                  </div>
                </>
              )}
            </div>

            <div className="glbb-footer-actions">
              <button onClick={cancelEntry}>Cancel</button>
              <button onClick={saveEntry} className="primary">
                Save Entry
              </button>
            </div>
          </>
        ) : selectedRow ? (
          <div className="glbb-detail-grid">
            <div><span>Project</span><strong>{selectedRow.project}</strong></div>
            <div><span>Dept</span><strong>{selectedRow.dept}</strong></div>
            <div><span>Code</span><strong>{selectedRow.code}</strong></div>
            <div><span>Title</span><strong>{selectedRow.title}</strong></div>
            <div><span>Debit</span><strong>{formatAmount(selectedRow.otherDebit)}</strong></div>
            <div><span>Credit</span><strong>{formatAmount(selectedRow.otherCredit)}</strong></div>
            <div><span>Debit Based</span><strong>{formatAmount(selectedRow.debitBased)}</strong></div>
            <div><span>Credit Based</span><strong>{formatAmount(selectedRow.creditBased)}</strong></div>
            <div><span>Debit Orig Curr</span><strong>{formatAmount(selectedRow.debitOrigCurr)}</strong></div>
            <div><span>Credit Orig Curr</span><strong>{formatAmount(selectedRow.creditOrigCurr)}</strong></div>
          </div>
        ) : (
          <p className="glbb-muted">Select an entry from the table or click Add Entry.</p>
        )}
      </div>

      <BeginningBalanceImportModal
        open={showImportModal}
        module="gl"
        branchId={branchId}
        companyId={companyId || undefined}
        onClose={() => setShowImportModal(false)}
        onImported={handleImported}
      />
    </div>
  );
}