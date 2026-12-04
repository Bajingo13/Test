// Test Case 1 - shared sidebar / global header correction (owner's references
// image3 / image5 / image6). One shell for every page; only working controls.
const fs = require("fs");
const path = require("path");

const read = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const sidebar = read("components", "sidebar", "sidebar.jsx");
const sidebarCss = read("components", "sidebar", "Sidebar.css");
const refCss = read("components", "sidebar", "SidebarReference.css");
const header = read("components", "layout", "GlobalHeader.jsx");
const headerCss = read("components", "layout", "GlobalHeader.css");

describe("shared sidebar", () => {
  test("the reference styles load after Sidebar.css (which still ends with the phone rail rule)", () => {
    expect(sidebar.indexOf('import "./Sidebar.css";')).toBeLessThan(sidebar.indexOf('import "./SidebarReference.css";'));
    expect(sidebarCss).toMatch(/\.sidebar\.collapsed \.sidebar-logo-image \{\s*width: 46px;\s*\}\s*\}\s*$/);
  });
  test("212px open sidebar, 38px items with 19px icons and 14px labels, translucent active pill, children aligned with the group label", () => {
    expect(sidebarCss).toMatch(/\.sidebar\.expanded \{\s*width: 212px;/);
    expect(refCss).toMatch(/min-height: 38px;[\s\S]*?font-size: 14px;/);
    expect(refCss).toMatch(/\.sidebar\.expanded \.nav-icon \{\s*width: 19px;/);
    expect(refCss).toMatch(/linear-gradient\(90deg, rgba\(37, 110, 235, 0\.78\), rgba\(37, 110, 235, 0\.52\)\)/);
    expect(refCss).toMatch(/padding: 0 10px 0 calc\(44px \+ var\(--rt-depth, 0\) \* 14px\);/);
  });
  test("only the existing modules: the menu groups are unchanged (no Sales / Inventory / Payroll / promo card)", () => {
    expect(sidebar).toMatch(/\{ id: "accounting", label: "Accounting", icon: Calculator, nodes: ACCOUNTING_MENU \},/);
    expect(sidebar).not.toMatch(/Sales|Inventory|Payroll|HRIS|CRM|Smarter Business/);
  });
});

describe("global header", () => {
  test("only working controls: no search, notification, support or role-switch control", () => {
    const code = header.replace(/\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(code).not.toMatch(/type="search"|<Bell|aria-label="[^"]*(Search|Notification|Support|Switch role)/i);
    expect(header).toMatch(/<ThemeToggle className="app-header-theme" \/>/);
    expect(header).toMatch(/<ActiveBranchConfirm \/>/);
  });
  test("35px bordered selectors with the icon in the box; the visible label stays the select's accessible name", () => {
    const block = headerCss.slice(headerCss.indexOf("Test Case 1 shared-shell correction"));
    expect(block).toMatch(/height: 35px;/);
    expect(block).toMatch(/\.app-header \.dx-field > label,\s*\.app-header \.abs-header > \.abs-label \{[\s\S]*?font-size: 0;/);
    expect(block).toMatch(/\.app-header \.dx-avatar \{\s*width: 36px;/);
    expect(read("components", "ActiveBranchSelector.jsx")).toMatch(/<label htmlFor=\{id\} className="abs-label">/);
  });
});
