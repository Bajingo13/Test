// Phase C2.5-2B (FS-10) - bank configuration ownership: diagnose + explicit apply.
//
// fs10_bank_company_ownership_migration.sql adds bank_codes.company_id and
// assigns NOTHING. This module is the only path that records owners, and only
// from an explicit, reviewed plan:
//
//   diagnose(db)          read-only. Per bank: masked number, current owner,
//                         DIRECT references per company (documents that store
//                         the bank id), and - informational only - companies
//                         with ledger activity on the linked GL account.
//                         Suggests a rule:
//                           A  unassigned, direct references from ONE company
//                              -> ASSIGN to that company
//                           B  unassigned, direct references from SEVERAL
//                              companies -> SPLIT: one company keeps the row,
//                              each other company gets its own copy and ITS
//                              documents are re-pointed to that copy
//                              (keepCompanyId must be chosen by a person; the
//                              account number is copied only with
//                              copyAccountNo: true in the reviewed plan)
//                           C  unassigned, no references and no GL activity
//                              -> LEAVE (stays unassigned and inaccessible)
//                           D  unassigned, no direct references but GL
//                              activity (shared GL account) -> AMBIGUOUS:
//                              recorded, never guessed. Ownership is NEVER
//                              inferred from a shared GL account.
//                           OWNED rows are reported; references to them from
//                           other companies are reported as conflicts.
//   buildPlan(diagnosis)  the default plan (A -> ASSIGN, B -> SPLIT with
//                         keepCompanyId null, C -> LEAVE, D -> RECORD_AMBIGUOUS)
//   apply(db, plan, opts) validates EVERY decision against the current
//                         evidence, then (unless dryRun) executes each bank
//                         decision in its own transaction with audit rows.
//                         Idempotent and restartable: an already-applied
//                         decision is a no-op; a conflicting state is refused.
//
// Output never contains a full account number (masked "****1234" only).
const { maskAccountNo, redactEmbeddedNumbers, redactBankCode } = require("../lib/bankAccountMask");
// C2.5-2G: a bank code as it may be DISPLAYED (embedded account numbers redacted)
const shownCode = (code, coaCode) => redactBankCode(code ?? null, coaCode ?? null);

const REFERENCE_TABLES = [
  "or_headers",
  "cv_headers",
  "deposit_slips",
  "bank_recon_sessions",
  "bank_recon_import_batches",
  "bank_recon_statement_lines",
];

// Ledger tables used only for the informational "GL activity" signal.
const GL_LINE_TABLES = [
  ["jv_lines", "jv_headers", "jv_id"],
  ["cv_lines", "cv_headers", "cv_id"],
  ["or_lines", "or_headers", "or_id"],
  ["apv_lines", "apv_headers", "apv_id"],
  ["petty_cash_lines", "petty_cash_headers", "petty_cash_id"],
  ["memo_lines", "memo_headers", "memo_id"],
  ["invoice_lines", "invoice_headers", "invoice_id"],
];

const RULE = { OWNED: "OWNED", A: "A", B: "B", C: "C", D: "D" };
const ACTION = { ASSIGN: "ASSIGN", SPLIT: "SPLIT", LEAVE: "LEAVE", RECORD_AMBIGUOUS: "RECORD_AMBIGUOUS", NONE: "NONE" };
const AUDIT_MODULE = "FILESETUP.BANK_CODES";

async function existingTables(db, names) {
  const [rows] = await db.query(
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)",
    [names]
  );
  return new Set(rows.map((r) => r.t));
}

async function columnExists(db, table, column) {
  const [rows] = await db.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1",
    [table, column]
  );
  return rows.length > 0;
}

async function assertMigrated(db) {
  if (!(await columnExists(db, "bank_codes", "company_id"))) {
    throw new Error("bank_codes.company_id does not exist - run fs10_bank_company_ownership_migration.sql on this database first.");
  }
}

