// Phase 5A.1 - Journal Voucher import hardening.
//   hostile / malformed files refused before parsing (ZIP bombs, size-lying
//   parts, too many sheets / rows / columns, long cells, macros, non-UTF-8 /
//   binary CSV), formula handling and formula-injection-safe error report,
//   expiry of unconfirmed previews (410, EXPIRED history kept, staged rows
//   removed, committed batches and JVs untouched, locked batches skipped,
//   company isolation, idempotent sweep, hourly job).
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-JVH-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const ExcelJS = require("exceljs");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const TransactionCurrencyService = require("../services/transactionCurrencyService");
const JvImport = require("../services/jvImportService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-JVH-";
const D = "2026-10-15";
const ids = { companies: [], users: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {}, party = {};
let seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const vno = (tag) => `${P}${tag}-${++seq}`;

async function permId(moduleKey, action) {
  return (await one("SELECT id FROM permissions WHERE module_key = ? AND action = ?", [moduleKey, action])).id;
}
async function mkUser(tag, roleCode, companies, branches = [], { importGrant = false, jvCreate = null } = {}) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  if (importGrant) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, 1, 'UAT-JVH explicit grant')", [u.insertId, await permId("TRANSACTIONS.IMPORT", "CREATE")]);
  if (jvCreate !== null) await pool.query("INSERT INTO user_permissions (user_id, permission_id, granted, reason) VALUES (?, ?, ?, 'UAT-JVH')", [u.insertId, await permId("TRANSACTIONS.JV", "CREATE"), jvCreate ? 1 : 0]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, branchId = null) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
}

// ---- file builders ----
const HEAD = ["Voucher No", "Transaction Date", "Reference No", "Prepared For", "Description", "Remarks", "Account Code", "Account Title", "Particulars", "Gen Ref", "Debit", "Credit", "Branch Code", "Currency"];
// row: { v, d, ref, desc, a, p, g, dr, cr, b, cur, extra }
const toCells = (r) => [r.v ?? "", r.d ?? "", r.ref ?? "", r.pf ?? "", r.desc ?? "", r.rem ?? "", r.a ?? "", "", r.p ?? "", r.g ?? "", r.dr ?? "", r.cr ?? "", r.b ?? "", r.cur ?? ""];
const csvCell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
function csv(rows, { head = HEAD, extraHead = [], extra = () => [] } = {}) {
  return Buffer.from([[...head, ...extraHead], ...rows.map((r) => [...toCells(r), ...extra(r)])].map((r) => r.map(csvCell).join(",")).join("\r\n"), "utf8");
}
async function xlsx(rows, { excelDates = true } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Example").addRow(["Voucher No"]); // a sheet before the import sheet - never imported
  const ws = wb.addWorksheet("Import Template");
  ws.addRow(HEAD.map((h, i) => (i === 0 || i === 1 || i === 6 || i === 10 || i === 11 ? `${h} *` : h)));
  for (const r of rows) {
    const cells = toCells(r);
    if (excelDates && r.d) cells[1] = new Date(`${r.d}T00:00:00Z`);
    if (typeof r.dr === "number") cells[10] = r.dr;
    if (typeof r.cr === "number") cells[11] = r.cr;
    ws.addRow(cells);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const jv2 = (v, amount, extra = {}) => [
  { v, d: D, ref: "R-1", desc: "UAT import", a: acc.EXP.code, p: "dr", dr: amount, ...extra },
  { v, a: acc.CASH.code, p: "cr", cr: amount },
];

function previewReq(who, buf, name, fields = {}) {
  let r = request(app).post("/api/transaction-import/jv/preview").set(as(who)).attach("file", buf, name);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r;
}
const commitReq = (who, batchId, body = {}) => request(app).post("/api/transaction-import/jv/commit").set(as(who)).send({ batchId, ...body });
async function previewOk(who, buf, name, fields = { branchId: br.A1 }) {
  const r = await previewReq(who, buf, name, fields);
  if (r.status !== 200) throw new Error(`preview ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const allErrors = (body) => body.documents.flatMap((d) => [...d.errors, ...d.lines.flatMap((l) => l.errors)]);
const errText = (body) => allErrors(body).map((e) => e.message).join(" | ");
const jvCount = async (companyId = co.A) => Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ?", [companyId])).n);
const batchJvs = async (batchId) => q("SELECT h.* FROM transaction_import_documents d JOIN jv_headers h ON h.id = d.document_id WHERE d.batch_id = ? ORDER BY h.id", [batchId]);

beforeAll(async () => {
  assertNotProductionDatabase();
  for (const tag of ["A", "B"]) {
    const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}${tag}`]);
    co[tag] = c.insertId; ids.companies.push(c.insertId);
    await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: c.insertId });
  }
  for (const [code, c] of [["A1", "A"], ["A2", "A"], ["B1", "B"]]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co[c], `${P}${code}`, `${P}${code}`]))[0].insertId;
  await mkUser("importer", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importer2", "ACCOUNTANT", [co.A], [br.A1, br.A2], { importGrant: true });
  await mkUser("importerA2", "ACCOUNTANT", [co.A], [br.A2], { importGrant: true });
  await mkUser("noImport", "ACCOUNTANT", [co.A], [br.A1]);
  await mkUser("noJvCreate", "ACCOUNTANT", [co.A], [br.A1], { importGrant: true, jvCreate: false });
  await mkUser("adminImp", "ADMIN", [co.A], [], { importGrant: true });
  await mkUser("checker", "ADMIN", [co.A]);
  await mkUser("adminB", "ADMIN", [co.B], [], { importGrant: true });
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("CASH", "ASSET");
  await mkAccount("A2ONLY", "EXPENSE", br.A2);
  const [g] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co.A, `${P}SUP`, `${P}Supplier`]);
  party.SUP = { id: g.insertId, code: `${P}SUP` };
  const [gb] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE')", [co.B, `${P}SUPB`, `${P}SupplierB`]);
  party.SUPB = { id: gb.insertId, code: `${P}SUPB` };
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_import_batches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM jv_lines l JOIN jv_headers h ON h.id = l.jv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM jv_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_currency_snapshots", "audit_logs", "general_libraries", "accounting_periods"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM user_permissions WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});


