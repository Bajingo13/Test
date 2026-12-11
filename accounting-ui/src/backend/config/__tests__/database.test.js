// Infrastructure Checkpoint, section 43. Pure-logic tests for
// resolveDatabaseConfig() - deliberately do NOT require "../../db" or
// open any real connection, so this file runs safely regardless of
// whether TEST_DATABASE_URL is configured yet (unlike almost every other
// test in this repo, which is DB-driven and therefore now correctly
// refuses to run without a real test database - see
// DATABASE_ENVIRONMENTS.md). This is the one test file that must always
// be runnable, since it's what proves the safety mechanism itself works.

const { resolveDatabaseConfig, isKnownProductionHost, isKnownProductionDatabaseName } = require("../database");

const ENV_KEYS = [
  "MYSQL_URL", "MYSQLHOST", "MYSQLPORT", "MYSQLUSER", "MYSQLPASSWORD", "MYSQLDATABASE",
  "MYSQL_HOST", "MYSQL_PORT", "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE",
  "TEST_DATABASE_URL", "TEST_MYSQL_HOST", "TEST_MYSQL_PORT", "TEST_MYSQL_USER", "TEST_MYSQL_PASSWORD", "TEST_MYSQL_DATABASE",
  "DEV_DATABASE_URL", "DEV_MYSQL_HOST", "DEV_MYSQL_PORT", "DEV_MYSQL_USER", "DEV_MYSQL_PASSWORD", "DEV_MYSQL_DATABASE",
  // C2.5-2K: the runtime guard's platform markers and local-production flag
  "RAILWAY_ENVIRONMENT_ID", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID", "RAILWAY_DEPLOYMENT_ID",
  "ASTREA_LOCAL_PRODUCTION_OPERATION",
];
let savedEnv;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("isKnownProductionHost / isKnownProductionDatabaseName", () => {
  test("recognizes the real Railway production host", () => {
    expect(isKnownProductionHost("reseau.proxy.rlwy.net")).toBe(true);
  });

  test("recognizes any *.rlwy.net host generically (Railway can reassign the specific subdomain)", () => {
    expect(isKnownProductionHost("some-other-name.rlwy.net")).toBe(true);
  });

  test("does not flag an unrelated local/dev host", () => {
    expect(isKnownProductionHost("127.0.0.1")).toBe(false);
    expect(isKnownProductionHost("localhost")).toBe(false);
    expect(isKnownProductionHost("astrea-dev-db.internal")).toBe(false);
  });

  test("recognizes the real production database name", () => {
    expect(isKnownProductionDatabaseName("accounting_system")).toBe(true);
  });

  test("does not flag a differently-named database", () => {
    expect(isKnownProductionDatabaseName("astrea_accounting_test")).toBe(false);
    expect(isKnownProductionDatabaseName("astrea_accounting_dev")).toBe(false);
  });
});

