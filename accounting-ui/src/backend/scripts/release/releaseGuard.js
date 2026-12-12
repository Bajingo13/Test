// C2.5-3D release authorization guard (replaces the label-based checkControlsChange.js).
//
// WHAT CODE CAN AND CANNOT ENFORCE
//   A pull_request workflow runs the PROPOSED copy of the workflow file, so no
//   script can stop a PR from editing the workflow itself. Integrity of the
//   controls therefore rests on GitHub settings: a ruleset on main (required PR,
//   required `release-gate` check, no bypass, no force push) plus independent
//   CODEOWNERS / environment review. This guard narrows what is left:
//     - on a PR it runs from the trusted BASE commit (the workflow extracts the
//       base's scripts/release/ directory) and evaluates the head against the
//       BASE policy, so a PR cannot rewrite the guard or policy that judges it;
//     - nothing is authorized by labels: a control change needs a per-run
//       approval in the GitHub Environment "release-controls" (bound to the
//       exact run, so a new push needs a new approval), and the approval job
//       refuses to pass when that environment has no required reviewers;
//     - on a push to main it trusts nothing in the push itself: the commit must
//       be the merge result of a pull request whose head has the SAME tree and a
//       successful release-gate (and a successful "controls approval" when the
//       change touched controls). A direct push fails, so Railway "Wait for CI"
//       never deploys it. Migration releases always fail here: they are deployed
//       only through the supervised migration procedure.
//
// Subcommands (exit 0 pass, 1 fail, 2 usage):
//   pr       --base <sha> --head <sha> --trusted-source base|head
//   push     --before <sha> --sha <sha> --ref <ref> --repo <owner/name> --run-id <id>
//   approval --repo <owner/name> --run-id <id> --pr-author <login>
//   gate     (reads NEEDS / EVENT / APPROVAL_REQUIRED from the environment)
// Reads GITHUB_TOKEN from the environment (never printed). Writes
// approval_required=true|false to $GITHUB_OUTPUT for "pr" and "push".
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { parseBaselinePolicy } = require("./checkJestResults");
const { compareMigrationSets, loadSet } = require("./migrationDiff");

const BASELINE_PATH = "accounting-ui/src/backend/scripts/release/test-baseline.json";
const POLICY_FILE = path.join(__dirname, "release-policy.json");
const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = "0".repeat(40);
const REQUIRED_JOBS = ["backend-tests", "frontend-build", "secret-scan", "migration-diff", "controls-guard"];
const APPROVAL_JOB = "controls-approval";

// ---------------------------------------------------------------- policy
function parsePolicy(obj) {
  const fail = (m) => { throw new Error(`invalid release policy: ${m}`); };
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) fail("must be a JSON object");
  for (const k of ["approvalEnvironment", "headCheckName", "approvalCheckName"]) {
    if (typeof obj[k] !== "string" || !obj[k].trim()) fail(`${k} must be a non-empty string`);
  }
  if (typeof obj.requireIndependentApproval !== "boolean") fail("requireIndependentApproval must be true or false");
  const cp = obj.controlPaths;
  if (!Array.isArray(cp) || cp.length === 0) fail("controlPaths must be a non-empty array");
  for (const p of cp) {
    if (typeof p !== "string" || !p.trim() || p.startsWith("/") || p.includes("..") || p.includes("\\") || p.includes("*")) fail(`bad control path ${JSON.stringify(p)}`);
  }
  const pr = obj.protectedRegions;
  if (!Array.isArray(pr)) fail("protectedRegions must be an array");
  for (const r of pr) {
    if (!r || typeof r.file !== "string" || !r.file.trim() || typeof r.startMarker !== "string" || !r.startMarker.trim()) fail("each protected region needs file and startMarker");
  }
  return Object.freeze({
    approvalEnvironment: obj.approvalEnvironment,
    requireIndependentApproval: obj.requireIndependentApproval,
    headCheckName: obj.headCheckName,
    approvalCheckName: obj.approvalCheckName,
    controlPaths: Object.freeze([...cp]),
    protectedRegions: Object.freeze(pr.map((r) => Object.freeze({ file: r.file, startMarker: r.startMarker }))),
  });
}
const loadPolicy = (file = POLICY_FILE) => parsePolicy(JSON.parse(fs.readFileSync(file, "utf8")));

