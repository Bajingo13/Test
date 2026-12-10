// Test Case 1 - Dashboard Phase A5 (DB-16): Dashboard export (CSV / Excel).
// The downloaded files themselves are parsed (CSV text, XLSX workbook) and every
// figure is compared with GET /api/dashboard/summary and the reports for the
// same company, branch and period; permissions, company isolation, the bank
// identifier exclusion (FS-10), formula injection, empty data, validation,
// concurrency and the audit row. Local test database only. Dates in 2094.
const request = require("supertest");
const ExcelJS = require("exceljs");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const Exp = require("../services/dashboardExportService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(240000);

const P = "UAT-EXP-";
const FROM = "2094-06-01";
const TO = "2094-06-30";
const co = {}, br = {}, acc = {}, tok = {};
const ids = { users: [] };
const SECRET = { bankName: "SECRETBANK-NAME-XYZ", accountName: "SECRET-ACCT-NAME-XYZ", accountNo: "000111222333" };
const EVIL_CUSTOMER = '=HYPERLINK("http://evil.example","x")';
const EVIL_SUPPLIER = "+cmd|' /C calc'!A0";

async function user(tag, roleCode, companies, branches = [], overrides = []) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  for (const [mk, action, granted] of overrides) {
    await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) SELECT ?, id, ?, 'UAT-EXP' FROM permissions WHERE module_key = ? AND action = ?", [u.insertId, granted, mk, action]);
  }
  ids.users.push(u.insertId);
  tok[tag] = signSessionToken({ id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 });
}
async function account(key, cls, section) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class) VALUES (?, '2090-01-01', ?, ?)", [`${P}${key}`, `${P}${key}`, cls]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  await pool.query("INSERT INTO account_group_codes (group_code, group_description, account_class, report_section, display_order, status) VALUES (?, ?, ?, ?, 10, 'ACTIVE')", [`${P}G${key}`, `${P}${key}`, cls, section]);
  await pool.query("INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)", [r.insertId, `${P}G${key}`, `${P}${key}`]);
}
let seq = 0;
async function jv(company, branchId, date, dr, cr, amount) {
  const [h] = await pool.query(
    "INSERT INTO jv_headers (company_id, branch_id, voucher_no, transaction_date, description, total_debit, total_credit, status) VALUES (?, ?, ?, ?, 'UAT-EXP', ?, ?, 'Posted')",
    [company, branchId, `${P}JV-${++seq}`, date, amount, amount]
  );
  await pool.query("INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, debit, credit) VALUES (?, ?, ?, 'x', 'x', ?, 0), (?, ?, ?, 'x', 'x', 0, ?)",
    [h.insertId, acc[dr].id, acc[dr].code, amount, h.insertId, acc[cr].id, acc[cr].code, amount]);
}
const invoice = (company, branchId, customer, date, due, amount) =>
  pool.query(`INSERT INTO invoice_headers (company_id, branch_id, voucher_no, customer_id, customer_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
              VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, 'Unpaid', 'Posted')`, [company, branchId, `${P}SI-${++seq}`, customer, date, due, amount, amount, amount]);
const apv = (company, branchId, supplier, date, due, amount) =>
  pool.query(`INSERT INTO apv_headers (company_id, branch_id, voucher_no, supplier_id, supplier_name, transaction_date, due_date, total_debit, total_credit, paid_amount, balance_amount, payment_status, status)
              VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?, 0, ?, 'Unpaid', 'Posted')`, [company, branchId, `${P}APV-${++seq}`, supplier, date, due, amount, amount]);

const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const binary = (req) => req.buffer(true).parse((res, cb) => {
  const chunks = [];
  res.on("data", (c) => chunks.push(c));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
});
const exportFile = (who, company, format, extra = {}) =>
  binary(request(app).get("/api/dashboard/export").query({ companyId: String(company), from: FROM, to: TO, format, ...extra }).set(as(who)));
const summary = async (who, company, extra = {}) =>
  (await request(app).get("/api/dashboard/summary").query({ companyId: String(company), from: FROM, to: TO, ...extra }).set(as(who))).body;

