// Test Case 1 A2.1 - dashboard panels laid out after the approved design
// reference (KPI cards, revenue trend, revenue breakdown, expense summary,
// AR / AP, bank accounts, cash flow, year-to-year, recent activities).
// Every figure is read from GET /api/dashboard/summary (sections income,
// kpis, cash, receivables, payables, activity); these components only lay
// the server's numbers out. Nothing is estimated; an empty or forbidden
// section says so.
import { useMemo, useState } from "react";
import {
  canOpen,
  changeFrom,
  donutArcs,
  filterBankAccounts,
  formatCompact,
  formatDate,
  formatMoney,
  incomeStatementLink,
  initials,
  invertTone,
  niceTicks,
  periodText,
  relativeTime,
  runningBalances,
  shares,
  varianceDisplay,
  activityVerb,
} from "../../utils/dashboardModel.mjs";

// Loading / error / no-permission states shared by every data panel.
export function SectionGate({ state, onRetry, children }) {
  if (state.kind === "idle") return <p className="dash-state">Select a company to load the dashboard.</p>;
  if (state.kind === "branch") return <p className="dash-state">Select a branch to load this information.</p>;
  if (state.kind === "loading") return <p className="dash-state dash-loading" role="status">Loading...</p>;
  if (state.kind === "forbidden") return <p className="dash-state">You do not have permission to view this information.</p>;
  if (state.kind === "error") {
    return (
      <div className="dash-state dash-error" role="alert">
        <span>Unable to load data. Please try again.</span>
        {onRetry ? <button type="button" onClick={onRetry}>Retry</button> : null}
      </div>
    );
  }
  return <div className={state.stale ? "dash-stale dx-gate" : "dx-gate"}>{children(state.data)}</div>;
}

// ---------------------------------------------------------------------------
// small pieces

// Short form for tight spaces (₱260.0K); the full amount is always available
// to assistive technology and as a tooltip next to it.
function compactMoney(amount, currency) {
  const n = Number(amount) || 0;
  return `${n < 0 ? "-" : ""}${currency?.symbol || currency?.code || ""}${formatCompact(Math.abs(n))}`;
}

export function ChangeBadge({ display, testId, compareLabel }) {
  if (!display) return null;
  return (
    <span className={`dx-change dx-change-${display.tone}`} title={display.label} aria-label={`${display.label}${compareLabel ? ` ${compareLabel}` : ""}`} data-testid={testId}>
      <span aria-hidden="true">{display.arrow}</span> {display.percentText}
      {compareLabel ? <span className="dx-change-label"> {compareLabel}</span> : null}
    </span>
  );
}

function MiniSpark({ values, label, tone = "blue" }) {
  const pts = useMemo(() => {
    const v = (values || []).map((x) => Number(x) || 0);
    if (v.length < 2) return "";
    const min = Math.min(...v, 0);
    const max = Math.max(...v, 0);
    const span = max - min || 1;
    return v.map((y, i) => `${((i / (v.length - 1)) * 96 + 2).toFixed(2)},${(30 - ((y - min) / span) * 26).toFixed(2)}`).join(" ");
  }, [values]);
  if (!pts) return null;
  return (
    <svg className={`dx-spark dx-spark-${tone}`} viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label={label}>
      <polyline points={pts} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// KPI cards (four across, like the reference)

export function KpiCard({ icon: Icon, accent, title, value, negative, change, compareLabel, spark, sparkLabel, testId, footnote, action }) {
  return (
    <div className="dx-kpi" data-testid={testId}>
      <span className={`dx-kpi-icon dx-accent-${accent}`} aria-hidden="true">{Icon ? <Icon size={22} strokeWidth={2.2} /> : null}</span>
      <div className="dx-kpi-body">
        <span className="dx-kpi-title">{title}</span>
        <strong className={`dx-kpi-value${negative ? " dash-negative" : ""}`} data-testid={`${testId}-value`}>{value}</strong>
        <div className="dx-kpi-foot">
          {change ? <ChangeBadge display={change} testId={`${testId}-change`} compareLabel={compareLabel} /> : null}
          {footnote ? <span className="dx-kpi-note">{footnote}</span> : null}
          {spark ? <MiniSpark values={spark} label={sparkLabel} tone={accent} /> : null}
        </div>
        {action}
      </div>
    </div>
  );
}

function drillButton(access, navigate, range, companyId, label) {
  if (!canOpen(access, "/reports/income-statement")) return null;
  return (
    <button type="button" className="dx-kpi-link" onClick={() => navigate(incomeStatementLink({ ...range, companyId }))}>
      {label}
    </button>
  );
}

export function RevenueMtdCard({ st, currency, retry, summary, navigate, access, icon }) {
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => (
        <KpiCard
          icon={icon}
          accent="green"
          title="Revenue This Month"
          value={formatMoney(k.mtd.current.revenue, currency)}
          negative={k.mtd.current.revenue < 0}
          change={varianceDisplay(k.mtd.variance.revenue, currency)}
          compareLabel="vs last month"
          spark={k.trend.map((t) => t.revenue)}
          sparkLabel="Monthly revenue this year"
          testId="dx-kpi-mtd"
          action={drillButton(access, navigate, k.periods.mtd, summary?.meta?.companyId, "View Income Statement")}
        />
      )}
    </SectionGate>
  );
}

