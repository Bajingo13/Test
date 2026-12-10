// Phase C2.5-2E (FS-10) - gates for a FUTURE one-time, supervised execution of
// a reviewed bank ownership plan against a hosted database.
//
// Default deny. Nothing here connects anywhere or writes anything: these are
// pure checks the CLI (scripts/bankOwnership.js) evaluates. Every gate is
// evaluated and EVERY failure is returned (not just the first), so an operator
// sees the full list of what is missing before anything can run.
//
// Phases (each a superset of the one before):
//   INVENTORY  read-only diagnose of a hosted DB
//   DRY_RUN    validate the approved plan against the hosted DB; on success
//              the CLI writes a signed dry-run RECEIPT
//   EXECUTE    apply the plan - needs a fresh receipt from a DRY_RUN of the
//              same plan, database and ownership state
//
// Gates:
//   G01 HOSTED_FLAG              --hosted given (hosted mode is never implied)
//   G02 ENV_AUTHORIZATION        env FS10_HOSTED_WRITE_ENVIRONMENT equals the
//                                authorization's environmentId (set by the
//                                operator for this one session only)
//   G03 CONFIRMATIONS            --confirm-environment and --confirm-database
//                                repeat the environment id and database name
//   G04 AUTHORIZATION_FILE       well-formed, kind/version, inside its
//                                notBefore..expiresAt window (max 24 h), at
//                                least two DISTINCT approvers
//   G05 DATABASE_IDENTITY        the connected server (@@server_uuid) and
//                                schema (DATABASE()) are the approved ones
//   G06 SCHEMA_COMPATIBLE        FS-10 migration present (column, both
//                                ownership unique keys, FK); no unexpected
//                                unique index on coa_account_id
//   G07 PLAN_FINGERPRINT         sha256 of the plan's decisions equals the
//                                approved planSha256
//   G08 OWNERSHIP_STATE          the banks' ownership-relevant state equals
//                                the approved ownershipStateSha256 (no drift
//                                since approval) - on RESUME: the state of the
//                                banks OUTSIDE the plan equals the receipt's
//   G09 BACKUP                   backup id, takenAt within maxBackupAgeHours
//                                (<= 24), restore rehearsed and verified
//                                after the backup was taken
//   G10 DRY_RUN_RECEIPT          (EXECUTE) receipt intact (hash), from a
//                                DRY_RUN of the same environment, server,
//                                database, plan and state, valid, < 60 min old
//   G11 JOURNAL                  (EXECUTE) a journal path is given
//   G12 NOT_APP_RUNTIME          NODE_ENV is not "production" (the tool never
//                                runs inside the deployed application)
const crypto = require("crypto");
const { canonical } = require("./bankOwnershipService");

const KIND = "FS10_HOSTED_OWNERSHIP_AUTHORIZATION";
const RECEIPT_KIND = "FS10_HOSTED_DRY_RUN_RECEIPT";
const MAX_WINDOW_HOURS = 24;
const MAX_BACKUP_AGE_HOURS = 24;
const RECEIPT_MAX_AGE_MINUTES = 60;
const PHASES = ["INVENTORY", "DRY_RUN", "EXECUTE"];

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const isSha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const time = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const HOUR = 3600 * 1000;

function authorizationSha256(auth) {
  return sha256(canonical(auth || {}));
}

