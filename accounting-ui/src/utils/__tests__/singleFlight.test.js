// C2.5-2H: the Void / Reverse double-click guard.
const fs = require("fs");
const path = require("path");

let createSingleFlight;
beforeAll(async () => {
  ({ createSingleFlight } = await import("../singleFlight.mjs"));
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe("createSingleFlight", () => {
  test("a double-click in the same tick runs the task once; the second call is ignored", async () => {
    const f = createSingleFlight();
    const d = deferred();
    const task = jest.fn(() => d.promise);
    const first = f.run(task);
    const second = f.run(task);
    expect(second).toBeNull();
    expect(f.busy).toBe(true);
    d.resolve("done");
    await expect(first).resolves.toBe("done");
    expect(task).toHaveBeenCalledTimes(1);
    expect(f.busy).toBe(false);
  });

  test("ten rapid clicks still send one request", async () => {
    const f = createSingleFlight();
    const d = deferred();
    const task = jest.fn(() => d.promise);
    const results = Array.from({ length: 10 }, () => f.run(task));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    d.resolve();
    await results[0];
    expect(task).toHaveBeenCalledTimes(1);
  });

  test("after the request finishes (or fails) a new, deliberate action is allowed", async () => {
    const f = createSingleFlight();
    const failing = jest.fn(async () => { throw new Error("network"); });
    await expect(f.run(failing)).rejects.toThrow("network");
    expect(f.busy).toBe(false);
    const ok = jest.fn(async () => "retried");
    await expect(f.run(ok)).resolves.toBe("retried");
    expect(ok).toHaveBeenCalledTimes(1);
  });

  test("a task that throws synchronously still releases the guard", async () => {
    const f = createSingleFlight();
    await expect(f.run(() => { throw new Error("sync"); })).rejects.toThrow("sync");
    expect(f.busy).toBe(false);
  });

  test("separate guards are independent", async () => {
    const a = createSingleFlight();
    const b = createSingleFlight();
    const d = deferred();
    a.run(() => d.promise);
    expect(b.run(async () => 1)).not.toBeNull();
    d.resolve();
  });
});

describe("wiring (static)", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
  test("transaction Void / Reverse submits through the guard", () => {
    const src = read("pages/TRANSACTIONS/TransactionFormLayout.jsx");
    expect(src).toMatch(/import \{ createSingleFlight \} from "\.\.\/\.\.\/utils\/singleFlight\.mjs";/);
    expect(src).toMatch(/function submitCancelVoid\(\) \{\s*return cancelVoidFlight\.current\.run\(runCancelVoid\);\s*\}/);
    expect(src).toMatch(/onClick=\{submitCancelVoid\}/);
  });
  test("FX revaluation Reverse submits through the guard", () => {
    const src = read("pages/REPORTS/FxRevaluation.jsx");
    expect(src).toMatch(/function doReverse\(\) \{\s*return reverseFlight\.current\.run\(runReverse\);\s*\}/);
    expect(src).toMatch(/onClick=\{doReverse\}/);
  });
});
