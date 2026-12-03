// Test Case 1 - Dashboard Phases A6 (DB-15: automatic refresh, data status) and
// A9 (DB-10: Bank & Cash Movement labelling). Helpers in utils/dashboardModel.mjs
// and source guards on the page; the timers, requests and downloads in a real
// browser: the A6/A9 headless UAT; the cash figures:
// backend/__tests__/dashboardCashA9.http.test.js.
const fs = require("fs");
const path = require("path");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const panels = src("pages", "DASHBOARD", "DashboardPanels.jsx");
const exp = src("pages", "DASHBOARD", "DashboardExport.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");
const store = () => {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v) };
};

describe("A6 refresh preference", () => {
  test("off by default; 1 / 5 / 10 / 15 minutes; saved per user; garbage ignored", () => {
    expect(m.REFRESH_INTERVALS).toEqual([1, 5, 10, 15]);
    const s = store();
    expect(m.readUserRefresh(s, "5")).toEqual({ enabled: false, minutes: 5 });
    for (const minutes of m.REFRESH_INTERVALS) {
      expect(m.writeUserRefresh(s, "5", { enabled: true, minutes })).toBe(true);
      expect(m.readUserRefresh(s, "5")).toEqual({ enabled: true, minutes });
    }
    expect(m.readUserRefresh(s, "6")).toEqual({ enabled: false, minutes: 5 }); // another user's choice is never read
    expect(m.writeUserRefresh(s, "5", { enabled: true, minutes: 2 })).toBe(false);
    expect(m.writeUserRefresh(s, "", { enabled: true, minutes: 5 })).toBe(false);
    s.map.set(m.storageKeys("7").refresh, JSON.stringify({ enabled: true, minutes: 0.01 }));
    expect(m.readUserRefresh(s, "7")).toEqual({ enabled: false, minutes: 5 });
    s.map.set(m.storageKeys("7").refresh, "{not json");
    expect(m.readUserRefresh(s, "7")).toEqual({ enabled: false, minutes: 5 });
    expect(m.readUserRefresh(null, "7")).toEqual({ enabled: false, minutes: 5 });
  });

  test("select value <-> preference", () => {
    expect(m.refreshChoice({ enabled: true, minutes: 10 })).toBe("10");
    expect(m.refreshChoice({ enabled: false, minutes: 10 })).toBe("off");
    expect(m.refreshFromChoice("15")).toEqual({ enabled: true, minutes: 15 });
    expect(m.refreshFromChoice("off", { enabled: true, minutes: 10 })).toEqual({ enabled: false, minutes: 10 });
    expect(m.refreshFromChoice("3", { enabled: true, minutes: 10 })).toEqual({ enabled: false, minutes: 10 });
  });

  test("the next refresh is one interval after the last attempt ended; none when off or never loaded", () => {
    expect(m.nextRefreshAt({ enabled: true, minutes: 5 }, 1_000_000)).toBe(1_000_000 + 300_000);
    expect(m.nextRefreshAt({ enabled: true, minutes: 1 }, 1_000_000)).toBe(1_060_000);
    expect(m.nextRefreshAt({ enabled: false, minutes: 5 }, 1_000_000)).toBeNull();
    expect(m.nextRefreshAt({ enabled: true, minutes: 5 }, 0)).toBeNull();
  });
});

