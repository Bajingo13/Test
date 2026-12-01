// Phase 5B.1B - backend APV tax-line integrity (services/apvTaxLineGuard.js).
//   direct API: a tax-control account (COA validation INPUT VAT / OUTPUT VAT /
//   EXPANDED TAX / FINAL TAX) without its structured entry, and a structured
//   VAT / EWT entry on an ordinary account, are refused on create AND edit;
//   the form's VAT / EWT workflow (structured entries) creates, re-saves and
//   posts exactly as before; a Draft that already holds such a line (recurring
//   generation, pre-tax-entry Drafts) is carried through unchanged but cannot
//   gain a new / changed one; flag changes; branch isolation; Maker-Checker.
// Maker-Checker ENFORCED. Local test database only. Prefix UAT-ATX-.
process.env.POSTING_SOD_TEST_BYPASS = "0";
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { signSessionToken } = require("../lib/sessionPolicy");
const CurrencyService = require("../services/currencyService");
const { assertNotProductionDatabase } = require("../lib/testDatabaseGuard");

jest.setTimeout(300000);

const P = "UAT-ATX-";
const D = "2026-10-15";
const ATC = `ATX${String(Date.now()).slice(-6)}`;
const ids = { companies: [], users: [] };
const co = {}, br = {}, tok = {}, usr = {}, acc = {};
let supId, seq = 0;
const as = (who) => ({ Authorization: `Bearer ${tok[who]}` });
const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0];
const round = (n) => Math.round(Number(n) * 100) / 100;

async function mkUser(tag, roleCode, companies, branches) {
  const [[role]] = await pool.query("SELECT id FROM roles WHERE code = ?", [roleCode]);
  const [u] = await pool.query("INSERT INTO users (username, full_name, password, role_id, status) VALUES (?, ?, 'x', ?, 'ACTIVE')", [`${P}${tag}`, `${P}${tag}`, role.id]);
  for (const c of companies) await pool.query("INSERT INTO user_companies (user_id, company_id) VALUES (?, ?)", [u.insertId, c]);
  for (const b of branches) await pool.query("INSERT INTO user_branches (user_id, branch_id) VALUES (?, ?)", [u.insertId, b]);
  ids.users.push(u.insertId);
  usr[tag] = { id: u.insertId, username: `${P}${tag}`, role: roleCode, roleCode, token_version: 0 };
  tok[tag] = signSessionToken(usr[tag]);
}
async function mkAccount(key, cls, { flag = null, branchId = null } = {}) {
  const [r] = await pool.query("INSERT INTO chart_of_accounts (code, account_date, title, account_class, branch_id) VALUES (?, '2020-01-01', ?, ?, ?)", [`${P}${key}`, `${P}${key} title`, cls, branchId]);
  acc[key] = { id: r.insertId, code: `${P}${key}` };
  if (flag) await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)", [r.insertId, flag]);
}
const L = (key, debit, credit, extra = {}) => ({ accountId: acc[key].id, accountCode: acc[key].code, accountTitle: `${acc[key].code} title`, particulars: key, genRef: "", genName: "", debit, credit, ...extra });
const vatEntry = (key, { gross = 11200, net = 10000, vat = 1200 } = {}) => ({
  entryType: "INPUT_VAT", accountId: acc[key].id, partyId: supId, partyName: `${P}Supplier`, partyTin: "111-222-333-000", partyAddress: "Manila",
  transactionDate: D, grossAmount: gross, netAmount: net, vatRate: 12, vatAmount: vat, vatTreatment: "STANDARD", vatCode: null, vatEntryMode: "INCLUSIVE", purchaseClassification: "Services",
});
const ewtEntry = (key) => ({
  entryType: "EWT", accountId: acc[key].id, partyId: supId, partyName: `${P}Supplier`, partyTin: "111-222-333-000", partyAddress: "Manila",
  transactionDate: D, atcCode: ATC, taxType: "EWT", taxableBase: 10000, withheldAmount: 1000,
});
// the form's modern VAT + EWT APV: Dr Expense 10,000 / Dr Input VAT 1,200 / Cr EWT 1,000 / Cr AP 10,200
const formLines = (ewtKey = "EWT") => [
  L("EXP", 10000, 0),
  L("IVAT", 1200, 0, { taxEntry: vatEntry("IVAT") }),
  L(ewtKey, 0, 1000, { taxEntry: ewtEntry(ewtKey) }),
  L("AP", 0, 10200),
];
function body(lines, extra = {}) {
  const totalDebit = round(lines.reduce((s, l) => s + Number(l.debit || 0), 0));
  return { voucherNo: `${P}APV-${++seq}`, supplierId: supId, supplierName: `${P}Supplier`, transactionDate: D, referenceNo: "R", description: "UAT-ATX",
    currency: { companyId: co.A }, branchId: br.A1, lines, totalDebit, totalCredit: totalDebit, ...extra };
}
const create = (b, who = "maker") => request(app).post("/api/apv").set(as(who)).send(b);
const put = (id, b, who) => request(app).put(`/api/apv/${id}`).set(as(who)).send(b);
const entries = (id) => q("SELECT entry_type, line_id FROM transaction_tax_entries WHERE transaction_type = 'APV' AND transaction_id = ? ORDER BY entry_type", [id]);
// GET -> PUT body exactly as the form re-sends it (taxEntry re-attached by line id)
async function reloadBody(id, extra = {}) {
  const r = await request(app).get(`/api/apv/${id}?companyId=${co.A}`).set(as("checker"));
  if (r.status !== 200) throw new Error(`get apv ${r.status}`);
  const b = r.body;
  const te = new Map((b.taxEntries || []).map((t) => [Number(t.lineId), t]));
  return {
    voucherNo: b.voucherNo, supplierId: b.supplierId, supplierName: b.supplierName, transactionDate: b.transactionDate, dueDate: b.dueDate,
    referenceNo: b.referenceNo, description: b.description, remarks: b.remarks, totalDebit: Number(b.totalDebit), totalCredit: Number(b.totalCredit),
    atcCode: b.atcCode || undefined, taxWithheldAmount: b.taxWithheldAmount == null ? undefined : Number(b.taxWithheldAmount),
    lines: b.lines.map((l) => ({
      accountId: l.accountId, accountCode: l.accountCode, accountTitle: l.accountTitle, particulars: l.particulars, genRef: l.genRef, genName: l.genName,
      debit: Number(l.foreignDebit ?? l.debit), credit: Number(l.foreignCredit ?? l.credit), ...(te.has(Number(l.id)) ? { taxEntry: te.get(Number(l.id)) } : {}),
    })),
    currency: { companyId: co.A }, branchId: b.branchId, ...extra,
  };
}

