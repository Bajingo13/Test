// Phase C2.2 - the shared header's (ActiveBranchContext) company context.
// Source guards: the header resolves its company before asking for branches
// (a multi-company user never sends the company-less request the server
// refuses), a page's company wins, replies for another company are ignored,
// another company's branches are never offered, failures are retried / fall
// back without any alert, and a different user never inherits a company.
// Exercised end-to-end by the C2.2 browser probe (multi-company admin,
// single-company admin, branch-limited accountant, Super Admin; late replies,
// injected failures, forged saved company, unsaved-change confirmations).
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "..", "context", "ActiveBranchContext.jsx"), "utf8");

describe("ActiveBranchContext company context (Phase C2.2)", () => {
  test("no branch request until the company is known; the page's company wins over the header's own", () => {
    expect(src).toMatch(/const target = requestedCompanyId \|\| \(autoReady \? autoNow\.companyId : ""\);/);
    // AB-RELEASE-04C: a user who must choose a company loads nothing until they do
    expect(src).toMatch(/const canLoad = !!requestedCompanyId \|\| \(autoReady && !autoNow\.choice\);/);
    expect(src).toMatch(/if \(!canLoad\) return undefined;/);
    expect(src).toMatch(/const qs = target \? `\?\$\{new URLSearchParams\(\{ companyId: target \}\)\}` : "";/);
  });
  test("the header's own company: saved per user (re-validated), else GET /api/companies -> lowest id only when several", () => {
    expect(src).toMatch(/const companyKey = \(userId\) => `astrea_active_company\.\$\{userId\}`;/);
    expect(src).toMatch(/\/\^\[1-9\]\\d\*\$\/\.test\(saved\)/);
    expect(src).toMatch(/fetch\(`\$\{API_URL\}\/api\/companies`/);
    // AB-RELEASE-04C: several companies -> the user chooses; never the lowest id
    expect(src).toMatch(/if \(ids\.length > 1\) choice = true;/);
    expect(src).not.toMatch(/companyId = String\(ids\[0\]\)/);
    expect(src).toMatch(/\.sort\(\(a, b\) => a - b\)/);
  });
  test("a reply for another company is ignored; the loaded company is remembered", () => {
    expect(src).toMatch(/if \(target && companyId !== String\(target\)\) return;/);
    expect(src).toMatch(/if \(userId && companyId\) writeSaved\(companyKey\(userId\), companyId\);/);
    expect(src).toMatch(/if \(!alive\) return;/);
  });
  test("another company's branches are never offered while the new list loads or after it fails", () => {
    expect(src).toMatch(/const stale = !!target && !!state\.companyId && String\(state\.companyId\) !== String\(target\);/);
    expect(src).toMatch(/ready: state\.status === "ready" && !stale,/);
    expect(src).toMatch(/branches: stale \? \[\] : state\.branches,/);
    expect(src).toMatch(/options: stale \? \[\] : options,/);
  });
  test("failures: a saved company no longer allowed is forgotten; a server / network failure is retried once; no alert", () => {
    expect(src).toMatch(/if \(!requestedCompanyId && autoNow\.fromSaved && \(status === 400 \|\| status === 403\)\) \{/);
    expect(src).toMatch(/if \(\(!status \|\| status >= 500\) && retryRef\.current\.count < 1\) \{/);
    expect(src).not.toMatch(/alert\(/);
  });
  test("a different signed-in user never inherits the previous session's company", () => {
    expect(src).toMatch(/if \(sessionRef\.current !== sessionKey\) \{\s*sessionRef\.current = sessionKey;\s*setRequestedCompanyId\(""\);/);
  });
  test("unchanged: unsaved-change confirmation, remount key, header request marker", () => {
    expect(src).toMatch(/if \(dirtyRef\.current\.size > 0\) \{\s*setPending\(String\(value\)\);/);
    expect(src).toMatch(/renderKey: \`\$\{target \|\| ""\}\|\$\{state\.value \|\| ""\}\`,/);
    expect(src).toMatch(/"X-Active-Branch": ALL/);
  });
});