// C2.5-2E: schema state of the ownership model (read-only).
//   state            LEGACY (no bank_codes.company_id) | MIGRATED
//   ownershipIndexes the indexes the FS-10 migration creates
//   unexpectedUniqueCoaIndexes  any single-column UNIQUE index on
//                    bank_codes.coa_account_id other than the legacy
//                    uniq_coa_account (which the migration drops). One left
//                    behind after migration makes every SPLIT fail (rehearsal R6).
async function schemaState(db) {
  const companyColumn = await columnExists(db, "bank_codes", "company_id");
  const [idx] = await db.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes'
      GROUP BY INDEX_NAME, NON_UNIQUE`
  );
  const byName = new Map(idx.map((i) => [i.name, i]));
  const [fk] = await db.query(
    "SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND CONSTRAINT_NAME = 'fk_bank_codes_company' LIMIT 1"
  );
  const unexpectedUniqueCoaIndexes = idx
    .filter((i) => Number(i.nonUnique) === 0 && i.cols === "coa_account_id" && !(i.name === "uniq_coa_account" && !companyColumn))
    .map((i) => i.name)
    .sort();
  return {
    state: companyColumn ? "MIGRATED" : "LEGACY",
    companyColumn,
    ownershipIndexes: {
      uniqCompanyCoa: byName.get("uniq_bank_company_coa")?.cols === "company_id,coa_account_id",
      uniqCompanyCode: byName.get("uniq_bank_company_code")?.cols === "company_id,bank_code",
      companyFk: fk.length > 0,
    },
    legacyUniqueCoaIndex: byName.has("uniq_coa_account"),
    unexpectedUniqueCoaIndexes,
  };
}

// Deterministic JSON (sorted keys) for fingerprints.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}
const sha256 = (s) => require("crypto").createHash("sha256").update(s).digest("hex");

// Fingerprint of a plan's DECISIONS only (comments such as "why" excluded).
const DECISION_FIELDS = ["bankId", "action", "companyId", "keepCompanyId", "copyAccountNo", "acknowledgeNoEvidence"];
function planSha256(plan) {
  const decisions = (plan?.decisions || [])
    .map((d) => Object.fromEntries(DECISION_FIELDS.filter((k) => d[k] !== undefined).map((k) => [k, k === "bankId" || /CompanyId$/.test(k) || k === "companyId" ? Number(d[k]) : d[k]])))
    .sort((a, b) => a.bankId - b.bankId);
  return sha256(canonical(decisions));
}

// Ownership-relevant state of the banks (no account numbers, no counts: new
// documents on the SAME company/bank do not invalidate an approval, a new
// company using a bank does). `excludeBankIds` drops banks from the fingerprint.
function ownershipStateSha256(diagnosis, { excludeBankIds = [] } = {}) {
  const skip = new Set(excludeBankIds.map(Number));
  const rows = diagnosis.items
    .filter((i) => !skip.has(i.bankId))
    .map((i) => ({
      bankId: i.bankId,
      owner: i.ownerCompanyId,
      coa: i.coaAccountId,
      code: shownCode(i.bankCode, i.coaCode), // redaction-invariant: same hash from raw or sanitized
      refCompanies: i.references.map((r) => r.companyId).sort((a, b) => (a ?? 0) - (b ?? 0)),
    }))
    .sort((a, b) => a.bankId - b.bankId);
  return sha256(canonical(rows));
}

// Strip quoted literals (values) from a database error for reports/journals.
function safeErrorMessage(err) {
  return String(err?.message || err).replace(/'[^']*'/g, "'…'").replace(/"[^"]*"/g, '"…"').slice(0, 300);
}

// C2.5-2G: what each reference table can tell us on THIS schema. Older
// production schemas predate later migrations: bank_recon_sessions without
// company_id, import batches / statement lines without a bank column, no
// deposit_slips at all. Capabilities are detected, never assumed.
//   { table: { present, bankColumn, companyColumn } }
async function referenceCoverage(db) {
  const present = await existingTables(db, REFERENCE_TABLES);
  const out = {};
  for (const table of REFERENCE_TABLES) {
    if (!present.has(table)) {
      out[table] = { present: false, bankColumn: false, companyColumn: false };
      continue;
    }
    out[table] = {
      present: true,
      bankColumn: await columnExists(db, table, "bank_account_id"),
      companyColumn: await columnExists(db, table, "company_id"),
    };
  }
  return out;
}

// { bankId -> Map(companyId|null -> count) } of direct references.
// A table without a bank column holds no bank references on this schema. A
// table WITHOUT a company column still references banks, but its company is
// UNKNOWN: those references are counted as company-less (companyId null) ->
// the REFERENCED_BY_COMPANYLESS_DOCUMENTS conflict, which blocks assigning
// that bank until a person resolves the company. Nothing is ever inferred.
async function directReferences(db, coverage = null) {
  const cov = coverage || (await referenceCoverage(db));
  const refs = new Map();
  for (const table of REFERENCE_TABLES) {
    const c = cov[table];
    if (!c || !c.present || !c.bankColumn) continue;
    const companyExpr = c.companyColumn ? "company_id" : "NULL";
    const [rows] = await db.query(
      `SELECT bank_account_id AS bankId, ${companyExpr} AS companyId, COUNT(*) AS n
         FROM ${table} WHERE bank_account_id IS NOT NULL GROUP BY bank_account_id, ${companyExpr}`
    );
    for (const r of rows) {
      const key = Number(r.bankId);
      if (!refs.has(key)) refs.set(key, new Map());
      const byCompany = refs.get(key);
      const cid = r.companyId === null ? null : Number(r.companyId);
      const entry = byCompany.get(cid) || { total: 0, tables: {} };
      entry.total += Number(r.n);
      entry.tables[table] = (entry.tables[table] || 0) + Number(r.n);
      byCompany.set(cid, entry);
    }
  }
  return refs;
}

// { coaAccountId -> Set(companyId) } of ledger activity (informational only).
async function glActivity(db, coaIds) {
  const out = new Map();
  if (!coaIds.length) return out;
  const present = await existingTables(db, GL_LINE_TABLES.flatMap(([l, h]) => [l, h]));
  for (const [lines, header, fk] of GL_LINE_TABLES) {
    if (!present.has(lines) || !present.has(header)) continue;
    if (!(await columnExists(db, lines, "account_id")) || !(await columnExists(db, lines, fk)) || !(await columnExists(db, header, "company_id"))) continue;
    const [rows] = await db.query(
      `SELECT DISTINCT l.account_id AS coaId, h.company_id AS companyId
         FROM ${lines} l JOIN ${header} h ON h.id = l.${fk}
        WHERE l.account_id IN (?) AND h.company_id IS NOT NULL`,
      [coaIds]
    );
    for (const r of rows) {
      const k = Number(r.coaId);
      if (!out.has(k)) out.set(k, new Set());
      out.get(k).add(Number(r.companyId));
    }
  }
  return out;
}

// diagnose(db) - READ-ONLY inventory, on a LEGACY (pre-migration) or a MIGRATED
// schema (C2.5-2E). Given a pool, it runs inside START TRANSACTION READ ONLY
// on its own connection, so any accidental write fails in the database itself
// and nothing is ever committed. On a legacy schema every bank is reported
// unassigned (ownerCompanyId null) - classification is identical: direct
// document references only, never shared-GL activity.
// Public inventory: the read-only diagnosis with displayed labels sanitized
// (C2.5-2G: bank names / codes have embedded account numbers redacted; the
// account number itself was already masked). This is what the CLI writes.
async function diagnose(db) {
  return sanitizeDiagnosis(await diagnoseRaw(db));
}

function sanitizeDiagnosis(d) {
  return {
    ...d,
    items: d.items.map((i) => ({ ...i, bankCode: shownCode(i.bankCode, i.coaCode), bankName: redactEmbeddedNumbers(i.bankName) })),
  };
}

// Internal (unsanitized labels): apply() must compare real bank codes.
async function diagnoseRaw(db) {
  if (typeof db.getConnection === "function") {
    const conn = await db.getConnection();
    try {
      await conn.query("START TRANSACTION READ ONLY");
      return await diagnoseOn(conn);
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  }
  return diagnoseOn(db);
}

async function diagnoseOn(db) {
  const schema = await schemaState(db);
  const owner = schema.companyColumn ? "bc.company_id" : "NULL";
  const [banks] = await db.query(
    `SELECT bc.id, ${owner} AS companyId, bc.bank_code AS bankCode, bc.bank_name AS bankName, bc.account_no AS accountNo,
            bc.coa_account_id AS coaAccountId, bc.coa_code AS coaCode, bc.status
       FROM bank_codes bc ORDER BY bc.id`
  );
  const coverage = await referenceCoverage(db);
  schema.referenceCoverage = coverage; // C2.5-2G: what each reference table can tell on this schema
  const refs = await directReferences(db, coverage);
  const coaIds = [...new Set(banks.map((b) => b.coaAccountId).filter((x) => x !== null).map(Number))];
  const gl = await glActivity(db, coaIds);

  const items = banks.map((b) => {
    const byCompany = refs.get(Number(b.id)) || new Map();
    const references = [...byCompany.entries()]
      .map(([companyId, e]) => ({ companyId, count: e.total, tables: e.tables }))
      .sort((x, y) => (x.companyId ?? 0) - (y.companyId ?? 0));
    const refCompanies = references.filter((r) => r.companyId !== null).map((r) => r.companyId);
    const nullCompanyRefs = references.filter((r) => r.companyId === null).reduce((s, r) => s + r.count, 0);
    const glCompanies = b.coaAccountId !== null ? [...(gl.get(Number(b.coaAccountId)) || [])].sort((x, y) => x - y) : [];
    const owner = b.companyId === null ? null : Number(b.companyId);
    let rule;
    let suggestion;
    const conflicts = [];
    if (owner !== null) {
      rule = RULE.OWNED;
      suggestion = { action: ACTION.NONE };
      const foreign = refCompanies.filter((c) => c !== owner);
      if (foreign.length) conflicts.push({ type: "REFERENCED_BY_OTHER_COMPANY", companyIds: foreign });
    } else if (refCompanies.length === 1) {
      rule = RULE.A;
      suggestion = { action: ACTION.ASSIGN, companyId: refCompanies[0] };
    } else if (refCompanies.length > 1) {
      rule = RULE.B;
      suggestion = { action: ACTION.SPLIT, keepCompanyId: null, splitCompanyIds: refCompanies };
    } else if (glCompanies.length === 0 && nullCompanyRefs === 0) {
      // C = truly unused: no references at all (C2.5-2G: a bank referenced
      // only by documents whose company is unknown is NOT unused - it is
      // unresolved, D below, and carries the company-less conflict)
      rule = RULE.C;
      suggestion = { action: ACTION.LEAVE };
    } else {
      rule = RULE.D;
      suggestion = { action: ACTION.RECORD_AMBIGUOUS };
    }
    if (nullCompanyRefs) conflicts.push({ type: "REFERENCED_BY_COMPANYLESS_DOCUMENTS", count: nullCompanyRefs });
    return {
      bankId: Number(b.id),
      bankCode: b.bankCode,
      bankName: b.bankName,
      accountNoMasked: maskAccountNo(b.accountNo),
      status: b.status,
      coaAccountId: b.coaAccountId === null ? null : Number(b.coaAccountId),
      coaCode: b.coaCode,
      ownerCompanyId: owner,
      references,
      glActivityCompanyIds: glCompanies,
      rule,
      suggestion,
      conflicts,
    };
  });

  const summary = { total: items.length };
  for (const r of Object.values(RULE)) summary[r] = items.filter((i) => i.rule === r).length;
  summary.conflicts = items.filter((i) => i.conflicts.length).length;
  const blockers = [];
  if (schema.unexpectedUniqueCoaIndexes.length) blockers.push({ type: "UNEXPECTED_UNIQUE_COA_INDEX", indexes: schema.unexpectedUniqueCoaIndexes });
  if (items.some((i) => i.conflicts.some((c) => c.type === "REFERENCED_BY_COMPANYLESS_DOCUMENTS"))) blockers.push({ type: "COMPANYLESS_DOCUMENT_REFERENCES" });
  return { generatedAt: new Date().toISOString(), schema, summary, blockers, items };
}

function buildPlan(diagnosis) {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    decisions: diagnosis.items
      .filter((i) => i.rule !== RULE.OWNED)
      .map((i) => ({ bankId: i.bankId, rule: i.rule, ...i.suggestion })),
  };
}

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Validates one decision against the CURRENT diagnosis item. Returns
// { ok: true, noop } or { ok: false, reason }.
async function validateDecision(db, d, item) {
  if (!item) return { ok: false, reason: "BANK_NOT_FOUND" };
  const refCompanies = item.references.filter((r) => r.companyId !== null).map((r) => r.companyId);
  const companyExists = async (cid) => {
    const [rows] = await db.query("SELECT 1 FROM companies WHERE id = ? LIMIT 1", [cid]);
    return rows.length > 0;
  };
  switch (d.action) {
    case ACTION.ASSIGN: {
      const cid = toId(d.companyId);
      if (!cid || !(await companyExists(cid))) return { ok: false, reason: "INVALID_COMPANY" };
      if (item.ownerCompanyId === cid) return { ok: true, noop: true };
      if (item.ownerCompanyId !== null) return { ok: false, reason: "ALREADY_OWNED_BY_OTHER_COMPANY" };
      // Never assign against direct evidence: every referencing company must be this one.
      if (refCompanies.some((c) => c !== cid)) return { ok: false, reason: "REFERENCED_BY_OTHER_COMPANY_USE_SPLIT" };
      // No direct references at all (rule C / D) = no evidence: a person must
      // acknowledge that the assignment is their decision, not an inference.
      if (refCompanies.length === 0 && d.acknowledgeNoEvidence !== true) return { ok: false, reason: "NO_DIRECT_EVIDENCE_ACKNOWLEDGEMENT_REQUIRED" };
      if (item.conflicts.some((c) => c.type === "REFERENCED_BY_COMPANYLESS_DOCUMENTS")) return { ok: false, reason: "COMPANYLESS_DOCUMENT_REFERENCES" };
      if (await ownedClash(db, cid, item, item.bankId)) return { ok: false, reason: "COMPANY_ALREADY_HAS_EQUIVALENT_CONFIGURATION" };
      return { ok: true, noop: false };
    }
    case ACTION.SPLIT: {
      const keep = toId(d.keepCompanyId);
      if (!keep) return { ok: false, reason: "KEEP_COMPANY_REQUIRED" };
      if (!(await companyExists(keep))) return { ok: false, reason: "INVALID_COMPANY" };
      if (item.conflicts.some((c) => c.type === "REFERENCED_BY_COMPANYLESS_DOCUMENTS")) return { ok: false, reason: "COMPANYLESS_DOCUMENT_REFERENCES" };
      if (item.ownerCompanyId !== null && item.ownerCompanyId !== keep) return { ok: false, reason: "ALREADY_OWNED_BY_OTHER_COMPANY" };
      const others = refCompanies.filter((c) => c !== keep);
      // Already applied: owned by keep, no other company's documents left on it.
      if (item.ownerCompanyId === keep && others.length === 0) return { ok: true, noop: true };
      if (item.ownerCompanyId === null && !refCompanies.includes(keep)) return { ok: false, reason: "KEEP_COMPANY_HAS_NO_REFERENCES" };
      if (item.ownerCompanyId === null && (await ownedClash(db, keep, item, item.bankId))) return { ok: false, reason: "COMPANY_ALREADY_HAS_EQUIVALENT_CONFIGURATION" };
      return { ok: true, noop: false };
    }
    case ACTION.LEAVE:
      if (item.ownerCompanyId !== null) return { ok: false, reason: "ALREADY_OWNED" };
      return { ok: true, noop: true };
    case ACTION.RECORD_AMBIGUOUS: {
      if (item.ownerCompanyId !== null) return { ok: false, reason: "ALREADY_OWNED" };
      // C2.5-2E: an ambiguity already recorded is a no-op (not re-listed as work)
      const [[seen]] = await db.query(
        "SELECT COUNT(*) AS n FROM audit_logs WHERE module = ? AND entity_type = 'bank_code' AND entity_id = ? AND action = 'BANK_OWNERSHIP_AMBIGUOUS'",
        [AUDIT_MODULE, item.bankId]
      );
      return { ok: true, noop: Number(seen.n) > 0 };
    }
    default:
      return { ok: false, reason: "UNKNOWN_ACTION" };
  }
}

// An OWNED configuration of `companyId` that would collide with `item`
// (same GL account, or same bank code) - other than `exceptId`.
async function ownedClash(db, companyId, item, exceptId) {
  const [rows] = await db.query(
    `SELECT id FROM bank_codes WHERE company_id = ? AND id <> ?
        AND ((? IS NOT NULL AND coa_account_id = ?) OR (bank_code = ?)) LIMIT 1`,
    [companyId, exceptId, item.coaAccountId, item.coaAccountId, item.bankCode ?? ""]
  );
  return rows.length > 0;
}

async function audit(conn, { entityId, action, description, afterData, companyId, actor }) {
  await conn.query(
    `INSERT INTO audit_logs (module, entity_type, entity_id, action, description, after_data, user_id, username, company_id)
     VALUES (?, 'bank_code', ?, ?, ?, ?, NULL, ?, ?)`,
    [AUDIT_MODULE, entityId, action, description, afterData ? JSON.stringify(afterData) : null, actor, companyId ?? null]
  );
}

async function executeDecision(conn, d, item, actor, runId = null) {
  const bankId = item.bankId;
  const run = runId ? { runId } : {};
  if (d.action === ACTION.ASSIGN) {
    const cid = toId(d.companyId);
    const [res] = await conn.query("UPDATE bank_codes SET company_id = ? WHERE id = ? AND company_id IS NULL", [cid, bankId]);
    if (res.affectedRows !== 1) throw new Error(`bank ${bankId}: ownership changed concurrently`);
    await audit(conn, {
      entityId: bankId,
      action: "BANK_OWNERSHIP_ASSIGN",
      description: `Bank configuration ${shownCode(item.bankCode, item.coaCode) || bankId} assigned to company ${cid} (rule ${d.rule || item.rule})`,
      afterData: { companyId: cid, rule: d.rule || item.rule, acknowledgeNoEvidence: d.acknowledgeNoEvidence === true, ...run },
      companyId: cid,
      actor,
    });
    return { bankId, action: ACTION.ASSIGN, companyId: cid };
  }
  if (d.action === ACTION.SPLIT) {
    const keep = toId(d.keepCompanyId);
    if (item.ownerCompanyId === null) {
      const [res] = await conn.query("UPDATE bank_codes SET company_id = ? WHERE id = ? AND company_id IS NULL", [keep, bankId]);
      if (res.affectedRows !== 1) throw new Error(`bank ${bankId}: ownership changed concurrently`);
    }
    const [[src]] = await conn.query("SELECT * FROM bank_codes WHERE id = ? FOR UPDATE", [bankId]);
    const copies = [];
    // only tables that carry BOTH a bank and a company column can be re-pointed per company
    const coverage = await referenceCoverage(conn);
    for (const ref of item.references) {
      const cid = ref.companyId;
      if (cid === null || cid === keep) continue;
      // Reuse this company's copy from an earlier (interrupted) run; a
      // different owned configuration with the same GL account / code is a conflict.
      const [existing] = await conn.query(
        `SELECT id, bank_code, coa_account_id FROM bank_codes WHERE company_id = ? AND id <> ?
            AND ((? IS NOT NULL AND coa_account_id = ?) OR bank_code = ?) FOR UPDATE`,
        [cid, bankId, src.coa_account_id, src.coa_account_id, src.bank_code ?? ""]
      );
      let copyId;
      if (existing.length === 1 && existing[0].bank_code === src.bank_code && String(existing[0].coa_account_id) === String(src.coa_account_id)) {
        copyId = existing[0].id;
      } else if (existing.length) {
        throw new Error(`bank ${bankId}: company ${cid} already has a different configuration with that GL account or code`);
      } else {
        const [ins] = await conn.query(
          `INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          // The account number is NOT copied to another company unless the
          // reviewed plan explicitly authorizes it (copyAccountNo: true).
          [cid, src.bank_code, src.bank_name, d.copyAccountNo === true ? src.account_no : "", src.account_name, src.coa_account_id, src.coa_code, src.status]
        );
        copyId = ins.insertId;
      }
      const repointed = {};
      for (const table of REFERENCE_TABLES) {
        if (!coverage[table]?.bankColumn || !coverage[table]?.companyColumn) continue;
        const [res] = await conn.query(`UPDATE ${table} SET bank_account_id = ? WHERE bank_account_id = ? AND company_id = ?`, [copyId, bankId, cid]);
        if (res.affectedRows) repointed[table] = res.affectedRows;
      }
      await audit(conn, {
        entityId: copyId,
        action: "BANK_OWNERSHIP_SPLIT_COPY",
        description: `Company ${cid} given its own copy of bank configuration ${shownCode(src.bank_code, src.coa_code) || bankId} (from #${bankId}); its references re-pointed`,
        afterData: { sourceBankId: bankId, companyId: cid, repointed, accountNoCopied: d.copyAccountNo === true, ...run },
        companyId: cid,
        actor,
      });
      copies.push({ companyId: cid, bankId: copyId, repointed });
    }
    await audit(conn, {
      entityId: bankId,
      action: "BANK_OWNERSHIP_SPLIT",
      description: `Bank configuration ${shownCode(src.bank_code, src.coa_code) || bankId} kept by company ${keep}; ${copies.length} company copy(ies)`,
      afterData: { keepCompanyId: keep, copies: copies.map((c) => ({ companyId: c.companyId, bankId: c.bankId })), ...run },
      companyId: keep,
      actor,
    });
    return { bankId, action: ACTION.SPLIT, keepCompanyId: keep, copies };
  }
  if (d.action === ACTION.RECORD_AMBIGUOUS) {
    const [[seen]] = await conn.query(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE module = ? AND entity_type = 'bank_code' AND entity_id = ? AND action = 'BANK_OWNERSHIP_AMBIGUOUS'",
      [AUDIT_MODULE, bankId]
    );
    if (Number(seen.n) === 0) {
      await audit(conn, {
        entityId: bankId,
        action: "BANK_OWNERSHIP_AMBIGUOUS",
        description: `Bank configuration ${shownCode(item.bankCode, item.coaCode) || bankId} left unassigned: no direct references; GL activity from companies ${item.glActivityCompanyIds.join(", ") || "none"} is not ownership evidence`,
        afterData: { glActivityCompanyIds: item.glActivityCompanyIds, ...run },
        companyId: null,
        actor,
      });
      return { bankId, action: ACTION.RECORD_AMBIGUOUS, recorded: true };
    }
    return { bankId, action: ACTION.RECORD_AMBIGUOUS, recorded: false };
  }
  return { bankId, action: d.action };
}

