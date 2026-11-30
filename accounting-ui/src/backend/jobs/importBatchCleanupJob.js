// Phase 5A.1: hourly expiry of abandoned transaction-import previews, on the
// same in-process node-cron infrastructure as recurringSchedulerJob.js (no new
// scheduler). Gated by IMPORT_BATCH_CLEANUP_ENABLED (default on).
//
// Safety does not depend on this timer: transactionImportEngine.expireStaleBatches
// locks candidates with FOR UPDATE SKIP LOCKED (a batch being confirmed holds
// its row lock and is skipped), only moves PREVIEWED / INVALID batches past
// expires_at to EXPIRED (idempotent - an expired batch is no longer a
// candidate), removes only their staged rows, and never touches a COMMITTED
// batch or any Journal Voucher. Several instances running it at once is safe.
// The confirmation itself refuses an expired preview, so a skipped or late
// run never makes an expired preview confirmable.
const cron = require("node-cron");
const Engine = require("../services/transactionImportEngine"); // Phase 5B.1: one sweep for every import type

const CRON_EXPRESSION = "23 * * * *"; // hourly, off the hour
let running = false;
let task = null;

async function runOnce() {
  if (running) return { skipped: true };
  running = true;
  try {
    let total = 0;
    // bounded batches of work per tick
    for (let i = 0; i < 20; i++) {
      const { expired } = await Engine.expireStaleBatches({ limit: 200 });
      total += expired;
      if (expired < 200) break;
    }
    if (total) console.log(`IMPORT CLEANUP: ${total} unconfirmed import preview(s) expired.`);
    return { expired: total };
  } catch (err) {
    console.error("IMPORT CLEANUP ERROR:", err && err.message);
    return { error: true };
  } finally {
    running = false;
  }
}

function start() {
  if (process.env.IMPORT_BATCH_CLEANUP_ENABLED === "false") {
    console.log("IMPORT CLEANUP: in-process cleanup disabled (IMPORT_BATCH_CLEANUP_ENABLED=false).");
    return;
  }
  if (task) return;
  task = cron.schedule(CRON_EXPRESSION, () => { runOnce(); });
  console.log(`IMPORT CLEANUP: hourly expiry of unconfirmed import previews started (${CRON_EXPRESSION}).`);
}

function stop() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = { start, stop, runOnce };