beforeAll(async () => {
  assertNotProductionDatabase();
  const [c] = await pool.query("INSERT INTO companies (name, status) VALUES (?, 'Active')", [`${P}A`]);
  co.A = c.insertId; ids.companies.push(c.insertId);
  await CurrencyService.createCurrency({ id: 0, roleCode: "SUPER_ADMIN" }, { currencyCode: "PHP", currencyName: "Philippine Peso", currencySymbol: "P", decimalPlaces: 2, symbolPosition: "BEFORE", defaultRateMode: "BASE", isBaseCurrency: true, companyId: co.A });
  for (const code of ["A1", "A2"]) br[code] = (await pool.query("INSERT INTO branches (company_id, name, code, status) VALUES (?, ?, ?, 'ACTIVE')", [co.A, `${P}${code}`, `${P}${code}`]))[0].insertId;
  await mkUser("maker", "ACCOUNTANT", [co.A], [br.A1, br.A2]);
  await mkUser("checker", "ADMIN", [co.A], []);
  await mkAccount("EXP", "EXPENSE");
  await mkAccount("AP", "LIABILITY", { flag: "AP CODE" });
  await mkAccount("IVAT", "ASSET", { flag: "INPUT VAT" });
  await mkAccount("OVAT", "LIABILITY", { flag: "OUTPUT VAT" });
  await mkAccount("EWT", "LIABILITY", { flag: "EXPANDED TAX" });
  await mkAccount("FWT", "LIABILITY", { flag: "FINAL TAX" });
  await mkAccount("EWTSP", "LIABILITY", { flag: " expanded tax " });
  await mkAccount("PLAIN", "LIABILITY"); // ordinary - no tax validation
  await mkAccount("NAMED", "ASSET"); // titled below like an Input VAT account, no tax validation
  await pool.query("UPDATE chart_of_accounts SET title = 'Input VAT' WHERE id = ?", [acc.NAMED.id]);
  await mkAccount("EWTA2", "LIABILITY", { flag: "EXPANDED TAX", branchId: br.A2 });
  const [g] = await pool.query("INSERT INTO general_libraries (company_id, code, party_type, name, status, tin) VALUES (?, ?, 'SUPPLIER', ?, 'ACTIVE', '111-222-333-000')", [co.A, `${P}SUP`, `${P}Supplier`]);
  supId = g.insertId;
  await pool.query("INSERT INTO ewt_library (atc_code, description, rate, tax_type, status) VALUES (?, 'UAT-ATX fixture', 10, 'EWT', 'ACTIVE')", [ATC]);
});

