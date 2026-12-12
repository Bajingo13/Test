// C2.5-3D release authorization guard - security tests (no database, no network).
// Synthetic git repositories are created in the OS temp directory and removed.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const yaml = require("js-yaml");
const G = require("../release/releaseGuard");
const { parseBaselinePolicy, validateMinTests, evaluateJestReport } = require("../release/checkJestResults");

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..", "..");
const POLICY = G.loadPolicy();
const BASELINE_PATH = G.BASELINE_PATH;
const SERVER = "accounting-ui/src/backend/server.js";
const ORDER = "accounting-ui/src/backend/scripts/migrationOrder.js";
const MIG = "accounting-ui/src/backend/migrations";
const MARKER = "if (require.main === module) {";

// ------------------------------------------------------------------ synthetic repo
const tmpDirs = [];
afterAll(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } } });

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relguard-"));
  tmpDirs.push(dir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const write = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  const remove = (rel) => fs.rmSync(path.join(dir, rel), { force: true });
  const commit = (msg) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", msg); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  write(ORDER, 'module.exports = { MIGRATION_ORDER: ["a.sql", "b.sql"] };\n');
  write(`${MIG}/a.sql`, "CREATE TABLE a (id INT);\n");
  write(`${MIG}/b.sql`, "CREATE TABLE b (id INT);\n");
  write(BASELINE_PATH, JSON.stringify({ minTests: 100, knownFailures: ["k.test.js :: known"] }, null, 1));
  write(SERVER, `const app = {};\napp.get("/a", () => 1);\nmodule.exports = app;\n${MARKER}\n  runMigrations().then(startListening);\n}\n`);
  write("accounting-ui/src/App.jsx", "export default 1;\n");
  write("accounting-ui/src/backend/scripts/runMigrations.js", "// runner\n");
  const base = commit("base");
  return { dir, git, write, remove, commit, base };
}

// A squash merge: a new main commit with the PR head's tree and the base as parent.
const squash = (r, head, parent) => r.git("commit-tree", `${head}^{tree}`, "-p", parent, "-m", "squash");

const policyWith = (over = {}) => G.parsePolicy({ ...JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "accounting-ui/src/backend/scripts/release/release-policy.json"), "utf8")), ...over });

const pr = (r, head, extra = {}) => G.runPr({ base: r.base, head, trustedSource: "base", ...extra }, { git: G.makeGit(r.dir), cwd: r.dir, policy: POLICY });

