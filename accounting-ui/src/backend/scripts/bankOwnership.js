#!/usr/bin/env node
// Phase C2.5-2B (FS-10) - bank configuration ownership tool (local only).
//
//   node scripts/bankOwnership.js diagnose --database <db> [--out report.json]
//   node scripts/bankOwnership.js plan     --database <db> --out plan.json
//   node scripts/bankOwnership.js apply    --database <db> --plan plan.json [--execute --confirm-database <db>]
//
// diagnose / plan are read-only. apply is a DRY RUN unless --execute is given
// together with --confirm-database repeating the database name. Output never
// contains a full account number (masked "****1234" only).
//
// Connection: --host (default 127.0.0.1) --port (3306) --user (root);
// password from the BANK_OWNERSHIP_DB_PASSWORD environment variable (never
// an argument, never printed).
//
// Refuses: NODE_ENV=production; any known production host / database name;
// any non-local host; the protected databases below (the original local
// accounting database and every named shared environment). This tool is for
// disposable synthetic clones until a separately approved rollout.
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");
const { isKnownProductionHost, isKnownProductionDatabaseName } = require("../config/database");
const BankOwnership = require("../services/bankOwnershipService");

const PROTECTED_DATABASES = new Set([
  "astrea_r3_local", // original ASTREABLUE local accounting database
  "railway",
  "accounting",
  "accounting_db",
  "astreablue",
  "alas",
  "demo",
]);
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

function guard({ host, database }) {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing: NODE_ENV=production.");
  if (!database || !/^[A-Za-z0-9_]+$/.test(database)) throw new Error("Refusing: --database is required (letters, digits, underscore).");
  if (!LOCAL_HOSTS.has(String(host))) throw new Error(`Refusing: host ${host} is not local.`);
  if (isKnownProductionHost(host) || isKnownProductionDatabaseName(database)) throw new Error("Refusing: known production identifier.");
  if (PROTECTED_DATABASES.has(String(database).toLowerCase())) throw new Error(`Refusing: ${database} is a protected database.`);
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!["diagnose", "plan", "apply"].includes(command)) {
    console.error("usage: bankOwnership.js <diagnose|plan|apply> --database <db> [--out f] [--plan f] [--execute --confirm-database <db>]");
    process.exit(2);
  }
  const host = args.host || "127.0.0.1";
  const database = args.database;
  guard({ host, database });

  const pool = mysql.createPool({
    host,
    port: Number(args.port || 3306),
    user: args.user || "root",
    password: process.env.BANK_OWNERSHIP_DB_PASSWORD || "",
    database,
    connectionLimit: 2,
  });
  try {
    if (command === "diagnose") {
      writeJson(args.out, await BankOwnership.diagnose(pool));
    } else if (command === "plan") {
      writeJson(args.out, BankOwnership.buildPlan(await BankOwnership.diagnose(pool)));
    } else {
      if (!args.plan) throw new Error("apply needs --plan <file>");
      const plan = JSON.parse(fs.readFileSync(path.resolve(args.plan), "utf8"));
      const execute = args.execute === true;
      if (execute && args["confirm-database"] !== database) throw new Error("Refusing: --execute requires --confirm-database <same database name>.");
      const report = await BankOwnership.apply(pool, plan, { dryRun: !execute, actor: "bankOwnership-cli" });
      writeJson(args.out, report);
      if (!report.valid || report.error) process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`bankOwnership: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { guard, PROTECTED_DATABASES };