// apply(db, plan, { dryRun = true, actor })
//   db       a mysql2 pool or connection factory with getConnection()
//   dryRun   default TRUE - validates and reports, changes nothing
//   actor    a label stored as audit_logs.username (e.g. "bankOwnership-cli")
// Every decision is validated BEFORE anything runs; one invalid decision
// refuses the whole plan (nothing changes). Then each bank is executed in its
// own transaction (restartable: re-running skips what is already done).
//
// C2.5-2E additions:
//   - refuses a LEGACY schema (inventory is allowed there; changes are not);
//   - execution holds a MySQL named lock, so two runs cannot overlap
//     (LOCK_NAME; a second run fails fast with RUN_LOCKED);
//   - every execution has a runId: RUN_START / RUN_END audit rows, and the
//     runId on every decision audit row - the run can be traced and undone
//     from audit_logs alone;
//   - `journal(event)` (optional) receives each step - no account numbers;
//   - errors are reported with quoted literals removed (safeErrorMessage).
const LOCK_NAME = "fs10_bank_ownership_apply";

async function apply(db, plan, { dryRun = true, actor = "bankOwnership-tool", runId = null, journal = null, runContext = null } = {}) {
  const note = (event, data = {}) => (journal ? journal({ at: new Date().toISOString(), runId, event, ...data }) : undefined);
  if (!plan || !Array.isArray(plan.decisions)) throw new Error("Plan must have a decisions array");
  const seen = new Set();
  for (const d of plan.decisions) {
    const id = toId(d.bankId);
    if (!id) throw new Error("Every decision needs a bankId");
    if (seen.has(id)) throw new Error(`Duplicate decision for bank ${id}`);
    seen.add(id);
  }
  const diagnosis = await diagnoseRaw(db);
  if (diagnosis.schema.state !== "MIGRATED") {
    throw new Error("bank_codes.company_id does not exist - run fs10_bank_company_ownership_migration.sql on this database first.");
  }
  const byId = new Map(diagnosis.items.map((i) => [i.bankId, i]));
  const checks = [];
  for (const d of plan.decisions) {
    const item = byId.get(Number(d.bankId));
    checks.push({ decision: d, item, result: await validateDecision(db, d, item) });
  }
  const invalid = checks.filter((c) => !c.result.ok).map((c) => ({ bankId: Number(c.decision.bankId), action: c.decision.action, reason: c.result.reason }));
  const report = {
    dryRun,
    runId,
    planSha256: planSha256(plan),
    ownershipStateSha256: ownershipStateSha256(diagnosis),
    schema: diagnosis.schema,
    blockers: diagnosis.blockers,
    // An unexpected unique index breaks every SPLIT, so it invalidates the
    // whole plan; company-less references are refused per affected bank
    // (validateDecision) and only reported here.
    valid: invalid.length === 0 && !diagnosis.blockers.some((b) => b.type === "UNEXPECTED_UNIQUE_COA_INDEX"),
    invalid,
    toApply: checks.filter((c) => c.result.ok && !c.result.noop).map((c) => ({ bankId: c.item.bankId, action: c.decision.action })),
    noop: checks.filter((c) => c.result.ok && c.result.noop).map((c) => ({ bankId: c.item.bankId, action: c.decision.action })),
    applied: [],
  };
  note("VALIDATED", { dryRun, valid: report.valid, invalid: report.invalid, blockers: report.blockers, toApply: report.toApply, noop: report.noop });
  if (!report.valid || dryRun) return report;
  // Nothing left to do (a completed run re-executed): no lock, no run rows -
  // a re-run changes nothing in the database, audit trail included.
  if (!report.toApply.length) {
    note("NOTHING_TO_APPLY");
    return report;
  }

  // Named lock on a dedicated connection for the whole execution.
  const lockConn = await db.getConnection();
  try {
    const [[lock]] = await lockConn.query("SELECT GET_LOCK(?, 0) AS got", [LOCK_NAME]);
    if (Number(lock.got) !== 1) {
      report.error = { code: "RUN_LOCKED", message: "Another bank ownership run holds the lock; nothing was changed." };
      note("RUN_LOCKED");
      return report;
    }
    await audit(lockConn, {
      entityId: null,
      action: "BANK_OWNERSHIP_RUN_START",
      description: `Bank ownership run ${runId || "(local)"} started: ${report.toApply.length} decision(s) to apply`,
      afterData: { runId, planSha256: report.planSha256, ownershipStateSha256: report.ownershipStateSha256, toApply: report.toApply, ...(runContext || {}) },
      companyId: null,
      actor,
    });
    note("RUN_START", { planSha256: report.planSha256, ownershipStateSha256: report.ownershipStateSha256 });

    for (const c of checks) {
      if (c.result.noop) {
        note("DECISION_NOOP", { bankId: c.item.bankId, action: c.decision.action });
        continue;
      }
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();
        // Re-validate inside the transaction against the latest state.
        const fresh = (await diagnoseOn(conn)).items.find((i) => i.bankId === c.item.bankId);
        const again = await validateDecision(conn, c.decision, fresh);
        if (!again.ok) throw new Error(`bank ${c.item.bankId}: ${again.reason}`);
        if (again.noop) {
          await conn.rollback();
          note("DECISION_NOOP", { bankId: c.item.bankId, action: c.decision.action });
          continue;
        }
        const done = await executeDecision(conn, c.decision, fresh, actor, runId);
        await conn.commit();
        report.applied.push(done);
        note("DECISION_APPLIED", { result: done });
      } catch (err) {
        await conn.rollback();
        report.error = { bankId: c.item.bankId, code: err.code || "DECISION_FAILED", message: safeErrorMessage(err) };
        note("DECISION_FAILED", { error: report.error });
        break;
      } finally {
        conn.release();
      }
    }
    await audit(lockConn, {
      entityId: null,
      action: "BANK_OWNERSHIP_RUN_END",
      description: `Bank ownership run ${runId || "(local)"} ${report.error ? "STOPPED on an error" : "completed"}: ${report.applied.length} applied`,
      afterData: { runId, applied: report.applied.map((a) => ({ bankId: a.bankId, action: a.action })), error: report.error || null },
      companyId: null,
      actor,
    });
    note("RUN_END", { applied: report.applied.length, error: report.error || null });
  } finally {
    await lockConn.query("SELECT RELEASE_LOCK(?)", [LOCK_NAME]).catch(() => {});
    lockConn.release();
  }
  return report;
}

// Banks created by SPLIT in a given run (their ids are new, so they are
// excluded when comparing the "outside the plan" fingerprint on resume).
async function splitCopiesOfRun(db, runId) {
  if (!runId) return [];
  const [rows] = await db.query(
    "SELECT entity_id AS id FROM audit_logs WHERE module = ? AND action = 'BANK_OWNERSHIP_SPLIT_COPY' AND JSON_UNQUOTE(JSON_EXTRACT(after_data, '$.runId')) = ?",
    [AUDIT_MODULE, runId]
  );
  return rows.map((r) => Number(r.id));
}

module.exports = {
  RULE, ACTION, REFERENCE_TABLES, LOCK_NAME,
  diagnose, schemaState, buildPlan, apply,
  canonical, planSha256, ownershipStateSha256, splitCopiesOfRun, safeErrorMessage,
};
