// Phase C2.5-2E (FS-10) - supervised hosted execution gates (A).
// Pure gate logic + CLI refusals that never open a connection + a static
// proof that the application never imports the tool. No hosted database.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const Gate = require("../services/bankOwnershipHostedGate");

const NOW = Date.parse("2026-12-20T03:00:00Z");
const H = 3600 * 1000;
const iso = (t) => new Date(t).toISOString();
const SHA = (c) => c.repeat(64);
const IDENTITY = { database: "railway", serverUuid: "3f2a1b4c-0000-4000-8000-00000000abcd" };

function auth(over = {}) {
  return {
    kind: Gate.KIND,
    version: 1,
    environmentId: "ALAS",
    database: { name: "railway", serverUuid: IDENTITY.serverUuid },
    planSha256: SHA("a"),
    ownershipStateSha256: SHA("b"),
    notBefore: iso(NOW - H),
    expiresAt: iso(NOW + 5 * H),
    approvedBy: [
      { name: "Owner One", role: "Business owner", at: iso(NOW - 2 * H) },
      { name: "Lead Two", role: "Development lead", at: iso(NOW - 2 * H) },
    ],
    backup: { id: "bk-123", takenAt: iso(NOW - 3 * H), restoreRehearsedInto: "restored_copy", restoreVerifiedBy: "Operator", restoreVerifiedAt: iso(NOW - 2 * H) },
    ...over,
  };
}
const MIGRATED = { state: "MIGRATED", ownershipIndexes: { uniqCompanyCoa: true, uniqCompanyCode: true, companyFk: true }, unexpectedUniqueCoaIndexes: [] };
function receipt(a = auth(), over = {}) {
  return Gate.makeReceipt({
    authorization: a,
    identity: IDENTITY,
    planSha: SHA("a"),
    stateSha: SHA("b"),
    outsidePlanSha: SHA("c"),
    dryRunReport: { valid: true, toApply: [{ bankId: 1, action: "ASSIGN" }], noop: [], invalid: [] },
    now: NOW - 10 * 60 * 1000,
    ...over,
  });
}
function ctx(phase, over = {}) {
  const a = over.authorization || auth();
  return {
    phase,
    args: { hosted: true, "confirm-environment": "ALAS", "confirm-database": "railway", ...(phase === "EXECUTE" ? { execute: true, journal: "run.jsonl" } : {}) },
    env: { FS10_HOSTED_WRITE_ENVIRONMENT: "ALAS" },
    authorization: a,
    identity: IDENTITY,
    schema: MIGRATED,
    planSha: SHA("a"),
    stateSha: SHA("b"),
    outsidePlanSha: SHA("c"),
    receipt: phase === "EXECUTE" ? receipt(a) : null,
    resume: false,
    now: NOW,
    ...over,
  };
}
const fails = (c) => Gate.evaluateHostedGates(c).failures;