describe("resolveDatabaseConfig", () => {
  test("NODE_ENV=production selects production config from MYSQLHOST/MYSQLUSER/etc. (on the deployment platform)", () => {
    process.env.RAILWAY_PROJECT_ID = "test-platform-marker"; // C2.5-2K: production only on the platform
    process.env.MYSQLHOST = "reseau.proxy.rlwy.net";
    process.env.MYSQLPORT = "24596";
    process.env.MYSQLUSER = "root";
    process.env.MYSQLPASSWORD = "x";
    process.env.MYSQLDATABASE = "accounting_system";
    delete process.env.MYSQL_URL;

    const config = resolveDatabaseConfig("production");
    expect(config.environment).toBe("production");
    expect(config.host).toBe("reseau.proxy.rlwy.net");
    expect(config.database).toBe("accounting_system");
  });

  test("on the deployment platform, any nodeEnv other than test/development still selects production config (deployed behaviour unchanged)", () => {
    process.env.RAILWAY_PROJECT_ID = "test-platform-marker";
    // Explicitly passes a value rather than relying on process.env.NODE_ENV
    // being unset, since this test suite itself always runs under
    // NODE_ENV=test (section 27) - resolveDatabaseConfig(undefined) in
    // that context would actually resolve to "test" via its own default
    // parameter reading process.env.NODE_ENV, not an unset environment.
    process.env.MYSQLHOST = "reseau.proxy.rlwy.net";
    process.env.MYSQLUSER = "root";
    process.env.MYSQLPASSWORD = "x";
    process.env.MYSQLDATABASE = "accounting_system";

    expect(resolveDatabaseConfig("").environment).toBe("production");
    expect(resolveDatabaseConfig("staging").environment).toBe("production");
  });

  test("C2.5-2K: OFF the platform, an empty / unknown / production nodeEnv is refused - never an implicit production - and the refusal names no host or credential", () => {
    process.env.MYSQLHOST = "reseau.proxy.rlwy.net";
    process.env.MYSQLUSER = "root";
    process.env.MYSQLPASSWORD = "SENTINEL-PASSWORD";
    process.env.MYSQLDATABASE = "accounting_system";
    for (const nodeEnv of ["", "staging", "production"]) {
      let err;
      try { resolveDatabaseConfig(nodeEnv); } catch (e) { err = e; }
      expect([nodeEnv, err && err.code]).toEqual([nodeEnv, "ENVIRONMENT_REFUSED"]);
      expect(err.message).not.toMatch(/SENTINEL|rlwy|accounting_system|root/);
    }
  });

  test("C2.5-2K: OFF the platform, production needs the explicit local-operation confirmation", () => {
    process.env.MYSQLHOST = "127.0.0.1";
    process.env.MYSQLDATABASE = "some_db";
    process.env.ASTREA_LOCAL_PRODUCTION_OPERATION = "yes"; // not the confirmation phrase
    expect(() => resolveDatabaseConfig("production")).toThrow(/explicitly authorized/);
    process.env.ASTREA_LOCAL_PRODUCTION_OPERATION = "I_UNDERSTAND_THIS_CONNECTS_TO_PRODUCTION";
    expect(resolveDatabaseConfig("production").environment).toBe("production");
  });

  test("C2.5-2K: development / test never target a Railway private host or Railway's default database name; the message is sanitized", () => {
    // synthetic URLs; the password is a scanner-recognized placeholder (scripts/secretScan.js)
    process.env.DEV_DATABASE_URL = "mysql://u:placeholder-c252k@mysql.railway.internal:3306/devdb";
    expect(() => resolveDatabaseConfig("development")).toThrow(/Refusing to run development against production/);
    process.env.DEV_DATABASE_URL = "mysql://u:placeholder-c252k@127.0.0.1:3306/railway";
    let err;
    try { resolveDatabaseConfig("development"); } catch (e) { err = e; }
    expect(err.message).toMatch(/Refusing to run development against production/);
    expect(err.message).not.toMatch(/placeholder-c252k|127\.0\.0\.1|railway\.internal|\/railway/);
  });

  test("NODE_ENV=test with TEST_DATABASE_URL set to a non-production URL selects test config", () => {
    process.env.TEST_DATABASE_URL = "mysql://root:x@127.0.0.1:3306/astrea_accounting_test";

    const config = resolveDatabaseConfig("test");
    expect(config.environment).toBe("test");
    expect(config.host).toBe("127.0.0.1");
    expect(config.database).toBe("astrea_accounting_test");
  });

  test("NODE_ENV=test with TEST_DATABASE_URL missing throws (never falls back to production vars)", () => {
    delete process.env.TEST_DATABASE_URL;
    delete process.env.TEST_MYSQL_HOST;
    process.env.MYSQLHOST = "reseau.proxy.rlwy.net"; // production vars present but must be ignored

    expect(() => resolveDatabaseConfig("test")).toThrow(/TEST_DATABASE_URL is required when NODE_ENV=test/);
  });

  test("NODE_ENV=test with TEST_DATABASE_URL pointed at the real production host throws", () => {
    process.env.TEST_DATABASE_URL = "mysql://root:x@reseau.proxy.rlwy.net:24596/accounting_system";

    expect(() => resolveDatabaseConfig("test")).toThrow(/Refusing to run test against production/);
  });

  test("NODE_ENV=test with TEST_DATABASE_URL pointed at the production database name (different host) throws", () => {
    process.env.TEST_DATABASE_URL = "mysql://root:x@some-other-host.example.com:3306/accounting_system";

    expect(() => resolveDatabaseConfig("test")).toThrow(/Refusing to run test against production/);
  });

  test("NODE_ENV=development with DEV_DATABASE_URL set to a non-production URL selects development config", () => {
    process.env.DEV_DATABASE_URL = "mysql://root:x@127.0.0.1:3306/astrea_accounting_dev";

    const config = resolveDatabaseConfig("development");
    expect(config.environment).toBe("development");
    expect(config.host).toBe("127.0.0.1");
    expect(config.database).toBe("astrea_accounting_dev");
  });

  test("NODE_ENV=development with DEV_DATABASE_URL missing throws (never silently uses production)", () => {
    delete process.env.DEV_DATABASE_URL;
    delete process.env.DEV_MYSQL_HOST;
    process.env.MYSQL_URL = "mysql://root:x@reseau.proxy.rlwy.net:24596/accounting_system";

    expect(() => resolveDatabaseConfig("development")).toThrow(/DEV_DATABASE_URL is required when NODE_ENV=development/);
  });

  test("NODE_ENV=development pointing at the known production database throws", () => {
    process.env.DEV_DATABASE_URL = "mysql://root:x@reseau.proxy.rlwy.net:24596/accounting_system";

    expect(() => resolveDatabaseConfig("development")).toThrow(/Refusing to run development against production/);
  });

  test("test/development accept individual TEST_MYSQL_*/DEV_MYSQL_* vars as an alternative to a URL", () => {
    delete process.env.TEST_DATABASE_URL;
    process.env.TEST_MYSQL_HOST = "127.0.0.1";
    process.env.TEST_MYSQL_PORT = "3306";
    process.env.TEST_MYSQL_USER = "root";
    process.env.TEST_MYSQL_DATABASE = "astrea_accounting_test";

    const config = resolveDatabaseConfig("test");
    expect(config.host).toBe("127.0.0.1");
    expect(config.database).toBe("astrea_accounting_test");
  });
});