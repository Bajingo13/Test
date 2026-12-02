// Test Case 1 - Dashboard Phase A2 (DB-04 / DB-05): Revenue This Month and
// Revenue Year-to-Date with prior-period comparisons, plus Gross Profit and
// Net Income for the same periods.
//
// No financial formula lives here. Every figure is a column of
// financialStatementStructureService.buildIncomeStatement - the engine behind
// the Income Statement screen (structured view) - called with the same
// company, the request's branch scope (lib/reportBranchContext, exactly as the
// rest of the dashboard and the reports) and plain date ranges:
//   revenue      = sectionSubtotals.REVENUE        (TOTAL REVENUE)
//   gross profit = computed.GROSS_PROFIT           (GROSS PROFIT)
//   net income   = computed.NET_INCOME             (NET INCOME/(LOSS))
// so Posted-only recognition, reversals, company ownership and branches are
// whatever the Income Statement already applies.
//
// Period definitions (all dates are accounting dates, YYYY-MM-DD, compared as
// calendar dates - no clock or timezone is involved on the server):
//   as of            = the dashboard period's end date (`to`)
//   this month (MTD) = 1st of the as-of month .. as of
//   prior month      = 1st of the previous month .. the same day of that month
//                      (clamped to its last day: Mar 31 -> Feb 28/29)
//   year to date     = Jan 1 of the as-of year .. as of (calendar year - the
//                      system has no fiscal-year setting; the Income
//                      Statement's AS OF is also calendar year to date)
//   prior YTD        = Jan 1 of the previous year .. the same month/day of the
//                      previous year (Feb 29 -> Feb 28)
//   trend            = each month of the as-of year up to the as-of month, the
//                      last month cut at the as-of day; the prior-year series
//                      uses the same day spans one year earlier
//
// Variance = current - prior; percent = variance / |prior| x 100 (so a loss
// that shrinks reads as an improvement), and NO percent (null) when the prior
// figure is zero - never a division by zero or an invented 100%.

const FinancialStatementStructureService = require("./financialStatementStructureService");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUILD_COLUMNS_PER_CALL = 4; // same split as the dashboard income chart
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1..12
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parts(asOf) {
  if (typeof asOf !== "string" || !DATE_RE.test(asOf)) throw new Error(`dashboardKpiService: invalid as-of date ${asOf}`);
  const [y, m, d] = asOf.split("-").map(Number);
  return { y, m, d };
}

// The four comparison windows for one as-of date.
function kpiPeriods(asOf) {
  const { y, m, d } = parts(asOf);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  return {
    asOf,
    mtd: { from: ymd(y, m, 1), to: asOf },
    mtdPrior: { from: ymd(py, pm, 1), to: ymd(py, pm, Math.min(d, lastDay(py, pm))) },
    ytd: { from: ymd(y, 1, 1), to: asOf },
    ytdPrior: { from: ymd(y - 1, 1, 1), to: ymd(y - 1, m, Math.min(d, lastDay(y - 1, m))) },
  };
}

// Monthly trend windows for the as-of year and the same spans a year earlier.
function trendWindows(asOf) {
  const { y, m, d } = parts(asOf);
  const out = [];
  for (let month = 1; month <= m; month += 1) {
    const end = month === m ? d : lastDay(y, month);
    const priorEnd = month === m ? Math.min(d, lastDay(y - 1, month)) : lastDay(y - 1, month);
    out.push({
      month: `${y}-${pad(month)}`,
      label: MONTHS[month - 1],
      current: { from: ymd(y, month, 1), to: ymd(y, month, Math.min(end, lastDay(y, month))) },
      prior: { from: ymd(y - 1, month, 1), to: ymd(y - 1, month, priorEnd) },
    });
  }
  return out;
}

function variance(current, prior) {
  const c = round2(current);
  const p = round2(prior);
  const amount = round2(c - p);
  return {
    amount,
    percent: Math.abs(p) < 0.005 ? null : round2((amount / Math.abs(p)) * 100),
    direction: Math.abs(amount) < 0.005 ? "flat" : amount > 0 ? "up" : "down",
  };
}