describe("A. hosted execution gates - default deny", () => {
  test("a fully authorized dry run and execution are allowed (and only then)", () => {
    expect(Gate.evaluateHostedGates(ctx("DRY_RUN"))).toEqual({ allowed: true, failures: [] });
    expect(Gate.evaluateHostedGates(ctx("EXECUTE"))).toEqual({ allowed: true, failures: [] });
  });

  test("nothing at all -> refused, listing every missing gate at once", () => {
    const r = Gate.evaluateHostedGates({ phase: "EXECUTE", args: {}, env: {}, now: NOW });
    expect(r.allowed).toBe(false);
    for (const code of ["G01_HOSTED_FLAG", "G04_AUTHORIZATION_MISSING", "G02_ENV_AUTHORIZATION", "G05_SERVER_IDENTITY", "G06_SCHEMA_NOT_MIGRATED", "G07_PLAN_FINGERPRINT", "G08_OWNERSHIP_STATE_DRIFT", "G10_RECEIPT_MISSING", "G11_JOURNAL_REQUIRED", "G11_EXECUTE_FLAG"]) {
      expect(r.failures).toContain(code);
    }
  });

  const T = [
    ["G01 no --hosted flag", "EXECUTE", (c) => ({ ...c, args: { ...c.args, hosted: undefined } }), "G01_HOSTED_FLAG"],
    ["G02 session not authorized for this environment", "EXECUTE", (c) => ({ ...c, env: {} }), "G02_ENV_AUTHORIZATION"],
    ["G02 authorized for ANOTHER environment", "DRY_RUN", (c) => ({ ...c, env: { FS10_HOSTED_WRITE_ENVIRONMENT: "DEMO" } }), "G02_ENV_AUTHORIZATION"],
    ["G03 environment not confirmed", "EXECUTE", (c) => ({ ...c, args: { ...c.args, "confirm-environment": "alas" } }), "G03_CONFIRM_ENVIRONMENT"],
    ["G03 database not confirmed", "EXECUTE", (c) => ({ ...c, args: { ...c.args, "confirm-database": "other" } }), "G03_CONFIRM_DATABASE"],
    ["G04 expired authorization", "EXECUTE", (c) => ({ ...c, authorization: auth({ notBefore: iso(NOW - 10 * H), expiresAt: iso(NOW - H) }) }), "G04_EXPIRED"],
    ["G04 not yet valid", "DRY_RUN", (c) => ({ ...c, authorization: auth({ notBefore: iso(NOW + H), expiresAt: iso(NOW + 2 * H) }) }), "G04_NOT_YET_VALID"],
    ["G04 window longer than 24 h", "DRY_RUN", (c) => ({ ...c, authorization: auth({ notBefore: iso(NOW - H), expiresAt: iso(NOW + 30 * H) }) }), "G04_WINDOW_TOO_LONG"],
    ["G04 only one approver", "DRY_RUN", (c) => ({ ...c, authorization: auth({ approvedBy: [{ name: "A", role: "x", at: iso(NOW) }] }) }), "G04_TWO_APPROVERS_REQUIRED"],
    ["G04 the same approver twice", "DRY_RUN", (c) => ({ ...c, authorization: auth({ approvedBy: [{ name: "Same", role: "x", at: iso(NOW) }, { name: " same ", role: "y", at: iso(NOW) }] }) }), "G04_TWO_APPROVERS_REQUIRED"],
    ["G04 wrong document kind", "DRY_RUN", (c) => ({ ...c, authorization: auth({ kind: "SOMETHING_ELSE" }) }), "G04_AUTHORIZATION_KIND"],
    ["G05 a different server", "EXECUTE", (c) => ({ ...c, identity: { ...IDENTITY, serverUuid: "3f2a1b4c-0000-4000-8000-0000000fffff" } }), "G05_SERVER_IDENTITY"],
    ["G05 a different database on the right server", "EXECUTE", (c) => ({ ...c, identity: { ...IDENTITY, database: "railway_copy" } }), "G05_DATABASE_IDENTITY"],
    ["G06 legacy schema (migration not applied)", "DRY_RUN", (c) => ({ ...c, schema: { state: "LEGACY", ownershipIndexes: {}, unexpectedUniqueCoaIndexes: [] } }), "G06_SCHEMA_NOT_MIGRATED"],
    ["G06 unexpected unique index on coa_account_id", "DRY_RUN", (c) => ({ ...c, schema: { ...MIGRATED, unexpectedUniqueCoaIndexes: ["uq_bank_coa_legacy"] } }), "G06_UNEXPECTED_UNIQUE_COA_INDEX"],
    ["G07 the plan differs from the approved one", "EXECUTE", (c) => ({ ...c, planSha: SHA("9") }), "G07_PLAN_FINGERPRINT"],
    ["G08 ownership state drifted since approval", "DRY_RUN", (c) => ({ ...c, stateSha: SHA("8") }), "G08_OWNERSHIP_STATE_DRIFT"],
    ["G09 backup too old", "DRY_RUN", (c) => ({ ...c, authorization: auth({ backup: { ...auth().backup, takenAt: iso(NOW - 30 * H), restoreVerifiedAt: iso(NOW - 29 * H) } }) }), "G09_BACKUP_TOO_OLD"],
    ["G09 restore never rehearsed", "DRY_RUN", (c) => ({ ...c, authorization: auth({ backup: { ...auth().backup, restoreRehearsedInto: "" } }) }), "G09_RESTORE_NOT_REHEARSED"],
    ["G09 restore 'verified' before the backup existed", "DRY_RUN", (c) => ({ ...c, authorization: auth({ backup: { ...auth().backup, restoreVerifiedAt: iso(NOW - 4 * H) } }) }), "G09_RESTORE_VERIFIED_BEFORE_BACKUP"],
    ["G10 execution without a dry-run receipt", "EXECUTE", (c) => ({ ...c, receipt: null }), "G10_RECEIPT_MISSING"],
    ["G10 tampered receipt", "EXECUTE", (c) => ({ ...c, receipt: { ...c.receipt, dryRun: { ...c.receipt.dryRun, toApply: [] } } }), "G10_RECEIPT_TAMPERED"],
    ["G10 stale receipt (> 60 min)", "EXECUTE", (c) => ({ ...c, receipt: receipt(auth(), { now: NOW - 2 * H }) }), "G10_RECEIPT_STALE"],
    ["G10 receipt from a failed dry run", "EXECUTE", (c) => ({ ...c, receipt: receipt(auth(), { dryRunReport: { valid: false, toApply: [], noop: [], invalid: [{ bankId: 1 }] } }) }), "G10_RECEIPT_NOT_VALID"],
    ["G10 receipt for another database", "EXECUTE", (c) => ({ ...c, receipt: receipt(auth(), { identity: { ...IDENTITY, database: "other" } }) }), "G10_RECEIPT_DATABASE"],
    ["G10 receipt state differs from now", "EXECUTE", (c) => ({ ...c, receipt: receipt(auth(), { stateSha: SHA("7") }) }), "G10_RECEIPT_STATE"],
    ["G11 no journal", "EXECUTE", (c) => ({ ...c, args: { ...c.args, journal: undefined } }), "G11_JOURNAL_REQUIRED"],
    ["G11 no --execute", "EXECUTE", (c) => ({ ...c, args: { ...c.args, execute: undefined } }), "G11_EXECUTE_FLAG"],
    ["G12 inside the application runtime", "DRY_RUN", (c) => ({ ...c, env: { ...c.env, NODE_ENV: "production" } }), "G12_NOT_APP_RUNTIME"],
  ];
  test.each(T)("%s -> refused", (_name, phase, mutate, code) => {
    const r = Gate.evaluateHostedGates(mutate(ctx(phase)));
    expect(r.allowed).toBe(false);
    expect(r.failures).toContain(code);
  });

  test("a receipt signed for one authorization cannot be reused with another", () => {
    const other = auth({ environmentId: "DEMO" });
    const c = ctx("EXECUTE", { authorization: other, env: { FS10_HOSTED_WRITE_ENVIRONMENT: "DEMO" }, args: { hosted: true, execute: true, journal: "j", "confirm-environment": "DEMO", "confirm-database": "railway" }, receipt: receipt(auth()) });
    expect(fails(c)).toEqual(expect.arrayContaining(["G10_RECEIPT_ENVIRONMENT", "G10_RECEIPT_AUTHORIZATION"]));
  });

  test("resume after an interruption: the plan's banks may have changed, nothing outside the plan may", () => {
    const old = receipt(auth(), { now: NOW - 3 * H }); // older than 60 min: allowed only for a resume
    const ok = Gate.evaluateHostedGates(ctx("EXECUTE", { resume: true, receipt: old, stateSha: SHA("5"), outsidePlanSha: SHA("c") }));
    expect(ok).toEqual({ allowed: true, failures: [] });
    expect(fails(ctx("EXECUTE", { resume: true, receipt: old, outsidePlanSha: SHA("6") }))).toContain("G08_OUTSIDE_PLAN_DRIFT");
    // the authorization window still applies to a resume
    expect(fails(ctx("EXECUTE", { resume: true, receipt: old, now: NOW + 6 * H }))).toContain("G04_EXPIRED");
  });

  test("read-only inventory of a hosted database still needs an explicit, matching session authorization", () => {
    const base = { phase: "INVENTORY", identity: IDENTITY, now: NOW };
    expect(Gate.evaluateHostedGates({ ...base, args: { hosted: true, "confirm-environment": "ALAS", "confirm-database": "railway" }, env: { FS10_HOSTED_WRITE_ENVIRONMENT: "ALAS" } }).allowed).toBe(true);
    expect(fails({ ...base, args: { hosted: true, "confirm-database": "railway" }, env: {} })).toContain("G02_ENV_AUTHORIZATION");
    expect(fails({ ...base, args: { hosted: true, "confirm-environment": "ALAS", "confirm-database": "x" }, env: { FS10_HOSTED_WRITE_ENVIRONMENT: "ALAS" } })).toContain("G03_CONFIRMATIONS");
  });

  test("pre-connection gates catch everything that needs no database", () => {
    const r = Gate.evaluateStaticGates({ phase: "EXECUTE", args: { hosted: true }, env: {}, authorization: null, planSha: null, receipt: null, now: NOW });
    expect(r.allowed).toBe(false);
    expect(r.failures).toEqual(expect.arrayContaining(["G04_AUTHORIZATION_MISSING", "G02_ENV_AUTHORIZATION", "G07_PLAN_FINGERPRINT", "G10_RECEIPT_MISSING", "G11_JOURNAL_REQUIRED"]));
    expect(r.failures.some((f) => /^G05_|^G06_|^G08_/.test(f))).toBe(false);
    const good = ctx("EXECUTE");
    expect(Gate.evaluateStaticGates({ ...good, identity: undefined, schema: undefined }).allowed).toBe(true);
  });
});

