// Phase 5B.1B - backend enforcement of the APV tax-line rule the transaction
// grid already applies in the browser (pages/TRANSACTIONS/taxAccountRules.mjs:
// a tax-control account "can only enter the journal through the matching tax
// modal").
//
// Tax-control accounts are identified ONLY by their Chart of Accounts
// validation (coa_validations, case / space insensitive), never by title or
// code - the same four flags as the grid and the RFP -> APV conversion:
//   INPUT VAT              -> may only carry an INPUT_VAT structured tax entry
//   EXPANDED TAX/FINAL TAX -> may only carry an EWT structured tax entry
//   OUTPUT VAT             -> never on an APV (an APV records purchases)
// and, the other way round, a line carrying a structured VAT / EWT entry must
// be on the matching tax-control account (an ordinary expense line cannot
// masquerade as the VAT / withholding of the VAT schedules and BIR 2307).
//
// What stays allowed (no historical row is ever touched):
//   - every line produced by the APV form's VAT / EWT pop-ups (the entry and its
//     validated account travel together; validateVatTaxEntry and
//     reconcileEwtTaxEntry keep checking the amounts, unchanged);
//   - on EDIT / POST of an existing APV, a line the APV ALREADY HAS, unchanged
//     (same account, same amounts, same entry type or none) - Drafts generated
//     by a recurring template (which copies tax-account lines without entries,
//     by design) and Drafts saved before structured tax entries keep saving and
//     posting exactly as before. A new or changed such line is refused.
//   - the RFP -> APV conversion and the APV import never carry tax lines (both
//     refuse tax-control accounts before reaching here).
const { HttpError } = require("../lib/httpError");

const FLAG_KIND = { "INPUT VAT": "INPUT_VAT", "OUTPUT VAT": "OUTPUT_VAT", "EXPANDED TAX": "EWT", "FINAL TAX": "EWT" };
const KIND_LABEL = { INPUT_VAT: "an Input VAT account", OUTPUT_VAT: "an Output VAT account", EWT: "a withholding tax (Expanded / Final Tax) account" };
const ENTRY_LABEL = { INPUT_VAT: "an Input VAT entry", OUTPUT_VAT: "an Output VAT entry", EWT: "a withholding tax (EWT) entry" };
const TAX_ENTRY_TYPES = new Set(["INPUT_VAT", "OUTPUT_VAT", "EWT"]);

const cents = (v) => Math.round((Number(v) || 0) * 100);
const lineAmounts = (l) => ({ debit: cents(l.debit), credit: cents(l.credit) });

async function loadKinds(conn, accountIds) {
  const ids = [...new Set(accountIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const kinds = new Map();
  if (!ids.length) return kinds;
  const [rows] = await conn.query(
    "SELECT coa_id AS id, UPPER(TRIM(validation_name)) AS flag FROM coa_validations WHERE coa_id IN (?) AND UPPER(TRIM(validation_name)) IN ('INPUT VAT', 'OUTPUT VAT', 'EXPANDED TAX', 'FINAL TAX')",
    [ids]
  );
  for (const r of rows) {
    const kind = FLAG_KIND[r.flag];
    // an account carrying a VAT flag is treated as VAT first (most specific report)
    if (!kinds.has(Number(r.id)) || kind !== "EWT") kinds.set(Number(r.id), kind);
  }
  return kinds;
}

// Stored lines of an existing APV, in the same (foreign / document currency)
// amounts the request sends, with the entry type of their tax entry.
async function loadStoredLines(conn, apvId) {
  const [rows] = await conn.query(
    `SELECT l.id, l.account_id AS accountId, COALESCE(l.foreign_debit, l.debit) AS debit, COALESCE(l.foreign_credit, l.credit) AS credit,
            (SELECT te.entry_type FROM transaction_tax_entries te WHERE te.transaction_type = 'APV' AND te.transaction_id = l.apv_id AND te.line_id = l.id ORDER BY te.id LIMIT 1) AS entryType
       FROM apv_lines l WHERE l.apv_id = ? ORDER BY l.id`,
    [apvId]
  );
  return rows.map((r) => ({ accountId: Number(r.accountId), entryType: r.entryType || null, ...lineAmounts(r), used: false }));
}

// lines: the request's lines ({ accountId, accountCode, debit, credit, taxEntry? })
// apvId: null on create; the APV being edited / posted otherwise.
async function assertApvTaxLines(conn, { lines, apvId = null }) {
  const list = Array.isArray(lines) ? lines : [];
  const kinds = await loadKinds(conn, list.map((l) => l && l.accountId));
  let stored = null;

  for (let i = 0; i < list.length; i++) {
    const line = list[i];
    if (!line || typeof line !== "object") continue;
    const kind = kinds.get(Number(line.accountId)) || null;
    const entryType = line.taxEntry && line.taxEntry.entryType ? String(line.taxEntry.entryType).toUpperCase() : null;
    const structured = entryType && TAX_ENTRY_TYPES.has(entryType) ? entryType : null;

    let problem = null;
    if (kind === "OUTPUT_VAT") {
      problem = { code: "APV_TAX_ACCOUNT_NOT_ALLOWED", message: `an APV cannot use Output VAT account ${line.accountCode || line.accountId} - an APV records purchases (Input VAT).` };
    } else if (kind && structured !== kind) {
      problem = {
        code: "APV_TAX_LINE_REQUIRES_TAX_ENTRY",
        message: structured
          ? `account ${line.accountCode || line.accountId} is ${KIND_LABEL[kind]} but the line carries ${ENTRY_LABEL[structured]}.`
          : `account ${line.accountCode || line.accountId} is ${KIND_LABEL[kind]}. Add it through the APV form's ${kind === "EWT" ? "EWT entry (ATC code)" : "VAT entry"} so the tax is recorded for the VAT and BIR reports - not as an ordinary line.`,
      };
    } else if (!kind && structured) {
      problem = {
        code: "APV_TAX_ENTRY_ACCOUNT_MISMATCH",
        message: `the line carries ${ENTRY_LABEL[structured]} but account ${line.accountCode || line.accountId} is not ${structured === "EWT" ? "a withholding tax (EXPANDED TAX / FINAL TAX)" : structured === "INPUT_VAT" ? "an INPUT VAT" : "an OUTPUT VAT"} account in the Chart of Accounts.`,
      };
    }
    if (!problem) continue;

    // an unchanged line this APV already has is carried through as stored
    if (apvId !== null) {
      if (stored === null) stored = await loadStoredLines(conn, apvId);
      const a = lineAmounts(line);
      const match = stored.find((s) => !s.used && s.accountId === Number(line.accountId) && s.debit === a.debit && s.credit === a.credit && (s.entryType || null) === (structured || null));
      if (match) { match.used = true; continue; }
    }
    throw new HttpError(400, `Line ${i + 1}: ${problem.message}`, problem.code);
  }
}

module.exports = { assertApvTaxLines };
