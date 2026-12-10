#!/usr/bin/env node
// Phase C2.5-2B / C2.5-2E (FS-10) - bank configuration ownership tool.
//
// LOCAL mode (default) - disposable local databases only:
//   node scripts/bankOwnership.js diagnose    --database <db> [--out report.json]
//   node scripts/bankOwnership.js plan        --database <db> --out plan.json
//   node scripts/bankOwnership.js fingerprint --database <db> --plan plan.json
//   node scripts/bankOwnership.js apply       --database <db> --plan plan.json [--execute --confirm-database <db>]
//
// HOSTED mode (C2.5-2E) - a future, one-time, SUPERVISED run. Default deny:
// every gate in services/bankOwnershipHostedGate.js must pass, and all
// failures are listed before anything runs.
//   inventory (read-only):
//     FS10_HOSTED_WRITE_ENVIRONMENT=<env> node scripts/bankOwnership.js diagnose --hosted \
//       --host <h> --port <p> --database <db> --confirm-environment <env> --confirm-database <db> --out inv.json
//   mandatory dry run (writes a receipt):
//     ... apply --hosted --authorization auth.json --plan plan.json \
//       --confirm-environment <env> --confirm-database <db> --receipt-out receipt.json
//   execution:
//     ... apply --hosted --authorization auth.json --plan plan.json --receipt receipt.json \
//       --journal run.jsonl --execute --confirm-environment <env> --confirm-database <db> [--resume]
//
// Output never contains a full account number. The password comes from the
// BANK_OWNERSHIP_DB_PASSWORD environment variable (never an argument, never
// printed). This tool is never imported by the application, its startup
// migrations or its jobs (enforced by a test).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mysql = require("mysql2/promise");
const { isKnownProductionHost, isKnownProductionDatabaseName } = require("../config/database");
const BankOwnership = require("../services/bankOwnershipService");
const Gate = require("../services/bankOwnershipHostedGate");

// Never writable in ANY mode (the original local accounting database).
const ALWAYS_PROTECTED = new Set(["astrea_r3_local"]);
// Additionally refused in LOCAL mode (named shared environments).
const PROTECTED_DATABASES = new Set(["astrea_r3_local", "railway", "accounting", "accounting_db", "astreablue", "alas", "demo"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else {
        out[key] = next;
        i += 1;
      }
    } else out._.push(a);
  }
  return out;
}

// Local-mode guard (unchanged behaviour from C2.5-2B).
function guard({ host, database }) {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing: NODE_ENV=production.");
  if (!database || !/^[A-Za-z0-9_]+$/.test(database)) throw new Error("Refusing: --database is required (letters, digits, underscore).");
  if (!LOCAL_HOSTS.has(String(host))) throw new Error(`Refusing: host ${host} is not local (hosted databases need --hosted and every gate).`);
  if (isKnownProductionHost(host) || isKnownProductionDatabaseName(database)) throw new Error("Refusing: known production identifier.");
  if (PROTECTED_DATABASES.has(String(database).toLowerCase())) throw new Error(`Refusing: ${database} is a protected database.`);
}

// Hosted-mode pre-connection guard: only syntax and the always-protected list;
// everything else is decided by the gates after identity is verified.
function hostedGuard({ database }) {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing: NODE_ENV=production (never inside the application runtime).");
  if (!database || !/^[A-Za-z0-9_]+$/.test(database)) throw new Error("Refusing: --database is required (letters, digits, underscore).");
  if (ALWAYS_PROTECTED.has(String(database).toLowerCase())) throw new Error(`Refusing: ${database} is never a target.`);
}

function writeJson(file, data) {
  const text = JSON.stringify(data, null, 2);
  if (file) {
    fs.writeFileSync(path.resolve(file), text);
    console.log(`written: ${path.resolve(file)}`);
  } else {
    console.log(text);
  }
}
const readJsonOrNull = (file) => {
  if (!file || file === true) return null;
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  } catch {
    return null;
  }
};
const readJson = (file, label) => {
  if (!file || file === true) throw new Error(`${label} file is required`);
  return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
};

async function identityOf(pool) {
  const [[row]] = await pool.query("SELECT DATABASE() AS db, @@server_uuid AS uuid");
  return { database: row.db, serverUuid: String(row.uuid) };
}

