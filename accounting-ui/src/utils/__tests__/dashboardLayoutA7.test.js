// Test Case 1 - Dashboard Phase A7 (DB-12 / DB-13 / DB-19): widget customization
// - order, validated widths, add / remove, Save / Cancel / Reset, per user AND
// company in this browser. Helpers in utils/dashboardModel.mjs and source guards
// on the page; dragging, keyboard, resizing, isolation and permissions in a real
// browser: the A7 headless UAT. Server-side named layouts (A8) are NOT built -
// they need a migration that has not been authorized.
const fs = require("fs");
const path = require("path");

let m;
beforeAll(async () => {
  m = await import("../dashboardModel.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8");
const page = src("pages", "DASHBOARD", "dashboard.jsx");
const css = src("pages", "DASHBOARD", "Dashboard.css");
const LIB = [
  { id: "kpi", span: 3, kind: "kpi" },
  { id: "trend", span: 5 },
  { id: "donut", span: 3 },
  { id: "panel", span: 4 },
  { id: "hero", span: 12, kind: "hero" },
];
const store = () => {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v) };
};

describe("widths: validated presets only", () => {
  test("KPI cards 1/4 - 1/2; panels 1/3 - full plus their design width; the hero stays full width", () => {
    expect(m.widgetSizes(LIB[0])).toEqual([3, 4, 6]);
    expect(m.widgetSizes(LIB[1])).toEqual([4, 5, 6, 8, 12]);
    expect(m.widgetSizes(LIB[2])).toEqual([3, 4, 6, 8, 12]);
    expect(m.widgetSizes(LIB[4])).toEqual([12]);
    expect(m.SIZE_LABELS[4]).toBe("1/3 width");
    expect(m.nearestSize([4, 6, 8, 12], 7.2)).toBe(8);
    expect(m.nearestSize([4, 6, 8, 12], 1)).toBe(4);
  });
});

describe("layout data", () => {
  const defaults = m => m.defaultLayout(LIB, ["kpi", "trend", "panel"]);
  test("default layout carries each widget's design width", () => {
    expect(defaults(m)).toEqual([{ id: "kpi", span: 3 }, { id: "trend", span: 5 }, { id: "panel", span: 4 }]);
  });

  test("saved data is cleaned: unknown / duplicate widgets dropped, an invalid width -> the default; v2 id lists accepted", () => {
    const fallback = defaults(m);
    expect(m.sanitizeLayoutV3([{ id: "trend", span: 8 }, { id: "x", span: 4 }, { id: "trend", span: 4 }, { id: "kpi", span: 7 }, { id: "hero", span: 3 }], LIB, fallback))
      .toEqual([{ id: "trend", span: 8 }, { id: "kpi", span: 3 }, { id: "hero", span: 12 }]);
    expect(m.sanitizeLayoutV3(["panel", "kpi"], LIB, fallback)).toEqual([{ id: "panel", span: 4 }, { id: "kpi", span: 3 }]);
    expect(m.sanitizeLayoutV3("garbage", LIB, fallback)).toEqual(fallback);
    expect(m.sanitizeLayoutV3([], LIB, fallback)).toEqual([]); // an emptied layout stays empty
  });

  test("move to an index; drop before / after a target", () => {
    const l = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    expect(m.moveToIndex(l, 0, 2).map((x) => x.id)).toEqual(["b", "c", "a", "d"]);
    expect(m.moveToIndex(l, 3, -5).map((x) => x.id)).toEqual(["d", "a", "b", "c"]);
    expect(m.moveToIndex(l, 1, 1)).toBe(l);
    expect(m.moveToIndex(l, 1, m.dropIndex(l, "b", "d", true)).map((x) => x.id)).toEqual(["a", "c", "d", "b"]);
    expect(m.moveToIndex(l, 3, m.dropIndex(l, "d", "a", false)).map((x) => x.id)).toEqual(["d", "a", "b", "c"]);
    expect(m.moveToIndex(l, 0, m.dropIndex(l, "a", "c", false)).map((x) => x.id)).toEqual(["b", "a", "c", "d"]);
    expect(m.dropIndex(l, "zz", "a", false)).toBe(-1);
    expect(m.sameLayout([{ id: "a", span: 4 }], [{ id: "a", span: 4 }])).toBe(true);
    expect(m.sameLayout([{ id: "a", span: 4 }], [{ id: "a", span: 6 }])).toBe(false);
  });
});