export function RevenueYtdCard({ st, currency, retry, summary, navigate, access, icon }) {
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => (
        <KpiCard
          icon={icon}
          accent="blue"
          title="Revenue Year to Date"
          value={formatMoney(k.ytd.current.revenue, currency)}
          negative={k.ytd.current.revenue < 0}
          change={varianceDisplay(k.ytd.variance.revenue, currency)}
          compareLabel="vs last year"
          spark={k.trend.map((t) => t.revenue)}
          sparkLabel="Monthly revenue this year"
          testId="dx-kpi-ytd"
          action={drillButton(access, navigate, k.periods.ytd, summary?.meta?.companyId, "View Income Statement")}
        />
      )}
    </SectionGate>
  );
}

export function NetIncomeYtdCard({ st, currency, retry, summary, navigate, access, icon }) {
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => (
        <KpiCard
          icon={icon}
          accent="violet"
          title="Net Income (YTD)"
          value={formatMoney(k.ytd.current.netIncome, currency)}
          negative={k.ytd.current.netIncome < 0}
          change={varianceDisplay(k.ytd.variance.netIncome, currency)}
          compareLabel="vs last year"
          spark={k.trend.map((t) => t.netIncome)}
          sparkLabel="Monthly net income this year"
          testId="dx-kpi-ni"
          action={drillButton(access, navigate, k.periods.ytd, summary?.meta?.companyId, "View Income Statement")}
        />
      )}
    </SectionGate>
  );
}

