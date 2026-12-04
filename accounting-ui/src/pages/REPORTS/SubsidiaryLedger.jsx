import { useEffect, useMemo, useState } from "react";
import ReportPeriodFilter, { ReportPeriodLabel } from "./ReportPeriodFilter.jsx";
import useReportPeriod from "./useReportPeriod.js";
import { periodCsvRows, reportCsvFilename } from "./reportPeriod.mjs";
import "./AccountAnalysis.css";
import { downloadCsv } from "./reportCsv";
import { activePartiesForLedger } from "../../utils/partyFilter.mjs";

const API_URL = import.meta.env.VITE_API_URL || "";

function authHeaders() {
  const token = localStorage.getItem("token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export default function SubsidiaryLedger() {
  const [ledgerType, setLedgerType] = useState("AR");
  const period = useReportPeriod({ defaultFrom: "2026-01-01", defaultTo: new Date().toISOString().slice(0, 10) });
  const { toDate } = period;
  const [parties, setParties] = useState([]);
  const [partyId, setPartyId] = useState("");
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [generated, setGenerated] = useState(false);
  // Generation failure message (replaces a native alert) - shown above the report.
  const [reportError, setReportError] = useState("");
  // Inline validation message (replaces a native alert) - shown above the report, announced by screen readers.
  const [validationError, setValidationError] = useState("");

  useEffect(() => {
    loadParties();
  }, []);

  useEffect(() => {
    setPartyId("");
    setRows([]);
    setGenerated(false);
  }, [ledgerType]);

  async function loadParties() {
    try {
      const res = await fetch(`${API_URL}/api/genlib`, { headers: authHeaders() });
      const data = await res.json();
      setParties(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error("Failed to load General Libraries:", err);
    }
  }

  // ALAS hotfix: AR lists every type except SUPPLIER, AP every type except CUSTOMER
  const filteredParties = useMemo(
    () => activePartiesForLedger(parties, ledgerType === "AR" ? "AR" : "AP"),
    [parties, ledgerType]
  );

  const selectedParty = filteredParties.find((p) => String(p.id) === String(partyId));

  const totals = useMemo(() => {
    const debit = rows.reduce((sum, row) => sum + Number(row.debit || 0), 0);
    const credit = rows.reduce((sum, row) => sum + Number(row.credit || 0), 0);
    const endingBalance = rows.length ? Number(rows[rows.length - 1].running_balance || 0) : 0;
    return { debit, credit, endingBalance };
  }, [rows]);

  const formatMoney = (amount) =>
    Number(amount || 0).toLocaleString("en-PH", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  function exportCSV() {
    if (!rows.length) {
      alert("Please generate the report first.");
      return;
    }
    const meta = [
      [`${ledgerType} SUBSIDIARY LEDGER`],
      [`${selectedParty?.code || ""} - ${selectedParty?.name || ""}`],
      ...periodCsvRows(period.applied),
      [],
    ];
    const header = ["DATE", "SOURCE", "DOC REF", "PARTICULARS", "DEBIT", "CREDIT", "RUNNING BALANCE"];
    const body = rows.map((r) => [
      r.transaction_date,
      r.source_type,
      r.reference_no,
      r.particulars,
      Number(r.debit || 0) > 0 ? Number(r.debit).toFixed(2) : "",
      Number(r.credit || 0) > 0 ? Number(r.credit).toFixed(2) : "",
      Number(r.running_balance || 0).toFixed(2),
    ]);
    const totalRow = [
      "", "", "", "TOTAL",
      totals.debit.toFixed(2),
      totals.credit.toFixed(2),
      totals.endingBalance.toFixed(2),
    ];
    downloadCsv(
      reportCsvFilename("Subsidiary_Ledger", period.applied, ledgerType, selectedParty?.code || partyId),
      [...meta, header, ...body, totalRow]
    );
  }

  async function generateReport() {
    const applied = period.apply();
    if (!applied) return;
    if (!partyId) {
      setValidationError(`Please select a ${ledgerType === "AR" ? "customer" : "supplier"} first.`);
      return;
    }
    setValidationError("");

    setReportError("");
    setLoading(true);

    try {
      const res = await fetch(
        `${API_URL}/api/reports/subsidiary-ledger?type=${ledgerType}&partyId=${partyId}&${new URLSearchParams(applied.params)}`,
        { credentials: "include", headers: authHeaders() }
      );

      if (!res.ok) {
        const failBody = await res.json().catch(() => ({}));
        throw Object.assign(new Error("Failed to generate subsidiary ledger"), { userMessage: res.status === 400 || res.status === 403 ? failBody?.message : null });
      }

      const data = await res.json();
      setRows(Array.isArray(data) ? data : []);
      setGenerated(true);
    } catch (err) {
      console.error(err);
      setReportError(err.userMessage || "Failed to generate Subsidiary Ledger. Please check backend/server.");
      setRows([]);
      setGenerated(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="aa-page">
      <div className="aa-header">
        <h1>Subsidiary Ledger</h1>
      </div>

      <div className="aa-filters">
        <h2>Report Filters</h2>

        <div className="aa-filter-grid">
          <div>
            <label htmlFor="sl-ledger">Ledger</label>
            <select id="sl-ledger" value={ledgerType} onChange={(e) => setLedgerType(e.target.value)}>
              <option value="AR">Accounts Receivable (AR)</option>
              <option value="AP">Accounts Payable (AP)</option>
            </select>
          </div>

          <ReportPeriodFilter period={period} idPrefix="sl" />

          <div>
            <label htmlFor="sl-party">{ledgerType === "AR" ? "Customer" : "Supplier"}</label>
            <select id="sl-party" value={partyId} onChange={(e) => setPartyId(e.target.value)}>
              <option value="">Select {ledgerType === "AR" ? "Customer" : "Supplier"}</option>
              {filteredParties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} - {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="aa-actions">
          <button className="primary" onClick={generateReport} disabled={loading}>
            {loading ? "Generating..." : "Generate Report"}
          </button>

          <button
            className="secondary"
            onClick={() => {
              setRows([]);
              setGenerated(false);
            }}
          >
            Clear
          </button>

          <button className="dark" onClick={() => window.print()}>
            Export PDF
          </button>

          <button className="dark" onClick={exportCSV}>
            Export CSV
          </button>
        </div>

        {validationError ? (
          <p className="aa-error" role="alert" id="sl-validation">
            {validationError}
          </p>
        ) : null}
      </div>

      {reportError ? (
        <div className="aa-error" role="alert" id="sl-error">
          {reportError}
        </div>
      ) : null}

      {generated && (
        <div className="aa-report-card">
          <div className="aa-report-title">
            <h2>{ledgerType} SUBSIDIARY LEDGER</h2>
            <h3>{selectedParty?.code} - {selectedParty?.name}</h3>
            <ReportPeriodLabel period={period.applied} />
          </div>

          <table className="aa-table">
            <thead>
              <tr>
                <th>DATE</th>
                <th>SOURCE</th>
                <th>DOC REF</th>
                <th>PARTICULARS</th>
                <th>DEBIT</th>
                <th>CREDIT</th>
                <th>BALANCE</th>
              </tr>
            </thead>

            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan="7" className="empty">No data found.</td>
                </tr>
              ) : (
                rows.map((row, index) => (
                  <tr key={index}>
                    <td>{row.transaction_date}</td>
                    <td>{row.source_type}</td>
                    <td>{row.reference_no}</td>
                    <td>{row.particulars}</td>
                    <td className="amount">{Number(row.debit) > 0 ? formatMoney(row.debit) : ""}</td>
                    <td className="amount">{Number(row.credit) > 0 ? formatMoney(row.credit) : ""}</td>
                    <td className="amount">{formatMoney(row.running_balance)}</td>
                  </tr>
                ))
              )}
            </tbody>

            <tfoot>
              <tr>
                <td colSpan="4" style={{ textAlign: "center" }}>TOTAL</td>
                <td className="amount">{formatMoney(totals.debit)}</td>
                <td className="amount">{formatMoney(totals.credit)}</td>
                <td className="amount">{formatMoney(totals.endingBalance)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
