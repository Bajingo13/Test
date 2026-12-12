// C2.5-2W: READ-ONLY production backup monitor (queries only; never creates,
// restores or deletes anything).
//
// Fails (exit 1) when, for any watched volume instance:
//   - the newest backup is older than --max-age-hours (default 26), or
//   - there is no backup at all, or
//   - (with --require-schedule) no DAILY backup schedule is configured.
// Exit 2 = usage / API error. Exit 0 = all volumes healthy.
//
// Usage:
//   RAILWAY_API_TOKEN=<token> node railwayBackupCheck.js <volumeInstanceId>[=label] ... [--max-age-hours 26] [--require-schedule]
//   node railwayBackupCheck.js --via-cli <volumeInstanceId>[=label] ...   (uses the logged-in `railway` CLI)
// The token is read from the environment only and never printed.
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const QUERY = `query($id: String!) {
  backups: volumeInstanceBackupList(volumeInstanceId: $id) { id name createdAt expiresAt referencedMB }
  schedules: volumeInstanceBackupScheduleList(volumeInstanceId: $id) { id kind cron }
}`;

// Pure evaluation (unit-testable). now: epoch ms.
function evaluateVolume({ label, backups, schedules }, { now, maxAgeHours, requireSchedule }) {
  const problems = [];
  const sorted = [...(backups || [])].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const newest = sorted[0] || null;
  const ageHours = newest ? (now - Date.parse(newest.createdAt)) / 3.6e6 : null;
  if (!newest) problems.push("no backup exists");
  else if (ageHours > maxAgeHours) problems.push(`newest backup is ${ageHours.toFixed(1)} h old (limit ${maxAgeHours} h)`);
  const daily = (schedules || []).some((s) => String(s.kind).toUpperCase() === "DAILY");
  if (requireSchedule && !daily) problems.push("no DAILY backup schedule");
  return { label, ok: problems.length === 0, problems, newest: newest && { id: newest.id, createdAt: newest.createdAt, expiresAt: newest.expiresAt || null, referencedMB: newest.referencedMB }, backupCount: sorted.length, ageHours, dailySchedule: daily };
}

async function viaToken(id) {
  const token = process.env.RAILWAY_API_TOKEN;
  if (!token) throw new Error("RAILWAY_API_TOKEN is not set");
  const res = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: QUERY, variables: { id } }),
  });
  const j = await res.json();
  if (j.errors) throw new Error("API error: " + JSON.stringify(j.errors).slice(0, 300));
  return j.data;
}

function viaCli(id) {
  const vf = path.join(os.tmpdir(), `bkcheck-${process.pid}.json`);
  fs.writeFileSync(vf, JSON.stringify({ id }));
  try {
    const out = execFileSync("railway", ["api", "-f", "-", "--variables", "@" + vf], { input: QUERY, encoding: "utf8", shell: true, stdio: ["pipe", "pipe", "ignore"] });
    const j = JSON.parse(out);
    if (j.errors) throw new Error("API error: " + JSON.stringify(j.errors).slice(0, 300));
    return j.data;
  } finally { fs.unlinkSync(vf); }
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : def; };
    const maxAgeHours = opt("--max-age-hours", 26);
    const requireSchedule = args.includes("--require-schedule");
    const useCli = args.includes("--via-cli");
    const vols = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--max-age-hours")
      .map((a) => { const [id, label] = a.split("="); return { id, label: label || id.slice(0, 8) }; });
    if (!vols.length || vols.some((v) => !/^[0-9a-f-]{36}$/.test(v.id))) { console.error("usage: railwayBackupCheck.js <volumeInstanceId>[=label] ..."); process.exit(2); }
    let failed = false;
    for (const v of vols) {
      const data = useCli ? viaCli(v.id) : await viaToken(v.id);
      const r = evaluateVolume({ label: v.label, backups: data.backups, schedules: data.schedules }, { now: Date.now(), maxAgeHours, requireSchedule });
      console.log(`${r.ok ? "OK  " : "FAIL"} ${r.label}: ${r.backupCount} backup(s), newest ${r.newest ? r.newest.createdAt + " (" + r.ageHours.toFixed(1) + " h)" : "none"}, daily schedule ${r.dailySchedule ? "yes" : "no"}${r.problems.length ? " - " + r.problems.join("; ") : ""}`);
      if (!r.ok) failed = true;
    }
    process.exit(failed ? 1 : 0);
  })().catch((e) => { console.error("backup check error:", e.message); process.exit(2); });
}

module.exports = { evaluateVolume, QUERY };
