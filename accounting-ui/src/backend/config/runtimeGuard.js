// C2.5-2K: runtime environment guard - runs BEFORE any .env file is read and
// BEFORE any database pool or connection is created.
//
// Problem it closes: with NODE_ENV unset, db.js / config/database.js default
// to the PRODUCTION configuration (kept for the Railway deployment), and
// server.js used to load <backend>/.env unconditionally. On a workstation
// whose backend folder holds production credentials, a plain `npm start`,
// `node -e "require('./db')"` or a maintenance script would connect to
// production - and `npm start` would also run the startup migrations.
//
// Rules:
//   On the deployment platform (Railway injects RAILWAY_* variables into
//   every deployment): behaviour is UNCHANGED - any NODE_ENV other than
//   test / development resolves to production exactly as before, so no
//   deployed environment can fail to boot because of this guard.
//
//   Anywhere else (a workstation, CI):
//     NODE_ENV=test | development        -> allowed (their own .env files only)
//     NODE_ENV unset / empty / unknown   -> REFUSED (fail closed)
//     NODE_ENV=production                -> REFUSED unless an explicit,
//                                           authorized operation sets
//                                           ASTREA_LOCAL_PRODUCTION_OPERATION
//                                           to the confirmation phrase.
//   The implicit <backend>/.env file is never loaded off the platform. An
//   authorized production operation supplies its variables itself (process
//   environment, or ASTREA_PRODUCTION_ENV_FILE = an absolute path, which is
//   expected to live outside any repository).
//
//   Migrations (scripts/runMigrations.js, also run at every server boot):
//   allowed for test / development, for production on the platform, and for
//   a local authorized production operation ONLY with the separate
//   ASTREA_LOCAL_PRODUCTION_MIGRATIONS confirmation.
//
// Every refusal message is sanitized: it names variables and modes, never a
// value (no host, user, password, URL, database name or secret).

const path = require("path");
const dotenv = require("dotenv");

const PLATFORM_MARKERS = [
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_ENVIRONMENT_NAME",
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_DEPLOYMENT_ID",
];
const LOCAL_PRODUCTION_FLAG = "ASTREA_LOCAL_PRODUCTION_OPERATION";
const LOCAL_PRODUCTION_PHRASE = "I_UNDERSTAND_THIS_CONNECTS_TO_PRODUCTION";
const LOCAL_MIGRATION_FLAG = "ASTREA_LOCAL_PRODUCTION_MIGRATIONS";
const LOCAL_MIGRATION_PHRASE = "I_UNDERSTAND_THIS_MIGRATES_PRODUCTION";
const PRODUCTION_ENV_FILE_VAR = "ASTREA_PRODUCTION_ENV_FILE";

class EnvironmentRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "EnvironmentRefusedError";
    this.code = "ENVIRONMENT_REFUSED";
  }
}

const present = (v) => v !== undefined && v !== null && String(v).trim() !== "";
// NODE_ENV is not a secret, but only a short plain word is ever echoed back.
const shown = (v) => (present(v) ? (/^[A-Za-z][A-Za-z0-9_-]{0,19}$/.test(String(v)) ? `"${v}"` : "(an unrecognized value)") : "(not set)");

function isPlatformRuntime(env = process.env) {
  return PLATFORM_MARKERS.some((k) => present(env[k]));
}

// Returns "test" | "development" | "production", or throws
// EnvironmentRefusedError. Pure: reads only the env object given.
function assertSafeRuntime(env = process.env) {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv === "test" || nodeEnv === "development") return nodeEnv;
  if (isPlatformRuntime(env)) return "production"; // unchanged deployed behaviour

  if (nodeEnv === "production") {
    if (env[LOCAL_PRODUCTION_FLAG] === LOCAL_PRODUCTION_PHRASE) return "production";
    throw new EnvironmentRefusedError(
      "Refusing to start: NODE_ENV=production outside the deployment platform. " +
        `A production operation from this machine must be explicitly authorized (${LOCAL_PRODUCTION_FLAG}). ` +
        "For local work use NODE_ENV=development or NODE_ENV=test."
    );
  }
  throw new EnvironmentRefusedError(
    `Refusing to start: NODE_ENV is ${shown(nodeEnv)}. ` +
      "Outside the deployment platform NODE_ENV must be set explicitly to development or test " +
      "(production is never selected implicitly). No configuration file was read and no database connection was made."
  );
}

// The .env files a mode may read, in load order (dotenv never overrides a
// variable that is already set).
function envFilesFor(mode, backendDir, env = process.env) {
  if (mode === "test" || mode === "development") {
    return [path.join(backendDir, `.env.${mode}.local`), path.join(backendDir, `.env.${mode}`)];
  }
  if (isPlatformRuntime(env)) return [path.join(backendDir, ".env")]; // unchanged (the platform has no such file)
  const explicit = env[PRODUCTION_ENV_FILE_VAR];
  if (present(explicit)) {
    if (!path.isAbsolute(explicit)) {
      throw new EnvironmentRefusedError(`${PRODUCTION_ENV_FILE_VAR} must be an absolute path to a file outside the repository.`);
    }
    return [explicit];
  }
  return []; // a local authorized production operation brings its own variables
}

// Guard first, then load only the files the mode allows. Returns the mode.
function prepareEnvironment(backendDir, env = process.env) {
  const mode = assertSafeRuntime(env);
  for (const file of envFilesFor(mode, backendDir, env)) dotenv.config({ path: file, quiet: true });
  return mode;
}

function assertMigrationsAllowed(env = process.env) {
  const mode = assertSafeRuntime(env);
  if (mode !== "production" || isPlatformRuntime(env)) return mode;
  if (env[LOCAL_MIGRATION_FLAG] === LOCAL_MIGRATION_PHRASE) return mode;
  throw new EnvironmentRefusedError(
    "Refusing to run migrations against production from outside the deployment platform. " +
      `This needs a separately authorized migration operation (${LOCAL_MIGRATION_FLAG}). ` +
      "To start without migrations set SKIP_STARTUP_MIGRATIONS=1."
  );
}

module.exports = {
  PLATFORM_MARKERS,
  LOCAL_PRODUCTION_FLAG,
  LOCAL_PRODUCTION_PHRASE,
  LOCAL_MIGRATION_FLAG,
  LOCAL_MIGRATION_PHRASE,
  PRODUCTION_ENV_FILE_VAR,
  EnvironmentRefusedError,
  isPlatformRuntime,
  assertSafeRuntime,
  envFilesFor,
  prepareEnvironment,
  assertMigrationsAllowed,
};