// Structural + time-window checks of the authorization file (G04, part of G09).
function checkAuthorization(auth, now) {
  const f = [];
  if (!auth || typeof auth !== "object") return ["G04_AUTHORIZATION_MISSING"];
  if (auth.kind !== KIND || auth.version !== 1) f.push("G04_AUTHORIZATION_KIND");
  if (typeof auth.environmentId !== "string" || !/^[A-Za-z0-9._-]{2,64}$/.test(auth.environmentId)) f.push("G04_ENVIRONMENT_ID");
  const db = auth.database || {};
  if (typeof db.name !== "string" || !db.name) f.push("G04_DATABASE_NAME");
  if (typeof db.serverUuid !== "string" || !/^[0-9a-f-]{36}$/i.test(db.serverUuid)) f.push("G04_SERVER_UUID");
  if (!isSha(auth.planSha256)) f.push("G04_PLAN_SHA");
  if (!isSha(auth.ownershipStateSha256)) f.push("G04_STATE_SHA");
  const nb = time(auth.notBefore);
  const ex = time(auth.expiresAt);
  if (nb === null || ex === null || ex <= nb) f.push("G04_WINDOW_INVALID");
  else {
    if (ex - nb > MAX_WINDOW_HOURS * HOUR) f.push("G04_WINDOW_TOO_LONG");
    if (now < nb) f.push("G04_NOT_YET_VALID");
    if (now > ex) f.push("G04_EXPIRED");
  }
  const approvers = Array.isArray(auth.approvedBy) ? auth.approvedBy : [];
  const names = new Set(approvers.filter((a) => a && typeof a.name === "string" && a.name.trim() && typeof a.role === "string" && time(a.at) !== null).map((a) => a.name.trim().toLowerCase()));
  if (names.size < 2) f.push("G04_TWO_APPROVERS_REQUIRED");
  // G09 backup prerequisites
  const b = auth.backup || {};
  const taken = time(b.takenAt);
  const verified = time(b.restoreVerifiedAt);
  const maxAge = Math.min(Number(auth.maxBackupAgeHours) || MAX_BACKUP_AGE_HOURS, MAX_BACKUP_AGE_HOURS);
  if (typeof b.id !== "string" || !b.id) f.push("G09_BACKUP_ID");
  if (taken === null) f.push("G09_BACKUP_TAKEN_AT");
  else if (now - taken > maxAge * HOUR) f.push("G09_BACKUP_TOO_OLD");
  else if (taken > now) f.push("G09_BACKUP_IN_FUTURE");
  if (typeof b.restoreRehearsedInto !== "string" || !b.restoreRehearsedInto) f.push("G09_RESTORE_NOT_REHEARSED");
  if (typeof b.restoreVerifiedBy !== "string" || !b.restoreVerifiedBy) f.push("G09_RESTORE_NOT_VERIFIED");
  if (verified === null || (taken !== null && verified < taken)) f.push("G09_RESTORE_VERIFIED_BEFORE_BACKUP");
  return f;
}

// Receipt written by a successful hosted DRY_RUN (integrity-hashed).
function makeReceipt({ authorization, identity, planSha, stateSha, outsidePlanSha, dryRunReport, now }) {
  const body = {
    kind: RECEIPT_KIND,
    version: 1,
    createdAt: new Date(now).toISOString(),
    environmentId: authorization.environmentId,
    authorizationSha256: authorizationSha256(authorization),
    database: { name: identity.database, serverUuid: identity.serverUuid },
    planSha256: planSha,
    ownershipStateSha256: stateSha,
    outsidePlanStateSha256: outsidePlanSha,
    dryRun: { valid: dryRunReport.valid, toApply: dryRunReport.toApply, noop: dryRunReport.noop, invalid: dryRunReport.invalid },
  };
  return { ...body, receiptSha256: sha256(canonical(body)) };
}

function checkReceipt(receipt, { authorization, identity, planSha, now }) {
  const f = [];
  if (!receipt || typeof receipt !== "object") return ["G10_RECEIPT_MISSING"];
  const { receiptSha256, ...body } = receipt;
  if (receiptSha256 !== sha256(canonical(body))) f.push("G10_RECEIPT_TAMPERED");
  if (body.kind !== RECEIPT_KIND || body.version !== 1) f.push("G10_RECEIPT_KIND");
  if (body.environmentId !== authorization?.environmentId) f.push("G10_RECEIPT_ENVIRONMENT");
  if (body.authorizationSha256 !== authorizationSha256(authorization)) f.push("G10_RECEIPT_AUTHORIZATION");
  if (body.database?.serverUuid !== identity?.serverUuid || body.database?.name !== identity?.database) f.push("G10_RECEIPT_DATABASE");
  if (body.planSha256 !== planSha) f.push("G10_RECEIPT_PLAN");
  if (!body.dryRun || body.dryRun.valid !== true) f.push("G10_RECEIPT_NOT_VALID");
  const created = time(body.createdAt);
  if (created === null || now - created > RECEIPT_MAX_AGE_MINUTES * 60 * 1000 || created > now) f.push("G10_RECEIPT_STALE");
  return f;
}

