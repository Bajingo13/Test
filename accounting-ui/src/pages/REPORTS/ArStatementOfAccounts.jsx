import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import { downloadCsvText, typedRowsToCsv } from "./reportCsv.mjs";
import ReportExportMenu from "./ReportExportMenu.jsx";
import ReportPeriodFilter, { ReportPeriodLabel } from "./ReportPeriodFilter.jsx";
import useReportPeriod from "./useReportPeriod.js";
import { periodCsvRows, periodFileSlug } from "./reportPeriod.mjs";
import useStatementCompanyParty from "./useStatementCompanyParty.js";
import usePermissions from "../../hooks/usePermissions";
import { createRequestGuard } from "../../utils/trialBalanceCompany.mjs";
import { baseCurrencyConfig, documentLink } from "../../utils/statementLinks.mjs";
import { formatCurrency } from "../../utils/currencyFormat.js";
import "./LedgerReport.css";

// AR Statement of Accounts - fourth of the 9 "Coming Soon" reports
// identified in the technical documentation audit (reportsMenuConfig.js's
// ar-statement-of-accounts item, previously path: null).
//
// A single-customer statement (customer picker follows the exact pattern
// SubsidiaryLedger.jsx already established: GET /api/genlib, filtered
// client-side to party_type === "CUSTOMER" && status === "ACTIVE"), over a
// date range, backed by GET /api/reports/ar-statement-of-accounts. Columns:
// Date, Reference No., Type, Due Date (Invoice rows only), Particulars,
// Debit (Charge), Credit (Payment), Running Balance - plus a Beginning
// Balance row and an Ending Balance summary, all computed server-side; no
// financial math happens in this file. Negative balances (a customer credit
// position) use a plain minus sign, no parentheses, matching this report
// series' established convention.

const API_URL = import.meta.env.VITE_API_URL || "";

function formatDate(dateValue) {
  if (!dateValue) return "";
  return new Date(dateValue)
    .toLocaleDateString("en-US", { month: "long", day: "2-digit", year: "numeric" })
    .toUpperCase();
}

