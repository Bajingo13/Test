// C2.5-2W / C2.5-3D release control: decide whether a Jest run may approve a release.
//
// Reads Jest's --json report and FAILS (exit 1) unless ALL of these hold:
//   - the policy (test-baseline.json) is well-formed: minTests is a positive
//     integer, knownFailures an array of non-empty strings - a malformed policy
//     is NEVER read as permission to skip a check (C2.5-3D F4);
//   - the report exists and parses (a crashed / interrupted run fails);
//   - no suite failed to run (testExecError / a suite with zero results);
//   - no suite failed outside its tests (hook error) unless allowlisted as "<file> :: (suite)";
//   - every failed test is listed in the known-baseline allowlist, matched by
//     "<suite file name> :: <full test name>";
//   - every allowlisted test still exists in the run (a stale allowlist fails);
//   - at least minTests tests ran and none are "pending"/"todo" beyond --max-skipped.
// Exit 0 = the run may approve a release. Exit 1 = gate failed. Exit 2 = usage / malformed policy.
//
// Usage: node checkJestResults.js <jest-report.json> --baseline <baseline.json> [--min-tests <n>] [--max-skipped <n>]
// minTests comes from the baseline file; --min-tests can only RAISE it.
const fs = require("fs");
const path = require("path");

const isPositiveInteger = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1;
const isNonNegativeInteger = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;

function validateMinTests(v) {
  if (v === undefined) return { ok: false, reason: "minTests is missing" };
  if (v === null) return { ok: false, reason: "minTests is null" };
  if (typeof v !== "number") return { ok: false, reason: `minTests must be a number, got ${typeof v}` };
  if (!Number.isFinite(v)) return { ok: false, reason: `minTests must be finite, got ${v}` };
  if (!Number.isInteger(v)) return { ok: false, reason: `minTests must be an integer, got ${v}` };
  if (v < 1) return { ok: false, reason: `minTests must be at least 1, got ${v}` };
  return { ok: true };
}

// Throws on any malformed policy. Returns { minTests, knownFailures }.
function parseBaselinePolicy(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("test baseline must be a JSON object");
  const m = validateMinTests(obj.minTests);
  if (!m.ok) throw new Error(`invalid test baseline: ${m.reason}`);
  const kf = obj.knownFailures;
  if (!Array.isArray(kf)) throw new Error("invalid test baseline: knownFailures must be an array");
  if (kf.some((k) => typeof k !== "string" || !k.trim())) throw new Error("invalid test baseline: knownFailures entries must be non-empty strings");
  if (new Set(kf).size !== kf.length) throw new Error("invalid test baseline: duplicate knownFailures entries");
  return { minTests: obj.minTests, knownFailures: [...kf] };
}

