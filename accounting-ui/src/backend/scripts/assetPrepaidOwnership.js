#!/usr/bin/env node
// AB-RELEASE-04E (FS-11): ownership reconciliation for fixed_assets / prepaid_accounts
// rows without a company. READ-ONLY unless --execute is given together with a
// matching --confirm-database. Never runs with NODE_ENV=production.
//
//   node scripts/assetPrepaidOwnership.js dry-run [--out report.json]
//       Classify every unowned record (A single company / B branch-specific chart
//       evidence / C ambiguous / D orphan code) and write the exception report.
//
//   node scripts/assetPrepaidOwnership.js apply --plan report.json --actor "<name>"
//       --confirm-database <db> [--execute] [--receipt receipt.json]
//       Apply ONLY the A / B proposals of a reviewed dry-run report. Each record is
//       re-classified first; it is skipped unless it is still unowned and still has
//       the same category and proposal (a stale plan never assigns). Without
//       --execute nothing is written (prints what would be assigned).
//
//   node scripts/assetPrepaidOwnership.js assign --table fixed_assets|prepaid_accounts
//       --id <n> --company <id> [--branch <id>] --actor "<name>" --reason "<why>"
//       --confirm-database <db> [--reassign] --execute
//       One explicit owner decision (category C / D after review). Changing an
//       EXISTING owner additionally needs --reassign (privileged) and a reason.
//
// Every assignment: asset_prepaid_ownership_log (old -> new, rule, actor, reason)
// + an audit_logs row. C / D records are never assigned by `apply`.
const fs = require("fs");
const pool = require("../db");
const Ownership = require("../services/assetPrepaidOwnershipService");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(a);
  }
  return out;
}

async function currentDatabase() {
  const [[r]] = await pool.query("SELECT DATABASE() AS db");
  return r.db;
}

async function requireWriteConfirmation(args) {
  const db = await currentDatabase();
  if (!args["confirm-database"] || args["confirm-database"] !== db) {
    throw new Error(`Refusing to write: --confirm-database must equal the connected database (${db}).`);
  }
  if (!args.actor || String(args.actor).trim().length < 2) throw new Error("Refusing to write: --actor \"<operator name>\" is required.");
  return db;
}

function printSummary(result) {
  const c = Ownership.countByCategory(result.records);
  console.log(`companies: ${result.companies.length}; unowned records: ${result.records.length} (A ${c.A}, B ${c.B}, C ${c.C}, D ${c.D})`);
  for (const r of result.records) {
    const p = r.proposal ? ` -> company ${r.proposal.companyId}${r.proposal.branchId ? ` branch ${r.proposal.branchId}` : ""}` : "";
    console.log(`  [${r.category}] ${r.table} #${r.id} ${r.code || "(no code)"}${p} - ${r.reason}`);
  }
}

async function dryRun(args) {
  const result = await Ownership.classify(pool);
  printSummary(result);
  const report = { kind: "asset-prepaid-ownership-dry-run", database: await currentDatabase(), generatedAt: new Date().toISOString(), ...result, counts: Ownership.countByCategory(result.records) };
  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify(report, null, 1));
    console.log(`exception report written: ${args.out}`);
  }
  return report;
}

async function apply(args) {
  if (!args.plan) throw new Error("apply needs --plan <dry-run report.json>.");
  const plan = JSON.parse(fs.readFileSync(args.plan, "utf8"));
  const execute = args.execute === true;
  if (execute) await requireWriteConfirmation(args);
  if (plan.database !== (await currentDatabase())) throw new Error(`The plan was made for database ${plan.database}, not this one.`);
  const fresh = await Ownership.classify(pool);
  const key = (r) => `${r.table}:${r.id}`;
  const now = new Map(fresh.records.map((r) => [key(r), r]));
  const receipt = { kind: "asset-prepaid-ownership-receipt", database: plan.database, executed: execute, actor: args.actor || null, at: new Date().toISOString(), assigned: [], skipped: [] };
  for (const p of plan.records.filter((r) => r.category === "A" || r.category === "B")) {
    const cur = now.get(key(p));
    const same = cur && cur.category === p.category && cur.proposal && p.proposal
      && cur.proposal.companyId === p.proposal.companyId && (cur.proposal.branchId ?? null) === (p.proposal.branchId ?? null);
    if (!same) { receipt.skipped.push({ table: p.table, id: p.id, reason: cur ? "classification changed since the plan" : "no longer unowned" }); continue; }
    if (!execute) { receipt.assigned.push({ table: p.table, id: p.id, wouldAssign: p.proposal, rule: p.category === "A" ? "SINGLE_COMPANY" : "BRANCH_COA" }); continue; }
    receipt.assigned.push(await Ownership.assign(pool, {
      table: p.table, id: p.id, companyId: p.proposal.companyId, branchId: p.proposal.branchId,
      rule: p.category === "A" ? "SINGLE_COMPANY" : "BRANCH_COA", actor: { label: `script:${args.actor}` }, reason: p.reason,
    }));
  }
  console.log(`${execute ? "assigned" : "would assign"}: ${receipt.assigned.length}; skipped: ${receipt.skipped.length}; C/D left for review: ${plan.records.filter((r) => r.category === "C" || r.category === "D").length}`);
  if (args.receipt) fs.writeFileSync(args.receipt, JSON.stringify(receipt, null, 1));
  return receipt;
}

async function assignOne(args) {
  if (args.execute !== true) throw new Error("assign writes - it needs --execute (and --confirm-database, --actor, --reason).");
  await requireWriteConfirmation(args);
  if (!args.reason || String(args.reason).trim().length < 3) throw new Error("assign needs --reason \"<why this company>\".");
  const r = await Ownership.assign(pool, {
    table: args.table, id: args.id, companyId: args.company, branchId: args.branch ?? null,
    rule: args.reassign === true ? "OPERATOR_REASSIGN" : "OPERATOR_DECISION", actor: { label: `script:${args.actor}` }, reason: args.reason, allowReassign: args.reassign === true,
  });
  console.log(`assigned ${r.table} #${r.id}: company ${r.before.companyId ?? "none"} -> ${r.after.companyId}, branch ${r.before.branchId ?? "none"} -> ${r.after.branchId ?? "none"}`);
  if (args.receipt) fs.writeFileSync(args.receipt, JSON.stringify(r, null, 1));
  return r;
}

async function main(argv) {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing: NODE_ENV=production.");
  const args = parseArgs(argv);
  const cmd = args._[0] || "dry-run";
  if (cmd === "dry-run") return dryRun(args);
  if (cmd === "apply") return apply(args);
  if (cmd === "assign") return assignOne(args);
  throw new Error(`unknown command ${cmd} (dry-run | apply | assign)`);
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(() => pool.end())
    .catch(async (err) => { console.error(`ERROR: ${err.message}`); await pool.end().catch(() => {}); process.exit(1); });
}

module.exports = { main, parseArgs };