function refuse(failures) {
  const err = new Error(`Refusing: hosted gates failed - ${failures.join(", ")}`);
  err.failures = failures;
  throw err;
}

// Journal: one JSON object per line, appended and flushed per event.
function journalWriter(file) {
  const full = path.resolve(file);
  return (event) => fs.appendFileSync(full, `${JSON.stringify(event)}\n`, { flag: "a" });
}
function readJournal(file) {
  const full = path.resolve(file);
  if (!fs.existsSync(full)) return [];
  return fs.readFileSync(full, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!["diagnose", "plan", "fingerprint", "apply"].includes(command)) {
    console.error("usage: bankOwnership.js <diagnose|plan|fingerprint|apply> --database <db> [options] (see header)");
    process.exit(2);
  }
  const hosted = args.hosted === true;
  const host = args.host || "127.0.0.1";
  const database = args.database;
  if (hosted) {
    hostedGuard({ database });
    // Every gate that needs no connection is checked BEFORE connecting.
    const phase = command === "apply" ? (args.execute === true ? "EXECUTE" : "DRY_RUN") : "INVENTORY";
    const pre = Gate.evaluateStaticGates({
      phase,
      args,
      env: process.env,
      authorization: phase === "INVENTORY" ? null : readJsonOrNull(args.authorization),
      planSha: phase === "INVENTORY" ? null : (readJsonOrNull(args.plan) ? BankOwnership.planSha256(readJsonOrNull(args.plan)) : null),
      receipt: phase === "EXECUTE" ? readJsonOrNull(args.receipt) : null,
      resume: args.resume === true,
      now: Date.now(),
    });
    if (!pre.allowed) refuse(pre.failures);
  } else guard({ host, database });

  const pool = mysql.createPool({
    host,
    port: Number(args.port || 3306),
    user: args.user || "root",
    password: process.env.BANK_OWNERSHIP_DB_PASSWORD || "",
    database,
    connectionLimit: 3,
    ...(args.ssl === true ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  try {
    const identity = await identityOf(pool);
    if (!hosted) {
      await runLocal(command, args, pool, database);
      return;
    }
    await runHosted(command, args, pool, identity);
  } finally {
    await pool.end();
  }
}

async function runLocal(command, args, pool, database) {
  if (command === "diagnose") return writeJson(args.out, await BankOwnership.diagnose(pool));
  if (command === "plan") return writeJson(args.out, BankOwnership.buildPlan(await BankOwnership.diagnose(pool)));
  if (command === "fingerprint") return writeJson(args.out, await fingerprints(pool, args.plan ? readJson(args.plan, "plan") : null));
  const plan = readJson(args.plan, "plan");
  const execute = args.execute === true;
  if (execute && args["confirm-database"] !== database) throw new Error("Refusing: --execute requires --confirm-database <same database name>.");
  const runId = execute ? `local-${new Date().toISOString().replace(/[:.]/g, "")}-${crypto.randomBytes(3).toString("hex")}` : null;
  const report = await BankOwnership.apply(pool, plan, {
    dryRun: !execute,
    actor: "bankOwnership-cli",
    runId,
    journal: args.journal && args.journal !== true ? journalWriter(args.journal) : null,
  });
  writeJson(args.out, report);
  if (!report.valid || report.error) process.exitCode = 1;
}

// Plan / state fingerprints for preparing an authorization (read-only).
async function fingerprints(pool, plan) {
  const diagnosis = await BankOwnership.diagnose(pool);
  const planBankIds = plan ? plan.decisions.map((d) => Number(d.bankId)) : [];
  return {
    identity: await identityOf(pool),
    schema: diagnosis.schema,
    blockers: diagnosis.blockers,
    planSha256: plan ? BankOwnership.planSha256(plan) : null,
    ownershipStateSha256: BankOwnership.ownershipStateSha256(diagnosis),
    outsidePlanStateSha256: BankOwnership.ownershipStateSha256(diagnosis, { excludeBankIds: planBankIds }),
  };
}

async function runHosted(command, args, pool, identity) {
  const now = Date.now();
  if (command === "diagnose" || command === "plan" || command === "fingerprint") {
    const gate = Gate.evaluateHostedGates({ phase: "INVENTORY", args, env: process.env, identity, now });
    if (!gate.allowed) refuse(gate.failures);
    if (command === "diagnose") return writeJson(args.out, await BankOwnership.diagnose(pool));
    if (command === "plan") return writeJson(args.out, BankOwnership.buildPlan(await BankOwnership.diagnose(pool)));
    return writeJson(args.out, await fingerprints(pool, args.plan ? readJson(args.plan, "plan") : null));
  }

  // apply: DRY_RUN (no --execute) or EXECUTE
  const phase = args.execute === true ? "EXECUTE" : "DRY_RUN";
  const authorization = readJson(args.authorization, "authorization");
  const plan = readJson(args.plan, "plan");
  const diagnosis = await BankOwnership.diagnose(pool);
  const planSha = BankOwnership.planSha256(plan);
  const planBankIds = plan.decisions.map((d) => Number(d.bankId));
  const resume = args.resume === true;
  let receipt = null;
  let runId = null;
  let journalEvents = [];
  if (phase === "EXECUTE") {
    receipt = readJson(args.receipt, "receipt");
    if (args.journal && args.journal !== true) journalEvents = readJournal(args.journal);
    const authSha = Gate.authorizationSha256(authorization);
    const started = journalEvents.find((e) => e.event === "RUN_START" && e.planSha256 === planSha && e.authorizationSha256 === authSha);
    if (resume) {
      if (!started) refuse(["RESUME_WITHOUT_MATCHING_RUN_START"]);
      runId = started.runId;
    } else {
      if (journalEvents.length) refuse(["JOURNAL_NOT_EMPTY_USE_RESUME"]);
      runId = `${authorization.environmentId}-${new Date(now).toISOString().replace(/[:.]/g, "")}-${crypto.randomBytes(3).toString("hex")}`;
    }
  }
  const copies = resume ? await BankOwnership.splitCopiesOfRun(pool, runId) : [];
  const stateSha = BankOwnership.ownershipStateSha256(diagnosis);
  const outsidePlanSha = BankOwnership.ownershipStateSha256(diagnosis, { excludeBankIds: [...planBankIds, ...copies] });
  const gate = Gate.evaluateHostedGates({
    phase, args, env: process.env, authorization, identity, schema: diagnosis.schema,
    planSha, stateSha, outsidePlanSha, receipt, resume, now,
  });
  if (!gate.allowed) refuse(gate.failures);

  if (phase === "DRY_RUN") {
    const report = await BankOwnership.apply(pool, plan, { dryRun: true, actor: "bankOwnership-hosted" });
    if (!report.valid) {
      writeJson(args.out, report);
      refuse(["DRY_RUN_NOT_VALID"]);
    }
    const r = Gate.makeReceipt({ authorization, identity, planSha, stateSha, outsidePlanSha, dryRunReport: report, now });
    if (!args["receipt-out"] || args["receipt-out"] === true) throw new Error("--receipt-out <file> is required for a hosted dry run");
    writeJson(args["receipt-out"], r);
    return writeJson(args.out, { dryRun: true, valid: true, receiptSha256: r.receiptSha256, toApply: report.toApply, noop: report.noop });
  }

  const journal = journalWriter(args.journal);
  const authSha = Gate.authorizationSha256(authorization);
  journal({ at: new Date().toISOString(), runId, event: resume ? "RESUME" : "SESSION", environmentId: authorization.environmentId, database: identity.database, serverUuid: identity.serverUuid, planSha256: planSha, authorizationSha256: authSha, receiptSha256: receipt.receiptSha256 });
  const report = await BankOwnership.apply(pool, plan, {
    dryRun: false,
    actor: "bankOwnership-hosted",
    runId,
    journal: (e) => journal({ ...e, ...(e.event === "RUN_START" ? { authorizationSha256: authSha } : {}) }),
    runContext: { environmentId: authorization.environmentId, authorizationSha256: authSha, receiptSha256: receipt.receiptSha256, resumed: resume },
  });
  writeJson(args.out, report);
  if (!report.valid || report.error) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`bankOwnership: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { guard, hostedGuard, parseArgs, PROTECTED_DATABASES, ALWAYS_PROTECTED };