export default function ArStatementOfAccounts() {
  const period = useReportPeriod({ defaultFrom: "2026-01-01", defaultTo: new Date().toISOString().slice(0, 10) });
  const { toDate } = period;
  // Phase C2.4e: the selected authorized company, its parties and the
  // optional General Libraries deep link (useStatementCompanyParty).
  // fail closed: nothing is requested until REPORTS.AR VIEW is confirmed
  const { can, loading: permsLoading } = usePermissions();
  const canReport = can("REPORTS.AR", "VIEW");
  const scope = useStatementCompanyParty("AR", { enabled: canReport });
  const parties = scope.parties;
  const [partyId, setPartyId] = useState("");
  const [statement, setStatement] = useState(null); // null = not yet generated
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // a reply for a previous company / request is never shown
  const reportGuard = useRef(createRequestGuard());
  const autoRanRef = useRef(false);

  const customers = useMemo(
    () => parties.filter((p) => p.type === "CUSTOMER" && p.status === "ACTIVE"),
    [parties]
  );

  async function generateReport(forPartyId = partyId, forCompanyId = scope.companyId) {
    if (!canReport) return;
    const applied = period.apply();
    if (!applied) return;
    if (!forCompanyId) {
      setError("Please select a company.");
      return;
    }
    if (!forPartyId) {
      setError("Please select a customer.");
      return;
    }
    const ticket = reportGuard.current.next();
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ partyId: String(forPartyId), companyId: String(forCompanyId), ...applied.params });
      const res = await fetch(`${API_URL}/api/reports/ar-statement-of-accounts?${params.toString()}`, {
        credentials: "include",
        headers: authHeaders(),
      });
      const body = await res.json().catch(() => ({}));
      if (!reportGuard.current.isCurrent(ticket)) return;
      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        setStatement(null);
        setError(body.message || "Unable to generate the AR Statement of Accounts for the selected filters.");
        return;
      }
      setStatement(body);
    } catch (err) {
      if (!reportGuard.current.isCurrent(ticket)) return;
      console.error("AR STATEMENT OF ACCOUNTS ERROR:", err);
      setStatement(null);
      setError("Unable to reach the server. Please try again.");
    } finally {
      if (reportGuard.current.isCurrent(ticket)) setLoading(false);
    }
  }

  // Deep link: generate once, only after the requested party passed validation.
  useEffect(() => {
    if (!canReport || scope.deepLink.status !== "valid" || autoRanRef.current) return;
    autoRanRef.current = true;
    const id = String(scope.deepLink.party.id);
    setPartyId(id);
    generateReport(id, scope.companyId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.deepLink.status]);

  // Switching company drops the previous company's party, report and any reply in flight.
  function changeCompany(value) {
    reportGuard.current.invalidate();
    scope.changeCompany(value);
    setPartyId("");
    setStatement(null);
    setError(null);
    setLoading(false);
  }

  // Company base currency, returned by the statement service with the amounts.
  const currency = baseCurrencyConfig(statement?.baseCurrency, { symbol: false });
  const formatMoney = (amount) => formatCurrency(amount, currency.config);

  function clearFilters() {
    setStatement(null);
    setError(null);
  }

  function exportCSV() {
    if (!statement) return;
    const T = (v) => ({ t: "text", v: v == null ? "" : String(v) });
    const N = (v) => ({ t: "num", v: Number(v || 0).toFixed(2) });

    const csvRows = [
      [T("AR STATEMENT OF ACCOUNTS")],
      [T(`${statement.partyCode || ""} - ${statement.partyName || ""}`)],
      ...periodCsvRows(period.applied),
      [],
      [T("Date"), T("Reference No."), T("Type"), T("Due Date"), T("Particulars"), T("Debit"), T("Credit"), T("Running Balance")],
      [T(""), T(""), T(""), T(""), T("BEGINNING BALANCE"), T(""), T(""), N(statement.beginningBalance)],
      ...statement.rows.map((r) => [
        T(r.transactionDate),
        T(r.referenceNo),
        T(r.sourceType),
        T(r.dueDate || ""),
        T(r.particulars),
        N(r.debit),
        N(r.credit),
        N(r.runningBalance),
      ]),
      [],
      [T(""), T(""), T(""), T(""), T("ENDING BALANCE"), T(""), T(""), N(statement.endingBalance)],
    ];

    const safeTo = periodFileSlug(period.applied);
    downloadCsvText(`AR_Statement_of_Accounts_${safeTo}.csv`, typedRowsToCsv(csvRows));
  }

  const generated = statement !== null;

  return (
    <div className="lgr-page">
      <div className="lgr-header">
        <h1>AR Statement of Accounts</h1>
      </div>

      <div className="lgr-filters">
        <h2>Report Filters</h2>

        <div className="lgr-filter-grid">
          <div>
            <label htmlFor="ars-company">Company</label>
            <select
              id="ars-company"
              value={scope.companyId}
              onChange={(e) => changeCompany(e.target.value)}
              disabled={scope.companyStatus !== "ready" || scope.companyLocked || scope.companies.length === 0 || loading}
              data-testid="statement-company"
            >
              {!scope.companyLocked && <option value="">{scope.companyStatus === "loading" ? "Loading companies..." : "Select Company"}</option>}
              {scope.companies.map((c) => (
                <option key={c.id} value={String(c.id)}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="ars-customer">Customer</label>
            <select id="ars-customer" value={partyId} onChange={(e) => setPartyId(e.target.value)} disabled={!scope.companyId || scope.partiesStatus !== "ready"} data-testid="statement-party">
              <option value="">Select a customer...</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} - {c.name}
                </option>
              ))}
            </select>
          </div>

          <ReportPeriodFilter period={period} idPrefix="ars" />
        </div>

        <div className="lgr-actions">
          <button className="primary" onClick={() => generateReport()} disabled={loading || !scope.companyId || !canReport}>
            {loading ? "Generating..." : "Generate Report"}
          </button>
          <button className="secondary" onClick={clearFilters} disabled={loading}>
            Clear Filters
          </button>
          <ReportExportMenu
            disabled={!statement}
            onPrint={() => window.print()}
            onExportCsv={exportCSV}
          />
        </div>
      </div>

      {!permsLoading && !canReport ? (
        <div className="lgr-error" role="alert" data-testid="statement-no-permission">You do not have permission to view the AR Statement of Accounts.</div>
      ) : null}
      {scope.deepLink.status === "invalid" && !statement ? (
        <div className="lgr-error" role="alert" data-testid="statement-deeplink-error">
          The requested statement could not be opened: that customer is not available to your account in the selected company. Select a company and customer to generate the report.
        </div>
      ) : null}
      {scope.companyStatus === "error" ? (
        <div className="lgr-error" role="alert">Unable to load your companies, so the report cannot be generated.</div>
      ) : null}
      {scope.companyStatus === "ready" && scope.companies.length === 0 ? (
        <div className="lgr-error" role="alert">You are not assigned to any company.</div>
      ) : null}
      {error ? (
        <div className="lgr-error" role="alert">
          {error}
        </div>
      ) : null}

      {generated && !error && (
        <div className="lgr-report-card">
          <div className="lgr-report-title">
            <h2>AR STATEMENT OF ACCOUNTS</h2>
            <h3>{statement.partyCode} - {statement.partyName}</h3>
            <ReportPeriodLabel period={period.applied} />
            <p className="lgr-currency-note" data-testid="statement-currency">
              {currency.known
                ? `Amounts in ${currency.code}${currency.symbol && currency.symbol !== currency.code ? ` (${currency.symbol})` : ""} - company base currency`
                : "Base currency not configured for this company - amounts are shown without a currency label."}
            </p>
          </div>

          <table className="lgr-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Reference No.</th>
                <th>Type</th>
                <th>Due Date</th>
                <th>Particulars</th>
                <th>Debit</th>
                <th>Credit</th>
                <th>Running Balance</th>
              </tr>
            </thead>

            <tbody>
              <tr>
                <td colSpan={4}></td>
                <td style={{ fontStyle: "italic" }}>Beginning Balance</td>
                <td className="amount"></td>
                <td className="amount"></td>
                <td className="amount">{formatMoney(statement.beginningBalance)}</td>
              </tr>
              {statement.rows.length === 0 ? (
                <tr>
                  <td colSpan={8}>
                    <div className="lgr-empty">No Posted transactions found for the selected dates.</div>
                  </td>
                </tr>
              ) : (
                statement.rows.map((r, idx) => (
                  <tr key={`${r.sourceType}-${r.referenceNo}-${idx}`}>
                    <td>{r.transactionDate}</td>
                    <td>
                      {documentLink(r, can) ? (
                        <Link to={documentLink(r, can)} className="lgr-doc-link" data-testid="statement-doc-link">{r.referenceNo}</Link>
                      ) : (
                        r.referenceNo
                      )}
                    </td>
                    <td>{r.sourceType}</td>
                    <td>{r.dueDate || ""}</td>
                    <td>{r.particulars}</td>
                    <td className="amount">{Number(r.debit) > 0 ? formatMoney(r.debit) : ""}</td>
                    <td className="amount">{Number(r.credit) > 0 ? formatMoney(r.credit) : ""}</td>
                    <td className="amount">{formatMoney(r.runningBalance)}</td>
                  </tr>
                ))
              )}
            </tbody>

            <tfoot>
              <tr>
                <td colSpan={4}></td>
                <td style={{ textAlign: "right", fontWeight: "bold" }}>ENDING BALANCE</td>
                <td className="amount"></td>
                <td className="amount"></td>
                <td className="amount">{formatMoney(statement.endingBalance)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {!generated && !error ? (
        <div className="lgr-empty">Select a customer and date range, then click Generate Report.</div>
      ) : null}
    </div>
  );
}