// ------------------------------------------------------------------ F4: fail-closed minimum test count
describe("F4 - minimum test count fails closed", () => {
  test.each([
    ["missing", undefined], ["null", null], ["string", "4035"], ["non-numeric", "abc"], ["NaN", NaN],
    ["Infinity", Infinity], ["negative", -1], ["zero", 0], ["fraction", 1.5], ["boolean", true], ["object", {}],
  ])("minTests %s is rejected", (_label, v) => {
    expect(validateMinTests(v).ok).toBe(false);
    expect(() => parseBaselinePolicy({ minTests: v, knownFailures: [] })).toThrow(/minTests/);
    const rep = { testResults: [{ name: "/x/a.test.js", status: "passed", assertionResults: [{ fullName: "t", status: "passed" }] }], numTotalTests: 1 };
    expect(evaluateJestReport(rep, { minTests: v }).ok).toBe(false);
  });
  test("a positive integer is accepted", () => {
    expect(validateMinTests(1).ok).toBe(true);
    expect(parseBaselinePolicy({ minTests: 4035, knownFailures: ["a :: b"] })).toEqual({ minTests: 4035, knownFailures: ["a :: b"] });
  });
  test("malformed baselines are rejected (not an object, knownFailures not an array / not strings / duplicated)", () => {
    for (const bad of [null, [], "x", { minTests: 5 }, { minTests: 5, knownFailures: "a" }, { minTests: 5, knownFailures: [1] }, { minTests: 5, knownFailures: [""] }, { minTests: 5, knownFailures: ["a", "a"] }]) {
      expect(() => parseBaselinePolicy(bad)).toThrow();
    }
  });
  test("malformed reports fail: missing, numTotalTests absent/negative/non-integer, count inconsistent with results", () => {
    const s = [{ name: "/x/a.test.js", status: "passed", assertionResults: [{ fullName: "t", status: "passed" }] }];
    expect(evaluateJestReport(undefined, { minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport({ testResults: s }, { minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport({ testResults: s, numTotalTests: -1 }, { minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport({ testResults: s, numTotalTests: 1.5 }, { minTests: 1 }).ok).toBe(false);
    expect(evaluateJestReport({ testResults: s, numTotalTests: 5000 }, { minTests: 1 }).problems.join()).toMatch(/inconsistent/);
    expect(evaluateJestReport({ testResults: s, numTotalTests: 1 }, { minTests: 1 }).ok).toBe(true);
  });
  test("maxSkipped must be a non-negative integer", () => {
    const rep = { testResults: [], numTotalTests: 0 };
    expect(evaluateJestReport(rep, { minTests: 1, maxSkipped: -1 }).problems.join()).toMatch(/maxSkipped/);
    expect(evaluateJestReport(rep, { minTests: 1, maxSkipped: NaN }).problems.join()).toMatch(/maxSkipped/);
  });
  test("compareBaselines: lowering / adding failures is weakening; malformed HEAD or BASE is invalid, never 'not weakened'", () => {
    const base = { minTests: 100, knownFailures: ["a :: x"] };
    expect(G.compareBaselines(base, { minTests: 100, knownFailures: ["a :: x"] }).weakened).toBe(false);
    expect(G.compareBaselines(base, { minTests: 120, knownFailures: [] }).weakened).toBe(false);
    expect(G.compareBaselines(base, { minTests: 99, knownFailures: ["a :: x"] }).reasons.join()).toMatch(/lowered 100 -> 99/);
    expect(G.compareBaselines(base, { minTests: 100, knownFailures: ["a :: x", "b :: y"] }).added).toEqual(["b :: y"]);
    for (const head of [null, { knownFailures: [] }, { minTests: null, knownFailures: [] }, { minTests: "abc", knownFailures: [] }, { minTests: 0, knownFailures: [] }, { minTests: -5, knownFailures: [] }, { unparsable: true }]) {
      expect(G.compareBaselines(base, head)).toMatchObject({ invalid: true, weakened: true });
    }
    expect(G.compareBaselines({ minTests: "x", knownFailures: [] }, base)).toMatchObject({ baseInvalid: true, weakened: true });
    expect(G.compareBaselines(null, base).firstIntroduction).toBe(true);
  });
  test("JSON 1e999 (parses to Infinity) is rejected", () => {
    expect(() => parseBaselinePolicy(JSON.parse('{"minTests":1e999,"knownFailures":[]}'))).toThrow(/finite/);
  });

  describe("checkJestResults CLI", () => {
    const cli = path.join(REPO_ROOT, "accounting-ui/src/backend/scripts/release/checkJestResults.js");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jestgate-"));
    tmpDirs.push(tmp);
    const f = (name, obj) => { const p = path.join(tmp, name); fs.writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj)); return p; };
    const rep = f("report.json", { testResults: [{ name: "/x/a.test.js", status: "passed", assertionResults: [{ fullName: "t1", status: "passed" }, { fullName: "t2", status: "passed" }] }], numTotalTests: 2, numPassedTests: 2, numFailedTests: 0 });
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    test("valid policy and report -> exit 0", () => { expect(run(rep, "--baseline", f("ok.json", { minTests: 2, knownFailures: [] })).status).toBe(0); });
    test("no --baseline -> exit 2 (never runs without a policy)", () => { expect(run(rep).status).toBe(2); });
    test.each([["missing minTests", { knownFailures: [] }], ["string minTests", { minTests: "2", knownFailures: [] }], ["zero", { minTests: 0, knownFailures: [] }], ["not JSON", "{oops"]])("malformed baseline (%s) -> exit 2", (_l, b) => {
      expect(run(rep, "--baseline", f(`b-${_l.replace(/\W/g, "")}.json`, b)).status).toBe(2);
    });
    test("missing baseline file -> exit 2; missing report file -> exit 1", () => {
      expect(run(rep, "--baseline", path.join(tmp, "none.json")).status).toBe(2);
      expect(run(path.join(tmp, "no-report.json"), "--baseline", f("ok2.json", { minTests: 1, knownFailures: [] })).status).toBe(1);
    });
    test("--min-tests can raise but never lower the policy; garbage is a usage error", () => {
      const b = f("ok3.json", { minTests: 2, knownFailures: [] });
      expect(run(rep, "--baseline", b, "--min-tests", "1").status).toBe(0);
      expect(run(rep, "--baseline", b, "--min-tests", "3").status).toBe(1);
      for (const v of ["abc", "", "0", "-1", "1.5", "Infinity"]) expect(run(rep, "--baseline", b, "--min-tests", v).status).toBe(2);
    });
    test("allowlisted cleanup-hook failure passes only while allowlisted; an un-allowlisted hook failure fails", () => {
      const r2 = f("hook.json", { testResults: [{ name: "/x/h.test.js", status: "failed", assertionResults: [{ fullName: "t", status: "passed" }] }], numTotalTests: 1 });
      expect(run(r2, "--baseline", f("h1.json", { minTests: 1, knownFailures: ["h.test.js :: (suite)"] })).status).toBe(0);
      expect(run(r2, "--baseline", f("h2.json", { minTests: 1, knownFailures: [] })).status).toBe(1);
    });
  });
});

// ------------------------------------------------------------------ policy integrity
describe("release policy", () => {
  test("the committed policy is valid and targets the expected environment and check names", () => {
    expect(POLICY).toMatchObject({ approvalEnvironment: "release-controls", headCheckName: "release-gate", approvalCheckName: "controls approval" });
  });
  test.each([
    ["no control paths", { controlPaths: [] }], ["absolute path", { controlPaths: ["/etc"] }], ["traversal", { controlPaths: ["../x"] }],
    ["glob", { controlPaths: [".github/**"] }], ["backslash", { controlPaths: ["a\\b"] }], ["non-boolean independence", { requireIndependentApproval: "yes" }],
    ["empty environment", { approvalEnvironment: "" }], ["bad region", { protectedRegions: [{ file: SERVER }] }], ["regions not array", { protectedRegions: {} }],
  ])("malformed policy (%s) is rejected", (_l, over) => { expect(() => policyWith(over)).toThrow(/invalid release policy/); });
  test("every surface named by C2.5-3D Part E is protected", () => {
    const must = [".github/workflows/release-gate.yml", ".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS", "accounting-ui/package.json", "accounting-ui/package-lock.json",
      "accounting-ui/jest.config.js", "accounting-ui/src/backend/scripts/release/test-baseline.json", "accounting-ui/src/backend/scripts/release/release-policy.json",
      "accounting-ui/src/backend/scripts/runMigrations.js", "accounting-ui/src/backend/scripts/migrationOrder.js", "accounting-ui/src/backend/scripts/startupMigrationMode.js",
      "accounting-ui/src/backend/scripts/secretScan.js", "accounting-ui/src/backend/scripts/__tests__/secretScan.test.js", "accounting-ui/src/backend/config/database.js",
      "accounting-ui/src/backend/lib/testDatabaseGuard.js", "package.json", "package-lock.json", "accounting-ui/src/backend/scripts/ops/railwayBackupCheck.js"];
    expect(G.matchControlPaths(must, POLICY)).toEqual(must);
    expect(POLICY.protectedRegions.map((r) => r.file)).toContain(SERVER);
  });
  test("ordinary accounting source stays open (no approval needed)", () => {
    expect(G.matchControlPaths(["accounting-ui/src/App.jsx", "accounting-ui/src/backend/routes/invoices.js", "accounting-ui/src/pages/REPORTS/Form2307.jsx", "accounting-ui/src/backend/server.js"], POLICY)).toEqual([]);
  });
  test("CODEOWNERS covers every policy control path and the migrations directory", () => {
    const owners = fs.readFileSync(path.join(REPO_ROOT, ".github/CODEOWNERS"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/\s+/)[0].replace(/^\//, ""));
    for (const p of POLICY.controlPaths) expect(owners).toContain(p);
    expect(owners).toEqual(expect.arrayContaining(["accounting-ui/src/backend/migrations/", SERVER]));
  });
  test("the production server.js contains exactly one protected-region marker", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, SERVER), "utf8");
    expect(src.split(MARKER).length - 1).toBe(1);
    expect(G.extractRegion(src, MARKER)).toMatch(/resolveStartupMigrationMode[\s\S]*assertMigrationsCompatible[\s\S]*runMigrations\(\)/);
  });
});

// ------------------------------------------------------------------ pull request context (F2/F3/F5)
describe("pull request context", () => {
  let r;
  beforeAll(() => { r = makeRepo(); });
  const branch = (fn) => { r.git("checkout", "-q", "--detach", r.base); fn(); return r.commit("change"); };

  test("code-only change -> pass, no approval", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 2;\n"));
    expect(await pr(r, h)).toMatchObject({ ok: true, approvalRequired: false, problems: [] });
  });
  test("each protected control path (added or edited) requires approval", async () => {
    for (const p of POLICY.controlPaths) {
      const file = p.endsWith("/") ? `${p}probe.txt` : p;
      const h = branch(() => r.write(file, `probe ${Date.now()}\n`));
      const out = await pr(r, h);
      expect([p, out.approvalRequired, out.controls]).toEqual([p, true, [file]]);
    }
  });
  test("deleting a control file requires approval", async () => {
    const h = branch(() => r.remove("accounting-ui/src/backend/scripts/runMigrations.js"));
    expect(await pr(r, h)).toMatchObject({ approvalRequired: true, controls: ["accounting-ui/src/backend/scripts/runMigrations.js"] });
  });
  test("renaming a control file OUT of the protected path still requires approval (--no-renames)", async () => {
    const h = branch(() => { r.git("mv", "accounting-ui/src/backend/scripts/runMigrations.js", "accounting-ui/src/backend/runMigrations.js"); });
    expect((await pr(r, h)).controls).toContain("accounting-ui/src/backend/scripts/runMigrations.js");
  });
  test("server.js: route edits stay open; edits to the startup block, or removing its marker, require approval", async () => {
    const route = branch(() => r.write(SERVER, fs.readFileSync(path.join(r.dir, SERVER), "utf8").replace('app.get("/a", () => 1);', 'app.get("/a", () => 2);')));
    expect(await pr(r, route)).toMatchObject({ approvalRequired: false });
    const startup = branch(() => r.write(SERVER, fs.readFileSync(path.join(r.dir, SERVER), "utf8").replace("runMigrations().then(startListening);", "startListening();")));
    expect(await pr(r, startup)).toMatchObject({ approvalRequired: true, regionChanges: [SERVER] });
    const gone = branch(() => r.write(SERVER, "const app = {};\nmodule.exports = app;\nstartListening();\n"));
    expect(await pr(r, gone)).toMatchObject({ approvalRequired: true, regionChanges: [SERVER] });
  });
  test("appending a migration requires approval; editing, removing or reordering one is never releasable", async () => {
    const add = branch(() => { r.write(`${MIG}/c.sql`, "CREATE TABLE c (id INT);\n"); r.write(ORDER, 'module.exports = { MIGRATION_ORDER: ["a.sql", "b.sql", "c.sql"] };\n'); });
    expect(await pr(r, add)).toMatchObject({ ok: true, approvalRequired: true, migrationClass: "M" });
    const edit = branch(() => r.write(`${MIG}/a.sql`, "DROP TABLE a;\n"));
    expect(await pr(r, edit)).toMatchObject({ ok: false, migrationClass: "D" });
    const removed = branch(() => r.write(ORDER, 'module.exports = { MIGRATION_ORDER: ["a.sql"] };\n'));
    expect((await pr(r, removed)).ok).toBe(false);
    const reorder = branch(() => r.write(ORDER, 'module.exports = { MIGRATION_ORDER: ["b.sql", "a.sql"] };\n'));
    expect((await pr(r, reorder)).ok).toBe(false);
  });
  test("weakening or corrupting the test baseline: weakening needs approval, a malformed baseline fails outright", async () => {
    const lower = branch(() => r.write(BASELINE_PATH, JSON.stringify({ minTests: 50, knownFailures: ["k.test.js :: known"] })));
    const lo = await pr(r, lower);
    expect([lo.ok, lo.approvalRequired, lo.reasons.join()]).toEqual([true, true, expect.stringMatching(/minTests lowered/)]);
    for (const bad of ['{"knownFailures":[]}', '{"minTests":null,"knownFailures":[]}', '{"minTests":"abc","knownFailures":[]}', '{"minTests":0,"knownFailures":[]}', '{"minTests":1e999,"knownFailures":[]}', "not json"]) {
      const h = branch(() => r.write(BASELINE_PATH, bad));
      expect([bad, (await pr(r, h)).ok]).toEqual([bad, false]);
    }
    const deleted = branch(() => r.remove(BASELINE_PATH));
    expect((await pr(r, deleted)).ok).toBe(false);
  });
  test("labels play no part: the PR decision depends only on the diff and the trusted policy", async () => {
    const h = branch(() => r.write(".github/workflows/x.yml", "name: x\n"));
    const out = await pr(r, h, { labels: "release-controls-change" });
    expect(out).toMatchObject({ ok: true, approvalRequired: true });
  });
  test("trusted base policy is what judges the PR: a head that deletes control paths from its own policy is still caught", async () => {
    const weakened = { ...JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "accounting-ui/src/backend/scripts/release/release-policy.json"), "utf8")), controlPaths: ["nothing-here/"] };
    const h = branch(() => { r.write("accounting-ui/src/backend/scripts/release/release-policy.json", JSON.stringify(weakened)); r.write(".github/workflows/x.yml", "name: weakened\n"); });
    const out = await pr(r, h); // evaluated with the BASE policy (POLICY)
    expect(out.approvalRequired).toBe(true);
    expect(out.controls).toEqual(expect.arrayContaining([".github/workflows/x.yml", "accounting-ui/src/backend/scripts/release/release-policy.json"]));
  });
  test("bootstrap (guard absent on base): approval is always required, even for a code-only change", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 3;\n"));
    const out = await pr(r, h, { trustedSource: "head" });
    expect([out.ok, out.approvalRequired, out.reasons.join()]).toEqual([true, true, expect.stringMatching(/bootstrap/)]);
  });
  test("malformed invocation fails closed", async () => {
    expect((await G.runPr({ base: "main", head: r.base, trustedSource: "base" }, { git: G.makeGit(r.dir), cwd: r.dir, policy: POLICY })).ok).toBe(false);
    expect((await G.runPr({ base: r.base, head: r.base, trustedSource: "pr" }, { git: G.makeGit(r.dir), cwd: r.dir, policy: POLICY })).ok).toBe(false);
    expect((await G.runPr({ base: r.base, head: "f".repeat(40), trustedSource: "base" }, { git: G.makeGit(r.dir), cwd: r.dir, policy: POLICY })).ok).toBe(false);
  });
});