describe("A. CLI refusals never open a connection", () => {
  const cli = path.join(__dirname, "../scripts/bankOwnership.js");
  const run = (args, env = {}) => {
    const t = Date.now();
    const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, timeout: 15000 });
    return { ...r, ms: Date.now() - t, out: `${r.stdout}${r.stderr}` };
  };
  // 203.0.113.0/24 is TEST-NET-3 (never routable): an attempted connection would hang, not answer.
  test("hosted execution with no authorization is refused instantly, every missing gate listed", () => {
    const r = run(["apply", "--hosted", "--host", "203.0.113.10", "--database", "railway", "--execute"]);
    expect(r.status).toBe(1);
    expect(r.ms).toBeLessThan(5000);
    expect(r.out).toMatch(/G04_AUTHORIZATION_MISSING/);
    expect(r.out).toMatch(/G10_RECEIPT_MISSING/);
    expect(r.out).toMatch(/G11_JOURNAL_REQUIRED/);
  });
  test("a non-local host without --hosted is refused (local mode is local only)", () => {
    const r = run(["diagnose", "--host", "203.0.113.10", "--database", "anything"]);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/is not local/);
  });
  test("the original local accounting database is never a target, hosted or not", () => {
    expect(run(["diagnose", "--hosted", "--database", "astrea_r3_local"]).out).toMatch(/never a target/);
    expect(run(["diagnose", "--database", "astrea_r3_local"]).out).toMatch(/protected/);
  });
  test("NODE_ENV=production (the application runtime) is refused", () => {
    const r = run(["diagnose", "--hosted", "--host", "203.0.113.10", "--database", "railway"], { NODE_ENV: "production" });
    expect(r.out).toMatch(/NODE_ENV=production/);
  });
});

