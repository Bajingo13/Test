// Phase C2.4a-F1 - View -> Edit -> Save / Cancel for General Libraries and the
// Chart of Accounts, the Stay / Discard dialog, and the File Set-Up sidebar icon.
// Rules: pages/FILESETUP/recordEditMode.mjs (unit-tested here) + source guards on
// GenLib.jsx / COA.jsx / UnsavedChangesDialog.jsx / sidebar.jsx. The behaviour is
// exercised by the F1 browser checks against the real API (local clone DB).
const fs = require("fs");
const path = require("path");
const postcss = require("postcss");

let M;
beforeAll(async () => {
  M = await import("../../pages/FILESETUP/recordEditMode.mjs");
});

const src = (...p) => fs.readFileSync(path.join(__dirname, "..", "..", ...p), "utf8").replace(/\r\n/g, "\n");
const gl = src("pages", "FILESETUP", "GenLib.jsx");
const coa = src("pages", "FILESETUP", "COA.jsx");
const dlg = src("components", "UnsavedChangesDialog.jsx");
const dlgCss = src("components", "UnsavedChangesDialog.css");
const sidebar = src("components", "sidebar", "sidebar.jsx");
const sidebarRef = src("components", "sidebar", "SidebarReference.css");
const glCss = src("pages", "FILESETUP", "GenLib.css");

describe("recordEditMode.mjs - the shared rules", () => {
  test("View Mode: nothing is editable, no Save / Cancel; Edit only with EDIT and a saved record", () => {
    const v = M.recordEditState({ mode: "view", canCreate: true, canEdit: true, hasRecord: true });
    expect(v).toMatchObject({ inSession: false, fieldsEditable: false, showEdit: true, showSaveCancel: false, canSave: false, hasChanges: false });
    expect(M.recordEditState({ mode: "view", canEdit: false, hasRecord: true }).showEdit).toBe(false);
    expect(M.recordEditState({ mode: "view", canEdit: true, hasRecord: false }).showEdit).toBe(false);
  });

  test("permissions still loading (can() = false) fail closed in every mode", () => {
    for (const mode of ["view", "edit", "add"]) {
      const s = M.recordEditState({ mode, canCreate: false, canEdit: false, hasRecord: true, changed: true });
      expect(s.fieldsEditable).toBe(false);
      expect(s.showEdit).toBe(false);
      expect(s.canSave).toBe(false);
    }
  });

  test("Edit Mode: fields open with EDIT only; Save needs a change and never runs during a save", () => {
    expect(M.recordEditState({ mode: "edit", canEdit: true, hasRecord: true })).toMatchObject({ inSession: true, fieldsEditable: true, showEdit: false, showSaveCancel: true, canSave: false, hasChanges: false });
    expect(M.recordEditState({ mode: "edit", canEdit: true, hasRecord: true, changed: true })).toMatchObject({ canSave: true, hasChanges: true });
    expect(M.recordEditState({ mode: "edit", canEdit: true, hasRecord: true, changed: true, saving: true }).canSave).toBe(false);
    // CREATE alone never edits an existing record
    expect(M.recordEditState({ mode: "edit", canCreate: true, canEdit: false, hasRecord: true, changed: true })).toMatchObject({ fieldsEditable: false, canSave: false });
  });

  test("Create Mode: fields open with CREATE only; a new record may be saved as typed", () => {
    expect(M.recordEditState({ mode: "add", canCreate: true })).toMatchObject({ inSession: true, fieldsEditable: true, showSaveCancel: true, canSave: true, hasChanges: false });
    expect(M.recordEditState({ mode: "add", canCreate: false, canEdit: true }).fieldsEditable).toBe(false);
    expect(M.recordEditState({ mode: "add", canCreate: true, changed: true }).hasChanges).toBe(true);
  });

  test("sameRecordValues: empty values are equal, numbers compare as text, key order is ignored", () => {
    expect(M.sameRecordValues({ a: null, b: 3, c: [1, { x: "" }] }, { c: ["1", {}], b: "3", a: "" })).toBe(true);
    expect(M.sameRecordValues({ name: "Acme" }, { name: "Acme " })).toBe(false);
    expect(M.sameRecordValues({ validations: ["A", "B"] }, { validations: ["B", "A"] })).toBe(false);
    expect(M.sameRecordValues({ isCustomer: true }, { isCustomer: false })).toBe(false);
    expect(M.sameRecordValues(null, {})).toBe(true);
  });

  test("snapshotRecord is a deep copy - later form changes never reach it", () => {
    const rec = { id: 1, groups: [{ id: 2, code: "G1" }] };
    const snap = M.snapshotRecord(rec);
    rec.groups[0].code = "CHANGED";
    expect(snap.groups[0].code).toBe("G1");
    expect(M.snapshotRecord(null)).toBe(null);
  });

  test("cancelAddTarget: the record selected before Add, else the first, else none", () => {
    const list = [{ id: 5 }, { id: 9 }];
    expect(M.cancelAddTarget(list, 9)).toEqual({ id: 9 });
    expect(M.cancelAddTarget(list, "9")).toEqual({ id: 9 });
    expect(M.cancelAddTarget(list, 77)).toEqual({ id: 5 });
    expect(M.cancelAddTarget(list, null)).toEqual({ id: 5 });
    expect(M.cancelAddTarget([], 5)).toBe(null);
  });
});

