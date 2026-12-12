// C2.5-2W release control: decide whether a Jest run may approve a release.
//
// Reads Jest's --json report and FAILS (exit 1) unless ALL of these hold:
//   - the report exists and parses (a crashed / interrupted run fails);
//   - no suite failed to run (testExecError / a suite with zero results);
//   - no suite failed outside its tests (hook error) unless allowlisted as "<file> :: (suite)";
//   - every failed test is listed in the known-baseline allowlist, matched by
//     "<suite file name> :: <full test name>";
//   - every allowlisted test still exists in the run (a stale allowlist fails);
//   - at least --min-tests tests ran and none are "pending"/"todo" beyond --max-skipped.
// Exit 0 = the run may approve a release. Exit 2 = usage.
//
// Usage: node checkJestResults.js <jest-report.json> --baseline <baseline.json> --min-tests <n> [--max-skipped <n>]
const fs = require("fs");
const path = require("path");

function evaluateJestReport(report, { baseline = [], minTests = 1, maxSkipped = 0 } = {}) {
  const problems = [];
  if (!report || !Array.isArray(report.testResults)) return { ok: false, problems: ["report missing or unreadable"] };
  const allow = new Set(baseline);
  const seen = new Set();
  const unexpected = [];
  let skipped = 0;
  for (const s of report.testResults) {
    const file = path.basename(String(s.name || s.testFilePath || "?"));
    if (s.testExecError || (s.status === "failed" && (!s.assertionResults || s.assertionResults.length === 0))) {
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
      const key = `${file} :: ${a.fullName || a.title}`;
      seen.add(key);
      if (a.status === "failed" && !allow.has(key)) unexpected.push(key);
      if (a.status === "pending" || a.status === "todo" || a.status === "skipped") skipped += 1;
    }
  }
  if (unexpected.length) problems.push(`${unexpected.length} unexpected failure(s): ${unexpected.slice(0, 10).join(" | ")}`);
  const stale = [...allow].filter((k) => !seen.has(k));
  if (stale.length) problems.push(`baseline entries not found in this run (stale allowlist or suite missing): ${stale.join(" | ")}`);
  const total = Number(report.numTotalTests || 0);
  if (total < minTests) problems.push(`only ${total} tests ran (minimum ${minTests}) - incomplete run`);
  if (skipped > maxSkipped) problems.push(`${skipped} skipped/pending tests (maximum ${maxSkipped})`);
  return { ok: problems.length === 0, problems, total, passed: Number(report.numPassedTests || 0), failed: Number(report.numFailedTests || 0), unexpected, skipped };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const file = args[0];
  if (!file || file.startsWith("--")) { console.error("usage: checkJestResults.js <report.json> --baseline <file> --min-tests <n> [--max-skipped <n>]"); process.exit(2); }
  let report = null;
  try { report = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { report = null; }
  const baselineFile = opt("--baseline", null);
  const baseline = baselineFile ? JSON.parse(fs.readFileSync(baselineFile, "utf8")).knownFailures || [] : [];
  const r = evaluateJestReport(report, { baseline, minTests: Number(opt("--min-tests", 1)), maxSkipped: Number(opt("--max-skipped", 0)) });
  console.log(`jest gate: ${r.ok ? "PASS" : "FAIL"}${r.total != null ? ` - ${r.passed}/${r.total} passed, ${r.failed} failed (allowlisted baseline: ${baseline.length}), skipped ${r.skipped}` : ""}`);
  for (const p of r.problems) console.log("  - " + p);
  process.exit(r.ok ? 0 : 1);
}

module.exports = { evaluateJestReport };
