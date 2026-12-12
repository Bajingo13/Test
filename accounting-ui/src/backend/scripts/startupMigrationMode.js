// C2.5-2W: how server startup treats database migrations.
//
//   apply   (default; STARTUP_MIGRATIONS unset)  - unchanged behaviour: apply every
//           pending migration, refuse to boot if one fails.
//   verify  - read-only: compare the ledger with MIGRATION_ORDER; boot only if the
//           state is EXACTLY compatible (ledger present, 0 pending, 0 unexpected,
//           0 checksum mismatch), within STARTUP_MIGRATIONS_VERIFY_TIMEOUT_MS
//           (default 30 s); never applies anything. A release that needs
//           migrations must then run them as a separate, supervised step
//           (node scripts/runMigrations.js) after a verified backup.
//   skip    - do not touch or inspect the schema (same as the legacy
//           SKIP_STARTUP_MIGRATIONS=1, which keeps working and wins).
// Any other value refuses to boot (fail closed) - a typo must not silently
// fall back to "apply".
function resolveStartupMigrationMode(env = process.env) {
  if (env.SKIP_STARTUP_MIGRATIONS === "1") return "skip";
  const raw = env.STARTUP_MIGRATIONS;
  const v = raw == null ? "" : String(raw).trim().toLowerCase();
  if (v === "" || v === "apply") return "apply";
  if (v === "verify" || v === "skip") return v;
  throw new Error("STARTUP_MIGRATIONS must be one of apply, verify, skip - refusing to boot");
}

module.exports = { resolveStartupMigrationMode };
