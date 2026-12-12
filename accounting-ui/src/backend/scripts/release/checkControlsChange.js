// C2.5-2W release control: the release controls themselves cannot be weakened
// silently.
//
// Compares BASE and HEAD refs and FAILS (exit 1) when:
//   - test-baseline.json gained known failures or lowered minTests
//     (unless the PR carries the "baseline-change" label), or
//   - any release-control file changed (workflows, release scripts, the
//     migration runner / startup mode) without the "release-controls-change"
//     label.
// A label is a visible, reviewable decision; required code-owner review on
// these paths is the real protection (a PR runs its own copy of the workflow).
// Exit 0 = ok, 2 = usage/git error.
//
// Usage: node checkControlsChange.js <baseRef> <headRef> [--labels "a,b"]
const { execFileSync } = require("child_process");

const BASELINE = "accounting-ui/src/backend/scripts/release/test-baseline.json";
const CONTROL_PATHS = [
  ".github/workflows/",
  "accounting-ui/src/backend/scripts/release/",
  "accounting-ui/src/backend/scripts/runMigrations.js",
  "accounting-ui/src/backend/scripts/startupMigrationMode.js",
  "accounting-ui/src/backend/scripts/migrationOrder.js",
];

// Pure: base/head baseline objects (base may be null when the file is new).
function compareBaselines(base, head) {
  if (!head) return { weakened: true, reasons: ["test-baseline.json missing on HEAD"] };
  if (!base) return { weakened: false, reasons: [], added: head.knownFailures || [], firstIntroduction: true };
  const before = new Set(base.knownFailures || []);
  const added = (head.knownFailures || []).filter((k) => !before.has(k));
  const reasons = [];
  if (added.length) reasons.push(`${added.length} known failure(s) added: ${added.join(" | ")}`);
  if (Number(head.minTests) < Number(base.minTests)) reasons.push(`minTests lowered ${base.minTests} -> ${head.minTests}`);
  return { weakened: reasons.length > 0, reasons, added };
}

function changedControlFiles(files) {
  return files.filter((f) => CONTROL_PATHS.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)));
}

const show = (ref, file) => { try { return JSON.parse(execFileSync("git", ["show", `${ref}:${file}`], { stdio: ["ignore", "pipe", "ignore"] }).toString()); } catch (e) { return null; } };

if (require.main === module) {
  const args = process.argv.slice(2);
  const [base, head] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--labels");
  if (!base || !head) { console.error("usage: checkControlsChange.js <baseRef> <headRef> [--labels a,b]"); process.exit(2); }
  const li = args.indexOf("--labels");
  const labels = new Set((li >= 0 ? args[li + 1] : "").split(",").map((s) => s.trim()).filter(Boolean));
  let files;
  try { files = execFileSync("git", ["diff", "--name-only", base, head]).toString().split("\n").filter(Boolean); }
  catch (e) { console.error("git diff failed:", e.message); process.exit(2); }
  const problems = [];
  const b = compareBaselines(show(base, BASELINE), show(head, BASELINE));
  if (b.weakened && !labels.has("baseline-change")) problems.push(`baseline weakened without the 'baseline-change' label: ${b.reasons.join("; ")}`);
  const controls = changedControlFiles(files);
  if (controls.length && !labels.has("release-controls-change")) problems.push(`release-control files changed without the 'release-controls-change' label: ${controls.join(", ")}`);
  console.log(`controls guard: ${problems.length ? "FAIL" : "PASS"}${b.firstIntroduction ? " (baseline introduced in this change)" : ""}`);
  for (const p of problems) console.log("  - " + p);
  process.exit(problems.length ? 1 : 0);
}

module.exports = { compareBaselines, changedControlFiles, CONTROL_PATHS };