describe("storage: per user AND company (DB-19)", () => {
  const fallback = [{ id: "kpi", span: 3 }, { id: "trend", span: 5 }];
  test("saved and read back for that user + company only", () => {
    const s = store();
    expect(m.writeUserCompanyLayout(s, "5", "12", [{ id: "trend", span: 12 }, { id: "kpi", span: 6 }], LIB)).toBe(true);
    expect(s.map.get("astrea_dashboard_layout_v3:user:5:company:12")).toBe('{"version":3,"source":"browser","widgets":[{"id":"trend","span":12},{"id":"kpi","span":6}]}'); // A8: origin recorded
    expect(m.readUserCompanyLayout(s, "5", "12", LIB, fallback)).toEqual([{ id: "trend", span: 12 }, { id: "kpi", span: 6 }]);
    expect(m.readUserCompanyLayout(s, "5", "13", LIB, fallback)).toEqual(fallback); // another company
    expect(m.readUserCompanyLayout(s, "6", "12", LIB, fallback)).toEqual(fallback); // another user
    expect(m.writeUserCompanyLayout(s, "5", "", fallback, LIB)).toBe(false); // no company: nothing stored
    expect(m.writeUserCompanyLayout(s, "x", "12", fallback, LIB)).toBe(false);
    expect(m.companyLayoutKey("5", "1; drop")).toBeNull();
  });

  test("the earlier per-user layout (A1-A6) is the starting point until the company has its own", () => {
    const s = store();
    s.map.set(m.storageKeys("5").layout, JSON.stringify(["trend", "kpi", "nope"]));
    expect(m.readUserCompanyLayout(s, "5", "12", LIB, fallback)).toEqual([{ id: "trend", span: 5 }, { id: "kpi", span: 3 }]);
    s.map.set(m.companyLayoutKey("5", "12"), "{broken");
    expect(m.readUserCompanyLayout(s, "5", "12", LIB, fallback)).toEqual([{ id: "trend", span: 5 }, { id: "kpi", span: 3 }]);
    expect(m.readUserCompanyLayout(null, "5", "12", LIB, fallback)).toEqual(fallback);
  });
});

describe("page wiring", () => {
  test("customizing edits a draft; Save stores it for this user + company; Cancel discards; Reset restores the default into the draft", () => {
    expect(page).toMatch(/const customizing = draft !== null;/);
    // A8: the browser save is the fallback path; finishing sets the layout and leaves customize mode
    expect(page).toMatch(/const saved = writeUserCompanyLayout\(browserStorage\(\), userId, companyId, draft, WIDGET_LIBRARY\);\s*finishCustomizing\(/);
    expect(page).toMatch(/function finishCustomizing\(widgets, text\) \{\s*setLayout\(widgets\);\s*setDraft\(null\);/);
    expect(page).toMatch(/function cancelCustomizing\(\) \{\s*setDraft\(null\);/);
    expect(page).toMatch(/function resetDraft\(\) \{\s*updateDraft\(\(\) => DEFAULT_LAYOUT\.map/);
    expect(page).toMatch(/data-testid="dash-layout-save"/);
    expect(page).toMatch(/data-testid="dash-layout-cancel"/);
    // A8: the user's own browser layout is written only by the browser save;
    // every other write is a cached copy of a server layout (source "server")
    const writes = page.match(/writeUserCompanyLayout\([^;]*;/g) || [];
    expect(writes.filter((w) => !/"server"\)/.test(w))).toHaveLength(1);
  });

  test("a company / user change loads that company's own layout and drops an unsaved draft", () => {
    const effect = page.slice(page.indexOf("setLayout(readUserCompanyLayout("), page.indexOf("}, [userId, companyId]);"));
    expect(effect).toMatch(/if \(d\) setLayoutNote\(\{ text: "Unsaved layout changes were discarded because the company changed\.", visible: true \}\);\s*return null;/);
  });

  test("grip: native drag and drop + arrow keys / Home / End; move buttons; width slider (arrow keys + drag, presets only)", () => {
    expect(page).toMatch(/className="dx-grip"\s*draggable/);
    expect(page).toMatch(/\{ ArrowUp: index - 1, ArrowLeft: index - 1, ArrowDown: index \+ 1, ArrowRight: index \+ 1, Home: 0, End: count - 1 \}\[e\.key\]/);
    expect(page).toMatch(/e\.dataTransfer\.setData\("text\/plain", widget\.id\);/);
    expect(page).toMatch(/const to = dropIndex\(draft \|\| layout, dragId, targetId, after\);/);
    expect(page).toMatch(/role="slider"/);
    expect(page).toMatch(/aria-valuetext=\{SIZE_LABELS\[span\]\}/);
    expect(page).toMatch(/const v = nearestSize\(sizes, span \+ \(ev\.clientX - startX\) \/ colWidth\);/);
    expect(page).toMatch(/aria-label=\{`Move \$\{title\} earlier`\}/);
    expect(css).toMatch(/@media \(max-width: 700px\) \{\s*\.dx-resize,\s*\.dx-size-label \{\s*display: none;/); // no width handle where it does nothing
    // ...stated at the toolbar's specificity, so ".widget-toolbar span" cannot show the label on phones
    expect(css).toMatch(/@media \(max-width: 700px\) \{\s*\.dashboard-page \.widget-toolbar \.dx-size-label,\s*\.dx-hint-width \{\s*display: none;/);
  });

  test("the layout never decides what data is fetched or allowed (one summary request, server-gated sections)", () => {
    const frame = page.slice(page.indexOf("function WidgetFrame("), page.indexOf("// Loading / error / no-permission states"));
    expect(frame).not.toMatch(/fetch\(/);
    expect(page).toMatch(/const st = \(key\) => sectionState\(shownRequest, key\);/);
    expect((page.match(/fetch\(`\$\{API_URL\}\/api\/dashboard\/summary/g) || []).length).toBe(1);
  });

  test("customize and Add Widget need a selected company; announcements for screen readers", () => {
    expect(page).toMatch(/onClick=\{startCustomizing\} aria-pressed=\{customizing\} disabled=\{!companyId \|\| customizing\}/);
    expect(page).toMatch(/role="status" aria-live="polite" data-testid="dash-layout-announce"/);
    expect(page).toMatch(/moved to position \$\{target \+ 1\} of \$\{list\.length\}\./);
  });
});
