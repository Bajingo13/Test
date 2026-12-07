// Phase C2.3 - stylesheet isolation. Every page stylesheet is bundled app-wide, so an
// unscoped element rule in one page's CSS restyles every screen. These guards keep the
// C2.3 containment in place:
//   * only the shared base files (and the global theme/index sheets) may style bare
//     button / label / input / textarea / select elements on screen;
//   * the base files stay imported exactly where their rules always loaded (moving them
//     changes equal-specificity ties - e.g. input focus borders - see the files' headers);
//   * cross-module class rules found in C2.3 stay limited to the pages that use them.
const fs = require("fs");
const path = require("path");
const postcss = require("postcss");

const SRC = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!["__tests__", "backend"].includes(e.name)) walk(p, out); } else if (p.endsWith(".css")) out.push(p);
  }
  return out;
};
const rel = (p) => path.relative(SRC, p).split(path.sep).join("/");

// stylesheets nothing imports (dead files are not in the bundle) - see the C2.3 report
const NOT_BUNDLED = new Set(["App.css", "pages/TRANSACTIONS/APV.css", "pages/TRANSACTIONS/transaction-page.css"]);
const GLOBAL_ALLOWED = new Set(["styles/baseControls.css", "styles/baseTextarea.css", "theme.css", "index.css"]);

describe("Phase C2.3 - no page stylesheet styles bare form elements app-wide", () => {
  test("bare button/label/input/textarea/select rules exist only in the shared base files", () => {
    const offenders = [];
    for (const file of walk(SRC)) {
      const r = rel(file);
      if (NOT_BUNDLED.has(r) || GLOBAL_ALLOWED.has(r)) continue;
      postcss.parse(fs.readFileSync(file, "utf8")).walkRules((rule) => {
        const at = rule.parent && rule.parent.type === "atrule" ? rule.parent : null;
        if (at && (/keyframes/i.test(at.name) || /print/.test(at.params))) return;
        for (const sel of rule.selectors) {
          const first = sel.trim().replace(/^\[data-theme="dark"\]\s+/, "").split(/[\s>+~]+/)[0];
          // a bare element, or an element with only a generic shared class (button.danger ...)
          const bare = first.replace(/::?[\w-]+(\([^)]*\))?/g, "").replace(/\[[^\]]*\]/g, "");
          if (/^(button|label|input|textarea|select)(\.(primary|secondary|danger|dark|active))*$/.test(bare)) offenders.push(`${r}:${rule.source.start.line} ${sel.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  test("the base files hold the former page rules unchanged", () => {
    const controls = read("styles/baseControls.css");
    expect(controls).toMatch(/^button \{\s*border: 1px solid var\(--border-color-strong\);\s*background: var\(--bg-surface\);\s*color: var\(--text-primary\);\s*height: 42px;\s*padding: 0 16px;\s*border-radius: 10px;\s*font-weight: 700;\s*cursor: pointer;\s*\}/m);
    expect(controls).toMatch(/^label \{\s*font-size: 13px;\s*font-weight: 800;\s*color: var\(--text-secondary\);\s*margin-bottom: 7px;\s*\}/m);
    expect(controls).toMatch(/^input:focus \{\s*border-color: var\(--dark-btn-bg\);\s*\}/m);
    const textarea = read("styles/baseTextarea.css");
    expect(textarea).toMatch(/^textarea:focus \{\s*border-color: var\(--accent-indigo\);\s*\}/m);
    expect(textarea).toMatch(/^textarea \{\s*width: 100%;\s*resize: vertical;\s*min-height: 110px;\s*\}/m);
  });

  test("the base files load at their original cascade positions", () => {
    expect(read("pages/FILESETUP/BeginningBalanceGL.jsx")).toMatch(/import "\.\.\/\.\.\/styles\/baseControls\.css";\s*import "\.\/BeginningBalanceGL\.css";/);
    expect(read("pages/FILESETUP/COA.jsx")).toMatch(/import "\.\.\/\.\.\/styles\/baseTextarea\.css";\s*import "\.\/COA\.css";/);
    // imported nowhere else (a second, earlier import would move them in the bundle)
    const sources = fs.readdirSync(SRC, { recursive: true })
      .map((f) => f.split(path.sep).join("/"))
      .filter((f) => /\.(jsx?|mjs)$/.test(f) && !f.includes("__tests__") && !f.startsWith("backend/"));
    const importers = (name) => sources.filter((f) => read(f).includes(name));
    expect(importers("styles/baseControls.css")).toEqual(["pages/FILESETUP/BeginningBalanceGL.jsx"]);
    expect(importers("styles/baseTextarea.css")).toEqual(["pages/FILESETUP/COA.jsx"]);
  });
});

describe("Phase C2.3 - cross-module class rules stay with their pages", () => {
  test(".group-form (COA.css) applies only to COA and the Group Codes-style pages", () => {
    const coaCss = read("pages/FILESETUP/COA.css");
    expect(coaCss).not.toMatch(/^\s*\.group-form\b/m);
    expect(coaCss).toMatch(/^:where\(\.coa-page, \.group-page\) \.group-form \{\s*display: grid;/m);
  });

  test("ARAP's and Bank Reconciliation's button.danger apply only where plain danger buttons are rendered", () => {
    const arap = read("pages/FILESETUP/ARAPBeginningBalance.css");
    expect(arap).not.toMatch(/^button\.danger/m);
    expect(arap).toMatch(/^:where\(\.arap-page, \.glbb-page, \.brc-page\) button\.danger \{/m);
    const brc = read("pages/REPORTS/BankReconciliation.css");
    expect(brc).not.toMatch(/^button\.danger/m);
    expect(brc).toMatch(/^:where\(\.brc-page\) button\.danger \{/m);
  });

  test("Print Templates small buttons grow to fit a wrapped label (never shorter than 42px)", () => {
    expect(read("pages/FILESETUP/PrintTemplateList.css")).toMatch(/\.ptl-btn-sm \{[^}]*height: auto;\s*min-height: 42px;/);
  });
});