// RFC 4180 reader for the exported CSV (quoted cells, CRLF lines, no embedded newlines)
function parseCsv(buf) {
  const textBody = buf.toString("utf8");
  expect(textBody.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM
  const lines = textBody.slice(1).split("\r\n");
  expect(lines.pop()).toBe(""); // ends with CRLF
  return lines.map((line) => {
    if (line === "") return [];
    const cells = [];
    let i = 0;
    while (i < line.length) {
      expect(line[i]).toBe('"'); // every cell quoted
      let v = "";
      i += 1;
      for (;;) {
        if (line[i] === '"' && line[i + 1] === '"') { v += '"'; i += 2; } else if (line[i] === '"') { i += 1; break; } else { v += line[i]; i += 1; }
      }
      cells.push(v);
      if (line[i] === ",") i += 1;
    }
    return cells;
  });
}
// The table under a title (CSV): header row and data rows up to the blank line.
function csvTable(rows, titleStart) {
  const at = rows.findIndex((r) => r.length === 1 && r[0].startsWith(titleStart));
  if (at < 0) return null;
  let i = at + 1;
  while (rows[i].length === 1) i += 1; // notes
  const head = rows[i];
  const body = [];
  for (i += 1; i < rows.length && rows[i].length; i += 1) body.push(rows[i]);
  return { head, body };
}
const csvValue = (t, label, col = 1) => t.body.find((r) => r[0] === label)?.[col];
async function workbook(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}
// sheet -> [{ header: value }] rows below the header row (first row whose first cell equals firstHeader)
function sheetRows(ws, firstHeader) {
  let headRow = null;
  const out = [];
  ws.eachRow((row, n) => {
    const vals = row.values.slice(1);
    if (!headRow && vals[0] === firstHeader) headRow = { n, vals };
    else if (headRow && n > headRow.n) out.push(Object.fromEntries(headRow.vals.map((h, i) => [h, vals[i]])));
  });
  return out;
}
const allText = async (buf) => {
  const wb = await workbook(buf);
  const parts = [];
  wb.eachSheet((ws) => {
    parts.push(ws.name);
    ws.eachRow((row) => row.values.forEach((v) => parts.push(v instanceof Date ? v.toISOString() : String(v ?? ""))));
  });
  return parts.join("\n");
};

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const [tag, name] of [["A", `${P}A Trading`], ["Z", `@${P}Z`], ["E", `${P}E`]]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'ACTIVE')", [name]);
    co[tag] = c.insertId;
    await pool.query("INSERT INTO currencies (company_id, currency_code, currency_name, currency_symbol, is_base_currency, is_active) VALUES (?, 'PHP', 'Philippine Peso', 'P', 1, 1)", [c.insertId]);
  }
  for (const b of ["A1", "A2"]) br[b] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${b}`, `${P}${b}`]))[0].insertId;
  await account("BANK", "ASSET", "CURRENT_ASSET");
  await account("REV", "INCOME", "REVENUE");
  await account("COS", "EXPENSE", "DIRECT_COST");
  await account("OPEX", "EXPENSE", "OPERATING_EXPENSE");
  // a shared bank record (no company owner - FS-10) on the company's bank GL account
  await pool.query("INSERT INTO bank_codes (company_id, bank_code, bank_name, account_name, account_no, coa_account_id, coa_code, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')",
    [co.A, `${P}BK`, SECRET.bankName, SECRET.accountName, SECRET.accountNo, acc.BANK.id, acc.BANK.code]);
  // company A
  await jv(co.A, br.A1, "2094-06-05", "BANK", "REV", 1000);
  await jv(co.A, br.A2, "2094-06-10", "BANK", "REV", 500);
  await jv(co.A, br.A1, "2094-05-10", "BANK", "REV", 300); // prior month to date
  await jv(co.A, br.A1, "2093-06-10", "BANK", "REV", 200); // prior year to date
  await jv(co.A, br.A1, "2094-06-12", "COS", "BANK", 150);
  await jv(co.A, br.A1, "2094-06-15", "OPEX", "BANK", 2000); // net loss for the month
  await invoice(co.A, br.A1, EVIL_CUSTOMER, "2094-05-01", "2094-05-31", 400); // 1-30 overdue
  await invoice(co.A, br.A2, "Good Customer", "2094-06-20", "2094-07-20", 250); // current
  await apv(co.A, br.A1, EVIL_SUPPLIER, "2094-04-01", "2094-04-30", 90); // 31-60
  // company Z (no branches), company E (no data at all)
  await jv(co.Z, null, "2094-06-03", "BANK", "REV", 700);
  await user("admin", "ADMIN", [co.A, co.Z, co.E], [br.A1, br.A2]);
  await user("noFin", "ADMIN", [co.A], [br.A1, br.A2], [["REPORTS.FINANCIAL", "VIEW", 0]]);
  await user("noAr", "ADMIN", [co.A], [br.A1, br.A2], [["REPORTS.AR", "VIEW", 0]]);
  await user("noDash", "ADMIN", [co.A], [br.A1, br.A2], [["DASHBOARD", "VIEW", 0]]);
  await user("onlyZ", "ADMIN", [co.Z]);
});

afterAll(async () => {
  try {
    const cos = Object.values(co).concat(0);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM invoice_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM apv_headers WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM bank_codes WHERE bank_code = ?", [`${P}BK`]);
    for (const t of ["audit_logs", "currencies"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM coa_groups WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM account_group_codes WHERE group_code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    for (const t of ["audit_logs", "user_permissions", "user_branches", "user_companies"]) await pool.query(`DELETE FROM ${t} WHERE user_id IN (?)`, [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("CSV and Excel files", () => {
  test("EXP-1 CSV: UTF-8 BOM, CRLF, every cell quoted, named for company / scope / period; overview states company, currency, branch and period", async () => {
    const r = await exportFile("admin", co.A, "csv", { branch: "ALL" });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/csv; charset=utf-8/);
    expect(r.headers["content-disposition"]).toBe(`attachment; filename="Dashboard_UAT-EXP-A-Trading_All-Branches_${FROM}_to_${TO}.csv"`);
    expect(r.headers["cache-control"]).toBe("private, no-store");
    const rows = parseCsv(r.body);
    const o = csvTable(rows, "Dashboard export");
    expect(csvValue(o, "Company")).toBe(`${P}A Trading`);
    expect(csvValue(o, "Currency")).toBe("PHP");
    expect(csvValue(o, "Branch scope")).toMatch(/^All branches \(consolidated\)/);
    expect([csvValue(o, "Period from"), csvValue(o, "Period to (as of)")]).toEqual([FROM, TO]);
    expect(csvValue(o, "Generated by")).toBe(`${P}admin`);
  });

  test("EXP-2 Excel: a real workbook (opens with ExcelJS), one sheet per section, numbers stored as numbers", async () => {
    const r = await exportFile("admin", co.A, "xlsx", { branch: "ALL" });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(r.headers["content-disposition"]).toMatch(/filename="Dashboard_UAT-EXP-A-Trading_All-Branches_2094-06-01_to_2094-06-30\.xlsx"/);
    expect(r.body.readUInt32LE(0)).toBe(0x04034b50); // ZIP package
    const wb = await workbook(r.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "Overview", "Selected Period", "Period Series", "Revenue and Profit", "Revenue Trend", "Revenue Breakdown",
      "Expenses", "Expense Trend", "AR Aging", "AR Top Customers", "AP Aging", "AP Top Suppliers", "Cash Position", "Cash Movement",
    ]);
    const kpi = sheetRows(wb.getWorksheet("Revenue and Profit"), "Metric");
    expect(typeof kpi[0]["Current (PHP)"]).toBe("number");
    expect(kpi[0].From instanceof Date).toBe(true);
  });

  test("EXP-3 format and period are validated (no file for a bad request)", async () => {
    for (const [q, msg] of [
      [{ format: "pdf" }, /csv or xlsx/],
      [{ format: "" }, /csv or xlsx/],
      [{ format: "csv", from: "2094-13-01" }, /from/],
      [{ format: "csv", from: "2094-07-01", to: "2094-06-01" }, /on or before/],
      [{ format: "csv", from: "2080-01-01", to: "2094-06-01" }, /five years/],
      [{ format: "csv", to: "30/06/2094" }, /to must be a date/],
    ]) {
      const r = await request(app).get("/api/dashboard/export").query({ companyId: String(co.A), from: FROM, to: TO, branch: "ALL", ...q }).set(as("admin"));
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(msg);
      expect(r.headers["content-disposition"]).toBeUndefined();
    }
  });
});

describe("figures equal the dashboard and the reports", () => {
  let s, rows, wb;
  beforeAll(async () => {
    s = await summary("admin", co.A, { branch: "ALL" });
    rows = parseCsv((await exportFile("admin", co.A, "csv", { branch: "ALL" })).body);
    wb = await workbook((await exportFile("admin", co.A, "xlsx", { branch: "ALL" })).body);
  });

  test("EXP-4 MTD / YTD revenue, gross profit, net income, prior periods and variance = the dashboard (CSV and Excel)", () => {
    const k = s.sections.kpis;
    expect([k.mtd.current.revenue, k.mtd.prior.revenue, k.ytd.current.revenue, k.ytd.prior.revenue]).toEqual([1500, 300, 1800, 200]);
    const t = csvTable(rows, "Revenue, gross profit and net income");
    const x = sheetRows(wb.getWorksheet("Revenue and Profit"), "Metric");
    for (const [block, period] of [["mtd", "This month (MTD)"], ["ytd", "Year to date (YTD)"]]) {
      for (const [key, metric] of [["revenue", "Revenue"], ["grossProfit", "Gross profit"], ["netIncome", "Net income"]]) {
        const c = t.body.find((r) => r[0] === metric && r[1] === period);
        const e = x.find((r) => r.Metric === metric && r.Period === period);
        const v = k[block].variance[key];
        const num = (n) => (n === "" ? null : Number(n));
        expect([num(c[4]), c[5], c[6], num(c[7]), num(c[8]), num(c[9])]).toEqual([k[block].current[key], k.periods[`${block}Prior`].from, k.periods[`${block}Prior`].to, k[block].prior[key], v.amount, v.percent]);
        expect([e["Current (PHP)"], e["Prior period (PHP)"], e["Change (PHP)"], e["Change %"] ?? null]).toEqual([k[block].current[key], k[block].prior[key], v.amount, v.percent]);
      }
    }
    // net loss stays a plain negative number (no formula guard on numbers)
    expect(t.body.find((r) => r[0] === "Net income" && r[1] === "This month (MTD)")[4]).toBe("-650.00");
  });

  test("EXP-5 revenue and net income reconcile with the Income Statement for the same dates", async () => {
    const is = await request(app).get("/api/reports/income-statement")
      .query({ view: "structured", mode: "condensed", from: FROM, to: TO, ytd: "0", comparePrev: "0", companyId: String(co.A), branch: "ALL" }).set(as("admin"));
    expect(is.status).toBe(200);
    const col = is.body.meta.periods[0].key;
    const sel = csvTable(rows, `Selected period ${FROM}`);
    expect(Number(csvValue(sel, "Revenue"))).toBe(Math.round(is.body.sectionSubtotals.REVENUE[col] * 100) / 100);
    expect(Number(csvValue(sel, "Net income"))).toBe(Math.round(is.body.computed.NET_INCOME[col] * 100) / 100);
    expect(Number(csvValue(sel, "Gross profit"))).toBe(s.sections.income.grossProfit);
  });

  test("EXP-6 expense analytics (sections, groups, totals, prior, trend) = the dashboard", () => {
    const e = s.sections.kpis.expenses;
    const t = csvTable(rows, "Expenses by report section");
    for (const [block, period] of [["mtd", "This month (MTD)"], ["ytd", "Year to date (YTD)"]]) {
      const mine = t.body.filter((r) => r[0] === period);
      expect(mine.filter((r) => r[3] === "Report section").map((r) => [r[4], Number(r[5])])).toEqual(e[block].sections.map((x) => [x.label, x.amount]));
      expect(mine.filter((r) => r[3] === "Account group").map((r) => Number(r[5]))).toEqual(e[block].groups.map((x) => x.amount));
      expect(Number(mine.find((r) => r[4] === "Total expenses")[5])).toBe(e[block].total);
      expect(Number(mine.find((r) => r[4] === "Total expenses - prior period")[5])).toBe(e[block].priorTotal);
    }
    expect(e.mtd.total).toBe(2150);
    const trend = sheetRows(wb.getWorksheet("Expense Trend"), "Month");
    expect(trend.map((r) => [r.Month, r["Total expenses (PHP)"], r["Prior-year total (PHP)"]])).toEqual(e.trend.map((x) => [x.month, x.total, x.priorTotal]));
    const rt = sheetRows(wb.getWorksheet("Revenue Trend"), "Month");
    expect(rt.map((r) => [r.Month, r["Revenue (PHP)"], r["Prior-year revenue (PHP)"], r["Net income (PHP)"]])).toEqual(s.sections.kpis.trend.map((x) => [x.month, x.revenue, x.priorRevenue, x.netIncome]));
  });

  test("EXP-7 AR / AP aging = the AR / AP Aging reports (open, as of the period end)", async () => {
    for (const [kind, title] of [["ar", "Receivables aging"], ["ap", "Payables aging"]]) {
      const rep = await request(app).get(`/api/reports/${kind}-aging`).query({ asOf: TO, status: "OPEN", companyId: String(co.A), branch: "ALL" }).set(as("admin"));
      const t = csvTable(rows, title);
      const b = rep.body.bucketTotals.base;
      expect(["Current (not yet due)", "1-30 days overdue", "31-60 days overdue", "61-90 days overdue", "Over 90 days overdue", "Total outstanding"].map((l) => Number(csvValue(t, l))))
        .toEqual([b.current, b.days1to30, b.days31to60, b.days61to90, b.over90, b.total]);
    }
    expect(Number(csvValue(csvTable(rows, "Receivables aging"), "Total outstanding"))).toBe(650);
  });

  test("EXP-8 cash totals = the dashboard cash position; the running balance ends at the ending balance", () => {
    const c = s.sections.cash;
    const t = csvTable(rows, "Cash position");
    expect([`Opening balance (before ${FROM})`, "Inflows (debits)", "Outflows (credits)", `Ending balance (${TO})`].map((l) => Number(csvValue(t, l))))
      .toEqual([c.openingBalance, c.inflows, c.outflows, c.endingBalance]);
    const flow = sheetRows(wb.getWorksheet("Cash Movement"), "From");
    expect(flow.map((r) => [r["Inflows (PHP)"], r["Outflows (PHP)"]])).toEqual(c.series.map((x) => [x.inflows, x.outflows]));
    expect(flow[flow.length - 1]["Closing balance (PHP)"]).toBe(c.endingBalance);
  });
});

describe("scope: company, branch, zero-branch, empty", () => {
  test("EXP-9 one branch: the branch's own figures, named for that branch", async () => {
    const s = await summary("admin", co.A, { branch: String(br.A1) });
    const r = await exportFile("admin", co.A, "csv", { branch: String(br.A1) });
    expect(r.headers["content-disposition"]).toMatch(/Dashboard_UAT-EXP-A-Trading_UAT-EXP-A1_2094-06-01_to_2094-06-30\.csv/);
    const rows = parseCsv(r.body);
    expect(csvValue(csvTable(rows, "Dashboard export"), "Branch scope")).toBe(`Branch: ${P}A1`);
    expect(Number(csvValue(csvTable(rows, `Selected period ${FROM}`), "Revenue"))).toBe(s.sections.income.revenue);
    expect(s.sections.income.revenue).toBe(1000);
    expect(Number(csvValue(csvTable(rows, "Receivables aging"), "Total outstanding"))).toBe(400);
  });

  test("EXP-10 zero-branch company: whole-company scope, its own figures only; a guarded company name", async () => {
    const r = await exportFile("admin", co.Z, "csv");
    expect(r.status).toBe(200);
    expect(r.headers["content-disposition"]).toMatch(/Dashboard_UAT-EXP-Z_Company_2094-06-01_to_2094-06-30\.csv/);
    const rows = parseCsv(r.body);
    const o = csvTable(rows, "Dashboard export");
    expect(csvValue(o, "Company")).toBe(`'@${P}Z`); // formula lead guarded
    expect(csvValue(o, "Branch scope")).toBe("Whole company (no branches)");
    expect(Number(csvValue(csvTable(rows, `Selected period ${FROM}`), "Revenue"))).toBe(700);
  });

  test("EXP-11 a company with no records: zeros and stated empties - still a valid file", async () => {
    const rows = parseCsv((await exportFile("admin", co.E, "csv")).body);
    expect(Number(csvValue(csvTable(rows, `Selected period ${FROM}`), "Revenue"))).toBe(0);
    expect(csvValue(csvTable(rows, `Selected period ${FROM}`), "Net margin %")).toBe(""); // no revenue: no margin, not 0
    expect(rows.some((r) => r[0] === "No revenue recorded in this period.")).toBe(true);
    expect(rows.some((r) => r[0] === `No open receivables as of ${TO}.`)).toBe(true);
    const wb = await workbook((await exportFile("admin", co.E, "xlsx")).body);
    expect(wb.getWorksheet("AR Top Customers")).toBeTruthy();
  });
});