function matchControlPaths(files, policy) {
  return files.filter((f) => policy.controlPaths.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)));
}

// The protected region runs from the LAST occurrence of the marker to the end of file.
function extractRegion(text, marker) {
  if (text == null) return null;
  const i = text.lastIndexOf(marker);
  return i < 0 ? null : text.slice(i);
}
function regionChanged(baseText, headText, marker) {
  if (baseText == null && headText == null) return false;
  const b = extractRegion(baseText, marker);
  const h = extractRegion(headText, marker);
  if (h === null) return true; // marker or file removed: the protection itself was weakened
  return b !== h;
}

// ---------------------------------------------------------------- baseline (F4)
function compareBaselines(baseObj, headObj) {
  const out = { weakened: false, invalid: false, baseInvalid: false, reasons: [], added: [], firstIntroduction: false };
  let head;
  try { head = parseBaselinePolicy(headObj); } catch (e) { return { ...out, invalid: true, weakened: true, reasons: [`HEAD ${e.message}`] }; }
  if (baseObj == null) return { ...out, firstIntroduction: true, added: head.knownFailures };
  let base;
  try { base = parseBaselinePolicy(baseObj); } catch (e) { return { ...out, baseInvalid: true, weakened: true, reasons: [`BASE ${e.message}`] }; }
  const before = new Set(base.knownFailures);
  const added = head.knownFailures.filter((k) => !before.has(k));
  const reasons = [];
  if (added.length) reasons.push(`${added.length} known failure(s) added: ${added.join(" | ")}`);
  if (head.minTests < base.minTests) reasons.push(`minTests lowered ${base.minTests} -> ${head.minTests}`);
  return { ...out, weakened: reasons.length > 0, reasons, added };
}

// ---------------------------------------------------------------- pure decisions
function evaluateChange({ changedFiles, regionChanges = [], baseline, migration, trustedSource, policy }) {
  const problems = [];
  const reasons = [];
  if (baseline.invalid) problems.push(`test baseline rejected: ${baseline.reasons.join("; ")}`);
  if (baseline.baseInvalid) problems.push(`trusted base test baseline is malformed: ${baseline.reasons.join("; ")}`);
  if (!migration || migration.error) problems.push(`migration classification failed: ${migration ? migration.error : "missing"}`);
  else if (migration.class === "D") problems.push(`dangerous migration change (removed ${migration.removed.length}, changed ${migration.changed.length}, reordered ${migration.reordered}, duplicates ${migration.duplicates.length}) - never releasable`);
  const controls = matchControlPaths(changedFiles, policy);
  if (controls.length) reasons.push(`release-control files changed: ${controls.join(", ")}`);
  if (regionChanges.length) reasons.push(`protected region changed: ${regionChanges.join(", ")}`);
  if (migration && migration.class === "M") reasons.push(`adds ${migration.added.length} migration(s): ${migration.added.join(", ")}`);
  if (baseline.weakened && !baseline.invalid && !baseline.baseInvalid) reasons.push(`test baseline weakened: ${baseline.reasons.join("; ")}`);
  if (trustedSource !== "base") reasons.push("bootstrap: the base commit has no guard, so the guard and policy that ran come from the proposed change itself - a reviewer must verify them");
  return { ok: problems.length === 0, approvalRequired: reasons.length > 0, reasons, problems, controls, regionChanges, migrationClass: migration && migration.class };
}

// Latest check run with this name, excluding the current workflow run's own check suite.
function latestCheck(checkRuns, name, excludeSuiteId) {
  const runs = (checkRuns || []).filter((c) => c && c.name === name && !(excludeSuiteId != null && c.check_suite && c.check_suite.id === excludeSuiteId));
  if (!runs.length) return null;
  return runs.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
}
const succeeded = (c) => !!c && c.status === "completed" && c.conclusion === "success";