// buildIncomeStatement over named columns, split like the dashboard chart;
// returns { key: { revenue, grossProfit, netIncome } } plus the engine's own
// diagnostics (unclassified accounts, net-income cross-check).
async function incomeColumns(companyId, columns) {
  const groups = [];
  for (let i = 0; i < columns.length; i += BUILD_COLUMNS_PER_CALL) groups.push(columns.slice(i, i + BUILD_COLUMNS_PER_CALL));
  const models = await Promise.all(groups.map((periods) => FinancialStatementStructureService.buildIncomeStatement({ companyId, mode: "condensed", periods })));
  const byKey = {}; // column key -> the model that holds it (group lines, section subtotals)
  for (const model of models) for (const p of model.meta?.periods || []) byKey[p.key] = model;
  const out = {};
  for (const model of models) {
    for (const p of model.meta?.periods || []) {
      out[p.key] = {
        revenue: round2(model.sectionSubtotals?.REVENUE?.[p.key] || 0),
        grossProfit: round2(model.computed?.GROSS_PROFIT?.[p.key] || 0),
        netIncome: round2(model.computed?.NET_INCOME?.[p.key] || 0),
      };
    }
  }
  return {
    values: out,
    byKey,
    unclassified: models.some((m) => Boolean(m.unclassified?.present)),
    crossCheckOk: models.every((m) => (m.crossCheck ? Boolean(m.crossCheck.ok) : true)),
  };
}

// Test Case 1 A2.1 (dashboard design): breakdowns read straight off the same
// Income Statement model - no new formula.
//   revenue breakdown = the condensed REVENUE group lines (Group Code
//                       descriptions) for one column
//   expense summary   = the DIRECT_COST, OPERATING_EXPENSE, OTHER_EXPENSE and
//                       TAX_EXPENSE section subtotals. The engine keeps
//                       expenses signed (negative, printed with "LESS"); the
//                       dashboard shows them as positive amounts, i.e. the
//                       presentation sign is flipped - nothing is recomputed.
const EXPENSE_SECTIONS = [
  ["DIRECT_COST", "Direct costs"],
  ["OPERATING_EXPENSE", "Operating expenses"],
  ["OTHER_EXPENSE", "Other expenses"],
  ["TAX_EXPENSE", "Income tax"],
];

function revenueGroups(model, key) {
  if (!model) return [];
  return (model.nodes || [])
    .filter((n) => n.kind === "group-line" && n.section === "REVENUE")
    .map((n) => ({ label: n.label, amount: round2(n.values?.[key] || 0) }))
    .filter((g) => Math.abs(g.amount) >= 0.005)
    .sort((a, b) => b.amount - a.amount);
}

// Test Case 1 A3: expense accounts with no Report Section are part of the
// Income Statement's NET INCOME ("UNCLASSIFIED — EXPENSE"), so they are part of
// total expenses too - otherwise the dashboard would not reconcile.
const UNCLASSIFIED = ["UNCLASSIFIED", "Unclassified expense accounts"];

function expenseTotals(model, key) {
  if (!model) return { total: 0, sections: [] };
  const sections = EXPENSE_SECTIONS.map(([code, label]) => ({ key: code, section: code, label, amount: round2(-(model.sectionSubtotals?.[code]?.[key] || 0)) }));
  sections.push({ key: UNCLASSIFIED[0], section: UNCLASSIFIED[0], label: UNCLASSIFIED[1], amount: round2(-(model.unclassified?.EXPENSE?.[key] || 0)) });
  return { total: round2(sections.reduce((s, x) => s + x.amount, 0)), sections: sections.filter((x) => Math.abs(x.amount) >= 0.005) };
}