describe("security", () => {
  test("EXP-12 unauthorized sections are left out entirely (not named, no figures)", async () => {
    const noFin = await exportFile("noFin", co.A, "xlsx", { branch: "ALL" });
    expect(noFin.status).toBe(200);
    const names = (await workbook(noFin.body)).worksheets.map((w) => w.name);
    expect(names).toEqual(["Overview", "AR Aging", "AR Top Customers", "AP Aging", "AP Top Suppliers"]);
    const txt = parseCsv((await exportFile("noFin", co.A, "csv", { branch: "ALL" })).body).flat().join("\n");
    expect(txt).not.toMatch(/Revenue|Expenses|Cash position|Gross profit/);
    const noAr = (await workbook((await exportFile("noAr", co.A, "xlsx", { branch: "ALL" })).body)).worksheets.map((w) => w.name);
    expect(noAr).not.toContain("AR Aging");
    expect(noAr).not.toContain("AR Top Customers");
    expect(noAr).toContain("AP Aging");
    const noArText = await allText((await exportFile("noAr", co.A, "xlsx", { branch: "ALL" })).body);
    expect(noArText).not.toContain("Good Customer");
  });

  test("EXP-13 without DASHBOARD VIEW, for another company, or an unauthorized branch: refused, no file", async () => {
    const r1 = await request(app).get("/api/dashboard/export").query({ companyId: String(co.A), from: FROM, to: TO, format: "csv", branch: "ALL" }).set(as("noDash"));
    expect(r1.status).toBe(403);
    const r2 = await request(app).get("/api/dashboard/export").query({ companyId: String(co.A), from: FROM, to: TO, format: "csv" }).set(as("onlyZ"));
    expect([400, 403]).toContain(r2.status);
    const r3 = await request(app).get("/api/dashboard/export").query({ companyId: String(co.Z), from: FROM, to: TO, format: "csv", branch: String(br.A1) }).set(as("onlyZ"));
    expect([400, 403]).toContain(r3.status);
    const r4 = await request(app).get("/api/dashboard/export").query({ companyId: String(co.A), from: FROM, to: TO, format: "csv" });
    expect(r4.status).toBe(401);
    for (const r of [r1, r2, r3, r4]) expect(r.headers["content-disposition"]).toBeUndefined();
  });

  test("EXP-14 bank names, account names and numbers never appear (bank ownership unverified, FS-10)", async () => {
    const s = await summary("admin", co.A, { branch: "ALL" });
    expect(s.sections.cash.accounts.some((a) => a.bankName === SECRET.bankName)).toBe(true); // the dashboard panel lists it (known defect)
    const csv = (await exportFile("admin", co.A, "csv", { branch: "ALL" })).body.toString("utf8");
    const xlsx = await allText((await exportFile("admin", co.A, "xlsx", { branch: "ALL" })).body);
    for (const body of [csv, xlsx]) {
      for (const v of [SECRET.bankName, SECRET.accountName, SECRET.accountNo, SECRET.accountNo.slice(-4), `${P}BK`]) expect(body).not.toContain(v);
      expect(body).toMatch(/Bank names, account names and account numbers are not included/);
    }
  });

  test("EXP-15 formula injection: text starting with = + - @ is written literally (apostrophe), numbers untouched", async () => {
    const rows = parseCsv((await exportFile("admin", co.A, "csv", { branch: "ALL" })).body);
    expect(csvTable(rows, "Largest customer balances").body[0][0]).toBe(`'${EVIL_CUSTOMER}`);
    expect(csvTable(rows, "Largest supplier balances").body[0][0]).toBe(`'${EVIL_SUPPLIER}`);
    for (const r of rows) for (const c of r) expect(c).not.toMatch(/^ *[=+@]/);
    const wb = await workbook((await exportFile("admin", co.A, "xlsx", { branch: "ALL" })).body);
    const party = sheetRows(wb.getWorksheet("AR Top Customers"), "Customer")[0];
    expect(party.Customer).toBe(`'${EVIL_CUSTOMER}`);
    let formulas = 0;
    wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => { if (cell.type === ExcelJS.ValueType.Formula) formulas += 1; })));
    expect(formulas).toBe(0);
    expect(Exp.guardText("-5 units")).toBe("'-5 units");
    expect(Exp.guardText("  =1+1")).toBe("'  =1+1");
    expect(Exp.guardText("\tx")).toBe("'\tx");
    expect(Exp.guardText("Plain")).toBe("Plain");
  });

  test("EXP-16 concurrent exports (two companies, both formats) each return their own company", async () => {
    const jobs = [
      exportFile("admin", co.A, "csv", { branch: "ALL" }),
      exportFile("admin", co.Z, "csv"),
      exportFile("admin", co.A, "xlsx", { branch: "ALL" }),
      exportFile("admin", co.Z, "xlsx"),
    ];
    const [a, z, ax, zx] = await Promise.all(jobs);
    expect([a, z, ax, zx].map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(csvValue(csvTable(parseCsv(a.body), "Dashboard export"), "Company")).toBe(`${P}A Trading`);
    expect(csvValue(csvTable(parseCsv(z.body), "Dashboard export"), "Company")).toBe(`'@${P}Z`);
    expect(ax.headers["content-disposition"]).toMatch(/UAT-EXP-A-Trading/);
    expect(zx.headers["content-disposition"]).toMatch(/UAT-EXP-Z_Company/);
    expect(await allText(zx.body)).not.toContain("Good Customer");
  });

  test("EXP-17 every export is audited for its company", async () => {
    const [rows] = await pool.query("SELECT action, entity_type, company_id, after_data FROM audit_logs WHERE module = 'DASHBOARD' AND action = 'EXPORT' AND company_id = ? ORDER BY id DESC LIMIT 1", [co.Z]);
    expect(rows.length).toBe(1);
    const after = typeof rows[0].after_data === "string" ? JSON.parse(rows[0].after_data) : rows[0].after_data;
    expect(after).toMatchObject({ from: FROM, to: TO, scope: "Whole company (no branches)" });
  });
});

