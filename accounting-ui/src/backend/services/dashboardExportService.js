// Test Case 1 - Dashboard Phase A5 (DB-16): the dashboard as a file.
//
// No figure is calculated here. The export is a different LAYOUT of the
// object GET /api/dashboard/summary returns - dashboardService.getDashboardSummary
// is called with the same user, company, branch scope and period, so every
// permission, company and branch rule (and every number) is the dashboard's:
//   - a section the user may not see comes back { status: "forbidden" } and
//     is left out of the file entirely (not even named);
//   - a section that failed is named as "could not be loaded" - never zeros;
//   - the client sends only companyId / from / to / branch / format; no
//     figure is ever read from the request.
// The only arithmetic is presentation the dashboard itself shows: the share of
// each revenue group (positive groups only, as the donut) and the cash flow
// running balance (opening + inflows - outflows, as the chart).
//
// Bank accounts: bank_codes has no company owner (release blocker FS-10), so
// no bank name, account name or account number is ever exported - only this
// company's own ledger totals on bank-linked GL accounts (the Cash Position).
//
// Text cells are guarded against spreadsheet formula injection in both formats
// (same rule as pages/REPORTS/reportCsv.mjs csvTextCell); numbers stay numbers.

const ExcelJS = require("exceljs");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MAX_SHEET_NAME = 31;

// ---- cells ------------------------------------------------------------------
// { t: "text" | "money" | "percent" | "int" | "date", v }
const text = (v) => ({ t: "text", v: v === null || v === undefined ? "" : String(v) });
const money = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? text("") : { t: "money", v: round2(v) });
const percent = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? text("") : { t: "percent", v: round2(v) });
const int = (v) => ({ t: "int", v: Number(v) || 0 });
const date = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? { t: "date", v } : text(v || ""));

// A text value that a spreadsheet would read as a formula (= + - @ first, also
// after leading spaces, or a leading TAB / CR) is prefixed with an apostrophe.
function guardText(value) {
  const s = value === null || value === undefined ? "" : String(value);
  return /^[\t\r]/.test(s) || /^ *[=+\-@]/.test(s) ? `'${s}` : s;
}

// ---- the export model ---------------------------------------------------------

const VARIANCE_NOTE = "Change = current - prior; Change % = change / |prior| x 100, blank when the prior figure is zero (same rule as the dashboard).";

function scopeOf(meta) {
  const b = meta.branch || { scope: "COMPANY", branches: [] };
  if (b.scope === "ALL") return { label: `All branches (consolidated)${b.branches?.length ? `: ${b.branches.map((x) => x.name).join(", ")}` : ""}`, file: "All-Branches" };
  if (b.scope === "BRANCH") {
    const names = (b.branches || []).map((x) => x.name).join(", ");
    const codes = (b.branches || []).map((x) => x.code || x.name || x.id).join("-");
    return { label: `Branch: ${names || "-"}`, file: codes || "Branch" };
  }
  return { label: "Whole company (no branches)", file: "Company" };
}

