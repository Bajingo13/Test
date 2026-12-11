const { HttpError } = require("../lib/httpError");

// Phase 7K.1: closed-period APV/CV reversal (HYBRID model).
//
// A Posted APV/CV whose ORIGINAL accounting period is CLOSED cannot be
// voided in place (Phase 7K returns 409 REVERSAL_REQUIRED). Instead the
// original stays Posted and a separate Posted reversing JV is created,
// dated in the current open period, whose swapped debit/credit net the
// original to exactly zero in every POSTED-only ledger report. The
// "reversed" state is DERIVED from that linked JV - the original header
// status is never changed.
//
// Linkage uses the existing jv_headers.source_module / source_reference_id
// columns (same pattern as fxRevaluationService.reverse). No schema
// change, no new permission (reuses TRANSACTIONS.{APV,CV}/VOID).

// Phase 4E: Journal Vouchers and Petty Cash Vouchers use the same model.
// Phase 4F: + Debit / Credit Memo (one shared memo_headers table - one
// source module; the voucher number carries DM / CM, see reversalVoucherNo).
const REVERSAL_SOURCE_MODULE = { APV: "APV_REVERSAL", CV: "CV_REVERSAL", JV: "JV_REVERSAL", PCV: "PCV_REVERSAL", MEMO: "MEMO_REVERSAL" };

// Returns the linked Posted reversal JV for an original APV/CV, or null.
// `db` may be a pool or an open connection (pass the txn conn inside a
// reversal so the check is serialized with the write).
async function findPostedReversalJv(db, { companyId, module, originalId }) {
  const sourceModule = REVERSAL_SOURCE_MODULE[module];
  if (!sourceModule) throw new HttpError(500, `Unknown reversal module "${module}".`);
  const [rows] = await db.execute(
    `SELECT id, voucher_no AS voucherNo, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS reversalDate
       FROM jv_headers
      WHERE company_id = ? AND source_module = ? AND source_reference_id = ?
        AND UPPER(status) = 'POSTED'
      ORDER BY id DESC
      LIMIT 1`,
    [companyId, sourceModule, originalId]
  );
  return rows.length ? rows[0] : null;
}

// A reversal GL line: swap debit<->credit and foreign_debit<->foreign_credit;
// copy the account + party reference; replace particulars. Original line
// order is preserved by the caller (it iterates the originals in id order).
function buildReversalLine(origLine, label) {
  return {
    accountId: origLine.account_id ?? null,
    accountCode: origLine.account_code || "",
    accountTitle: origLine.account_title || "",
    particulars: label,
    genRef: origLine.gen_ref || "",
    genName: origLine.gen_name || "",
    debit: Number(origLine.credit) || 0,
    credit: Number(origLine.debit) || 0,
    foreignDebit: origLine.foreign_credit == null ? null : Number(origLine.foreign_credit),
    foreignCredit: origLine.foreign_debit == null ? null : Number(origLine.foreign_debit),
  };
}

// A reversal structured tax entry: same classification snapshots, NEGATED
// monetary amounts, linked to the reversal JV's matching line. Phase 7K.1
// only reverses INPUT_VAT (APV) - EWT is handled by report exclusion, not
// negative rows.
function buildReversalTaxEntry(origEntry, reversalLineId) {
  const neg = (v) => (v == null ? null : -Number(v));
  return {
    lineId: reversalLineId,
    accountId: origEntry.accountId || null,
    entryType: origEntry.entryType, // 'INPUT_VAT'
    partyId: origEntry.partyId || null,
    partyName: origEntry.partyName || null,
    partyTin: origEntry.partyTin || null,
    partyAddress: origEntry.partyAddress || null,
    transactionDate: origEntry.transactionDate || null,
    grossAmount: neg(origEntry.grossAmount),
    netAmount: neg(origEntry.netAmount),
    vatRate: origEntry.vatRate == null ? null : Number(origEntry.vatRate),
    vatAmount: neg(origEntry.vatAmount),
    purchaseClassification: origEntry.purchaseClassification || null,
    vatCode: origEntry.vatCode || null,
    vatTreatment: origEntry.vatTreatment || null,
    vatEntryMode: origEntry.vatEntryMode || null,
    // EWT fields intentionally omitted - no negative EWT rows (spec §17).
  };
}

// C2.5-2I: reversal voucher numbers.
//
// The reversing JV is LINKED to its original by source_module +
// source_reference_id (never by this number); the number only has to be
// readable and unique, and the database guarantees uniqueness with
// jv_headers UNIQUE (company_id, voucher_no).
//
//   JV-REV-<CODE>-<original voucher>    the original's own number fits: unchanged
//                                       format (unique because the original's
//                                       number is unique per company and module).
//   JV-REVID-<CODE>-<original id>[-<start of the voucher>]
//                                       the original's number is blank (a CV may
//                                       be posted without one) or too long. The
//                                       row id makes it unique; the voucher text
//                                       is only a readable hint and may be cut.
//
// The two namespaces never overlap ("JV-REV-" vs "JV-REVID-" differ at the
// 7th character). Manual JVs cannot use either prefix (voucherNumberService.
// assertNotReservedJvVoucherNo), so a generated number cannot collide with a
// user's. An unsafe number is refused BEFORE any write.
const JV_VOUCHER_NO_MAX = 100; // jv_headers.voucher_no VARCHAR(100)
const chars = (v) => Array.from(v); // MySQL counts characters (code points), not UTF-16 units

// byId: always the id-based form (used when the readable number is already
// held by an unrelated historical JV).
function reversalVoucherNo(module, originalVoucherNo, originalId, { byId = false } = {}) {
  const raw = originalVoucherNo == null ? "" : String(originalVoucherNo);
  const named = `JV-REV-${module}-${raw}`;
  if (!byId && raw.trim() && chars(named).length <= JV_VOUCHER_NO_MAX) return named;

  const id = Number(originalId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(500, "A reversal number could not be generated for this document. Nothing was changed.", "REVERSAL_NUMBER_UNAVAILABLE");
  }
  const base = `JV-REVID-${module}-${id}`;
  const hint = chars(raw.trim());
  const room = JV_VOUCHER_NO_MAX - chars(base).length - 1;
  const out = hint.length && room > 0 ? `${base}-${hint.slice(0, room).join("").trimEnd()}` : base;
  if (chars(out).length > JV_VOUCHER_NO_MAX) {
    throw new HttpError(500, "A reversal number could not be generated for this document. Nothing was changed.", "REVERSAL_NUMBER_UNAVAILABLE");
  }
  return out;
}

module.exports = {
  REVERSAL_SOURCE_MODULE,
  findPostedReversalJv,
  buildReversalLine,
  buildReversalTaxEntry,
  reversalVoucherNo,
  JV_VOUCHER_NO_MAX,
};
