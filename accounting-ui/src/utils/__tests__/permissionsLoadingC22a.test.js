// Phase C2.2a - permission state fails closed while unknown.
// Source guards for the shared usePermissions hook and the two consumers that
// treated "loading" as "allowed" for a privileged action. The behaviour is
// exercised end-to-end by the C2.2a browser probe (slow / failed / denied /
// authorized permissions, direct links, rapid route switching, permission
// change + refetch, multi-company and branch-limited users); the server
// remains the authority (authorizePermission on every route).
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const hook = read("hooks/usePermissions.js");
const printModal = read("components/TransactionPrintOptionsModal.jsx");
const importPage = read("pages/TRANSACTIONS/TransactionImport.jsx");

describe("usePermissions (Phase C2.2a)", () => {
  test("explicit status: loading | ready | error", () => {
    expect(hook).toMatch(/useState\(\{ status: "loading", permissions: null, roleCode: null, error: "" \}\)/);
    expect(hook).toMatch(/setState\(\{ status: "ready", permissions: map, roleCode: data\.user\?\.roleCode \|\| null, error: "" \}\)/);
    expect((hook.match(/status: "error"/g) || []).length).toBe(2); // HTTP failure + network failure
  });
  test("can() grants nothing unless permissions are known (no fail-open while loading or after a failure)", () => {
    expect(hook).toMatch(/if \(state\.status !== "ready" \|\| !state\.permissions\) return false;/);
    expect(hook).not.toMatch(/return true; \/\/ fail-open/);
    // Super Admin only once the role is actually known
    const canBody = hook.slice(hook.indexOf("function can("), hook.indexOf("return { can"));
    expect(canBody.indexOf('state.status !== "ready"')).toBeLessThan(canBody.indexOf('"SUPER_ADMIN"'));
  });
  test("same return shape plus status / error / refetch; loading only while in flight", () => {
    expect(hook).toMatch(/return \{ can, loading: state\.status === "loading", status: state\.status, error: state\.error, roleCode: state\.roleCode, refetch \};/);
    expect(hook).toMatch(/const refetch = useCallback\(\(\) => setAttempt\(\(n\) => n \+ 1\), \[\]\);/);
    expect(hook).toMatch(/\}, \[attempt\]\);/);
  });
});

describe("consumers (Phase C2.2a)", () => {
  test("print options are offered only once permissions are known", () => {
    expect(printModal).toMatch(/const allowed = can\(config\.moduleKey, option\.requiredPermissionAction\);/);
    expect(printModal).not.toMatch(/permsLoading \|\| can\(/);
  });
  test("import page: loading, an access error with retry, then denial / form - history only when allowed", () => {
    expect(importPage).toMatch(/if \(permsLoading\) return /);
    expect(importPage).toMatch(/if \(permStatus === "error"\) \{/);
    expect(importPage).toMatch(/onClick=\{refetchPermissions\}>Retry<\/button>/);
    expect(importPage).toMatch(/const allowed = can\("TRANSACTIONS\.IMPORT", "CREATE"\) && can\(T\.moduleKey, "CREATE"\);/);
    expect(importPage).toMatch(/if \(allowed && companyId\) loadHistory\(\);/);
  });
});