describe("A6 data status", () => {
  const summary = { meta: { generatedAt: new Date().toISOString(), companyId: 7, requestedBranch: "ALL", from: "2097-03-01", to: "2097-03-31" } };
  const on = { enabled: true, minutes: 5 };
  test("updated / refreshing / loading / failed / stale - never 'live' or 'real-time'", () => {
    const at = Date.now();
    const s = (x) => m.freshnessState({ pref: on, lastAttemptAt: at, ...x });
    expect(s({ status: "ready", summary })).toMatchObject({ kind: "updated", text: `Updated at ${m.formatClock(summary.meta.generatedAt)}`, auto: "Auto-refresh every 5 min", next: at + 300000 });
    expect(s({ status: "loading", summary })).toMatchObject({ kind: "refreshing", text: "Refreshing...", next: null });
    expect(s({ status: "loading", summary: null })).toMatchObject({ kind: "loading" });
    expect(s({ status: "error", summary: null }).kind).toBe("failed");
    expect(s({ status: "ready", summary, refreshError: { at } }).text).toMatch(/^Last refresh failed at .* - showing figures updated at /);
    expect(m.freshnessState({ status: "ready", summary, pref: { enabled: false, minutes: 5 }, lastAttemptAt: at })).toMatchObject({ auto: "Auto-refresh off", next: null });
    const all = [page, panels, src("utils", "dashboardModel.mjs")].join("\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""); // comments explain, they are not shown
    expect(all).not.toMatch(/\b(Live|LIVE)\b|real-time|Real-time|realtime/);
  });

  test("the clock shows the date when the figures are not from today", () => {
    const now = new Date("2097-03-31T12:00:00");
    expect(m.formatClock(new Date("2097-03-31T09:05:07"), now)).not.toMatch(/Mar/);
    expect(m.formatClock(new Date("2097-03-30T09:05:07"), now)).toMatch(/^Mar 30, /);
    expect(m.formatClock("bad")).toBe("");
  });

  test("after a failed refresh figures stay only for the exact same company / branch / period", () => {
    const scope = { companyId: "7", branch: "ALL", from: "2097-03-01", to: "2097-03-31" };
    expect(m.keepFiguresAfterFailure(summary, scope)).toBe(true);
    for (const change of [{ companyId: "8" }, { branch: "12" }, { from: "2097-02-01" }, { to: "2097-03-30" }]) expect(m.keepFiguresAfterFailure(summary, { ...scope, ...change })).toBe(false);
    expect(m.keepFiguresAfterFailure(null, scope)).toBe(false);
  });
});

describe("A6 page wiring", () => {
  test("one timer, due after the last attempt, only when settled; paused while hidden; cleaned up", () => {
    const effect = page.slice(page.indexOf("const due = nextRefreshAt(refreshPref, lastAttemptAt);"), page.indexOf("function chooseRefresh"));
    expect(effect).toMatch(/if \(due === null \|\| !companyId \|\| !\(request\.status === "ready" \|\| request\.status === "error"\)\) return undefined;/);
    expect(effect).toMatch(/if \(document\.visibilityState === "hidden"\) return;/);
    expect(effect).toMatch(/timer = setTimeout\(\(\) => loadSummary\(\), Math\.max\(due - Date\.now\(\), 0\)\);/);
    expect(effect).toMatch(/document\.addEventListener\("visibilitychange", arm\);/);
    expect(effect).toMatch(/return \(\) => \{\s*clearTimeout\(timer\);\s*document\.removeEventListener\("visibilitychange", arm\);/);
    expect(effect).toMatch(/return \(\) => g\.invalidate\(\);/); // unmount: no late response applied
    expect((page.match(/setTimeout\(/g) || []).length).toBe(1);
    expect(page).not.toMatch(/setInterval\(/);
  });

  test("every completed attempt (success or failure) restarts the interval; a failure is stated", () => {
    expect(page).toMatch(/setRefreshError\(null\);\s*setLastAttemptAt\(Date\.now\(\)\);/);
    expect(page).toMatch(/if \(keepFiguresAfterFailure\(prev, scope\)\) \{\s*setRequest\(\{ status: "ready", data: prev, message: "" \}\);\s*setRefreshError\(\{ at: Date\.now\(\), message, key \}\);/);
    expect(page).toMatch(/data-testid="dash-refresh-error"/);
    expect(page).toMatch(/const shownRefreshError = refreshError && refreshError\.key === scopeKey && summary \? refreshError : null;/);
  });

  test("controls: Refresh (disabled while loading) and an Auto-refresh select in the existing header actions; preference saved", () => {
    const actions = page.slice(page.indexOf('<div className="dashboard-header-actions">'), page.indexOf("</section>", page.indexOf('<div className="dashboard-header-actions">')));
    expect(actions).toMatch(/onClick=\{loadSummary\} disabled=\{!companyId \|\| request\.status === "loading"\} data-testid="dash-refresh"/);
    expect(actions).toMatch(/<select id="dash-autorefresh" data-testid="dash-autorefresh" value=\{refreshChoice\(refreshPref\)\}/);
    expect(actions).toMatch(/<span className="dash-sr-only">Automatic refresh<\/span>/);
    expect(page).toMatch(/writeUserRefresh\(browserStorage\(\), userId, next\);/);
    expect(page).toMatch(/setRefreshPref\(readUserRefresh\(storage, confirmedId\)\);/);
    expect(page).not.toMatch(/ai-pulse/); // the old always-green dot is gone
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });

  test("the export states that its figures are read at download time", () => {
    expect(exp).toMatch(/read from the accounting records at the time of download/);
    expect(exp).toMatch(/figures as of \$\{formatClock\(state\.generatedAt\)\}/);
  });
});

describe("A9 Bank & Cash Movement", () => {
  test("named for what it is; the basis, the reconciliation and the missing classification are stated", () => {
    expect(page).toMatch(/\{ id: "cashFlowChart", title: "Bank & Cash Movement", category: "Bank & cash GL accounts · not a cash flow statement"/);
    expect(panels).toMatch(/Not a cash flow statement\./);
    expect(panels).toMatch(/const reconciles = Math\.abs\(Math\.round\(\(c\.openingBalance \+ net - c\.endingBalance\) \* 100\)\) < 1;/);
    expect(panels).toMatch(/data-testid="dx-cash-recon"/);
    expect(panels).toMatch(/no prior-period comparison is available/);
    expect(panels).not.toMatch(/>(Operating|Investing|Financing) activities</);
  });
});