// ---- Phase 5A.1 helpers ----
const JSZip = require("jszip");
const Safety = require("../services/importFileSafety");
const CleanupJob = require("../jobs/importBatchCleanupJob");
const expireNow = (batchId) => pool.query("UPDATE transaction_import_batches SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE id = ?", [batchId]);
const batchRow = (id) => one("SELECT status, expires_at, expired_at, created_count FROM transaction_import_batches WHERE id = ?", [id]);
const stagedRows = async (id) => Number((await one("SELECT COUNT(*) n FROM transaction_import_rows WHERE batch_id = ?", [id])).n);
async function xlsxCells(rowsOfCells) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Import Template");
  ws.addRow(HEAD);
  for (const cells of rowsOfCells) ws.addRow(cells);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const cells = (v, d, account, dr, cr, extra = {}) => {
  const c = [v, d ? new Date(`${d}T00:00:00Z`) : null, extra.ref ?? "", extra.pf ?? "", extra.desc ?? "", "", account, "", extra.p ?? "x", "", dr ?? null, cr ?? null, "", ""];
  return c;
};

describe("Phase 5A.1 - hostile files are refused before anything is staged", () => {
  const stagedCount = async () => Number((await one("SELECT COUNT(*) n FROM transaction_import_batches WHERE created_by = ?", [usr.importer.id])).n);

  test("JVH-1 malformed / truncated / not-a-workbook / renamed / non-UTF-8 / binary files: clear 400s, no stack or path, nothing staged", async () => {
    const before = await stagedCount();
    const good = await xlsx(jv2(vno("H"), 10));
    const cases = [
      [Buffer.from("definitely not a zip file, just text"), "a.xlsx", "IMPORT_FILE_MALFORMED"],
      [good.subarray(0, Math.floor(good.length / 2)), "half.xlsx", "IMPORT_FILE_MALFORMED"],
      [await new JSZip().file("readme.txt", "hi").generateAsync({ type: "nodebuffer" }), "zip.xlsx", "IMPORT_FILE_MALFORMED"],
      [good, "renamed.csv", "IMPORT_FILE_MALFORMED"],
      [Buffer.concat([Buffer.from("Voucher No,Transaction Date,Account Code,Debit,Credit\r\nJV-1,2026-10-15,"), Buffer.from([0xf1]), Buffer.from(",1,\r\n")]), "latin1.csv", "IMPORT_FILE_ENCODING"],
      [Buffer.from("Voucher No,Debit\r\nA\u0000B,1"), "nul.csv", "IMPORT_FILE_MALFORMED"],
      [Buffer.from('Voucher No,Transaction Date,Account Code,Debit,Credit\r\n"unclosed,2026-10-15,X,1,\r\n'), "quote.csv", "IMPORT_FILE_UNREADABLE"],
    ];
    for (const [buf, name, expectCode] of cases) {
      const r = await previewReq("importer", buf, name, { branchId: br.A1 });
      expect([name, r.status, r.body.code]).toEqual([name, 400, expectCode]);
      expect(r.body.message).not.toMatch(/at \w+ \(|node_modules|[A-Z]:\\|\/src\/|Error:/);
    }
    expect(await stagedCount()).toBe(before);
  });

  test("JVH-2 a decompression bomb and a size-lying part are refused (413) although the upload itself is small", async () => {
    const before = await stagedCount();
    const bomb = await (await JSZip.loadAsync(await xlsx(jv2(vno("B"), 10)))).file("xl/media/pad.bin", Buffer.alloc(60 * 1024 * 1024, 0)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    expect(bomb.length).toBeLessThan(JvImport.MAX_FILE_BYTES);
    const r = await previewReq("importer", bomb, "bomb.xlsx", { branchId: br.A1 });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("IMPORT_FILE_TOO_LARGE_UNPACKED");
    expect(await stagedCount()).toBe(before);
  });

  test("JVH-3 too many sheets, a macro workbook, too many rows / columns and an over-long cell are refused", async () => {
    const wb = new ExcelJS.Workbook();
    for (let i = 0; i <= Safety.LIMITS.maxWorksheets; i++) wb.addWorksheet(i === 0 ? "Import Template" : `S${i}`).addRow(HEAD);
    const sheets = await previewReq("importer", Buffer.from(await wb.xlsx.writeBuffer()), "sheets.xlsx", { branchId: br.A1 });
    expect([sheets.status, sheets.body.code]).toEqual([400, "IMPORT_FILE_TOO_COMPLEX"]);
    const macro = await (await JSZip.loadAsync(await xlsx(jv2(vno("M"), 10)))).file("xl/vbaProject.bin", "vba").generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    expect((await previewReq("importer", macro, "macro.xlsx", { branchId: br.A1 })).body.code).toBe("IMPORT_FILE_MACROS");
    const rowsWb = new ExcelJS.Workbook();
    const ws = rowsWb.addWorksheet("Import Template");
    ws.addRow(HEAD);
    for (let i = 0; i < JvImport.MAX_ROWS * 2 + 1; i++) ws.addRow([`${P}R${i}`]);
    const tooMany = await previewReq("importer", Buffer.from(await rowsWb.xlsx.writeBuffer()), "rows.xlsx", { branchId: br.A1 });
    expect([tooMany.status, tooMany.body.code]).toEqual([413, "IMPORT_TOO_MANY_ROWS"]);
    const wide = await previewReq("importer", Buffer.from(`${HEAD.join(",")}${",x".repeat(Safety.LIMITS.maxColumns)}\r\nJV,2026-10-15\r\n`), "wide.csv", { branchId: br.A1 });
    expect([wide.status, wide.body.code]).toEqual([400, "IMPORT_FILE_TOO_COMPLEX"]);
    const long = await previewReq("importer", await xlsxCells([cells(vno("L"), D, acc.EXP.code, 1, null, { desc: "d".repeat(Safety.LIMITS.maxCellChars + 1) })]), "long.xlsx", { branchId: br.A1 });
    expect([long.status, long.body.code]).toEqual([400, "IMPORT_CELL_TOO_LONG"]);
    expect(long.body.message).toMatch(/Row 2, column 5/);
    const longCsv = await previewReq("importer", csv([{ v: vno("L"), d: D, a: acc.EXP.code, dr: 1, desc: "d".repeat(Safety.LIMITS.maxCellChars + 1) }]), "long.csv", { branchId: br.A1 });
    expect([longCsv.status, longCsv.body.code]).toEqual([400, "IMPORT_CELL_TOO_LONG"]);
  });

  test("JVH-4 formulas: a calculated value is used, a formula without a value or an Excel error is a row error, formula-like text is refused", async () => {
    const v1 = vno("F"), v2 = vno("F"), v3 = vno("F");
    const buf = await xlsxCells([
      cells(v1, D, acc.EXP.code, { formula: "40+60", result: 100 }, null), cells(v1, null, acc.CASH.code, null, 100),
      cells(v2, D, acc.EXP.code, { formula: "Z99" }, null), cells(v2, null, acc.CASH.code, null, { error: "#REF!" }),
      cells(v3, D, acc.EXP.code, 5, null, { desc: '=HYPERLINK("http://evil.invalid","x")' }), cells(v3, null, acc.CASH.code, null, 5, { p: "-Rent" }),
    ]);
    const p = await previewOk("importer", buf, "f.xlsx");
    const byV = Object.fromEntries(p.documents.map((d) => [d.voucherNo, d]));
    expect([byV[v1].status, byV[v1].totalDebit]).toEqual(["VALID", 100]);
    const e2 = allErrors({ documents: [byV[v2]] }).map((e) => e.message).join(" | ");
    expect(e2).toMatch(/formula without a calculated value/);
    expect(e2).toMatch(/Excel error #REF!/);
    const e3 = allErrors({ documents: [byV[v3]] }).map((e) => [e.column, e.message]);
    expect(e3).toEqual(expect.arrayContaining([["Description", expect.stringMatching(/starts like a spreadsheet formula/)], ["Particulars", expect.stringMatching(/"-Rent" starts like a spreadsheet formula/)]]));
    const ok = await previewOk("importer", csv(jv2(vno("F"), 5, { desc: "- rent, net of -5 adj" })), "ok.csv");
    expect(ok.canCommit).toBe(true);
  });

  test("JVH-5 the error report CSV lists every problem and neutralises formula starts; another branch cannot read it", async () => {
    const p = await previewOk("importer", csv([{ v: "=1+1", d: D, a: acc.EXP.code, dr: 1 }, { v: vno("E"), d: D, a: `${P}NOPE`, dr: 1 }]), "err.csv");
    const r = await request(app).get(`/api/transaction-import/jv/batches/${p.batchId}/errors.csv`).set(as("importer"));
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/csv/);
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    const lines = r.text.replace(/^﻿/, "").trim().split(/\r\n/);
    expect(lines[0]).toBe("Row,Voucher No,Column,Message");
    expect(lines.some((l) => l.startsWith("2,'=1+1,Voucher No,"))).toBe(true);
    expect(lines.some((l) => /^3,UAT-JVH-E-\d+,Account Code,Account UAT-JVH-NOPE does not exist/.test(l))).toBe(true);
    for (const l of lines.slice(1)) for (const cell of l.split(",")) expect(cell).not.toMatch(/^[=+@]/);
    expect((await request(app).get(`/api/transaction-import/jv/batches/${p.batchId}/errors.csv`).set(as("importerA2"))).status).toBe(404);
    expect((await request(app).get(`/api/transaction-import/jv/batches/${p.batchId}/errors.csv`).set(as("adminB"))).status).toBe(404);
    expect((await request(app).get(`/api/transaction-import/jv/batches/${p.batchId}/errors.csv`).set(as("noImport"))).status).toBe(403);
  });
});

describe("Phase 5A.1 - expiry of unconfirmed previews", () => {
  test("JVH-6 a preview carries its expiry; an expired preview cannot be confirmed (410), is kept as EXPIRED history, its staged rows are removed, nothing is created", async () => {
    const v = vno("X");
    const p = await previewOk("importer", csv(jv2(v, 10)), "x.csv");
    expect(p.expiresInHours).toBe(24);
    const b0 = await one("SELECT TIMESTAMPDIFF(MINUTE, NOW(), expires_at) AS m FROM transaction_import_batches WHERE id = ?", [p.batchId]);
    expect(Number(b0.m)).toBeGreaterThan(24 * 60 - 3);
    expect(await stagedRows(p.batchId)).toBe(2);
    await expireNow(p.batchId);
    const c = await commitReq("importer", p.batchId);
    expect([c.status, c.body.code]).toEqual([410, "IMPORT_BATCH_EXPIRED"]);
    const b = await batchRow(p.batchId);
    expect([b.status, b.expired_at !== null, Number(b.created_count)]).toEqual(["EXPIRED", true, 0]);
    expect(await stagedRows(p.batchId)).toBe(0);
    expect(Number((await one("SELECT COUNT(*) n FROM jv_headers WHERE company_id = ? AND voucher_no = ?", [co.A, v])).n)).toBe(0);
    const again = await commitReq("importer", p.batchId);
    expect([again.status, again.body.code]).toEqual([410, "IMPORT_BATCH_EXPIRED"]);
    const audits = await q("SELECT action FROM audit_logs WHERE entity_type = 'IMPORT_BATCH' AND entity_id = ? ORDER BY id", [p.batchId]);
    expect(audits.map((a) => a.action)).toEqual(["PREVIEW", "EXPIRE", "COMMIT_REJECTED"]);
    const errReport = await request(app).get(`/api/transaction-import/jv/batches/${p.batchId}/errors.csv`).set(as("importer"));
    expect(errReport.status).toBe(410);
    const hist = await request(app).get("/api/transaction-import/jv/batches").set(as("importer"));
    expect(hist.body.batches.find((x) => x.id === p.batchId).status).toBe("EXPIRED");
  });

  test("JVH-7 the sweep expires only unconfirmed, overdue previews: committed batches, their rows and JVs, and fresh previews are untouched; idempotent", async () => {
    const pExp = await previewOk("importer", csv(jv2(vno("SW"), 10)), "a.csv");
    const pBad = await previewOk("importer", csv([{ v: vno("SW"), d: D, a: acc.EXP.code, dr: 1 }]), "b.csv");
    const pFresh = await previewOk("importer", csv(jv2(vno("SW"), 10)), "c.csv");
    const pDone = await previewOk("importer", csv(jv2(vno("SW"), 10)), "d.csv");
    expect((await commitReq("importer", pDone.batchId)).status).toBe(200);
    for (const id of [pExp.batchId, pBad.batchId, pDone.batchId]) await expireNow(id); // even a COMMITTED one past its window
    const r1 = await JvImport.expireStaleBatches({ companyId: co.A });
    expect(r1.expired).toBe(2);
    expect((await batchRow(pExp.batchId)).status).toBe("EXPIRED");
    expect((await batchRow(pBad.batchId)).status).toBe("EXPIRED");
    expect((await batchRow(pFresh.batchId)).status).toBe("PREVIEWED");
    expect(await stagedRows(pFresh.batchId)).toBe(2);
    expect((await batchRow(pDone.batchId)).status).toBe("COMMITTED");
    expect(await stagedRows(pDone.batchId)).toBe(2);
    expect(await batchJvs(pDone.batchId)).toHaveLength(1);
    expect((await JvImport.expireStaleBatches({ companyId: co.A })).expired).toBe(0); // idempotent
    expect((await commitReq("importer", pFresh.batchId)).status).toBe(200); // a fresh preview still confirms
  });

  test("JVH-8 a batch that is being confirmed (row locked) is never expired underneath it", async () => {
    const p = await previewOk("importer", csv(jv2(vno("LK"), 10)), "lk.csv");
    await expireNow(p.batchId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query("SELECT id FROM transaction_import_batches WHERE id = ? FOR UPDATE", [p.batchId]); // a confirmation in progress
      expect((await JvImport.expireStaleBatches({ companyId: co.A })).expired).toBe(0);
      expect((await batchRow(p.batchId)).status).toBe("PREVIEWED");
      expect(await stagedRows(p.batchId)).toBe(2);
      const busy = await commitReq("importer", p.batchId);
      expect([busy.status, busy.body.code]).toEqual([409, "IMPORT_BATCH_COMMIT_IN_PROGRESS"]);
    } finally {
      await conn.rollback();
      conn.release();
    }
    expect((await JvImport.expireStaleBatches({ companyId: co.A })).expired).toBe(1);
  });

  test("JVH-9 company isolation: a company's sweep (and a preview's housekeeping) never touches another company's batches; the hourly job covers all", async () => {
    const pA = await previewOk("importer", csv(jv2(vno("IS"), 10)), "ia.csv");
    const pB = await previewOk("adminB", csv([{ v: vno("IS"), d: D, a: acc.EXP.code, dr: 1 }, { v: `${P}IS-${seq}`, a: acc.CASH.code, cr: 1 }]), "ib.csv", { branchId: br.B1 });
    await expireNow(pA.batchId);
    await expireNow(pB.batchId);
    await previewOk("importer", csv(jv2(vno("IS"), 10)), "trigger.csv"); // company A housekeeping
    expect((await batchRow(pA.batchId)).status).toBe("EXPIRED");
    expect((await batchRow(pB.batchId)).status).toBe("PREVIEWED");
    expect(await stagedRows(pB.batchId)).toBeGreaterThan(0);
    const run = await CleanupJob.runOnce();
    expect(run.expired).toBeGreaterThanOrEqual(1);
    expect((await batchRow(pB.batchId)).status).toBe("EXPIRED");
    const audit = await one("SELECT company_id FROM audit_logs WHERE entity_type = 'IMPORT_BATCH' AND entity_id = ? AND action = 'EXPIRE'", [pB.batchId]);
    expect(audit.company_id).toBe(co.B);
  });

  test("JVH-10 the expiry migration is in place and replays safely (columns, index)", async () => {
    const cols = await q("SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_import_batches' AND COLUMN_NAME IN ('expires_at', 'expired_at') ORDER BY c");
    expect(cols.map((r) => r.c)).toEqual(["expired_at", "expires_at"]);
    const idx = await q("SELECT DISTINCT INDEX_NAME i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_import_batches' AND INDEX_NAME = 'idx_tib_expiry'");
    expect(idx).toHaveLength(1);
    const { MIGRATION_ORDER } = require("../scripts/migrationOrder");
    expect(MIGRATION_ORDER.indexOf("phase5a1_import_batch_expiry_migration.sql")).toBe(MIGRATION_ORDER.indexOf("phase5a_transaction_import_migration.sql") + 1);
  });
});
