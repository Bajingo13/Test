// C2.5-2K - runtime environment guard. Pure checks plus real child processes.
// Child processes get a fully SYNTHETIC environment: nothing is inherited from
// this process, every database variable is a sentinel pointing at a closed
// local port, and no real credential exists anywhere in this file.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const G = require("../runtimeGuard");

const BACKEND = path.join(__dirname, "..", "..");
const SENTINEL = "SENTINEL-C252K-DO-NOT-PRINT";
// The minimum a Windows / POSIX node process needs - no secrets, no DB vars.
const BASE_ENV = Object.fromEntries(
  ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "HOME", "WINDIR", "ComSpec"]
    .filter((k) => process.env[k] !== undefined)
    .map((k) => [k, process.env[k]])
);
const FAKE_PRODUCTION = {
  MYSQL_HOST: "127.0.0.1", MYSQL_PORT: "9", MYSQL_USER: `user-${SENTINEL}`, MYSQL_PASSWORD: SENTINEL, MYSQL_DATABASE: `db_${SENTINEL}`,
  JWT_SECRET: SENTINEL, ANTHROPIC_API_KEY: SENTINEL,
};
function run(code, env, cwd = BACKEND) {
  const r = spawnSync(process.execPath, ["-e", code], { cwd, env: { ...BASE_ENV, ...env }, encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}`, stdout: r.stdout || "" };
}
function runFile(file, args, env) {
  const r = spawnSync(process.execPath, [file, ...args], { cwd: BACKEND, env: { ...BASE_ENV, ...env }, encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}`, stdout: r.stdout || "" };
}
const PLATFORM = { RAILWAY_PROJECT_ID: "synthetic-project", RAILWAY_ENVIRONMENT_NAME: "synthetic" };

describe("assertSafeRuntime (pure)", () => {
  test("test and development are allowed anywhere", () => {
    for (const m of ["test", "development"]) {
      expect(G.assertSafeRuntime({ NODE_ENV: m })).toBe(m);
      expect(G.assertSafeRuntime({ NODE_ENV: m, ...PLATFORM })).toBe(m);
    }
  });

  test("on the deployment platform every other NODE_ENV resolves to production exactly as before (no deployed boot can break)", () => {
    for (const v of [undefined, "", "production", "staging"]) expect([v, G.assertSafeRuntime({ NODE_ENV: v, ...PLATFORM })]).toEqual([v, "production"]);
    for (const marker of G.PLATFORM_MARKERS) expect(G.isPlatformRuntime({ [marker]: "x" })).toBe(true);
    expect(G.isPlatformRuntime({ RAILWAY_PROJECT_ID: "  " })).toBe(false);
  });

  test("off the platform: unset / empty / unknown / production are refused (fail closed), with a sanitized message", () => {
    for (const v of [undefined, "", "staging", "prod", "production", `x${SENTINEL}\u0000`]) {
      let err;
      try { G.assertSafeRuntime({ NODE_ENV: v, ...FAKE_PRODUCTION }); } catch (e) { err = e; }
      expect([v, err && err.code]).toEqual([v, "ENVIRONMENT_REFUSED"]);
      expect(err.message).not.toContain(SENTINEL);
      expect(err.message).not.toMatch(/127\.0\.0\.1/);
    }
  });

  test("off the platform, production needs the exact confirmation phrase; migrations need their own, separate confirmation", () => {
    const base = { NODE_ENV: "production" };
    expect(() => G.assertSafeRuntime({ ...base, [G.LOCAL_PRODUCTION_FLAG]: "yes" })).toThrow(/explicitly authorized/);
    const authorized = { ...base, [G.LOCAL_PRODUCTION_FLAG]: G.LOCAL_PRODUCTION_PHRASE };
    expect(G.assertSafeRuntime(authorized)).toBe("production");
    expect(() => G.assertMigrationsAllowed(authorized)).toThrow(/Refusing to run migrations against production/);
    expect(() => G.assertMigrationsAllowed({ ...authorized, [G.LOCAL_MIGRATION_FLAG]: "yes" })).toThrow(/Refusing to run migrations/);
    expect(G.assertMigrationsAllowed({ ...authorized, [G.LOCAL_MIGRATION_FLAG]: G.LOCAL_MIGRATION_PHRASE })).toBe("production");
    // the migration confirmation alone authorizes nothing
    expect(() => G.assertMigrationsAllowed({ ...base, [G.LOCAL_MIGRATION_FLAG]: G.LOCAL_MIGRATION_PHRASE })).toThrow(/explicitly authorized/);
  });

  test("migrations: allowed for test / development and for production on the platform; refused when NODE_ENV is missing off the platform", () => {
    expect(G.assertMigrationsAllowed({ NODE_ENV: "test" })).toBe("test");
    expect(G.assertMigrationsAllowed({ NODE_ENV: "development" })).toBe("development");
    expect(G.assertMigrationsAllowed({ ...PLATFORM })).toBe("production");
    expect(() => G.assertMigrationsAllowed({})).toThrow(/NODE_ENV is \(not set\)/);
  });

  test("env files: only the mode's own files; the implicit backend .env is never read off the platform", () => {
    const dir = path.join(os.tmpdir(), "x");
    expect(G.envFilesFor("test", dir, {}).map((f) => path.basename(f))).toEqual([".env.test.local", ".env.test"]);
    expect(G.envFilesFor("development", dir, {}).map((f) => path.basename(f))).toEqual([".env.development.local", ".env.development"]);
    expect(G.envFilesFor("production", dir, PLATFORM).map((f) => path.basename(f))).toEqual([".env"]);
    expect(G.envFilesFor("production", dir, {})).toEqual([]);
    const abs = path.join(os.tmpdir(), "prod-ops.env");
    expect(G.envFilesFor("production", dir, { [G.PRODUCTION_ENV_FILE_VAR]: abs })).toEqual([abs]);
    expect(() => G.envFilesFor("production", dir, { [G.PRODUCTION_ENV_FILE_VAR]: "relative.env" })).toThrow(/absolute path/);
  });
});