function evaluateJestReport(report, { baseline = [], minTests, maxSkipped = 0 } = {}) {
  const problems = [];
  const mt = validateMinTests(minTests);
  if (!mt.ok) return { ok: false, problems: [`invalid policy: ${mt.reason}`] };
  if (!isNonNegativeInteger(maxSkipped)) return { ok: false, problems: [`invalid policy: maxSkipped must be a non-negative integer, got ${maxSkipped}`] };
  if (!Array.isArray(baseline) || baseline.some((k) => typeof k !== "string")) return { ok: false, problems: ["invalid policy: baseline must be an array of strings"] };
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) return { ok: false, problems: ["report missing or unreadable"] };
  if (!isNonNegativeInteger(report.numTotalTests)) return { ok: false, problems: ["report malformed: numTotalTests is not a non-negative integer"] };
  const allow = new Set(baseline);
  const seen = new Set();
  const unexpected = [];
  let skipped = 0;
  let counted = 0;
  for (const s of report.testResults) {
    const file = path.basename(String((s && (s.name || s.testFilePath)) || "?"));
    if (!s || s.testExecError || (s.status === "failed" && (!Array.isArray(s.assertionResults) || s.assertionResults.length === 0))) {
      problems.push(`suite failed to run: ${file}`);
      continue;
    }
    // a suite can fail outside any test (a beforeAll/afterAll hook): every test
    // passed but the suite is "failed" - it must be allowlisted as "<file> :: (suite)"
    if (s.status === "failed" && !(s.assertionResults || []).some((a) => a.status === "failed")) {
      const key = `${file} :: (suite)`;
      seen.add(key);
      if (!allow.has(key)) unexpected.push(key);
    }
    for (const a of s.assertionResults || []) {
      counted += 1;
      const key = `${file} :: ${a.fullName || a.title}`;
      seen.add(key);
      if (a.status === "failed" && !allow.has(key)) unexpected.push(key);
      if (a.status === "pending" || a.status === "todo" || a.status === "skipped") skipped += 1;
    }
  }
  if (counted !== report.numTotalTests) problems.push(`report inconsistent: numTotalTests ${report.numTotalTests} but ${counted} test results listed`);
  if (unexpected.length) problems.push(`${unexpected.length} unexpected failure(s): ${unexpected.slice(0, 10).join(" | ")}`);
  const stale = [...allow].filter((k) => !seen.has(k));
  if (stale.length) problems.push(`baseline entries not found in this run (stale allowlist or suite missing): ${stale.join(" | ")}`);
  const total = report.numTotalTests;
  if (total < minTests) problems.push(`only ${total} tests ran (minimum ${minTests}) - incomplete run`);
  if (skipped > maxSkipped) problems.push(`${skipped} skipped/pending tests (maximum ${maxSkipped})`);
  return { ok: problems.length === 0, problems, total, passed: Number(report.numPassedTests || 0), failed: Number(report.numFailedTests || 0), unexpected, skipped };
}

// Strict integer parse for CLI options: "12" -> 12; "", "abc", "1.5", "-1", "Infinity" -> NaN.
const parseIntStrict = (s) => (typeof s === "string" && /^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] === undefined ? "" : args[i + 1]) : undefined; };
  const usage = (msg) => { console.error(`jest gate: ${msg}\nusage: checkJestResults.js <report.json> --baseline <file> [--min-tests <n>] [--max-skipped <n>]`); process.exit(2); };
  const file = args[0];
  if (!file || file.startsWith("--")) usage("report file argument is required");
  const baselineFile = opt("--baseline");
  if (!baselineFile) usage("--baseline is required (the gate never runs without a policy)");
  let policy;
  try { policy = parseBaselinePolicy(JSON.parse(fs.readFileSync(baselineFile, "utf8"))); } catch (e) { usage(`baseline rejected - ${e.message}`); }
  let minTests = policy.minTests;
  const cliMin = opt("--min-tests");
  if (cliMin !== undefined) {
    const n = parseIntStrict(cliMin);
    if (!isPositiveInteger(n)) usage(`--min-tests must be a positive integer, got "${cliMin}"`);
    minTests = Math.max(minTests, n); // a CLI value can raise, never lower, the policy
  }
  const cliSkip = opt("--max-skipped");
  const maxSkipped = cliSkip === undefined ? 0 : parseIntStrict(cliSkip);
  if (!isNonNegativeInteger(maxSkipped)) usage(`--max-skipped must be a non-negative integer, got "${cliSkip}"`);
  let report = null;
  try { report = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { report = null; }
  const r = evaluateJestReport(report, { baseline: policy.knownFailures, minTests, maxSkipped });
  console.log(`jest gate: ${r.ok ? "PASS" : "FAIL"}${r.total != null ? ` - ${r.passed}/${r.total} passed, ${r.failed} failed (allowlisted baseline: ${policy.knownFailures.length}, minimum ${minTests}), skipped ${r.skipped}` : ""}`);
  for (const p of r.problems) console.log("  - " + p);
  process.exit(r.ok ? 0 : 1);
}

module.exports = { evaluateJestReport, validateMinTests, parseBaselinePolicy, parseIntStrict };
