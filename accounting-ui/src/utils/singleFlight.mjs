// C2.5-2H: one-at-a-time guard for irreversible actions (Void / Reverse).
//
// React state (`disabled={busy}`) only blocks a second click after the next
// render; two invocations in the same tick (double-click, Enter + click, a
// re-dispatched handler) would both read the old state and both submit.
// This guard is synchronous: while a run is in flight every further run()
// returns null without calling its task. The server still refuses
// duplicates on its own (row lock + already-reversed check); this only keeps
// a double-click from producing a confusing second request and error.
export function createSingleFlight() {
  let inFlight = null;
  return {
    get busy() {
      return inFlight !== null;
    },
    run(task) {
      if (inFlight) return null;
      const p = (async () => task())();
      inFlight = p;
      const clear = () => {
        if (inFlight === p) inFlight = null;
      };
      p.then(clear, clear);
      return p;
    },
  };
}