function evaluatePush({ ref, before, sha, change, prs, shaTree, prHeadTree, headCheckRuns, excludeSuiteId, policy }) {
  const problems = [...change.problems];
  if (ref !== "refs/heads/main") problems.push(`ref ${ref} is not refs/heads/main`);
  if (!SHA_RE.test(String(sha))) problems.push("commit sha is malformed");
  if (!SHA_RE.test(String(before)) || before === ZERO_SHA) problems.push("no trustworthy previous main commit (branch created or history rewritten) - not trusted");
  if (change.migrationClass === "M") problems.push("migration release: automatic deployment is blocked - run the supervised migration procedure (verified backup, migration step, then a recorded manual deploy)");
  const pr = (prs || []).find((p) => p && p.merged_at && p.base && p.base.ref === "main" && p.merge_commit_sha === sha);
  if (!pr) {
    problems.push("this commit was not produced by merging a pull request into main (direct push or bypass) - not trusted");
    return { ok: false, problems, pr: null };
  }
  if (!shaTree || !prHeadTree || shaTree !== prHeadTree) problems.push(`main tree differs from the validated head of PR #${pr.number} (branch was not up to date, or the merge altered the content)`);
  const gate = latestCheck(headCheckRuns, policy.headCheckName, excludeSuiteId);
  if (!succeeded(gate)) problems.push(`PR #${pr.number} head ${pr.head && pr.head.sha} has no successful '${policy.headCheckName}' as its latest result`);
  if (change.approvalRequired) {
    const appr = latestCheck(headCheckRuns, policy.approvalCheckName, excludeSuiteId);
    if (!succeeded(appr)) problems.push(`release-control change reached main without a successful '${policy.approvalCheckName}' on PR #${pr.number} head`);
  }
  return { ok: problems.length === 0, problems, pr: pr.number };
}

function evaluateEnvironment(env, policy) {
  const problems = [];
  if (!env) return { ok: false, problems: [`GitHub Environment '${policy.approvalEnvironment}' does not exist - approval cannot be trusted`] };
  const rr = (env.protection_rules || []).find((r) => r && r.type === "required_reviewers");
  if (!rr || !Array.isArray(rr.reviewers) || rr.reviewers.length === 0) problems.push(`Environment '${policy.approvalEnvironment}' has no required reviewers - a job using it runs WITHOUT approval`);
  if (policy.requireIndependentApproval && (!rr || rr.prevent_self_review !== true)) problems.push(`Environment '${policy.approvalEnvironment}' must have "Prevent self-review" enabled (policy requires independent approval)`);
  return { ok: problems.length === 0, problems, reviewers: rr && Array.isArray(rr.reviewers) ? rr.reviewers.map((r) => (r.reviewer && (r.reviewer.login || r.reviewer.slug || r.reviewer.name)) || r.type) : [] };
}

function evaluateApprovals(approvals, { prAuthor, policy }) {
  const problems = [];
  const relevant = (Array.isArray(approvals) ? approvals : []).filter((a) => a && (a.environments || []).some((e) => e && e.name === policy.approvalEnvironment));
  if (relevant.some((a) => a.state === "rejected")) problems.push("a reviewer rejected this run");
  const approved = relevant.filter((a) => a.state === "approved" && a.user && a.user.login);
  if (!approved.length) problems.push(`no recorded approval for '${policy.approvalEnvironment}' on this run`);
  const independent = approved.filter((a) => String(a.user.login).toLowerCase() !== String(prAuthor || "").toLowerCase());
  if (policy.requireIndependentApproval && !independent.length) problems.push(`no approval by someone other than the PR author (${prAuthor})`);
  return { ok: problems.length === 0, problems, approvers: approved.map((a) => a.user.login), selfApproved: approved.length > 0 && independent.length === 0 };
}