describe("UnsavedChangesDialog.jsx - non-blocking Stay / Discard", () => {
  test("an alertdialog with Stay (focused first, also Escape / backdrop) and Discard; no window.confirm", () => {
    expect(dlg).toMatch(/role="alertdialog"\s+aria-modal="true"\s+aria-labelledby="ucd-title"\s+aria-describedby="ucd-message"/);
    expect(dlg).toMatch(/stayRef\.current\?\.focus\(\);/);
    expect(dlg).toMatch(/if \(e\.key === "Escape"\) \{\s*e\.preventDefault\(\);\s*onStay\(\);/);
    expect(dlg).toMatch(/onMouseDown=\{\(e\) => \{ if \(e\.target === e\.currentTarget\) onStay\(\); \}\}/);
    expect(dlg).toMatch(/data-testid="unsaved-stay">Stay<\/button>/);
    expect(dlg).toMatch(/data-testid="unsaved-discard">Discard<\/button>/);
    expect(dlg).not.toMatch(/window\.confirm|window\.alert/);
  });

  test("leaving the page: in-app links ask first (capture phase), reload / close uses the browser prompt", () => {
    expect(dlg).toMatch(/document\.addEventListener\("click", onClick, true\);/);
    expect(dlg).toMatch(/window\.addEventListener\("beforeunload", onBeforeUnload\);/);
    expect(dlg).toMatch(/if \(url\.origin !== window\.location\.origin\) return;/);
    expect(dlg).toMatch(/e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*ask\(message\)\.then\(\(discard\) => \{\s*if \(discard\) \{/);
  });

  test("its stylesheet only styles its own ucd- classes", () => {
    const sels = [];
    postcss.parse(dlgCss).walkRules((r) => sels.push(...r.selectors));
    expect(sels.length).toBeGreaterThan(0);
    for (const s of sels) expect(s).toMatch(/^\.ucd-/);
  });
});

describe("General Libraries - View -> Edit -> Save / Cancel", () => {
  test("a selected record is read-only until Edit; Edit needs EDIT and snapshots the saved record", () => {
    expect(gl).toMatch(/const isEditing = editState\.fieldsEditable;/);
    expect(gl).not.toMatch(/isDirty \|\| \(Boolean\(form\.id\) && canEditPerm\)/);
    expect(gl).toMatch(/function handleEdit\(\) \{\s*if \(!form\.id \|\| !canEditPerm \|\| inSession\) return;[\s\S]{0,200}setSessionSnapshot\(snapshotRecord\(saved\)\);\s*setMode\("edit"\);/);
    // every record field still follows isEditing (native disabled - not CSS)
    expect((gl.match(/disabled=\{!isEditing\}/g) || []).length).toBeGreaterThanOrEqual(24);
  });

  test("toolbar: Edit in View Mode; Cancel + Save only in a session; Save & New needs CREATE", () => {
    expect(gl).toMatch(/\{editState\.showEdit \? \(\s*<button type="button" className="btn btn-primary gl-edit-btn" onClick=\{handleEdit\} data-testid="gl-edit">/);
    expect(gl).toMatch(/\{editState\.showSaveCancel \? \(\s*<button type="button" className="btn gl-cancel-btn" onClick=\{handleCancel\} disabled=\{saving\} data-testid="gl-cancel">/);
    expect(gl).toMatch(/\{editState\.showSaveCancel && isEditing \? \(\s*<div className=\{canCreate \? "gl-split" : "gl-split gl-split-single"\} ref=\{saveRef\}>/);
    expect(gl).toMatch(/\{saveMenuOpen && canCreate \? \(/);
    // Discard Changes is no longer hidden in the Save caret menu
    expect(gl).not.toMatch(/Discard Changes/);
  });

  test("Cancel sends nothing: an edit restores the saved record, a new record returns to the previous one", () => {
    const cancel = gl.slice(gl.indexOf("async function handleCancel()"), gl.indexOf("function handlePrevious()"));
    expect(cancel).toMatch(/if \(!inSession \|\| saving\) return;\s*if \(!\(await confirmDiscard\(DISCARD_MESSAGES\.cancel\)\)\) return;/);
    expect(cancel).toMatch(/endSession\(records\.find\(\(item\) => item\.id === selectedId\) \|\| sessionSnapshot \|\| form\);/);
    expect(cancel).toMatch(/const back = cancelAddTarget\(records, beforeAddRef\.current\);/);
    expect(cancel).not.toMatch(/fetch\(/);
  });

  test("Save: one request at a time; success returns to View Mode, failure keeps the draft in the session", () => {
    expect(gl).toMatch(/if \(!isEditing \|\| savingRef\.current\) return false;/);
    expect(gl).toMatch(/savingRef\.current = true;\s*setSaving\(true\);/);
    expect(gl).toMatch(/await loadRecords\(data\.id \|\| form\.id \|\| null\);\s*\/\/[^\n]*\n\s*setSessionSnapshot\(null\);\s*setMode\("view"\);\s*return true;/);
    expect(gl).toMatch(/finally \{\s*savingRef\.current = false;\s*setSaving\(false\);/);
    // the failure path returns before any mode change
    const save = gl.slice(gl.indexOf("async function handleSave()"), gl.indexOf("async function handleSaveAndNew()"));
    const failure = save.slice(save.indexOf("if (!res.ok) {"), save.indexOf("setFieldErrors({});\n      setNotice({ tone: \"ok\""));
    expect(failure).not.toMatch(/setMode|setForm/);
  });

  test("record switches, Add, Delete and Quick Actions ask before dropping unsaved changes", () => {
    expect(gl).toMatch(/async function loadRecord\(record\) \{[\s\S]{0,160}if \(inSession && !\(await confirmDiscard\(DISCARD_MESSAGES\.switchRecord\)\)\) return;/);
    expect(gl).toMatch(/if \(!opts\?\.afterSave && inSession && !\(await confirmDiscard\(DISCARD_MESSAGES\.add\)\)\) return;/);
    expect(gl).toMatch(/if \(inSession\) \{\s*if \(!\(await confirmDiscard\(DISCARD_MESSAGES\.delete\)\)\) return;\s*endSession\(target\);/);
    expect(gl).toMatch(/async function goTo\(path\) \{\s*if \(!\(await confirmDiscard\(DISCARD_MESSAGES\.leave\)\)\) return;/);
    expect(gl).toMatch(/useUnsavedNavigationGuard\(hasChanges, discard\.ask, DISCARD_MESSAGES\.leave\);/);
    expect(gl).toMatch(/\{discard\.dialog\}/);
    expect(gl).not.toMatch(/window\.confirm\("Discard/);
  });

  test("Delete names and removes the SAVED record, never unsaved edits", () => {
    const del = gl.slice(gl.indexOf("async function handleDelete()"), gl.indexOf("async function deleteChecked()"));
    expect(del).toMatch(/const target = records\.find\(\(item\) => item\.id === form\.id\) \|\| form;/);
    expect(del).toMatch(/window\.confirm\(`Delete "\$\{target\.code\} - \$\{target\.name\}"\?`\)/);
    expect(del).toMatch(/\/api\/genlib\/\$\{target\.id\}\$\{companyQuery\}/);
  });

  test("phones: while editing the fixed bar keeps More, Cancel and Save (Delete / Print return in View Mode)", () => {
    expect(gl).toMatch(/className=\{`gl-toolbar gl-ws-actions\$\{inSession \? " is-session" : ""\}`\}/);
    expect(glCss).toMatch(/@media \(max-width: 767px\) \{\s*\.gl-page \.gl-ws-actions\.is-session > \.btn-danger,\s*\.gl-page \.gl-ws-actions\.is-session > \.gl-print-btn \{\s*display: none;/);
  });
});

describe("Chart of Accounts - View -> Edit -> Save / Cancel", () => {
  test("the form exists only in a session; Edit / Add need EDIT / CREATE", () => {
    expect(coa).toMatch(/const isEditing = mode === "add" \|\| mode === "edit";/);
    expect(coa).toMatch(/async function handleAdd\(\) \{\s*if \(!canCreate\) return;\s*if \(isEditing && !\(await confirmDiscard\(DISCARD_MESSAGES\.add\)\)\) return;/);
    expect(coa).toMatch(/function editAccount\(account\) \{\s*if \(!account\?\.id \|\| !canEditPerm \|\| isEditing\) return;/);
  });

  test("Previous / Next / rows ask before dropping unsaved changes", () => {
    expect(coa).toMatch(/async function loadAccount\(account\) \{\s*if \(isEditing && !\(await confirmDiscard\(DISCARD_MESSAGES\.switchRecord\)\)\) return;\s*showAccount\(account\);/);
    expect(coa).toMatch(/useActiveBranchDirtyGuard\("coa-form", hasChanges\);/);
    expect(coa).toMatch(/useUnsavedNavigationGuard\(hasChanges, discard\.ask, DISCARD_MESSAGES\.leave\);/);
    expect(coa).toMatch(/\{discard\.dialog\}/);
  });

  test("Cancel sends nothing and restores the saved account (or the account before Add)", () => {
    const cancel = coa.slice(coa.indexOf("async function handleCancel()"), coa.indexOf("function handlePrevious()"));
    expect(cancel).toMatch(/if \(!isEditing \|\| savingRef\.current\) return;\s*if \(!\(await confirmDiscard\(DISCARD_MESSAGES\.cancel\)\)\) return;/);
    expect(cancel).toMatch(/showAccount\(accounts\.find\(\(item\) => item\.id === selectedId\) \|\| sessionSnapshot\);/);
    expect(cancel).toMatch(/showAccount\(cancelAddTarget\(accounts, beforeAddRef\.current\)\)|const back = cancelAddTarget\(accounts, beforeAddRef\.current\);/);
    expect(cancel).not.toMatch(/fetch\(/);
  });

  test("Save runs once: guarded by a ref, disabled while saving / without changes", () => {
    expect(coa).toMatch(/if \(!editState\.canSave \|\| savingRef\.current\) return;/);
    expect(coa).toMatch(/savingRef\.current = true;\s*setSaving\(true\);/);
    expect(coa).toMatch(/finally \{\s*savingRef\.current = false;\s*setSaving\(false\);/);
    expect(coa).toMatch(/type="submit"\s+disabled=\{!editState\.canSave\}/);
    expect(coa).toMatch(/onClick=\{handleCancel\} disabled=\{saving\} data-testid="coa-cancel"/);
  });

  test("a focused form control is scrolled clear of the sticky Save / Cancel footer", () => {
    expect(coa).toMatch(/if \(r\.bottom > f\.top && r\.top < f\.bottom\) t\.scrollIntoView\(\{ block: "nearest" \}\);/);
    expect(src("pages", "FILESETUP", "COA.css")).toMatch(/\.coa-page \.coa-edit-form \.table-wrap \.btn \{\s*scroll-margin-bottom: 84px;/);
  });

  test("tablet widths: More / Print go icon-only during a GenLib session so Cancel + Save stay on screen", () => {
    expect(glCss).toMatch(/@media \(min-width: 768px\) and \(max-width: 1279px\) \{\s*\.gl-page \.gl-ws-actions\.is-session \.gl-print-btn \.gl-btn-label,\s*\.gl-page \.gl-ws-actions\.is-session \.gl-more-btn \.gl-btn-label \{\s*display: none;/);
  });

  test("no unsupported attributes were added (Normal Balance stays 'Not configured')", () => {
    expect(coa).toMatch(/\{ label: "Normal Balance", value: "Not configured" \}/);
    expect(coa).not.toMatch(/normalBalance/);
  });
});

describe("sidebar - File Set-Up icon", () => {
  test("folder-with-settings icon on the File Set-Up group; the other group icons are unchanged", () => {
    expect(sidebar).toMatch(/import \{ BarChart3, ChevronDown, ChevronRight, Calculator, FolderCog, LayoutDashboard, LogOut, Menu, ShieldCheck \} from "lucide-react";/);
    expect(sidebar).toMatch(/\{ id: "file-setup", label: "File Setup", icon: FolderCog, section: true, nodes: FILE_SETUP_SECTION \},/);
    expect(sidebar).toMatch(/\{ id: "accounting", label: "Accounting", icon: Calculator, nodes: ACCOUNTING_MENU \},/);
    expect(sidebar).toMatch(/\{ id: "reports", label: "Reports", icon: BarChart3, nodes: REPORTS_MENU \},/);
    expect(sidebar).toMatch(/\{ id: "administration", label: "System Administration", icon: ShieldCheck, nodes: ADMINISTRATION_MENU \},/);
    expect(sidebar).toMatch(/<LayoutDashboard className="nav-icon" aria-hidden="true" \/>/);
    expect(sidebar).toMatch(/\{Icon \? <Icon className="nav-icon" aria-hidden="true" \/> : null\}/);
  });

  test("the heading keeps its height and aligns label / chevron with Accounting and Reports", () => {
    expect(sidebarRef).toMatch(/\.sidebar\.expanded \.nav-section-heading:has\(\.nav-icon\) \{\s*padding: 4px 12px 4px 14px;\s*\}/);
    expect(sidebarRef).toMatch(/\.sidebar\.expanded \.nav-section-heading \.nav-icon \{\s*color: var\(--sidebar-text\);\s*\}/);
  });
});