describe("A. no automatic execution during deployment or startup", () => {
  const root = path.join(__dirname, "..");
  const files = [
    "server.js",
    "scripts/runMigrations.js",
    "scripts/migrationOrder.js",
    ...fs.readdirSync(path.join(root, "jobs")).map((f) => `jobs/${f}`),
    ...fs.readdirSync(path.join(root, "routes")).map((f) => `routes/${f}`),
    ...fs.readdirSync(path.join(root, "controllers")).map((f) => `controllers/${f}`),
  ];
  // An actual require() of the tool or its services; prose in comments does not count.
  const importsTool = (src) => /require\(\s*["'`][^"'`]*bankOwnership(Service|HostedGate)?(\.js)?["'`]\s*\)/.test(src);
  test("the import detector itself works (positive and negative control)", () => {
    expect(importsTool('const x = require("../services/bankOwnershipService");')).toBe(true);
    expect(importsTool("const y = require('../scripts/bankOwnership.js');")).toBe(true);
    expect(importsTool("// assigned only by the explicit scripts/bankOwnership.js tool")).toBe(false);
  });
  test("no application, startup, migration, job, route or controller file imports the ownership tool or its gates", () => {
    const offenders = files.filter((f) => importsTool(fs.readFileSync(path.join(root, f), "utf8")));
    expect(offenders).toEqual([]);
  });
  test("the CLI only acts when run directly", () => {
    expect(fs.readFileSync(path.join(root, "scripts/bankOwnership.js"), "utf8")).toMatch(/if \(require\.main === module\)/);
  });
});
