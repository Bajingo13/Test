// C2.5-2W release controls - pure tests (no database).
const path = require("path");
const { spawnSync } = require("child_process");
const { compareMigrationSets } = require("../release/migrationDiff");
const { resolveStartupMigrationMode } = require("../startupMigrationMode");

const m = (...names) => names.map((f) => ({ f, c: `sum-${f}` }));

describe("compareMigrationSets", () => {
  test("identical lists and contents -> C (code-only)", () => {
    expect(compareMigrationSets(m("a", "b"), m("a", "b"))).toMatchObject({ class: "C", added: [], removed: [], changed: [] });
  });
  test("only appended migrations -> M", () => {
    expect(compareMigrationSets(m("a", "b"), m("a", "b", "c", "d"))).toMatchObject({ class: "M", added: ["c", "d"] });
  });
  test("an existing migration's content changed -> D", () => {
    const head = m("a", "b"); head[1] = { f: "b", c: "different" };
    expect(compareMigrationSets(m("a", "b"), head)).toMatchObject({ class: "D", changed: ["b"] });
  });
  test("removed -> D", () => {
    expect(compareMigrationSets(m("a", "b"), m("a"))).toMatchObject({ class: "D", removed: ["b"] });
  });
  test("reordered -> D", () => {
    expect(compareMigrationSets(m("a", "b"), m("b", "a")).class).toBe("D");
  });
  test("new migration inserted before an existing one -> D (not a pure append)", () => {
    expect(compareMigrationSets(m("a", "b"), m("a", "x", "b")).class).toBe("D");
  });
  test("duplicate name -> D", () => {
    expect(compareMigrationSets(m("a"), m("a", "a")).class).toBe("D");
  });
});

describe("migrationDiff CLI against the real history", () => {
  const cli = path.join(__dirname, "..", "release", "migrationDiff.js");
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: path.join(__dirname, "..", "..", "..", "..", "..") });
  test("7b37c3f -> 34b2c11 (the R1 hotfix) is code-only: exit 0", () => {
    const r = run("7b37c3f", "34b2c11");
    expect([r.status, r.stdout]).toEqual([0, expect.stringContaining("class C (60 -> 60)")]);
  });
  test("--json output reports class, counts and lists (published refs only, so CI behaves the same)", () => {
    const r = run("7b37c3f", "34b2c11", "--json");
    const j = JSON.parse(r.stdout);
    expect([r.status, j.class, j.baseCount, j.headCount, j.added, j.removed, j.changed]).toEqual([0, "C", 60, 60, [], [], []]);
  });
  test("unknown ref -> exit 2", () => {
    expect(run("no-such-ref-zz", "34b2c11").status).toBe(2);
  });
});

describe("resolveStartupMigrationMode", () => {
  test("default is apply (unchanged production behaviour)", () => {
    expect(resolveStartupMigrationMode({})).toBe("apply");
    expect(resolveStartupMigrationMode({ STARTUP_MIGRATIONS: " APPLY " })).toBe("apply");
  });
  test("verify and skip", () => {
    expect(resolveStartupMigrationMode({ STARTUP_MIGRATIONS: "verify" })).toBe("verify");
    expect(resolveStartupMigrationMode({ STARTUP_MIGRATIONS: "skip" })).toBe("skip");
  });
  test("legacy SKIP_STARTUP_MIGRATIONS=1 still skips and wins; other values of it are ignored", () => {
    expect(resolveStartupMigrationMode({ SKIP_STARTUP_MIGRATIONS: "1", STARTUP_MIGRATIONS: "verify" })).toBe("skip");
    expect(resolveStartupMigrationMode({ SKIP_STARTUP_MIGRATIONS: "true" })).toBe("apply");
  });
  test("an unrecognized value refuses to boot (no silent fallback to apply)", () => {
    expect(() => resolveStartupMigrationMode({ STARTUP_MIGRATIONS: "verfy" })).toThrow(/refusing to boot/);
  });
});