function fileSlug(value, fallback) {
  const s = String(value || "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || fallback;
}

function exportFilename(meta, format) {
  const company = fileSlug(meta.companyName, `Company-${meta.companyId}`);
  const scope = fileSlug(scopeOf(meta).file, "Company");
  return `Dashboard_${company}_${scope}_${meta.from}_to_${meta.to}.${format}`;
}

const ok = (s) => s && s.status === "ok";

function kpiTables(k, cur) {
  const metrics = [["revenue", "Revenue"], ["grossProfit", "Gross profit"], ["netIncome", "Net income"]];
  const rows = [];
  for (const [block, label, cp, pp] of [["mtd", "This month (MTD)", k.periods.mtd, k.periods.mtdPrior], ["ytd", "Year to date (YTD)", k.periods.ytd, k.periods.ytdPrior]]) {
    for (const [key, name] of metrics) {
      const c = k[block];
      rows.push([text(name), text(label), date(cp.from), date(cp.to), money(c.current[key]), date(pp.from), date(pp.to), money(c.prior[key]), money(c.variance[key].amount), percent(c.variance[key].percent)]);
    }
  }
  const notes = [
    `As of ${k.asOf} (the end of the selected period). This month = 1st of the month to the as-of date, compared with the same days of the prior month; year to date = 1 January to the as-of date, compared with the same span of the prior year.`,
    "Income Statement figures (posted entries): revenue = TOTAL REVENUE, gross profit = GROSS PROFIT, net income = NET INCOME/(LOSS).",
    VARIANCE_NOTE,
  ];
  if (k.unclassified) notes.push("Some accounts have no Report Section; they are included in net income as unclassified, as on the Income Statement.");
  if (k.crossCheckOk === false) notes.push("WARNING: the Income Statement net-income cross-check did not agree for at least one period.");
  const tables = [
    {
      id: "kpis",
      sheet: "Revenue and Profit",
      title: "Revenue, gross profit and net income - this month and year to date vs prior period",
      notes,
      columns: ["Metric", "Period", "From", "To", `Current (${cur})`, "Prior from", "Prior to", `Prior period (${cur})`, `Change (${cur})`, "Change %"],
      rows,
    },
    {
      id: "revenueTrend",
      sheet: "Revenue Trend",
      title: `Monthly revenue and net income - ${k.periods.ytd.from.slice(0, 4)} vs prior year`,
      notes: ["Each month of the as-of year up to the as-of date; the prior-year column covers the same days one year earlier."],
      columns: ["Month", "From", "To", `Revenue (${cur})`, "Prior-year from", "Prior-year to", `Prior-year revenue (${cur})`, `Net income (${cur})`],
      rows: (k.trend || []).map((t) => [text(t.month), date(t.current.from), date(t.current.to), money(t.revenue), date(t.prior.from), date(t.prior.to), money(t.priorRevenue), money(t.netIncome)]),
    },
  ];
  const groups = k.revenueBreakdown?.groups || [];
  const positive = groups.filter((g) => g.amount > 0);
  const positiveTotal = positive.reduce((s, g) => s + g.amount, 0);
  tables.push({
    id: "revenueBreakdown",
    sheet: "Revenue Breakdown",
    title: `Revenue by group code - year to date ${k.periods.ytd.from} to ${k.periods.ytd.to}`,
    notes: [
      "Condensed REVENUE group lines of the Income Statement. Share % = the group's amount / the sum of the positive groups (the dashboard chart); a negative group has no share.",
      ...(groups.length ? [] : ["No revenue recorded in this period."]),
    ],
    columns: ["Group", `Amount (${cur})`, "Share %"],
    rows: [
      ...groups.map((g) => [text(g.label), money(g.amount), g.amount > 0 && positiveTotal > 0 ? percent((g.amount / positiveTotal) * 100) : text("")]),
      [text("Total revenue (year to date)"), money(k.revenueBreakdown?.total || 0), text("")],
    ],
  });

  const e = k.expenses || {};
  const expRows = [];
  for (const [block, label, cp, pp] of [["mtd", "This month (MTD)", k.periods.mtd, k.periods.mtdPrior], ["ytd", "Year to date (YTD)", k.periods.ytd, k.periods.ytdPrior]]) {
    const x = e[block];
    if (!x) continue;
    for (const s of x.sections || []) expRows.push([text(label), date(cp.from), date(cp.to), text("Report section"), text(s.label), money(s.amount)]);
    for (const g of x.groups || []) expRows.push([text(label), date(cp.from), date(cp.to), text("Account group"), text(`${g.label} (${sectionLabel(g.section)})`), money(g.amount)]);
    expRows.push([text(label), date(cp.from), date(cp.to), text("Total"), text("Total expenses"), money(x.total)]);
    expRows.push([text(label), date(pp.from), date(pp.to), text("Total"), text("Total expenses - prior period"), money(x.priorTotal)]);
    expRows.push([text(label), text(""), text(""), text("Total"), text("Change"), money(x.variance?.amount)]);
    expRows.push([text(label), text(""), text(""), text("Total"), text("Change %"), percent(x.variance?.percent)]);
  }
  tables.push({
    id: "expenses",
    sheet: "Expenses",
    title: "Expenses by report section and by account group - this month and year to date",
    notes: [
      "Income Statement expense sections (direct costs, operating, other, income tax) and expense accounts with no Report Section, shown as positive amounts. A group whose credits exceed its debits stays negative.",
      "Sections and account groups are two views of the same total - do not add them together.",
      VARIANCE_NOTE,
    ],
    columns: ["Period", "From", "To", "Classification", "Line", `Amount (${cur})`],
    rows: expRows,
  });
  tables.push({
    id: "expenseTrend",
    sheet: "Expense Trend",
    title: `Monthly expenses - ${k.periods.ytd.from.slice(0, 4)} vs prior year`,
    notes: ["Same month spans as the revenue trend."],
    columns: ["Month", "From", "To", `Total expenses (${cur})`, `Prior-year total (${cur})`],
    rows: (e.trend || []).map((t, i) => {
      const w = k.trend?.[i];
      return [text(t.month), date(w?.current?.from), date(w?.current?.to), money(t.total), money(t.priorTotal)];
    }),
  });
  return tables;
}

const SECTION_LABELS = {
  DIRECT_COST: "Direct costs",
  OPERATING_EXPENSE: "Operating expenses",
  OTHER_EXPENSE: "Other expenses",
  TAX_EXPENSE: "Income tax",
  UNCLASSIFIED: "Unclassified expense accounts",
};
const sectionLabel = (code) => SECTION_LABELS[code] || code;

const AGING_ROWS = [
  ["current", "Current (not yet due)"],
  ["days1to30", "1-30 days overdue"],
  ["days31to60", "31-60 days overdue"],
  ["days61to90", "61-90 days overdue"],
  ["over90", "Over 90 days overdue"],
  ["total", "Total outstanding"],
];

function agingTables(a, kind, cur) {
  const isAr = kind === "AR";
  const name = isAr ? "Receivables" : "Payables";
  const party = isAr ? "Customer" : "Supplier";
  const rows = AGING_ROWS.map(([key, label]) => [text(label), money(a.buckets?.[key] || 0), text("")]);
  rows.push([text("Documents outstanding"), text(""), int(a.documentCount)]);
  rows.push([text("Overdue"), money(a.overdue), int(a.overdueCount)]);
  rows.push([text("Due within 7 days (not yet overdue)"), money(a.dueSoon), int(a.dueSoonCount)]);
  rows.push([text("Due by as-of + 7 days (including overdue)"), money(a.dueWithin7), text("")]);
  rows.push([text("Due by as-of + 30 days (including overdue)"), money(a.dueWithin30), text("")]);
  if (a.largestOverdue) {
    rows.push([text(`Largest overdue: ${a.largestOverdue.partyName || "-"} ${a.largestOverdue.referenceNo || ""}`.trim() + ` (${a.largestOverdue.daysOverdue} days)`), money(a.largestOverdue.balance), text("")]);
  }
  return [
    {
      id: isAr ? "receivables" : "payables",
      sheet: `${kind} Aging`,
      title: `${name} aging as of ${a.asOf}`,
      notes: [`Open, posted documents as of ${a.asOf} (the end of the selected period) - the same figures as the ${kind} Aging report for this company and branch scope, base currency.`],
      columns: ["Measure", `Amount (${cur})`, "Documents"],
      rows,
    },
    {
      id: isAr ? "receivablesParties" : "payablesParties",
      sheet: `${kind} Top ${isAr ? "Customers" : "Suppliers"}`,
      title: `Largest ${isAr ? "customer" : "supplier"} balances as of ${a.asOf} (top ${(a.topParties || []).length || 5})`,
      notes: (a.topParties || []).length ? [] : [`No open ${isAr ? "receivables" : "payables"} as of ${a.asOf}.`],
      columns: [party, `Balance (${cur})`, `Overdue (${cur})`, "Documents"],
      rows: (a.topParties || []).map((p) => [text(p.partyName || "(no name)"), money(p.balance), money(p.overdue), int(p.documents)]),
    },
  ];
}

function cashTables(c, meta, cur) {
  const running = [];
  let bal = Number(c.openingBalance) || 0;
  for (const s of c.series || []) {
    bal = round2(bal + (Number(s.inflows) || 0) - (Number(s.outflows) || 0));
    running.push(bal);
  }
  return [
    {
      id: "cash",
      sheet: "Cash Position",
      title: `Cash position ${meta.from} to ${meta.to}`,
      notes: [
        "This company's own posted ledger on the GL accounts linked to active bank records (same accounts as the Daily Cash Position report), within the branch scope above.",
        "Bank names, account names and account numbers are NOT included: bank records are not yet owned by a company (known defect FS-10), so they cannot be verified as this company's.",
      ],
      columns: ["Measure", `Amount (${cur})`],
      rows: [
        [text(`Opening balance (before ${meta.from})`), money(c.openingBalance)],
        [text("Inflows (debits)"), money(c.inflows)],
        [text("Outflows (credits)"), money(c.outflows)],
        [text(`Ending balance (${meta.to})`), money(c.endingBalance)],
      ],
    },
    {
      id: "cashFlow",
      sheet: "Cash Movement",
      title: `Bank & cash movement by ${c.granularity || meta.granularity}`,
      notes: ["Not a cash flow statement: operating / investing / financing classification is not set up. Inflows are debits and outflows credits to the bank / cash GL accounts, including transfers between them."],
      columns: ["From", "To", `Inflows (${cur})`, `Outflows (${cur})`, `Closing balance (${cur})`],
      rows: (c.series || []).map((s, i) => [date(s.from), date(s.to), money(s.inflows), money(s.outflows), money(running[i])]),
    },
  ];
}

const SECTION_NAMES = {
  income: "Selected period income",
  kpis: "Revenue, profit, trends and expenses",
  balance: "Balance sheet totals",
  cash: "Cash position",
  receivables: "Receivables aging",
  payables: "Payables aging",
};

function buildExportModel(summary, { username = "" } = {}) {
  const meta = summary.meta;
  const s = summary.sections || {};
  const cur = meta.currency?.code || "base currency";
  const scope = scopeOf(meta);
  const tables = [];

  if (ok(s.income)) {
    const i = s.income;
    const rows = [
      [text("Revenue"), money(i.revenue)],
      [text("Gross profit"), money(i.grossProfit)],
      [text("Net income"), money(i.netIncome)],
      [text("Net margin %"), percent(i.netMargin)],
    ];
    if (ok(s.balance)) {
      const b = s.balance;
      rows.push([text(`Total assets (as of ${b.asOf})`), money(b.totalAssets)]);
      rows.push([text(`Total liabilities (as of ${b.asOf})`), money(b.totalLiabilities)]);
      rows.push([text(`Total equity (as of ${b.asOf})`), money(b.totalEquity)]);
      rows.push([text("Balance sheet balanced"), text(b.balanced ? "Yes" : "No")]);
    }
    tables.push({
      id: "income",
      sheet: "Selected Period",
      title: `Selected period ${meta.from} to ${meta.to}`,
      notes: [
        "Income Statement totals for the selected period (posted entries); net margin is blank when there is no revenue.",
        ...(i.unclassified ? ["Some accounts have no Report Section; they are included as unclassified, as on the Income Statement."] : []),
        ...(i.crossCheckOk === false ? ["WARNING: the Income Statement net-income cross-check did not agree."] : []),
      ],
      columns: ["Measure", `Amount (${cur})`],
      rows,
    });
    tables.push({
      id: "incomeSeries",
      sheet: "Period Series",
      title: `Revenue and net income by ${i.granularity}`,
      notes: [],
      columns: ["From", "To", `Revenue (${cur})`, `Net income (${cur})`],
      rows: (i.series || []).map((x) => [date(x.from), date(x.to), money(x.revenue), money(x.netIncome)]),
    });
  }
  if (ok(s.kpis)) tables.push(...kpiTables(s.kpis, cur));
  if (ok(s.receivables)) tables.push(...agingTables(s.receivables, "AR", cur));
  if (ok(s.payables)) tables.push(...agingTables(s.payables, "AP", cur));
  if (ok(s.cash)) tables.push(...cashTables(s.cash, meta, cur));

  // sections the user may see that failed to load: named, never shown as zero
  const failed = Object.keys(SECTION_NAMES).filter((k) => s[k] && s[k].status === "error").map((k) => SECTION_NAMES[k]);

  const overview = [
    ["Report", "AstreaBlue Dashboard export"],
    ["Company", meta.companyName],
    ["Company ID", String(meta.companyId)],
    ["Currency", meta.currency ? `${meta.currency.code}` : "Base currency not set"],
    ["Branch scope", scope.label],
    ["Period from", meta.from],
    ["Period to (as of)", meta.to],
    ["Chart granularity", meta.granularity],
    ["Generated at (UTC)", meta.generatedAt],
    ["Generated by", username],
    ["Basis", "Posted accounting records, read through the same report services as the dashboard and the Income Statement / Aging / Daily Cash Position reports."],
    ["Contents", "Every dashboard section this user is permitted to view for this company, branch scope and period - including widgets hidden from the user's dashboard layout. Sections without permission are not included."],
    ["Bank accounts", "Bank names, account names and account numbers are not included (bank records have no company owner yet - known defect FS-10). Only this company's ledger cash totals are exported."],
    ["Not included", "Recent activity, recent transactions and workflow lists (operational lists, not financial figures). PDF and Power BI export are not available."],
  ];
  if (failed.length) overview.push(["Could not be loaded", `${failed.join("; ")} - not included; try the export again.`]);
  if (!tables.length) overview.push(["Financial sections", "None - this user has no permission for any financial dashboard section."]);

  return {
    meta: { companyId: meta.companyId, companyName: meta.companyName, from: meta.from, to: meta.to, currency: meta.currency?.code || null, scope: scope.label, branch: meta.branch },
    sections: tables.map((t) => t.id),
    failed,
    tables: [
      { id: "overview", sheet: "Overview", title: "Dashboard export", notes: [], columns: ["Field", "Value"], rows: overview.map(([a, b]) => [text(a), text(b)]) },
      ...tables,
    ],
  };
}

// ---- CSV ----------------------------------------------------------------------

const csvQuote = (s) => `"${String(s).replace(/"/g, '""')}"`;

function csvCell(c) {
  if (!c) return csvQuote("");
  if (c.t === "money" || c.t === "percent") return csvQuote(Number(c.v).toFixed(2));
  if (c.t === "int") return csvQuote(String(c.v));
  if (c.t === "date") return csvQuote(c.v);
  return csvQuote(guardText(c.v));
}

function toCsv(model) {
  const lines = [];
  model.tables.forEach((t, idx) => {
    if (idx) lines.push("");
    lines.push(csvQuote(guardText(t.title)));
    for (const n of t.notes) lines.push(csvQuote(guardText(n)));
    lines.push(t.columns.map((h) => csvQuote(guardText(h))).join(","));
    for (const r of t.rows) lines.push(r.map(csvCell).join(","));
    if (!t.rows.length) lines.push(csvQuote("No data for this period."));
  });
  // UTF-8 BOM so Excel on Windows reads the file as UTF-8; CRLF per RFC 4180.
  return Buffer.from(`﻿${lines.join("\r\n")}\r\n`, "utf8");
}

// ---- XLSX ---------------------------------------------------------------------

function sheetName(name, used) {
  let base = String(name).replace(/[\\/?*[\]:]/g, " ").slice(0, MAX_SHEET_NAME).trim() || "Sheet";
  let n = base;
  let i = 2;
  while (used.has(n.toLowerCase())) n = `${base.slice(0, MAX_SHEET_NAME - 3)} ${i++}`;
  used.add(n.toLowerCase());
  return n;
}

async function toXlsx(model) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "AstreaBlue Accounting";
  wb.created = new Date();
  const used = new Set();
  for (const t of model.tables) {
    const ws = wb.addWorksheet(sheetName(t.sheet, used));
    ws.addRow([guardText(t.title)]).font = { bold: true, size: 13 };
    for (const n of t.notes) ws.addRow([guardText(n)]).font = { italic: true, color: { argb: "FF555555" } };
    const head = ws.addRow(t.columns.map(guardText));
    head.font = { bold: true };
    head.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDBE4F0" } };
    });
    ws.views = [{ state: "frozen", ySplit: head.number }];
    for (const r of t.rows) {
      const row = ws.addRow(r.map((c) => {
        if (!c) return null;
        if (c.t === "money" || c.t === "percent" || c.t === "int") return Number(c.v);
        if (c.t === "date") {
          const [y, m, d] = c.v.split("-").map(Number);
          return new Date(Date.UTC(y, m - 1, d));
        }
        return c.v === "" ? null : guardText(c.v);
      }));
      r.forEach((c, i) => {
        const cell = row.getCell(i + 1);
        if (c?.t === "money") cell.numFmt = "#,##0.00;-#,##0.00";
        else if (c?.t === "percent") cell.numFmt = "0.00";
        else if (c?.t === "int") cell.numFmt = "0";
        else if (c?.t === "date") cell.numFmt = "yyyy-mm-dd";
      });
    }
    if (!t.rows.length) ws.addRow(["No data for this period."]).font = { italic: true };
    t.columns.forEach((h, i) => {
      const widest = Math.max(String(h).length, ...t.rows.map((r) => (r[i] ? String(r[i].t === "money" ? Number(r[i].v).toFixed(2) : r[i].v).length : 0)));
      ws.getColumn(i + 1).width = Math.min(Math.max(widest + 2, 12), t.id === "overview" && i === 1 ? 110 : 60);
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const FORMATS = {
  csv: { contentType: "text/csv; charset=utf-8", render: async (m) => toCsv(m) },
  xlsx: { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", render: toXlsx },
};

async function renderExport(summary, format, { username } = {}) {
  const f = FORMATS[format];
  if (!f) throw Object.assign(new Error("format must be csv or xlsx."), { statusCode: 400 });
  const model = buildExportModel(summary, { username });
  return { model, buffer: await f.render(model), contentType: f.contentType, filename: exportFilename(summary.meta, format) };
}

module.exports = { FORMATS, buildExportModel, toCsv, toXlsx, renderExport, exportFilename, guardText };