export function CashPositionCard({ st, currency, retry, summary, icon }) {
  return (
    <SectionGate state={st("cash")} onRetry={retry}>
      {(c) =>
        c.accounts.length === 0 ? (
          <KpiCard icon={icon} accent="teal" title="Total Cash Position" value="-" footnote="No bank or cash accounts available." testId="dx-kpi-cash" />
        ) : (
          <KpiCard
            icon={icon}
            accent="teal"
            title="Total Cash Position"
            value={formatMoney(c.endingBalance, currency)}
            negative={c.endingBalance < 0}
            change={varianceDisplay(changeFrom(c.endingBalance, c.openingBalance), currency)}
            compareLabel={`vs ${formatDate(summary.meta.from)}`}
            spark={[c.openingBalance, ...runningBalances(c.openingBalance, c.series)]}
            sparkLabel="Bank and cash balance across the selected period"
            testId="dx-kpi-cash"
          />
        )
      }
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Monthly revenue trend (this year vs last year, by month)

export function RevenueTrendPanel({ st, currency, retry }) {
  const [hover, setHover] = useState(null);
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => {
        const rows = k.trend;
        const year = rows.length ? rows[rows.length - 1].month.slice(0, 4) : "";
        const prevYear = year ? String(Number(year) - 1) : "";
        const { max, ticks } = niceTicks(Math.max(...rows.flatMap((r) => [r.revenue, r.priorRevenue]), 0));
        const W = 320, H = 150, L = 34, B = 18, T = 8;
        const x = (i) => (rows.length === 1 ? L + (W - L) / 2 : L + (i * (W - L - 8)) / (rows.length - 1));
        const y = (v) => T + (H - T - B) * (1 - Math.max(v, 0) / max);
        const line = (key) => rows.map((r, i) => `${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`).join(" ");
        const active = hover === null ? null : rows[hover];
        return (
          <div className="dx-trend">
            <div className="dx-legend" aria-hidden="true">
              <span><i className="dx-dot dx-dot-blue"></i>{year}</span>
              <span><i className="dx-dot dx-dot-muted"></i>{prevYear}</span>
            </div>
            <div className="dx-chart-wrap">
              <svg viewBox={`0 0 ${W} ${H}`} className="dx-chart" role="img" aria-label={`Monthly revenue ${year} compared with ${prevYear}`}>
                {ticks.map((t) => (
                  <g key={t}>
                    <line x1={L} x2={W} y1={y(t)} y2={y(t)} className="dx-grid" />
                    <text x={L - 4} y={y(t) + 3} className="dx-axis" textAnchor="end">{formatCompact(t)}</text>
                  </g>
                ))}
                {rows.map((r, i) => <text key={r.month} x={x(i)} y={H - 4} className="dx-axis" textAnchor="middle">{r.label}</text>)}
                <polyline points={line("priorRevenue")} className="dx-line-prior" />
                <polyline points={line("revenue")} className="dx-line-current" />
                {rows.map((r, i) => (
                  <circle
                    key={r.month}
                    cx={x(i)}
                    cy={y(r.revenue)}
                    r={hover === i ? 4.5 : 3}
                    className="dx-point"
                    tabIndex={0}
                    role="button"
                    aria-label={`${r.label} ${year}: ${formatMoney(r.revenue, currency)}; ${prevYear}: ${formatMoney(r.priorRevenue, currency)}`}
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover(null)}
                  />
                ))}
              </svg>
              {active ? (
                <div className="dx-tooltip" role="status" data-testid="dx-trend-tooltip">
                  <strong>{active.label} {year}</strong>
                  <span>{formatMoney(active.revenue, currency)}</span>
                  <small>{prevYear}: {formatMoney(active.priorRevenue, currency)}</small>
                </div>
              ) : null}
            </div>
            <table className="dash-sr-only">
              <caption>Monthly revenue {year} and {prevYear}</caption>
              <thead><tr><th scope="col">Month</th><th scope="col">{year}</th><th scope="col">{prevYear}</th></tr></thead>
              <tbody>{rows.map((r) => <tr key={r.month}><th scope="row">{r.label}</th><td>{formatMoney(r.revenue, currency)}</td><td>{formatMoney(r.priorRevenue, currency)}</td></tr>)}</tbody>
            </table>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Donut + legend (revenue breakdown, expense summary)

const DONUT_COLORS = ["dx-c1", "dx-c2", "dx-c3", "dx-c4", "dx-c5", "dx-c6"];

function Donut({ rows, center, sub, label, activeKey = null }) {
  const arcs = donutArcs(rows, 40);
  return (
    <svg viewBox="0 0 100 100" className="dx-donut" role="img" aria-label={label}>
      <circle cx="50" cy="50" r="40" className="dx-donut-track" />
      {rows.map((r, i) => (
        <circle key={r.key || r.label} cx="50" cy="50" r="40" className={`dx-donut-arc ${DONUT_COLORS[i % DONUT_COLORS.length]}${activeKey && activeKey !== r.key ? " is-dim" : ""}`} strokeDasharray={arcs[i].dash} strokeDashoffset={arcs[i].offset} transform="rotate(-90 50 50)" />
      ))}
      <text x="50" y="49" textAnchor="middle" className="dx-donut-center">{center}</text>
      <text x="50" y="61" textAnchor="middle" className="dx-donut-sub">{sub}</text>
    </svg>
  );
}

function Legend({ rows, currency }) {
  return (
    <ul className="dx-legend-list">
      {rows.map((r, i) => (
        <li key={r.label}>
          <i className={`dx-swatch ${DONUT_COLORS[i % DONUT_COLORS.length]}`} aria-hidden="true"></i>
          <span className="dx-legend-label" title={r.label}>{r.label}</span>
          <span className="dx-legend-share">{r.share.toFixed(1)}%</span>
          <span className="dash-sr-only"> {formatMoney(r.amount, currency)}</span>
        </li>
      ))}
    </ul>
  );
}

export function RevenueBreakdownPanel({ st, currency, retry }) {
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => {
        const s = shares(k.revenueBreakdown.groups);
        if (!s.rows.length) return <p className="dash-state">No revenue recorded this year.</p>;
        return (
          <div className="dx-donut-panel">
            <Donut rows={s.rows} center={formatCompact(k.revenueBreakdown.total)} sub="YTD" label={`Revenue year to date by group, total ${formatMoney(k.revenueBreakdown.total, currency)}`} />
            <Legend rows={s.rows} currency={currency} />
            <p className="dash-footnote dx-span-all">By Group Code (Income Statement revenue lines), {periodText(k.periods.ytd.from, k.periods.ytd.to)}.</p>
          </div>
        );
      }}
    </SectionGate>
  );
}

// Test Case 1 A3 (DB-09): expense analytics in the one Expenses Summary panel -
// this month or year to date (as of the dashboard period's end) vs the prior
// equivalent period, by Income Statement section or by account group (Group
// Code), a distribution donut whose legend filters the panel to one category,
// a monthly trend vs last year, and the Income Statement drill-down. Every
// amount is the server's (kpis.expenses); nothing is computed here but shares.
const EXPENSE_PERIODS = [
  ["mtd", "This Month", "last month to date"],
  ["ytd", "Year to Date", "last year to date"],
];
const EXPENSE_VIEWS = [
  ["sections", "By section"],
  ["groups", "By account group"],
];

function ExpenseTrend({ rows, selected, currency }) {
  const value = (r) => (selected ? r.by?.[selected] || 0 : r.total);
  const prior = (r) => (selected ? r.priorBy?.[selected] || 0 : r.priorTotal);
  const year = rows.length ? rows[rows.length - 1].month.slice(0, 4) : "";
  const prevYear = year ? String(Number(year) - 1) : "";
  const { max } = niceTicks(Math.max(...rows.flatMap((r) => [value(r), prior(r)]), 0));
  const W = 300, H = 70, B = 12;
  const slot = W / Math.max(rows.length, 1);
  const bw = Math.min(8, slot / 3);
  const h = (v) => (Math.max(v, 0) / max) * (H - B - 4);
  return (
    <figure className="dx-exp-trend">
      <figcaption className="dx-muted">Monthly expenses {year} vs {prevYear}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="dx-chart" role="img" aria-label={`Monthly expenses ${year} compared with ${prevYear}`} data-testid="dx-expense-trend">
        {rows.map((r, i) => {
          const cx = slot * i + slot / 2;
          return (
            <g key={r.month}>
              <rect x={cx - bw - 1} width={bw} y={H - B - h(prior(r))} height={h(prior(r))} rx="1.5" className="dx-bar-prior"><title>{`${r.label} ${prevYear}: ${formatMoney(prior(r), currency)}`}</title></rect>
              <rect x={cx + 1} width={bw} y={H - B - h(value(r))} height={h(value(r))} rx="1.5" className="dx-bar-expense"><title>{`${r.label} ${year}: ${formatMoney(value(r), currency)}`}</title></rect>
              <text x={cx} y={H - 2} className="dx-axis" textAnchor="middle">{r.label.slice(0, 1)}</text>
            </g>
          );
        })}
      </svg>
      <table className="dash-sr-only">
        <caption>Monthly expenses {year} and {prevYear}</caption>
        <thead><tr><th scope="col">Month</th><th scope="col">{year}</th><th scope="col">{prevYear}</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.month}><th scope="row">{r.label}</th><td>{formatMoney(value(r), currency)}</td><td>{formatMoney(prior(r), currency)}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}

export function ExpenseSummaryPanel({ st, currency, retry, summary, navigate, access }) {
  const [period, setPeriod] = useState("mtd");
  const [view, setView] = useState("sections");
  const [focus, setFocus] = useState(null);
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => {
        const e = k.expenses;
        const block = e[period] || { total: e.total, priorTotal: e.priorTotal, variance: e.variance, sections: e.sections, groups: [] };
        const items = block[view] || [];
        const selected = focus && items.some((i) => i.key === focus) ? focus : null;
        const chosen = selected ? items.find((i) => i.key === selected) : null;
        const s = shares(items);
        const credits = items.filter((i) => i.amount < 0);
        const [, periodLabel, compareText] = EXPENSE_PERIODS.find(([id]) => id === period);
        const range = k.periods[period];
        const trendRows = e.trend || [];
        return (
          <div className="dx-expense" data-testid="dx-expense">
            <div className="dx-expense-tools">
              <div className="dx-seg" role="group" aria-label="Expense period">
                {EXPENSE_PERIODS.map(([id, label]) => (
                  <button key={id} type="button" aria-pressed={period === id} onClick={() => { setPeriod(id); setFocus(null); }} data-testid={`dx-expense-period-${id}`}>{label}</button>
                ))}
              </div>
              <label className="dash-sr-only" htmlFor="dx-expense-view">Expense classification</label>
              <select id="dx-expense-view" className="dx-mini-select" value={view} onChange={(ev) => { setView(ev.target.value); setFocus(null); }}>
                {EXPENSE_VIEWS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </div>

            <div>
              <strong className="dx-big" data-testid="dx-expense-total">{formatMoney(chosen ? chosen.amount : block.total, currency)}</strong>
              <span className="dx-muted">{chosen ? `${chosen.label} · ${periodLabel}` : `Total expenses · ${periodLabel}`} · {periodText(range.from, range.to)}</span>
            </div>
            {chosen ? (
              <div className="dx-expense-compare">
                <span>Filtered to one category ({chosen.amount < 0 ? "a credit adjustment" : `${(s.rows.find((r) => r.key === chosen.key)?.share ?? 0).toFixed(1)}% of positive expenses`})</span>
                <button type="button" className="dx-link" onClick={() => setFocus(null)} data-testid="dx-expense-clear">Show all</button>
              </div>
            ) : (
              <div className="dx-expense-compare">
                <span>vs {formatMoney(block.priorTotal, currency)} {compareText}</span>
                <ChangeBadge display={invertTone(varianceDisplay(block.variance, currency))} testId="dx-expense-change" />
              </div>
            )}

            {s.rows.length ? (
              <div className="dx-donut-panel dx-donut-small">
                <ul className="dx-legend-list" aria-label="Expense categories - select one to filter">
                  {s.rows.map((r, i) => (
                    <li key={r.key} className="dx-legend-item-button">
                      <button type="button" className={`dx-legend-button${selected === r.key ? " is-active" : ""}`} aria-pressed={selected === r.key} onClick={() => setFocus(selected === r.key ? null : r.key)}>
                        <i className={`dx-swatch ${DONUT_COLORS[i % DONUT_COLORS.length]}`} aria-hidden="true"></i>
                        <span className="dx-legend-label" title={r.label}>{r.label}</span>
                        <span className="dx-legend-share">{r.share.toFixed(1)}%</span>
                        <span className="dash-sr-only"> {formatMoney(r.amount, currency)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                <Donut
                  rows={s.rows}
                  activeKey={selected}
                  center={formatCompact(selected && chosen ? chosen.amount : block.total)}
                  sub={period === "mtd" ? "MTD" : "YTD"}
                  label={`Expenses ${periodLabel.toLowerCase()} by ${view === "sections" ? "section" : "account group"}, total ${formatMoney(block.total, currency)}`}
                />
              </div>
            ) : (
              <p className="dash-state">No expenses recorded {period === "mtd" ? "this month" : "this year"}.</p>
            )}

            {credits.length ? (
              <p className="dx-expense-credits" data-testid="dx-expense-credits">
                Credit adjustments (net credits, not in the chart):{" "}
                {credits.map((c) => (
                  <button key={c.key} type="button" className="dx-link" aria-pressed={selected === c.key} onClick={() => setFocus(selected === c.key ? null : c.key)}>{c.label} {formatMoney(c.amount, currency)}</button>
                ))}
              </p>
            ) : null}

            {trendRows.length ? <ExpenseTrend rows={trendRows} selected={selected} currency={currency} /> : null}

            <div className="dx-panel-foot">
              <span className="dx-muted">Budget vs actual: not available - no budgets are configured.</span>
              {canOpen(access, "/reports/income-statement") ? (
                <button type="button" className="dx-link" onClick={() => navigate(incomeStatementLink({ ...range, companyId: summary?.meta?.companyId }))} data-testid="dx-expense-drill">Open Income Statement →</button>
              ) : null}
            </div>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// AR / AP

const BUCKETS = [
  ["current", "Current", "dx-b1"],
  ["days1to30", "1 - 30 Days", "dx-b2"],
  ["days31to60", "31 - 60 Days", "dx-b3"],
  ["days61to90", "61 - 90 Days", "dx-b4"],
  ["over90", "Over 90 Days", "dx-b5"],
];

export function AgingPanel({ st, currency, retry, navigate, access, sectionKey, kind }) {
  const isAr = kind === "AR";
  return (
    <SectionGate state={st(sectionKey)} onRetry={retry}>
      {(a) => {
        const overdueShare = a.total > 0 ? Math.round((a.overdue / a.total) * 1000) / 10 : null;
        return (
          <div className="dx-aging" data-testid={`dx-aging-${kind.toLowerCase()}`}>
            <div className="dx-aging-top">
              <div>
                <strong className="dx-big">{formatMoney(a.total, currency)}</strong>
                <span className="dx-muted">Total outstanding · {a.documentCount} document(s)</span>
              </div>
              <div className={`dx-pill ${a.overdue > 0 ? "dx-pill-warn" : "dx-pill-ok"}`}>
                <strong>{overdueShare === null ? "-" : `${overdueShare.toFixed(1)}%`}</strong>
                <span>{isAr ? "Overdue" : "Past due"}</span>
                <small>{formatMoney(a.overdue, currency)}</small>
              </div>
            </div>
            <ul className="dx-buckets">
              {BUCKETS.map(([key, label, cls]) => (
                <li key={key} title={`${label}: ${formatMoney(a.buckets[key] || 0, currency)}`}>
                  <span className="dx-bucket-amount">
                    <i className={`dx-dot ${cls}`} aria-hidden="true"></i>
                    <span aria-hidden="true">{compactMoney(a.buckets[key] || 0, currency)}</span>
                    <span className="dash-sr-only">{formatMoney(a.buckets[key] || 0, currency)}</span>
                  </span>
                  <span className="dx-muted">{label}</span>
                </li>
              ))}
            </ul>
            <div className="dx-panel-foot">
              <span className="dx-muted">As of {formatDate(a.asOf)}</span>
              {canOpen(access, isAr ? "/reports/ar-aging" : "/reports/ap-aging") ? (
                <button type="button" className="dx-link" onClick={() => navigate(isAr ? "/reports/ar-aging" : "/reports/ap-aging")}>Open {isAr ? "AR" : "AP"} Aging →</button>
              ) : null}
            </div>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Bank accounts

export function BankAccountsPanel({ st, currency, retry, navigate, access, summary }) {
  const [query, setQuery] = useState("");
  return (
    <SectionGate state={st("cash")} onRetry={retry}>
      {(c) => {
        if (!c.accounts.length) return <p className="dash-state">No bank accounts available.</p>;
        const searchable = c.accounts.length > 5;
        const shown = searchable ? filterBankAccounts(c.accounts, query) : c.accounts;
        return (
          <div className="dx-banks">
            {searchable ? (
              <div className="dx-bank-search">
                <label className="dash-sr-only" htmlFor="dx-bank-search">Search bank and cash accounts</label>
                <input id="dx-bank-search" type="search" value={query} placeholder="Search accounts" autoComplete="off" onChange={(e) => setQuery(e.target.value)} />
              </div>
            ) : null}
            <ul className="dx-bank-list" aria-label="Bank and cash accounts">
              {shown.map((b) => (
                <li key={b.id} className="dx-bank-row">
                  <span className="dx-bank-badge" aria-hidden="true">{initials(b.bankName || b.name)}</span>
                  <span className="dx-bank-name">
                    <strong>{b.bankName || b.name}</strong>
                    <small>{[b.accountNoLast4 ? `••${b.accountNoLast4}` : null, `GL ${b.coaCode}`].filter(Boolean).join(" · ")}</small>
                  </span>
                  <strong className={`dx-bank-balance${b.balance < 0 ? " dash-negative" : ""}`}>{formatMoney(b.balance, currency)}</strong>
                </li>
              ))}
              {searchable && !shown.length ? <li className="dash-state">No accounts match.</li> : null}
            </ul>
            <div className="dx-panel-foot">
              <span className="dx-muted">Ledger balances as of {formatDate(summary.meta.to)}</span>
              {canOpen(access, "/reports/daily-cash-position") ? (
                <button type="button" className="dx-link" onClick={() => navigate("/reports/daily-cash-position")}>Daily Cash Position →</button>
              ) : null}
            </div>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Cash flow (bank and cash movement) - the system records no operating /
// investing / financing classification, so the panel shows the movement it
// can prove: opening, inflows, outflows, ending.

export function CashFlowPanel({ st, currency, retry, summary }) {
  return (
    <SectionGate state={st("cash")} onRetry={retry}>
      {(c) => {
        if (!c.accounts.length) return <p className="dash-state">No bank accounts available.</p>;
        const net = Math.round((c.inflows - c.outflows) * 100) / 100;
        const bars = [
          ["Opening", c.openingBalance, "dx-bar-open"],
          ["Inflows", c.inflows, "dx-bar-in"],
          ["Outflows", -c.outflows, "dx-bar-out"],
          ["Ending", c.endingBalance, "dx-bar-end"],
        ];
        const maxAbs = Math.max(...bars.map((b) => Math.abs(b[1])), 1);
        const H = 110, mid = 55;
        return (
          <div className="dx-cashflow">
            <div className="dx-cf-stats">
              <div><span className="dx-muted">Inflows</span><strong className="dx-pos">{formatMoney(c.inflows, currency)}</strong></div>
              <div><span className="dx-muted">Outflows</span><strong className="dx-neg">{formatMoney(c.outflows, currency)}</strong></div>
              <div><span className="dx-muted">Net change</span><strong className={net < 0 ? "dx-neg" : "dx-pos"}>{formatMoney(net, currency)}</strong></div>
            </div>
            <svg viewBox={`0 0 200 ${H + 16}`} className="dx-chart" role="img" aria-label={`Bank and cash: opening ${formatMoney(c.openingBalance, currency)}, inflows ${formatMoney(c.inflows, currency)}, outflows ${formatMoney(c.outflows, currency)}, ending ${formatMoney(c.endingBalance, currency)}`}>
              <line x1="0" x2="200" y1={mid} y2={mid} className="dx-grid" />
              {bars.map(([label, v, cls], i) => {
                const h = (Math.abs(v) / maxAbs) * (mid - 12);
                const xPos = 12 + i * 48;
                return (
                  <g key={label}>
                    <rect x={xPos} width="32" y={v >= 0 ? mid - h : mid} height={Math.max(h, 1)} rx="3" className={cls} />
                    <text x={xPos + 16} y={v >= 0 ? mid - h - 3 : mid + h + 9} textAnchor="middle" className="dx-axis">{formatCompact(v)}</text>
                    <text x={xPos + 16} y={H + 12} textAnchor="middle" className="dx-axis">{label}</text>
                  </g>
                );
              })}
            </svg>
            <p className="dash-footnote">Bank & cash accounts, {periodText(summary.meta.from, summary.meta.to)}. Operating / investing / financing classification is not set up, so it is not shown.</p>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Year-to-year comparison (monthly revenue, this year vs last year)

export function YearComparisonPanel({ st, currency, retry }) {
  return (
    <SectionGate state={st("kpis")} onRetry={retry}>
      {(k) => {
        const rows = k.trend;
        const year = rows.length ? rows[rows.length - 1].month.slice(0, 4) : "";
        const prevYear = year ? String(Number(year) - 1) : "";
        const { max, ticks } = niceTicks(Math.max(...rows.flatMap((r) => [r.revenue, r.priorRevenue]), 0));
        const W = 320, H = 130, L = 34, B = 16;
        const slot = (W - L) / Math.max(rows.length, 1);
        const bw = Math.min(10, slot / 3);
        const y = (v) => (H - B) * (1 - Math.max(v, 0) / max);
        const avg = rows.length ? Math.round((k.ytd.current.revenue / rows.length) * 100) / 100 : 0;
        return (
          <div className="dx-yoy">
            <div className="dx-legend" aria-hidden="true">
              <span><i className="dx-dot dx-dot-muted"></i>{prevYear}</span>
              <span><i className="dx-dot dx-dot-blue"></i>{year}</span>
            </div>
            <svg viewBox={`0 0 ${W} ${H}`} className="dx-chart" role="img" aria-label={`Monthly revenue ${prevYear} and ${year}`}>
              {ticks.map((t) => (
                <g key={t}>
                  <line x1={L} x2={W} y1={y(t)} y2={y(t)} className="dx-grid" />
                  <text x={L - 4} y={y(t) + 3} className="dx-axis" textAnchor="end">{formatCompact(t)}</text>
                </g>
              ))}
              {rows.map((r, i) => {
                const cx = L + slot * i + slot / 2;
                return (
                  <g key={r.month}>
                    <rect x={cx - bw - 1} width={bw} y={y(r.priorRevenue)} height={H - B - y(r.priorRevenue)} rx="2" className="dx-bar-prior"><title>{`${r.label} ${prevYear}: ${formatMoney(r.priorRevenue, currency)}`}</title></rect>
                    <rect x={cx + 1} width={bw} y={y(r.revenue)} height={H - B - y(r.revenue)} rx="2" className="dx-bar-current"><title>{`${r.label} ${year}: ${formatMoney(r.revenue, currency)}`}</title></rect>
                    <text x={cx} y={H - 3} className="dx-axis" textAnchor="middle">{r.label}</text>
                  </g>
                );
              })}
            </svg>
            <div className="dx-yoy-stats">
              <div>
                <span className="dx-muted">YTD Variance</span>
                <strong className={k.ytd.variance.revenue.amount < 0 ? "dx-neg" : "dx-pos"}>{varianceDisplay(k.ytd.variance.revenue, currency).amountText}</strong>
                <ChangeBadge display={varianceDisplay(k.ytd.variance.revenue, currency)} testId="dx-yoy-change" />
              </div>
              <div>
                <span className="dx-muted">Monthly Average</span>
                <strong>{formatMoney(avg, currency)}</strong>
              </div>
            </div>
            <table className="dash-sr-only">
              <caption>Monthly revenue {prevYear} and {year}</caption>
              <thead><tr><th scope="col">Month</th><th scope="col">{prevYear}</th><th scope="col">{year}</th></tr></thead>
              <tbody>{rows.map((r) => <tr key={r.month}><th scope="row">{r.label}</th><td>{formatMoney(r.priorRevenue, currency)}</td><td>{formatMoney(r.revenue, currency)}</td></tr>)}</tbody>
            </table>
          </div>
        );
      }}
    </SectionGate>
  );
}

// ---------------------------------------------------------------------------
// Recent activities (audit log, records the user can view)

const ACTION_TONE = { CREATE: "dx-act-create", POST: "dx-act-post", EDIT: "dx-act-edit", DELETE: "dx-act-delete", VOID: "dx-act-delete", REVERSE: "dx-act-delete", PAYMENT_APPLIED: "dx-act-post" };

export function ActivityPanel({ st, retry, navigate, access }) {
  return (
    <SectionGate state={st("activity")} onRetry={retry}>
      {(a) =>
        a.items.length === 0 ? (
          <p className="dash-state">No recent activity.</p>
        ) : (
          <div className="dx-activity">
            <ul className="dx-activity-list">
              {a.items.slice(0, 6).map((item) => (
                <li key={item.id}>
                  <span className={`dx-act-icon ${ACTION_TONE[item.action] || "dx-act-other"}`} aria-hidden="true">{initials(item.entityType || item.module || "?")}</span>
                  <span className="dx-act-text">
                    <strong>{item.description || `${activityVerb(item.action)} ${String(item.entityType || item.module || "").toLowerCase()}${item.entityId ? ` #${item.entityId}` : ""}`}</strong>
                    <small>{item.username || "System"}</small>
                  </span>
                  <time className="dx-act-time" dateTime={item.createdAt}>{relativeTime(item.createdAt)}</time>
                </li>
              ))}
            </ul>
            <div className="dx-panel-foot">
              <span className="dx-muted">Not limited to the dashboard period</span>
              {canOpen(access, "/admin/audit-logs") ? (
                <button type="button" className="dx-link" onClick={() => navigate("/admin/audit-logs")}>View All →</button>
              ) : null}
            </div>
          </div>
        )
      }
    </SectionGate>
  );
}