const { evaluateJestReport } = require("../release/checkJestResults");
describe("evaluateJestReport (a failed or incomplete run can never approve a release)", () => {
  const suite = (name, results, extra = {}) => ({ name: `/x/__tests__/${name}`, status: results.some((r) => r[1] === "failed") ? "failed" : "passed", assertionResults: results.map(([fullName, status]) => ({ fullName, status })), ...extra });
  const rep = (suites) => ({ testResults: suites, numTotalTests: suites.reduce((n, s) => n + s.assertionResults.length, 0), numPassedTests: 0, numFailedTests: 0 });
  test("all passing, enough tests -> PASS", () => {
    expect(evaluateJestReport(rep([suite("a.test.js", [["t1", "passed"], ["t2", "passed"]])]), { minTests: 2 }).ok).toBe(true);
  });
  test("an allowlisted known failure is tolerated; any other failure fails", () => {
    const r = rep([suite("p.test.js", [["known", "failed"], ["new", "failed"]])]);
    const out = evaluateJestReport(r, { baseline: ["p.test.js :: known"], minTests: 1 });
    expect([out.ok, out.unexpected]).toEqual([false, ["p.test.js :: new"]]);
    expect(evaluateJestReport(rep([suite("p.test.js", [["known", "failed"]])]), { baseline: ["p.test.js :: known"], minTests: 1 }).ok).toBe(true);
  });
  test("a suite that failed in a hook (all its tests passed) fails unless allowlisted as (suite)", () => {
    const r = rep([suite("h.test.js", [["t", "passed"]], { status: "failed" })]);
    expect(evaluateJestReport(r, { minTests: 1 }).unexpected).toEqual(["h.test.js :: (suite)"]);
    expect(evaluateJestReport(r, { baseline: ["h.test.js :: (suite)"], minTests: 1 }).ok).toBe(true);
  });
  test("a suite that crashed fails the gate", () => {
    expect(evaluateJestReport(rep([suite("c.test.js", [], { status: "failed", testExecError: { message: "boom" } })]), { minTests: 1 }).ok).toBe(false);
  });
  test("too few tests (incomplete run), missing report, stale allowlist and skipped tests all fail", () => {
    expect(evaluateJestReport(rep([suite("a.test.js", [["t", "passed"]])]), { minTests: 100 }).problems.join()).toMatch(/incomplete run/);
    expect(evaluateJestReport(null, { minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport(rep([suite("a.test.js", [["t", "passed"]])]), { baseline: ["gone.test.js :: x"], minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport(rep([suite("a.test.js", [["t", "pending"]])]), { maxSkipped: 0, minTests: 1 }).ok).toBe(false);
  });
});

const { evaluateVolume } = require("../ops/railwayBackupCheck");
describe("evaluateVolume (backup monitor)", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const b = (iso) => ({ id: iso, createdAt: iso });
  test("fresh backup and a daily schedule -> OK", () => {
    expect(evaluateVolume({ label: "db", backups: [b("2026-12-11T12:00:00Z")], schedules: [{ kind: "DAILY" }] }, { now, maxAgeHours: 26, requireSchedule: true }).ok).toBe(true);
  });
  test("stale newest backup, no backup, missing schedule -> FAIL", () => {
    expect(evaluateVolume({ backups: [b("2026-12-09T00:00:00Z")], schedules: [{ kind: "DAILY" }] }, { now, maxAgeHours: 26, requireSchedule: true }).problems[0]).toMatch(/old/);
    expect(evaluateVolume({ backups: [], schedules: [] }, { now, maxAgeHours: 26 }).problems).toEqual(["no backup exists"]);
    expect(evaluateVolume({ backups: [b("2026-12-11T23:00:00Z")], schedules: [] }, { now, maxAgeHours: 26, requireSchedule: true }).problems).toEqual(["no DAILY backup schedule"]);
  });
});

// The label-based checkControlsChange.js was replaced in C2.5-3D by releaseGuard.js
// (trusted-base guard + per-run Environment approval) - see releaseGuard.test.js.