describe("export model (pure)", () => {
  const meta = { companyId: 9, companyName: "Co", currency: { code: "PHP" }, branch: { scope: "COMPANY", branches: [] }, from: FROM, to: TO, granularity: "week", generatedAt: "2094-07-01T00:00:00.000Z" };
  test("EXP-18 a section that failed to load is named, never exported as zeros; forbidden ones are not mentioned", () => {
    const m = Exp.buildExportModel({ meta, sections: { income: { status: "error", message: "x" }, kpis: { status: "forbidden" }, receivables: { status: "forbidden" } } }, { username: "u" });
    expect(m.tables.map((t) => t.id)).toEqual(["overview"]);
    const o = Object.fromEntries(m.tables[0].rows.map((r) => [r[0].v, r[1].v]));
    expect(o["Could not be loaded"]).toMatch(/^Selected period income - not included/);
    expect(JSON.stringify(m)).not.toMatch(/Receivables aging/);
  });

  test("EXP-19 file names: unsafe characters removed, period and scope kept", () => {
    expect(Exp.exportFilename({ ...meta, companyName: 'A/B "C"; =x' }, "csv")).toBe(`Dashboard_A-B-C-x_Company_${FROM}_to_${TO}.csv`);
    expect(Exp.exportFilename({ ...meta, companyName: "***" }, "xlsx")).toBe(`Dashboard_Company-9_Company_${FROM}_to_${TO}.xlsx`);
  });
});