// ------------------------------------------------------------------ push-to-main context (F1)
describe("push to main context", () => {
  let r;
  beforeAll(() => { r = makeRepo(); });
  const branch = (fn) => { r.git("checkout", "-q", "--detach", r.base); fn(); return r.commit("pr head"); };
  const run = (id, name, conclusion, suite = 1, status = "completed") => ({ id, name, status, conclusion, check_suite: { id: suite } });
  const mkApi = ({ prs, checks, suite = 999, fail } = {}) => async (p) => {
    if (fail) throw new Error("HTTP 502");
    if (p.includes("/pulls")) return prs;
    if (p.includes("/check-runs")) return { check_runs: checks || [] };
    if (p.includes("/actions/runs/")) return { check_suite_id: suite };
    return null;
  };
  const push = (opts, api) => G.runPush({ before: r.base, ref: "refs/heads/main", repo: "o/r", runId: "1", ...opts }, { git: { ...G.makeGit(r.dir), fetchPrHead: () => {} }, cwd: r.dir, policy: POLICY, api });
  const merged = (n, sha, head) => ({ number: n, merged_at: "2026-12-12T00:00:00Z", base: { ref: "main" }, merge_commit_sha: sha, head: { sha: head } });

  test("code-only squash merge of a PR whose head passed release-gate -> PASS", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 9;\n"));
    const m = squash(r, h, r.base);
    const out = await push({ sha: m }, mkApi({ prs: [merged(5, m, h)], checks: [run(10, "release-gate", "success")] }));
    expect(out).toMatchObject({ ok: true, pr: 5, problems: [] });
  });
  test("direct push (no pull request) -> FAIL, so Wait for CI never deploys it", async () => {
    const m = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'direct';\n"));
    const out = await push({ sha: m }, mkApi({ prs: [] }));
    expect([out.ok, out.problems.join()]).toEqual([false, expect.stringMatching(/not produced by merging a pull request/)]);
  });
  test("a commit that is only the head of an OPEN or differently-merged PR -> FAIL", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'open';\n"));
    expect((await push({ sha: h }, mkApi({ prs: [{ number: 6, merged_at: null, base: { ref: "main" }, merge_commit_sha: h, head: { sha: h } }] }))).ok).toBe(false);
    expect((await push({ sha: h }, mkApi({ prs: [{ ...merged(6, h, h), base: { ref: "develop" } }] }))).ok).toBe(false);
    expect((await push({ sha: h }, mkApi({ prs: [merged(6, "e".repeat(40), h)] }))).ok).toBe(false);
  });
  test("merged content differs from the validated PR head (tree mismatch) -> FAIL", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'validated';\n"));
    r.git("checkout", "-q", "--detach", r.base);
    r.write("accounting-ui/src/App.jsx", "export default 'something else';\n");
    const m = r.commit("altered merge");
    const out = await push({ sha: m }, mkApi({ prs: [merged(7, m, h)], checks: [run(10, "release-gate", "success")] }));
    expect(out.problems.join()).toMatch(/tree differs/);
  });
  test("PR head's release-gate missing, failed as latest result, or still running -> FAIL", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'gate';\n"));
    const m = squash(r, h, r.base);
    const p = [merged(8, m, h)];
    expect((await push({ sha: m }, mkApi({ prs: p, checks: [] }))).ok).toBe(false);
    expect((await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", "success"), run(11, "release-gate", "failure")] }))).ok).toBe(false);
    expect((await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", null, 1, "in_progress")] }))).ok).toBe(false);
    expect((await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", "failure"), run(11, "release-gate", "success")] }))).ok).toBe(true);
  });
  test("release-control change merged WITHOUT a successful controls approval on the PR head -> FAIL; with it -> PASS", async () => {
    const h = branch(() => r.write(".github/workflows/x.yml", "name: changed\n"));
    const m = squash(r, h, r.base);
    const p = [merged(9, m, h)];
    const noAppr = await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", "success")] }));
    expect([noAppr.ok, noAppr.problems.join()]).toEqual([false, expect.stringMatching(/without a successful 'controls approval'/)]);
    const rejected = await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", "success"), run(11, "controls approval", "failure")] }));
    expect(rejected.ok).toBe(false);
    const ok = await push({ sha: m }, mkApi({ prs: p, checks: [run(10, "release-gate", "success"), run(11, "controls approval", "success")] }));
    expect(ok).toMatchObject({ ok: true, approvalRequired: true });
  });
  test("migration release reaching main -> FAIL (supervised procedure only, never auto-deployed)", async () => {
    const h = branch(() => { r.write(`${MIG}/c.sql`, "CREATE TABLE c (id INT);\n"); r.write(ORDER, 'module.exports = { MIGRATION_ORDER: ["a.sql", "b.sql", "c.sql"] };\n'); });
    const m = squash(r, h, r.base);
    const out = await push({ sha: m }, mkApi({ prs: [merged(10, m, h)], checks: [run(10, "release-gate", "success"), run(11, "controls approval", "success")] }));
    expect([out.ok, out.problems.join()]).toEqual([false, expect.stringMatching(/migration release/)]);
  });
  test("wrong ref, missing / zero 'before', API failure -> FAIL", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'ref';\n"));
    const m = squash(r, h, r.base);
    const good = mkApi({ prs: [merged(11, m, h)], checks: [run(10, "release-gate", "success")] });
    expect((await push({ sha: m, ref: "refs/heads/feature" }, good)).ok).toBe(false);
    expect((await push({ sha: m, before: "0".repeat(40) }, good)).ok).toBe(false);
    expect((await push({ sha: m, before: "" }, good)).ok).toBe(false);
    expect((await push({ sha: m }, mkApi({ fail: true }))).ok).toBe(false);
  });
  test("fast-forward (main sha == PR head): this run's own in-progress release-gate is ignored, the PR run decides", async () => {
    const h = branch(() => r.write("accounting-ui/src/App.jsx", "export default 'ff';\n"));
    const checks = [run(10, "release-gate", "success", 1), run(20, "release-gate", null, 999, "queued")];
    expect((await push({ sha: h }, mkApi({ prs: [merged(12, h, h)], checks, suite: 999 }))).ok).toBe(true);
    expect((await push({ sha: h }, mkApi({ prs: [merged(12, h, h)], checks, suite: 555 }))).ok).toBe(false);
  });
});

// ------------------------------------------------------------------ approval (F2/F3)
describe("environment approval", () => {
  const env = (over = {}) => ({ name: "release-controls", protection_rules: [{ type: "required_reviewers", prevent_self_review: false, reviewers: [{ type: "User", reviewer: { login: "Bajingo13" } }], ...over }] });
  const appr = (login, state = "approved", envName = "release-controls") => ({ state, user: { login }, environments: [{ name: envName }] });
  test("environment missing, without rules, or with zero reviewers -> FAIL (a job would run unapproved)", () => {
    expect(G.evaluateEnvironment(null, POLICY).ok).toBe(false);
    expect(G.evaluateEnvironment({ protection_rules: [] }, POLICY).ok).toBe(false);
    expect(G.evaluateEnvironment({ protection_rules: [{ type: "wait_timer", wait_timer: 5 }] }, POLICY).ok).toBe(false);
    expect(G.evaluateEnvironment(env({ reviewers: [] }), POLICY).ok).toBe(false);
    expect(G.evaluateEnvironment(env(), POLICY)).toMatchObject({ ok: true, reviewers: ["Bajingo13"] });
  });
  test("independent-approval policy requires 'Prevent self-review' and an approver other than the PR author", () => {
    const strict = policyWith({ requireIndependentApproval: true });
    expect(G.evaluateEnvironment(env(), strict).ok).toBe(false);
    expect(G.evaluateEnvironment(env({ prevent_self_review: true }), strict).ok).toBe(true);
    expect(G.evaluateApprovals([appr("author")], { prAuthor: "author", policy: strict }).ok).toBe(false);
    expect(G.evaluateApprovals([appr("Reviewer2")], { prAuthor: "author", policy: strict }).ok).toBe(true);
  });
  test("bootstrap policy accepts the owner's own approval but labels it self-approval", () => {
    expect(G.evaluateApprovals([appr("Bajingo13")], { prAuthor: "Bajingo13", policy: POLICY })).toMatchObject({ ok: true, selfApproved: true, approvers: ["Bajingo13"] });
  });
  test("no approval, approval for another environment, or any rejection -> FAIL", () => {
    expect(G.evaluateApprovals([], { prAuthor: "a", policy: POLICY }).ok).toBe(false);
    expect(G.evaluateApprovals(null, { prAuthor: "a", policy: POLICY }).ok).toBe(false);
    expect(G.evaluateApprovals([appr("x", "approved", "production-watch")], { prAuthor: "a", policy: POLICY }).ok).toBe(false);
    expect(G.evaluateApprovals([appr("x"), appr("y", "rejected")], { prAuthor: "a", policy: POLICY }).ok).toBe(false);
  });
  test("runApproval: API failure fails closed; both checks must pass", async () => {
    const api = (envObj, approvals) => async (p) => (p.includes("/environments/") ? envObj : approvals);
    expect((await G.runApproval({ repo: "o/r", runId: "1", prAuthor: "a" }, { policy: POLICY, api: async () => { throw new Error("HTTP 403"); } })).ok).toBe(false);
    expect((await G.runApproval({ repo: "o/r", runId: "1", prAuthor: "a" }, { policy: POLICY, api: api(null, [appr("x")]) })).ok).toBe(false);
    expect((await G.runApproval({ repo: "o/r", runId: "1", prAuthor: "a" }, { policy: POLICY, api: api(env(), []) })).ok).toBe(false);
    expect((await G.runApproval({ repo: "o/r", runId: "1", prAuthor: "a" }, { policy: POLICY, api: api(env(), [appr("x")]) })).ok).toBe(true);
  });
  test("the API client never puts the token in the URL and reports only the status", async () => {
    let seen = null;
    const fetchImpl = async (url, opts) => { seen = { url, opts }; return { status: 500, ok: false, json: async () => ({}) }; };
    await expect(G.githubApi("/repos/o/r/actions/runs/1/approvals", { token: "tok-SECRET", fetchImpl, baseUrl: "https://api.example" })).rejects.toThrow(/HTTP 500/);
    expect(seen.url).toBe("https://api.example/repos/o/r/actions/runs/1/approvals");
    expect(seen.url).not.toMatch(/tok-SECRET/);
    expect(seen.opts.headers.Authorization).toBe("Bearer tok-SECRET");
    await expect(G.githubApi("/x", { fetchImpl: async () => ({ status: 404, ok: false }), baseUrl: "https://api.example" })).resolves.toBeNull();
  });
});

// ------------------------------------------------------------------ workflow structure + final gate
describe("workflow definitions", () => {
  const load = (f) => yaml.load(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", f), "utf8"));
  const wf = load("release-gate.yml");
  const watch = load("production-watch.yml");
  const raw = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/release-gate.yml"), "utf8");
  const rawWatch = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/production-watch.yml"), "utf8");
  const allSteps = (w) => Object.values(w.jobs).flatMap((j) => j.steps || []);
  const WRITE = /write/;

  test("no pull_request_target, no labels, no secrets in the release gate", () => {
    const code = (txt) => txt.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n"); // ignore comments
    for (const f of fs.readdirSync(path.join(REPO_ROOT, ".github/workflows"))) {
      const text = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", f), "utf8");
      expect(Object.keys(load(f).on || {})).not.toContain("pull_request_target");
      expect(code(text)).not.toMatch(/pull_request_target/);
    }
    expect(code(raw)).not.toMatch(/labels/);
    expect(code(raw)).not.toMatch(/secrets\./);
    expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    expect(wf.on.push.branches).toEqual(["main"]);
    expect(wf.on.pull_request.branches).toEqual(["main"]);
  });
  test("least privilege: workflow default contents:read, no job requests any write scope", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const [id, j] of Object.entries(wf.jobs)) {
      for (const v of Object.values(j.permissions || {})) expect([id, v]).not.toEqual([id, expect.stringMatching(WRITE)]);
    }
    expect(wf.jobs["release-gate"].permissions).toEqual({});
  });
  test("every action is pinned to a full commit SHA", () => {
    for (const s of [...allSteps(wf), ...allSteps(watch)].filter((s) => s.uses)) expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });
  test("job names match the policy's check names; the final gate needs every check incl. approval", () => {
    expect(wf.jobs["release-gate"].name).toBe(POLICY.headCheckName);
    expect(wf.jobs["controls-approval"].name).toBe(POLICY.approvalCheckName);
    expect(wf.jobs["controls-approval"].environment).toBe(POLICY.approvalEnvironment);
    expect(wf.jobs["controls-approval"].needs).toBe("controls-guard");
    expect(wf.jobs["controls-approval"].if).toMatch(/pull_request.*approval_required == 'true'/);
    expect(wf.jobs["release-gate"].if).toBe("always()");
    expect([...wf.jobs["release-gate"].needs].sort()).toEqual([...G.REQUIRED_JOBS, G.APPROVAL_JOB].sort());
    expect(Object.keys(wf.jobs).sort()).toEqual([...G.REQUIRED_JOBS, G.APPROVAL_JOB, "release-gate"].sort());
  });
  test("the PR guard runs from the trusted base when available and the backend gate reads minTests from the policy", () => {
    const guardRun = wf.jobs["controls-guard"].steps.find((s) => s.id === "guard").run;
    expect(guardRun).toMatch(/git archive "\$PR_BASE"/);
    expect(guardRun).toMatch(/--trusted-source base/);
    expect(guardRun).toMatch(/BOOTSTRAP/);
    expect(guardRun).toMatch(/push --before/);
    const gate = wf.jobs["backend-tests"].steps.find((s) => s.run && s.run.includes("checkJestResults.js")).run;
    expect(gate).not.toMatch(/--min-tests/);
    expect(gate).toMatch(/--baseline/);
    expect(wf.jobs["backend-tests"].env.NODE_OPTIONS).toBe("--experimental-vm-modules");
  });
  test("production watch: manual dispatch from main only, no schedule, secrets only inside the protected environment", () => {
    expect(Object.keys(watch.on)).toEqual(["workflow_dispatch"]);
    expect(rawWatch).not.toMatch(/^\s*schedule:/m);
    expect(watch.permissions).toEqual({});
    const job = watch.jobs.watch;
    expect(job.environment).toBe("production-watch");
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(rawWatch).not.toMatch(/echo[^\n]*\$RAILWAY_API_TOKEN/);
  });

  // Execute the ACTUAL final-gate script from the workflow and compare with the reference implementation.
  describe("final release-gate script (executed from the YAML)", () => {
    const script = wf.jobs["release-gate"].steps[0].run.trim().replace(/^node -e '/, "").replace(/'$/, "");
    const exec = (needs, event, approvalRequired) => spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, NEEDS: needs === undefined ? "" : JSON.stringify(needs), EVENT: event, APPROVAL_REQUIRED: approvalRequired } }).status;
    const ok = (extra = {}) => ({ "backend-tests": { result: "success" }, "frontend-build": { result: "success" }, "secret-scan": { result: "success" }, "migration-diff": { result: "success" }, "controls-guard": { result: "success" }, "controls-approval": { result: "skipped" }, ...extra });
    const cases = [
      ["all green, no approval needed (PR)", ok(), "pull_request", "false", 0],
      ["approval needed and granted (PR)", ok({ "controls-approval": { result: "success" } }), "pull_request", "true", 0],
      ["approval needed but skipped", ok(), "pull_request", "true", 1],
      ["approval needed but failed", ok({ "controls-approval": { result: "failure" } }), "pull_request", "true", 1],
      ["approval ran although not needed", ok({ "controls-approval": { result: "success" } }), "pull_request", "false", 1],
      ["push: green, approval skipped", ok(), "push", "false", 0],
      ["push: approval must not run", ok({ "controls-approval": { result: "success" } }), "push", "false", 1],
      ["backend failed", ok({ "backend-tests": { result: "failure" } }), "pull_request", "false", 1],
      ["guard cancelled", ok({ "controls-guard": { result: "cancelled" } }), "push", "", 1],
      ["frontend skipped", ok({ "frontend-build": { result: "skipped" } }), "push", "false", 1],
      ["secret scan missing", (() => { const n = ok(); delete n["secret-scan"]; return n; })(), "push", "false", 1],
      ["no decision from guard", ok(), "pull_request", "", 1],
      ["garbage decision", ok(), "pull_request", "yes", 1],
      ["no job results", undefined, "push", "false", 1],
    ];
    test.each(cases)("%s", (_l, needs, event, ar, expected) => {
      expect(exec(needs, event, ar)).toBe(expected);
      expect(G.evaluateFinalGate(needs, { event, approvalRequired: ar }).ok).toBe(expected === 0);
    });
  });
});