function evaluateFinalGate(needs, { event, approvalRequired }) {
  const problems = [];
  if (!needs || typeof needs !== "object") return { ok: false, problems: ["job results unavailable"] };
  for (const k of REQUIRED_JOBS) {
    const r = needs[k] && needs[k].result;
    if (r !== "success") problems.push(`${k}=${r || "missing"}`);
  }
  if (needs["controls-guard"] && needs["controls-guard"].result === "success" && approvalRequired !== "true" && approvalRequired !== "false") problems.push(`controls-guard produced no valid approval decision (${JSON.stringify(approvalRequired)})`);
  const expected = event === "pull_request" && approvalRequired === "true" ? "success" : "skipped";
  const got = needs[APPROVAL_JOB] && needs[APPROVAL_JOB].result;
  if (got !== expected) problems.push(`${APPROVAL_JOB}=${got || "missing"} (expected ${expected})`);
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------- git / API plumbing
function makeGit(cwd) {
  const run = (args) => execFileSync("git", args, { cwd, maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] }).toString();
  return {
    run,
    commit: (ref) => run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim(),
    tree: (ref) => run(["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]).trim(),
    show: (ref, file) => { try { return run(["show", `${ref}:${file}`]); } catch (e) { return null; } },
    // --no-renames: a rename must show BOTH the old and the new path, so moving a control file out of a protected path is still a control change
    changed: (a, b) => run(["diff", "--no-renames", "--name-only", a, b]).split("\n").map((s) => s.trim()).filter(Boolean),
    fetchPrHead: (n) => run(["fetch", "--no-tags", "--quiet", "origin", `+refs/pull/${Number(n)}/head:refs/release-guard/pr-${Number(n)}`]),
  };
}

function analyzeRange({ base, head, git, cwd, policy, trustedSource }) {
  for (const [n, r] of [["base", base], ["head", head]]) {
    try { git.commit(r); } catch (e) { return evaluateChange({ changedFiles: [], baseline: { invalid: true, reasons: [`${n} ref ${r} not found`] }, migration: { error: "refs unavailable" }, trustedSource, policy }); }
  }
  const changedFiles = git.changed(base, head);
  const regionChanges = policy.protectedRegions
    .filter((r) => changedFiles.includes(r.file) && regionChanged(git.show(base, r.file), git.show(head, r.file), r.startMarker))
    .map((r) => r.file);
  const parse = (txt) => { if (txt == null) return null; try { return JSON.parse(txt); } catch (e) { return { unparsable: true }; } };
  const baseline = compareBaselines(parse(git.show(base, BASELINE_PATH)), parse(git.show(head, BASELINE_PATH)));
  let migration;
  try { migration = compareMigrationSets(loadSet(base, { cwd }), loadSet(head, { cwd })); } catch (e) { migration = { error: e.message.split("\n")[0] }; }
  return evaluateChange({ changedFiles, regionChanges, baseline, migration, trustedSource, policy });
}

// GITHUB_API_URL is set by the Actions runner itself (https://api.github.com on github.com).
async function githubApi(pathname, { token, fetchImpl = globalThis.fetch, baseUrl = process.env.GITHUB_API_URL || "https://api.github.com" } = {}) {
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}${pathname}`, {
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "astreablue-release-guard", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${pathname.split("?")[0]} -> HTTP ${res.status}`);
  return res.json();
}

async function runPr({ base, head, trustedSource }, { git, cwd, policy }) {
  if (!SHA_RE.test(String(base)) || !SHA_RE.test(String(head))) return { ok: false, approvalRequired: true, problems: ["base/head must be full commit SHAs"], reasons: [] };
  if (trustedSource !== "base" && trustedSource !== "head") return { ok: false, approvalRequired: true, problems: ["--trusted-source must be base or head"], reasons: [] };
  return analyzeRange({ base, head, git, cwd, policy, trustedSource });
}

async function runPush({ before, sha, ref, repo, runId }, { git, cwd, policy, api }) {
  const change = SHA_RE.test(String(before)) && before !== ZERO_SHA
    ? analyzeRange({ base: before, head: sha, git, cwd, policy, trustedSource: "base" })
    : { problems: [], approvalRequired: true, reasons: [], migrationClass: null };
  let prs = [];
  let shaTree = null;
  let prHeadTree = null;
  let headCheckRuns = [];
  let excludeSuiteId = null;
  const apiProblems = [];
  try {
    prs = (await api(`/repos/${repo}/commits/${sha}/pulls`)) || [];
    const pr = prs.find((p) => p && p.merged_at && p.base && p.base.ref === "main" && p.merge_commit_sha === sha);
    if (pr) {
      git.fetchPrHead(pr.number);
      shaTree = git.tree(sha);
      prHeadTree = git.tree(pr.head.sha);
      const cr = await api(`/repos/${repo}/commits/${pr.head.sha}/check-runs?filter=all&per_page=100`);
      headCheckRuns = (cr && cr.check_runs) || [];
      if (runId) {
        const run = await api(`/repos/${repo}/actions/runs/${Number(runId)}`);
        excludeSuiteId = run && run.check_suite_id != null ? run.check_suite_id : null;
      }
    }
  } catch (e) {
    apiProblems.push(`could not verify the merge provenance: ${e.message}`);
  }
  const r = evaluatePush({ ref, before, sha, change, prs, shaTree, prHeadTree, headCheckRuns, excludeSuiteId, policy });
  return { ...r, ok: r.ok && apiProblems.length === 0, problems: [...r.problems, ...apiProblems], approvalRequired: change.approvalRequired, reasons: change.reasons };
}