afterAll(async () => {
  try {
    const cos = ids.companies.concat(0);
    await pool.query("DELETE FROM transaction_tax_entries WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE l FROM apv_lines l JOIN apv_headers h ON h.id = l.apv_id WHERE h.company_id IN (?)", [cos]);
    await pool.query("DELETE FROM apv_headers WHERE company_id IN (?)", [cos]);
    for (const t of ["transaction_currency_snapshots", "audit_logs", "general_libraries"]) await pool.query(`DELETE FROM ${t} WHERE company_id IN (?)`, [cos]).catch(() => {});
    await pool.query("DELETE FROM currencies WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM ewt_library WHERE atc_code = ?", [ATC]);
    await pool.query("DELETE FROM audit_logs WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM coa_validations WHERE coa_id IN (SELECT id FROM chart_of_accounts WHERE code LIKE ?)", [`${P}%`]);
    await pool.query("DELETE FROM chart_of_accounts WHERE code LIKE ?", [`${P}%`]);
    await pool.query("DELETE FROM user_branches WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM user_companies WHERE user_id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [ids.users.concat(0)]);
    await pool.query("DELETE FROM branches WHERE company_id IN (?)", [cos]);
    await pool.query("DELETE FROM companies WHERE id IN (?)", [cos]);
  } finally {
    await pool.end();
  }
});

describe("direct API cannot bypass the tax-line rule", () => {
  test("ATX-1 create: a tax-control line without its structured entry is refused - Input VAT, Expanded Tax, Final Tax, Output VAT, odd-case flag", async () => {
    const cases = [
      [[L("EXP", 100, 0), L("IVAT", 12, 0), L("AP", 0, 112)], "APV_TAX_LINE_REQUIRES_TAX_ENTRY", /Line 2: account UAT-ATX-IVAT is an Input VAT account\. Add it through the APV form's VAT entry/],
      [[L("EXP", 100, 0), L("EWT", 0, 1), L("AP", 0, 99)], "APV_TAX_LINE_REQUIRES_TAX_ENTRY", /Line 2: account UAT-ATX-EWT is a withholding tax \(Expanded \/ Final Tax\) account\. Add it through the APV form's EWT entry \(ATC code\)/],
      [[L("EXP", 100, 0), L("FWT", 0, 20), L("AP", 0, 80)], "APV_TAX_LINE_REQUIRES_TAX_ENTRY", /UAT-ATX-FWT is a withholding tax/],
      [[L("EXP", 100, 0), L("OVAT", 0, 12), L("AP", 0, 88)], "APV_TAX_ACCOUNT_NOT_ALLOWED", /an APV cannot use Output VAT account UAT-ATX-OVAT/],
      [[L("EXP", 100, 0), L("EWTSP", 0, 1), L("AP", 0, 99)], "APV_TAX_LINE_REQUIRES_TAX_ENTRY", /UAT-ATX-EWTSP is a withholding tax/],
    ];
    for (const [lines, code, msg] of cases) {
      const r = await create(body(lines));
      expect([r.status, r.body.code]).toEqual([400, code]);
      expect(r.body.message).toMatch(msg);
    }
    expect(Number((await one("SELECT COUNT(*) n FROM apv_headers WHERE company_id = ?", [co.A])).n)).toBe(0);
  });

  test("ATX-2 create: a structured VAT / EWT entry on an ordinary account (masquerade) or on the wrong kind of tax account is refused", async () => {
    const r1 = await create(body([L("EXP", 10000, 0), L("PLAIN", 1200, 0, { taxEntry: vatEntry("PLAIN") }), L("AP", 0, 11200)]));
    expect([r1.status, r1.body.code]).toEqual([400, "APV_TAX_ENTRY_ACCOUNT_MISMATCH"]);
    expect(r1.body.message).toMatch(/Line 2: the line carries an Input VAT entry but account UAT-ATX-PLAIN is not an INPUT VAT account/);
    const r2 = await create(body([L("EXP", 10000, 0), L("NAMED", 1200, 0, { taxEntry: vatEntry("NAMED") }), L("AP", 0, 11200)]));
    expect(r2.body.code).toBe("APV_TAX_ENTRY_ACCOUNT_MISMATCH"); // titled "Input VAT" is not enough
    const r3 = await create(body([L("EXP", 10000, 0), L("IVAT", 1200, 0, { taxEntry: vatEntry("IVAT") }), L("PLAIN", 0, 1000, { taxEntry: ewtEntry("PLAIN") }), L("AP", 0, 10200)], { atcCode: ATC, taxWithheldAmount: 1000 }));
    expect([r3.status, r3.body.code]).toEqual([400, "APV_TAX_ENTRY_ACCOUNT_MISMATCH"]);
    const r4 = await create(body([L("EXP", 10000, 0), L("EWT", 1200, 0, { taxEntry: vatEntry("EWT") }), L("AP", 0, 11200)]));
    expect([r4.status, r4.body.code]).toEqual([400, "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]);
    expect(r4.body.message).toMatch(/is a withholding tax \(Expanded \/ Final Tax\) account but the line carries an Input VAT entry/);
  });

  test("ATX-3 ordinary lines - including an account merely TITLED like a tax account - are unaffected", async () => {
    const r = await create(body([L("EXP", 100, 0), L("NAMED", 12, 0), L("PLAIN", 0, 2), L("AP", 0, 110)]));
    expect(r.status).toBe(200);
  });
});

describe("the form's structured VAT / EWT workflow is unchanged", () => {
  test("ATX-4 create -> re-save (as the form re-sends it) -> independent posting: entries, header EWT and payable intact", async () => {
    const c = await create(body(formLines(), { atcCode: ATC, taxWithheldAmount: 1000 }));
    expect(c.status).toBe(200);
    const id = c.body.id;
    expect((await entries(id)).map((e) => e.entry_type)).toEqual(["EWT", "INPUT_VAT"]);
    const h0 = await one("SELECT atc_code, tax_withheld_amount, taxable_base, balance_amount, status FROM apv_headers WHERE id = ?", [id]);
    expect([h0.atc_code, round(h0.tax_withheld_amount), round(h0.taxable_base), round(h0.balance_amount), String(h0.status).toUpperCase()]).toEqual([ATC, 1000, 10000, 10200, "DRAFT"]);
    // the maker re-saves exactly what the form reloads
    const resave = await put(id, { ...(await reloadBody(id)), status: "Draft" }, "maker");
    expect(resave.status).toBe(200);
    expect((await entries(id)).map((e) => e.entry_type)).toEqual(["EWT", "INPUT_VAT"]);
    // the maker cannot post; the checker can
    expect((await put(id, { ...(await reloadBody(id)), status: "Posted" }, "maker")).status).toBe(403);
    const post = await put(id, { ...(await reloadBody(id)), status: "Posted" }, "checker");
    expect(post.status).toBe(200);
    const h = await one("SELECT status, created_by, posted_by, atc_code, tax_withheld_amount, balance_amount FROM apv_headers WHERE id = ?", [id]);
    expect([h.status, h.created_by, h.posted_by, h.atc_code, round(h.tax_withheld_amount), round(h.balance_amount)]).toEqual(["Posted", usr.maker.id, usr.checker.id, ATC, 1000, 10200]);
    const te = await q("SELECT entry_type, ROUND(vat_amount, 2) vat, ROUND(withheld_amount, 2) wht, line_id FROM transaction_tax_entries WHERE transaction_type = 'APV' AND transaction_id = ? ORDER BY entry_type", [id]);
    expect(te.map((t) => [t.entry_type, t.vat === null ? null : Number(t.vat), t.wht === null ? null : Number(t.wht)])).toEqual([["EWT", null, 1000], ["INPUT_VAT", 1200, null]]);
    const lineIds = (await q("SELECT id FROM apv_lines WHERE apv_id = ?", [id])).map((l) => l.id);
    for (const t of te) expect(lineIds).toContain(t.line_id); // each entry still points at a real line
  });

  test("ATX-5 the FINAL TAX account works through the EWT entry exactly like EXPANDED TAX", async () => {
    const c = await create(body(formLines("FWT"), { atcCode: ATC, taxWithheldAmount: 1000 }));
    expect(c.status).toBe(200);
    expect((await entries(c.body.id)).map((e) => e.entry_type)).toEqual(["EWT", "INPUT_VAT"]);
  });
});

describe("existing Drafts (recurring generation, pre-tax-entry) are carried through, but cannot gain new raw tax lines", () => {
  // a Draft holding a raw tax-control line with no entry, as recurring generation writes it
  async function legacyDraft() {
    const v = `${P}LEG-${++seq}`;
    const [h] = await pool.query(
      `INSERT INTO apv_headers (company_id, voucher_no, supplier_id, supplier_name, transaction_date, due_date, reference_no, description, remarks,
         total_debit, total_credit, paid_amount, balance_amount, payment_status, status, currency_id, branch_id, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, 'R', 'recurring', '', 100, 100, 0, 99, 'Unpaid', 'Draft', (SELECT id FROM currencies WHERE company_id = ? AND is_base_currency = 1 LIMIT 1), ?, ?, ?)`,
      [co.A, v, supId, `${P}Supplier`, D, D, co.A, br.A1, usr.maker.id, usr.maker.id]
    );
    for (const [key, dr, cr] of [["EXP", 100, 0], ["EWT", 0, 1], ["AP", 0, 99]]) {
      await pool.query("INSERT INTO apv_lines (apv_id, account_id, account_code, account_title, particulars, debit, credit, gen_ref, gen_name, foreign_debit, foreign_credit) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)",
        [h.insertId, acc[key].id, acc[key].code, `${acc[key].code} title`, key, dr, cr, dr, cr]);
    }
    return h.insertId;
  }

  test("ATX-6 an unchanged legacy line is carried through: the Draft re-saves and an independent checker posts it", async () => {
    const id = await legacyDraft();
    expect((await put(id, { ...(await reloadBody(id)), status: "Draft" }, "maker")).status).toBe(200);
    const post = await put(id, { ...(await reloadBody(id)), status: "Posted" }, "checker");
    expect(post.status).toBe(200);
    expect((await one("SELECT status FROM apv_headers WHERE id = ?", [id])).status).toBe("Posted");
  });

  test("ATX-7 changing that line's amount, or adding a new raw tax line, is refused on edit", async () => {
    const id = await legacyDraft();
    const b = await reloadBody(id);
    const changed = { ...b, status: "Draft", lines: b.lines.map((l) => (l.accountId === acc.EWT.id ? { ...l, credit: 2 } : l.accountId === acc.AP.id ? { ...l, credit: 98 } : l)) };
    const r1 = await put(id, changed, "maker");
    expect([r1.status, r1.body.code]).toEqual([400, "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]);
    const added = { ...b, status: "Draft", totalDebit: 112, totalCredit: 112, lines: [...b.lines, L("IVAT", 12, 0), { ...L("AP", 0, 12) }] };
    const r2 = await put(id, added, "maker");
    expect([r2.status, r2.body.code]).toEqual([400, "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]);
    expect(r2.body.message).toMatch(/UAT-ATX-IVAT is an Input VAT account/);
    // nothing changed
    const lines = await q("SELECT account_id, ROUND(credit, 2) c FROM apv_lines WHERE apv_id = ? ORDER BY id", [id]);
    expect(lines.map((l) => [l.account_id, Number(l.c)])).toEqual([[acc.EXP.id, 0], [acc.EWT.id, 1], [acc.AP.id, 99]]);
  });
});

describe("flags, branches, isolation", () => {
  test("ATX-8 the rule follows the COA validation at save time: unflagged -> ordinary; flagged later -> a NEW use is refused, the stored line is carried through", async () => {
    await mkAccount("LATER", "LIABILITY");
    const c = await create(body([L("EXP", 100, 0), L("LATER", 0, 1), L("AP", 0, 99)]));
    expect(c.status).toBe(200);
    await pool.query("INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, 'EXPANDED TAX')", [acc.LATER.id]);
    const again = await create(body([L("EXP", 100, 0), L("LATER", 0, 1), L("AP", 0, 99)]));
    expect([again.status, again.body.code]).toEqual([400, "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]);
    expect((await put(c.body.id, { ...(await reloadBody(c.body.id)), status: "Draft" }, "maker")).status).toBe(200);
  });

  test("ATX-9 another branch's tax account stays refused by branch ownership (unchanged); in its own branch the tax rule applies", async () => {
    const other = await create(body([L("EXP", 100, 0), L("EWTA2", 0, 1), L("AP", 0, 99)]));
    expect(other.status).toBe(400);
    expect(["ACCOUNT_BRANCH_MISMATCH", "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]).toContain(other.body.code);
    const own = await create(body([L("EXP", 100, 0), L("EWTA2", 0, 1), L("AP", 0, 99)], { branchId: br.A2 }));
    expect([own.status, own.body.code]).toEqual([400, "APV_TAX_LINE_REQUIRES_TAX_ENTRY"]);
  });
});
