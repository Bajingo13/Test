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
const { maskAccountNo } = require("../lib/bankAccountMask");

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

// { bankId -> Map(companyId|null -> count) } of direct references.
async function directReferences(db) {
  const present = await existingTables(db, REFERENCE_TABLES);
  const refs = new Map();
  for (const table of REFERENCE_TABLES) {
    if (!present.has(table)) continue;
    const [rows] = await db.query(
      `SELECT bank_account_id AS bankId, company_id AS companyId, COUNT(*) AS n
         FROM ${table} WHERE bank_account_id IS NOT NULL GROUP BY bank_account_id, company_id`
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

async function diagnose(db) {
  await assertMigrated(db);
  const [banks] = await db.query(
    `SELECT bc.id, bc.company_id AS companyId, bc.bank_code AS bankCode, bc.bank_name AS bankName, bc.account_no AS accountNo,
            bc.coa_account_id AS coaAccountId, bc.coa_code AS coaCode, bc.status
       FROM bank_codes bc ORDER BY bc.id`
  );
  const refs = await directReferences(db);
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
    } else if (glCompanies.length === 0) {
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
  return { generatedAt: new Date().toISOString(), summary, items };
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
    case ACTION.RECORD_AMBIGUOUS:
      if (item.ownerCompanyId !== null) return { ok: false, reason: "ALREADY_OWNED" };
      return { ok: true, noop: d.action === ACTION.LEAVE };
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

async function executeDecision(conn, d, item, actor) {
  const bankId = item.bankId;
  if (d.action === ACTION.ASSIGN) {
    const cid = toId(d.companyId);
    const [res] = await conn.query("UPDATE bank_codes SET company_id = ? WHERE id = ? AND company_id IS NULL", [cid, bankId]);
    if (res.affectedRows !== 1) throw new Error(`bank ${bankId}: ownership changed concurrently`);
    await audit(conn, {
      entityId: bankId,
      action: "BANK_OWNERSHIP_ASSIGN",
      description: `Bank configuration ${item.bankCode || bankId} assigned to company ${cid} (rule ${d.rule || item.rule})`,
      afterData: { companyId: cid, rule: d.rule || item.rule, acknowledgeNoEvidence: d.acknowledgeNoEvidence === true },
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
    const present = await existingTables(conn, REFERENCE_TABLES);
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
        if (!present.has(table)) continue;
        const [res] = await conn.query(`UPDATE ${table} SET bank_account_id = ? WHERE bank_account_id = ? AND company_id = ?`, [copyId, bankId, cid]);
        if (res.affectedRows) repointed[table] = res.affectedRows;
      }
      await audit(conn, {
        entityId: copyId,
        action: "BANK_OWNERSHIP_SPLIT_COPY",
        description: `Company ${cid} given its own copy of bank configuration ${src.bank_code || bankId} (from #${bankId}); its references re-pointed`,
        afterData: { sourceBankId: bankId, companyId: cid, repointed, accountNoCopied: d.copyAccountNo === true },
        companyId: cid,
        actor,
      });
      copies.push({ companyId: cid, bankId: copyId, repointed });
    }
    await audit(conn, {
      entityId: bankId,
      action: "BANK_OWNERSHIP_SPLIT",
      description: `Bank configuration ${src.bank_code || bankId} kept by company ${keep}; ${copies.length} company copy(ies)`,
      afterData: { keepCompanyId: keep, copies: copies.map((c) => ({ companyId: c.companyId, bankId: c.bankId })) },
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
        description: `Bank configuration ${item.bankCode || bankId} left unassigned: no direct references; GL activity from companies ${item.glActivityCompanyIds.join(", ") || "none"} is not ownership evidence`,
        afterData: { glActivityCompanyIds: item.glActivityCompanyIds },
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
async function apply(db, plan, { dryRun = true, actor = "bankOwnership-tool" } = {}) {
  if (!plan || !Array.isArray(plan.decisions)) throw new Error("Plan must have a decisions array");
  const seen = new Set();
  for (const d of plan.decisions) {
    const id = toId(d.bankId);
    if (!id) throw new Error("Every decision needs a bankId");
    if (seen.has(id)) throw new Error(`Duplicate decision for bank ${id}`);
    seen.add(id);
  }
  const diagnosis = await diagnose(db);
  const byId = new Map(diagnosis.items.map((i) => [i.bankId, i]));
  const checks = [];
  for (const d of plan.decisions) {
    const item = byId.get(Number(d.bankId));
    checks.push({ decision: d, item, result: await validateDecision(db, d, item) });
  }
  const invalid = checks.filter((c) => !c.result.ok).map((c) => ({ bankId: Number(c.decision.bankId), action: c.decision.action, reason: c.result.reason }));
  const report = {
    dryRun,
    valid: invalid.length === 0,
    invalid,
    toApply: checks.filter((c) => c.result.ok && !c.result.noop).map((c) => ({ bankId: c.item.bankId, action: c.decision.action })),
    noop: checks.filter((c) => c.result.ok && c.result.noop).map((c) => ({ bankId: c.item.bankId, action: c.decision.action })),
    applied: [],
  };
  if (!report.valid || dryRun) return report;

  for (const c of checks) {
    if (c.result.noop) continue;
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      // Re-validate inside the transaction against the latest state.
      const fresh = (await diagnose(conn)).items.find((i) => i.bankId === c.item.bankId);
      const again = await validateDecision(conn, c.decision, fresh);
      if (!again.ok) throw new Error(`bank ${c.item.bankId}: ${again.reason}`);
      if (again.noop) {
        await conn.rollback();
        continue;
      }
      report.applied.push(await executeDecision(conn, c.decision, fresh, actor));
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      report.error = { bankId: c.item.bankId, message: err.message };
      break;
    } finally {
      conn.release();
    }
  }
  return report;
}

module.exports = { RULE, ACTION, REFERENCE_TABLES, diagnose, buildPlan, apply };