// The single decision point. Returns { allowed, failures[] } - never throws.
//   ctx = { phase, args, env, authorization, identity, schema, planSha,
//           stateSha, outsidePlanSha, receipt, resume, now }
function evaluateHostedGates(ctx) {
  const f = [];
  const phase = ctx.phase;
  if (!PHASES.includes(phase)) return { allowed: false, failures: ["UNKNOWN_PHASE"] };
  const now = ctx.now ?? Date.now();
  const args = ctx.args || {};
  const env = ctx.env || {};
  const auth = ctx.authorization;
  const idt = ctx.identity || {};

  if (env.NODE_ENV === "production") f.push("G12_NOT_APP_RUNTIME");
  if (args.hosted !== true) f.push("G01_HOSTED_FLAG");
  if (phase === "INVENTORY") {
    // read-only: the session must still be explicitly authorized for this
    // environment and database (no casual live inspection)
    if (!env.FS10_HOSTED_WRITE_ENVIRONMENT || !args["confirm-environment"] || env.FS10_HOSTED_WRITE_ENVIRONMENT !== args["confirm-environment"]) f.push("G02_ENV_AUTHORIZATION");
    if (!args["confirm-database"] || args["confirm-database"] !== idt.database) f.push("G03_CONFIRMATIONS");
    return { allowed: f.length === 0, failures: f };
  }

  f.push(...checkAuthorization(auth, now));
  const envId = auth?.environmentId;
  if (!envId || env.FS10_HOSTED_WRITE_ENVIRONMENT !== envId) f.push("G02_ENV_AUTHORIZATION");
  if (!envId || args["confirm-environment"] !== envId) f.push("G03_CONFIRM_ENVIRONMENT");
  if (!auth?.database?.name || args["confirm-database"] !== auth.database.name) f.push("G03_CONFIRM_DATABASE");
  if (!idt.serverUuid || idt.serverUuid !== auth?.database?.serverUuid) f.push("G05_SERVER_IDENTITY");
  if (!idt.database || idt.database !== auth?.database?.name) f.push("G05_DATABASE_IDENTITY");

  const s = ctx.schema || {};
  if (s.state !== "MIGRATED" || !s.ownershipIndexes?.uniqCompanyCoa || !s.ownershipIndexes?.companyFk) f.push("G06_SCHEMA_NOT_MIGRATED");
  if ((s.unexpectedUniqueCoaIndexes || []).length) f.push("G06_UNEXPECTED_UNIQUE_COA_INDEX");

  if (!ctx.planSha || ctx.planSha !== auth?.planSha256) f.push("G07_PLAN_FINGERPRINT");

  if (ctx.resume) {
    // resuming an interrupted EXECUTE: the plan's banks have legitimately
    // changed; everything OUTSIDE the plan must not have
    if (!ctx.receipt?.outsidePlanStateSha256 || ctx.outsidePlanSha !== ctx.receipt.outsidePlanStateSha256) f.push("G08_OUTSIDE_PLAN_DRIFT");
  } else if (!ctx.stateSha || ctx.stateSha !== auth?.ownershipStateSha256) {
    f.push("G08_OWNERSHIP_STATE_DRIFT");
  }

  if (phase === "EXECUTE") {
    // A resumed run may continue after the receipt's 60-minute freshness (the
    // authorization window G04 still applies); a fresh run may not.
    f.push(...checkReceipt(ctx.receipt, { authorization: auth, identity: idt, planSha: ctx.planSha, now: ctx.resume ? time(ctx.receipt?.createdAt) ?? now : now }));
    if (!ctx.resume && ctx.receipt && ctx.receipt.ownershipStateSha256 !== ctx.stateSha) f.push("G10_RECEIPT_STATE");
    if (!args.journal || typeof args.journal !== "string") f.push("G11_JOURNAL_REQUIRED");
    if (args.execute !== true) f.push("G11_EXECUTE_FLAG");
  }
  return { allowed: f.length === 0, failures: [...new Set(f)] };
}

// Gates that need no database connection, evaluated BEFORE connecting: a
// hosted attempt missing any of them never opens a connection. Identity,
// schema and ownership-state gates (G05, G06, G08 and the receipt's
// database/state match) are re-evaluated for real after connecting.
const CONNECTION_GATES = /^(G05_|G06_|G08_|G10_RECEIPT_DATABASE|G10_RECEIPT_STATE)/;
function evaluateStaticGates(ctx) {
  const auth = ctx.authorization || {};
  const assumed = {
    ...ctx,
    identity: ctx.phase === "INVENTORY" ? { database: ctx.args?.database } : { serverUuid: auth.database?.serverUuid, database: auth.database?.name },
    schema: { state: "MIGRATED", ownershipIndexes: { uniqCompanyCoa: true, companyFk: true }, unexpectedUniqueCoaIndexes: [] },
    stateSha: ctx.resume ? undefined : ctx.receipt?.ownershipStateSha256 ?? auth.ownershipStateSha256,
    outsidePlanSha: ctx.receipt?.outsidePlanStateSha256,
  };
  const r = evaluateHostedGates(assumed);
  const failures = r.failures.filter((f) => !CONNECTION_GATES.test(f));
  return { allowed: failures.length === 0, failures };
}

module.exports = {
  KIND,
  evaluateStaticGates,
  RECEIPT_KIND,
  RECEIPT_MAX_AGE_MINUTES,
  authorizationSha256,
  checkAuthorization,
  makeReceipt,
  checkReceipt,
  evaluateHostedGates,
};