describe("real processes (synthetic environment only)", () => {
  let tmp;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "c252k-"));
    fs.writeFileSync(path.join(tmp, ".env"), `FROM_DOTENV=${SENTINEL}\nMYSQL_PASSWORD=${SENTINEL}\n`);
    fs.writeFileSync(path.join(tmp, ".env.development.local"), "DEV_MARK=loaded\n");
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const guardPath = JSON.stringify(path.join(BACKEND, "config", "runtimeGuard.js"));
  const probe = (dir) => `try { require(${guardPath}).prepareEnvironment(${JSON.stringify(dir)}); } catch (e) { console.log("REFUSED", e.code); }
    console.log(JSON.stringify({ dotenv: process.env.FROM_DOTENV === undefined ? null : "LOADED", dev: process.env.DEV_MARK || null }));`;

  test("a folder's .env (e.g. production credentials) is not read when NODE_ENV is unset, unknown or production off the platform", () => {
    for (const env of [{}, { NODE_ENV: "staging" }, { NODE_ENV: "production" }]) {
      const r = run(probe(tmp), env);
      expect(r.stdout).toContain("REFUSED ENVIRONMENT_REFUSED");
      expect(r.stdout).toContain('"dotenv":null');
      expect(r.out).not.toContain(SENTINEL);
    }
  });

  test("development reads only its own files, never the folder's .env", () => {
    const r = run(probe(tmp), { NODE_ENV: "development" });
    expect(r.stdout).toContain('{"dotenv":null,"dev":"loaded"}');
  });

  test("db.js refuses before any pool exists: no 'Database environment' line, no credential in the output", () => {
    const r = run(`require("./db")`, { ...FAKE_PRODUCTION });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/Refusing to start: NODE_ENV is \(not set\)/);
    expect(r.out).not.toMatch(/Database environment/);
    expect(r.out).not.toContain(SENTINEL);
  });

  test("server.js (npm start) refuses on its first line when NODE_ENV is unset - nothing is loaded, no migration runs", () => {
    const r = runFile("server.js", [], { ...FAKE_PRODUCTION });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/Refusing to start/);
    expect(r.out).not.toMatch(/Database environment|\[migrate\]|listening/i);
    expect(r.out).not.toContain(SENTINEL);
  });

  test("the migration runner refuses an authorized LOCAL production operation that lacks the separate migration confirmation, before connecting", () => {
    const code = `require("./scripts/runMigrations").runMigrations({ logger: { log() {}, warn() {}, error() {} } })
      .then(() => { console.log("RAN"); process.exit(0); }, (e) => { console.log("REFUSED", e.code, e.message); process.exit(3); });`;
    const r = run(code, { ...FAKE_PRODUCTION, NODE_ENV: "production", [G.LOCAL_PRODUCTION_FLAG]: G.LOCAL_PRODUCTION_PHRASE });
    expect(r.status).toBe(3);
    expect(r.out).toMatch(/REFUSED ENVIRONMENT_REFUSED Refusing to run migrations against production/);
    expect(r.out).not.toContain(SENTINEL);
  });

  test("verifyEnv.js reports the refusal without reading any .env or printing a value", () => {
    const r = runFile(path.join("scripts", "verifyEnv.js"), [], { ...FAKE_PRODUCTION });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/REFUSED: Refusing to start/);
    expect(r.out).not.toContain(SENTINEL);
  });
});