async function runApproval({ repo, runId, prAuthor }, { policy, api }) {
  const problems = [];
  let env = null;
  let approvals = null;
  try {
    env = await api(`/repos/${repo}/environments/${encodeURIComponent(policy.approvalEnvironment)}`);
    approvals = await api(`/repos/${repo}/actions/runs/${Number(runId)}/approvals`);
  } catch (e) {
    problems.push(`could not read the approval record: ${e.message}`);
  }
  const e = evaluateEnvironment(env, policy);
  const a = evaluateApprovals(approvals, { prAuthor, policy });
  return { ok: problems.length === 0 && e.ok && a.ok, problems: [...problems, ...e.problems, ...a.problems], approvers: a.approvers, selfApproved: a.selfApproved, reviewers: e.reviewers };
}

// ---------------------------------------------------------------- CLI
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) { out[argv[i].slice(2)] = argv[i + 1] === undefined ? "" : argv[i + 1]; i += 1; } else out._.push(argv[i]);
  }
  return out;
}

function emit(key, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}

async function main(argv) {
  const a = parseArgs(argv);
  const cmd = a._[0];
  const cwd = process.cwd();
  let policy;
  try { policy = loadPolicy(); } catch (e) { console.log(`release guard: FAIL - ${e.message}`); return 1; }
  const token = process.env.GITHUB_TOKEN || "";
  const api = (p) => githubApi(p, { token });
  let r;
  if (cmd === "pr") {
    r = await runPr({ base: a.base, head: a.head, trustedSource: a["trusted-source"] }, { git: makeGit(cwd), cwd, policy });
    emit("approval_required", r.ok ? String(r.approvalRequired) : "true");
  } else if (cmd === "push") {
    r = await runPush({ before: a.before, sha: a.sha, ref: a.ref, repo: a.repo, runId: a["run-id"] }, { git: makeGit(cwd), cwd, policy, api });
    emit("approval_required", "false"); // approval is verified on the PR head, never re-requested after merge
  } else if (cmd === "approval") {
    r = await runApproval({ repo: a.repo, runId: a["run-id"], prAuthor: a["pr-author"] }, { policy, api });
  } else if (cmd === "gate") {
    let needs = null;
    try { needs = JSON.parse(process.env.NEEDS || "null"); } catch (e) { needs = null; }
    r = evaluateFinalGate(needs, { event: process.env.EVENT, approvalRequired: process.env.APPROVAL_REQUIRED });
  } else {
    console.error("usage: releaseGuard.js pr|push|approval|gate [options]");
    return 2;
  }
  console.log(`release guard ${cmd}: ${r.ok ? "PASS" : "FAIL"}${r.approvalRequired != null && cmd === "pr" ? ` (approval required: ${r.ok ? r.approvalRequired : "n/a"})` : ""}`);
  for (const x of r.reasons || []) console.log("  approval reason: " + x);
  for (const p of r.problems || []) console.log("  - " + p);
  if (r.approvers) console.log(`  approved by: ${r.approvers.join(", ") || "nobody"}${r.selfApproved ? " (PR author self-approval - owner bootstrap only, not independent review)" : ""}`);
  summary([`### release guard \`${cmd}\`: ${r.ok ? "PASS" : "FAIL"}`, ...(r.reasons || []).map((x) => `- approval reason: ${x}`), ...(r.problems || []).map((p) => `- **${p}**`), ...(r.approvers ? [`- approved by: ${r.approvers.join(", ") || "nobody"}${r.selfApproved ? " (self-approval)" : ""}`] : [])]);
  return r.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.log(`release guard: FAIL - ${e.message}`); process.exit(1); });
}

module.exports = {
  parsePolicy, loadPolicy, matchControlPaths, extractRegion, regionChanged, compareBaselines,
  evaluateChange, evaluatePush, evaluateEnvironment, evaluateApprovals, evaluateFinalGate, latestCheck,
  makeGit, analyzeRange, runPr, runPush, runApproval, githubApi, main, REQUIRED_JOBS, APPROVAL_JOB, BASELINE_PATH,
};
