// C2.5-2W release control: exact migration diff between two git refs.
//
// Compares scripts/migrationOrder.js (MIGRATION_ORDER) and the content of every
// listed migration file (sha256 of the file text, exactly as the startup runner
// records it in schema_migrations) between a BASE ref (what production runs)
// and a HEAD ref (the release candidate).
//
// Release classes (exit code):
//   0  C  code-only      identical migration list and identical file contents
//   3  M  migration      HEAD only APPENDS new migrations; existing ones unchanged
//   4  D  dangerous      a migration was removed, reordered, renamed or its
//                        content changed - never acceptable for a release
//   2     usage / git error
//
// Usage (repo root or anywhere inside the repo):
//   node accounting-ui/src/backend/scripts/release/migrationDiff.js <baseRef> <headRef> [--json] [--expected-json <file>]
// --expected-json writes HEAD's [{f, c}] identity list (the input format of
// MIGRATION-VERIFICATION-QUERIES.sql) to <file>.
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");

const ORDER_PATH = "accounting-ui/src/backend/scripts/migrationOrder.js";
const MIGRATIONS_DIR = "accounting-ui/src/backend/migrations";

const sha256Text = (buf) => crypto.createHash("sha256").update(buf.toString("utf8"), "utf8").digest("hex");

// Pure comparison. base/head: [{ f: filename, c: checksum }] in MIGRATION_ORDER order.
function compareMigrationSets(base, head) {
  const baseNames = base.map((x) => x.f);
  const headNames = head.map((x) => x.f);
  const headSet = new Set(headNames);
  const baseByName = new Map(base.map((x) => [x.f, x.c]));
  const removed = baseNames.filter((f) => !headSet.has(f));
  const changed = head.filter((x) => baseByName.has(x.f) && baseByName.get(x.f) !== x.c).map((x) => x.f);
  const prefixIntact = baseNames.every((f, i) => headNames[i] === f);
  const reordered = removed.length === 0 && !prefixIntact;
  const added = headNames.slice(prefixIntact ? baseNames.length : 0).filter((f) => !baseByName.has(f));
  const duplicates = headNames.filter((f, i) => headNames.indexOf(f) !== i);
  let cls = "C";
  if (removed.length || changed.length || reordered || duplicates.length || (!prefixIntact && !removed.length)) cls = "D";
  else if (added.length) cls = "M";
  return { class: cls, baseCount: base.length, headCount: head.length, added, removed, changed, reordered, duplicates };
}

function git(args, cwd) {
  return execFileSync("git", args, { maxBuffer: 1 << 26, cwd: cwd || undefined, stdio: ["ignore", "pipe", "pipe"] });
}

function loadOrder(ref, cwd) {
  const src = git(["show", `${ref}:${ORDER_PATH}`], cwd).toString("utf8");
  const mod = { exports: {} };
  new Function("module", "exports", "require", src)(mod, mod.exports, () => ({}));
  const order = mod.exports.MIGRATION_ORDER;
  if (!Array.isArray(order)) throw new Error(`MIGRATION_ORDER not found at ${ref}`);
  return order;
}

function loadSet(ref, { cwd } = {}) {
  return loadOrder(ref, cwd).map((f) => ({ f, c: sha256Text(git(["show", `${ref}:${MIGRATIONS_DIR}/${f}`], cwd)) }));
}

const EXIT = { C: 0, M: 3, D: 4 };

if (require.main === module) {
  const args = process.argv.slice(2);
  const [baseRef, headRef] = args.filter((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--expected-json");
  if (!baseRef || !headRef) {
    console.error("usage: migrationDiff.js <baseRef> <headRef> [--json] [--expected-json <file>]");
    process.exit(2);
  }
  try {
    const base = loadSet(baseRef);
    const head = loadSet(headRef);
    const r = compareMigrationSets(base, head);
    const ej = args.indexOf("--expected-json");
    if (ej >= 0) fs.writeFileSync(args[ej + 1], JSON.stringify(head));
    if (args.includes("--json")) console.log(JSON.stringify({ baseRef, headRef, ...r }, null, 1));
    else {
      console.log(`migration diff ${baseRef} -> ${headRef}: class ${r.class} (${r.baseCount} -> ${r.headCount})`);
      if (r.added.length) console.log(`  added (${r.added.length}): ${r.added.join(", ")}`);
      if (r.removed.length) console.log(`  REMOVED: ${r.removed.join(", ")}`);
      if (r.changed.length) console.log(`  CONTENT CHANGED: ${r.changed.join(", ")}`);
      if (r.reordered) console.log("  REORDERED: existing migrations are not a prefix of the new list");
      if (r.duplicates.length) console.log(`  DUPLICATES: ${r.duplicates.join(", ")}`);
    }
    process.exit(EXIT[r.class]);
  } catch (e) {
    console.error("migrationDiff error:", e.message);
    process.exit(2);
  }
}

module.exports = { compareMigrationSets, loadSet, sha256Text, EXIT, ORDER_PATH, MIGRATIONS_DIR };