// Test Case 1 A3: the condensed group lines (Group Code descriptions) under
// the expense sections - "by account group". Amounts shown positive like the
// sections; a group whose credits exceed its debits (an adjustment) stays
// negative and is reported, never hidden.
function expenseGroups(model, key) {
  if (!model) return [];
  const expenseCodes = new Set(EXPENSE_SECTIONS.map(([c]) => c));
  const out = [];
  let current = null;
  for (const n of model.nodes || []) {
    if (n.kind === "section-heading") {
      current = n.section ? (expenseCodes.has(n.section) ? n.section : null) : n.unclassified && /EXPENSE/.test(String(n.label)) ? UNCLASSIFIED[0] : null;
    } else if (n.kind === "group-line" && current) {
      const amount = round2(-(n.values?.[key] || 0));
      if (Math.abs(amount) >= 0.005) out.push({ key: `${current}|${n.groupCode ?? n.label}`, section: current, label: n.label, amount });
    }
  }
  return out.sort((a, b) => b.amount - a.amount);
}

function expenseBlock(model, key, priorModel, priorKey) {
  const cur = expenseTotals(model, key);
  const prior = expenseTotals(priorModel, priorKey);
  return { total: cur.total, priorTotal: prior.total, variance: variance(cur.total, prior.total), sections: cur.sections, groups: expenseGroups(model, key) };
}

const METRICS = ["revenue", "grossProfit", "netIncome"];

function comparison(cur, prior) {
  return {
    current: cur,
    prior,
    variance: Object.fromEntries(METRICS.map((k) => [k, variance(cur[k], prior[k])])),
  };
}

async function kpiSection(companyId, asOf) {
  const p = kpiPeriods(asOf);
  const trend = trendWindows(asOf);
  const columns = [
    { key: "mtd", ...p.mtd },
    { key: "mtdPrior", ...p.mtdPrior },
    { key: "ytd", ...p.ytd },
    { key: "ytdPrior", ...p.ytdPrior },
    ...trend.flatMap((t, i) => [{ key: `t${i}`, ...t.current }, { key: `tp${i}`, ...t.prior }]),
  ];
  const { values, byKey, unclassified, crossCheckOk } = await incomeColumns(companyId, columns);
  const expMtd = expenseBlock(byKey.mtd, "mtd", byKey.mtdPrior, "mtdPrior");
  const expYtd = expenseBlock(byKey.ytd, "ytd", byKey.ytdPrior, "ytdPrior");
  // monthly expense totals with each section's / group's share, for the trend
  // and the category filter (same columns as the revenue trend)
  const expTrend = trend.map((t, i) => {
    const cur = expenseTotals(byKey[`t${i}`], `t${i}`);
    const prior = expenseTotals(byKey[`tp${i}`], `tp${i}`);
    const by = {};
    for (const s of cur.sections) by[s.key] = s.amount;
    for (const g of expenseGroups(byKey[`t${i}`], `t${i}`)) by[g.key] = g.amount;
    const priorBy = {};
    for (const s of prior.sections) priorBy[s.key] = s.amount;
    for (const g of expenseGroups(byKey[`tp${i}`], `tp${i}`)) priorBy[g.key] = g.amount;
    return { month: t.month, label: t.label, total: cur.total, priorTotal: prior.total, by, priorBy };
  });
  return {
    asOf,
    periods: p,
    mtd: comparison(values.mtd, values.mtdPrior),
    ytd: comparison(values.ytd, values.ytdPrior),
    trend: trend.map((t, i) => ({
      month: t.month, label: t.label, current: t.current, prior: t.prior,
      revenue: values[`t${i}`].revenue, priorRevenue: values[`tp${i}`].revenue, netIncome: values[`t${i}`].netIncome,
    })),
    // Test Case 1 A2.1
    revenueBreakdown: { period: "ytd", total: values.ytd.revenue, groups: revenueGroups(byKey.ytd, "ytd") },
    expenses: {
      // A2.1 shape (this month) kept as is ...
      period: "mtd",
      total: expMtd.total,
      priorTotal: expMtd.priorTotal,
      variance: expMtd.variance,
      sections: expMtd.sections,
      // ... Test Case 1 A3 (DB-09): both periods, two classifications, trend
      mtd: expMtd,
      ytd: expYtd,
      trend: expTrend,
    },
    unclassified,
    crossCheckOk,
  };
}

module.exports = { kpiPeriods, trendWindows, variance, kpiSection };
