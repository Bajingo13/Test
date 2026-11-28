// voucherToolbarRules.mjs is real ESM (required for Vite dev-server
// compatibility - see its header comment); this suite is otherwise a
// normal CommonJS Jest test, so it's loaded via a dynamic import() in
// beforeAll rather than a top-level require().
let getVoucherToolbarVisibility, isEditableStatus;

beforeAll(async () => {
  const mod = await import("../voucherToolbarRules.mjs");
  getVoucherToolbarVisibility = mod.getVoucherToolbarVisibility;
  isEditableStatus = mod.isEditableStatus;
});

// Phase 7B spec section 30's toolbar matrix, run as a pure-function unit
// suite (no React/jsdom harness exists in this repo - see
// voucherToolbarRules.js's header comment for why the gating logic was
// extracted specifically to make this possible). Every case here mirrors
// a real backend authority (Phase 7A.1's Posted-immutability guard, the
// permission catalog's EDIT/DELETE/PRINT actions) - this suite tests that
// the frontend reflects those correctly, never that it enforces them
// (usePermissions.js's own comment: the backend is the real boundary).
//
// Module fixtures are inlined here (mirroring the real, ESM-only
// transactionModuleConfig.js by value) rather than required from it, so
// this test doesn't force that file into CommonJS too - only the pure
// logic under test needed the CJS/ESM-interop treatment.
const INV = { moduleKey: "TRANSACTIONS.INVOICE", delete: true, statusModel: "DRAFT_POSTED" };
const OR = { moduleKey: "TRANSACTIONS.OR", delete: false, statusModel: "DRAFT_POSTED" };
const CV = { moduleKey: "TRANSACTIONS.CV", delete: false, statusModel: "DRAFT_POSTED" };
// Phase 7K: APV/CV carry cancelVoid; CV still has delete: false (no physical delete route).
const APV_CV = { moduleKey: "TRANSACTIONS.APV", delete: true, statusModel: "DRAFT_POSTED", cancelVoid: true };
const CV_CANCELVOID = { moduleKey: "TRANSACTIONS.CV", delete: false, statusModel: "DRAFT_POSTED", cancelVoid: true };
const JV = { moduleKey: "TRANSACTIONS.JV", delete: true, statusModel: "DRAFT_POSTED" };
const PO = { moduleKey: "TRANSACTIONS.PURCHASE_ORDER", delete: true, statusModel: "OPEN_CLOSED" };
const PCV = { moduleKey: "TRANSACTIONS.PETTY_CASH", delete: true, statusModel: "DRAFT_POSTED" };
const DM = { moduleKey: "TRANSACTIONS.DEBIT_CREDIT_MEMO", delete: true, statusModel: "DRAFT_POSTED" };
const CM = { moduleKey: "TRANSACTIONS.DEBIT_CREDIT_MEMO", delete: true, statusModel: "DRAFT_POSTED" };

const allowAll = () => true;
const denyAll = () => false;

describe("getVoucherToolbarVisibility", () => {
  test("Invoice Draft + full permissions: Edit/Delete/Print all visible", () => {
    const result = getVoucherToolbarVisibility({
      moduleConfig: INV,
      status: "Draft",
      can: allowAll,
    });
    expect(result).toEqual({ showEdit: true, showDelete: true, showCancel: false, showVoid: false, showReverse: false, isReversed: false, showPrint: true, showEmail: false });
  });

  test("Invoice Posted: Edit/Delete hidden even with full permissions (Phase 7A.1 guard reflected)", () => {
    const result = getVoucherToolbarVisibility({
      moduleConfig: INV,
      status: "Posted",
      can: allowAll,
    });
    expect(result.showEdit).toBe(false);
    expect(result.showDelete).toBe(false);
    // Print remains available for a Posted document - printing a posted
    // voucher is a normal, expected action.
    expect(result.showPrint).toBe(true);
  });

  test("OR Draft: Delete never offered - no DELETE route exists for OR", () => {
    const result = getVoucherToolbarVisibility({
      moduleConfig: OR,
      status: "Draft",
      can: allowAll,
    });
    expect(result.showDelete).toBe(false);
    expect(result.showEdit).toBe(true);
  });

  test("CV Draft: Delete never offered - no DELETE route exists for CV", () => {
    const result = getVoucherToolbarVisibility({
      moduleConfig: CV,
      status: "Draft",
      can: allowAll,
    });
    expect(result.showDelete).toBe(false);
  });

  test("No PRINT permission: Print hidden regardless of status", () => {
    const canNoPrint = (moduleKey, action) => action !== "PRINT";
    const result = getVoucherToolbarVisibility({
      moduleConfig: INV,
      status: "Draft",
      can: canNoPrint,
    });
    expect(result.showPrint).toBe(false);
    expect(result.showEdit).toBe(true);
  });

  test("No EDIT permission: Edit hidden regardless of status", () => {
    const canNoEdit = (moduleKey, action) => action !== "EDIT";
    const result = getVoucherToolbarVisibility({
      moduleConfig: JV,
      status: "Draft",
      can: canNoEdit,
    });
    expect(result.showEdit).toBe(false);
  });

  test("No DELETE permission: Delete hidden on an otherwise-deletable Draft JV", () => {
    const canNoDelete = (moduleKey, action) => action !== "DELETE";
    const result = getVoucherToolbarVisibility({
      moduleConfig: JV,
      status: "Draft",
      can: canNoDelete,
    });
    expect(result.showDelete).toBe(false);
  });

  test("Full permission denial: nothing offered", () => {
    const result = getVoucherToolbarVisibility({
      moduleConfig: PCV,
      status: "Draft",
      can: denyAll,
    });
    expect(result).toEqual({ showEdit: false, showDelete: false, showCancel: false, showVoid: false, showReverse: false, isReversed: false, showPrint: false, showEmail: false });
  });

  // Phase 7K.1
  test("APV Posted + VOID perm + period CLOSED: Reverse visible, Void visible (frontend still offers Void; backend 409s and drives Reverse)", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: allowAll, periodClosed: true });
    expect(r.showReverse).toBe(true);
    expect(r.showVoid).toBe(true);
  });

  test("APV Posted + VOID perm, period NOT closed: Reverse hidden (Void->409 flow handles it)", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: allowAll });
    expect(r.showReverse).toBe(false);
    expect(r.showVoid).toBe(true);
  });

  test("APV already reversed: Void + Reverse + Edit all hidden; isReversed true", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: allowAll, alreadyReversed: true, periodClosed: true });
    expect(r.showVoid).toBe(false);
    expect(r.showReverse).toBe(false);
    expect(r.showEdit).toBe(false);
    expect(r.isReversed).toBe(true);
  });

  test("CV Posted + VOID perm + period CLOSED: Reverse visible", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: CV_CANCELVOID, status: "Posted", can: allowAll, periodClosed: true });
    expect(r.showReverse).toBe(true);
  });

  test("No VOID permission: Reverse hidden even when period closed", () => {
    const canNoVoid = (mk, a) => a !== "VOID";
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: canNoVoid, periodClosed: true });
    expect(r.showReverse).toBe(false);
  });

  test("modules without cancelVoid never show Reverse", () => {
    for (const mc of [INV, JV, PCV]) {
      const r = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll, periodClosed: true });
      expect(r.showReverse).toBe(false);
      expect(r.isReversed).toBe(false);
    }
  });

  // Phase 7K
  test("APV Draft + full perms: Cancel visible, physical Delete HIDDEN, Void hidden", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Draft", can: allowAll });
    expect(r.showCancel).toBe(true);
    expect(r.showVoid).toBe(false);
    // Phase 7K safety correction: the physical Delete action is hidden from
    // the normal APV toolbar once Cancel is available (backend route retained).
    expect(r.showDelete).toBe(false);
  });

  test("APV Draft WITHOUT DELETE permission: Cancel hidden AND Delete hidden", () => {
    const canNoDelete = (mk, a) => a !== "DELETE";
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Draft", can: canNoDelete });
    expect(r.showCancel).toBe(false);
    expect(r.showDelete).toBe(false);
  });

  test("APV Posted: Void visible (with perm), Delete + Cancel hidden", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: allowAll });
    expect(r.showVoid).toBe(true);
    expect(r.showDelete).toBe(false);
    expect(r.showCancel).toBe(false);
  });

  test("INV/JV still show physical Delete on a Draft (no cancelVoid -> unchanged)", () => {
    for (const mc of [INV, JV]) {
      const r = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Draft", can: allowAll });
      expect(r.showDelete).toBe(true);
      expect(r.showCancel).toBe(false);
    }
  });

  test("APV Posted + full perms: Void visible, Cancel hidden, Edit/Delete hidden", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: allowAll });
    expect(r.showVoid).toBe(true);
    expect(r.showCancel).toBe(false);
    expect(r.showEdit).toBe(false);
    expect(r.showDelete).toBe(false);
  });

  test("CV Draft: Cancel visible (via DELETE perm) even though CV has no physical delete route", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: CV_CANCELVOID, status: "Draft", can: allowAll });
    expect(r.showCancel).toBe(true);
    expect(r.showDelete).toBe(false);
  });

  test("CV Posted: Void visible", () => {
    const r = getVoucherToolbarVisibility({ moduleConfig: CV_CANCELVOID, status: "Posted", can: allowAll });
    expect(r.showVoid).toBe(true);
  });

  test("No VOID permission: Void hidden on a Posted APV", () => {
    const canNoVoid = (mk, a) => a !== "VOID";
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Posted", can: canNoVoid });
    expect(r.showVoid).toBe(false);
  });

  test("No DELETE permission: Cancel hidden on a Draft APV", () => {
    const canNoDelete = (mk, a) => a !== "DELETE";
    const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Draft", can: canNoDelete });
    expect(r.showCancel).toBe(false);
  });

  test("modules without cancelVoid never show Cancel/Void", () => {
    for (const mc of [INV, OR, JV, PCV]) {
      const d = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Draft", can: allowAll });
      const p = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll });
      expect(d.showCancel).toBe(false);
      expect(d.showVoid).toBe(false);
      expect(p.showVoid).toBe(false);
    }
  });

  describe("PO (OPEN_CLOSED) - Maker-Checker Release 1: editable only while Draft", () => {
    test.each(["Draft", undefined])("status=%s: Edit/Delete available when permission allows", (status) => {
      const result = getVoucherToolbarVisibility({ moduleConfig: PO, status, can: allowAll });
      expect(result.showEdit).toBe(true);
      expect(result.showDelete).toBe(true);
    });
    test.each(["Open", "Closed", "Posted", "Converted"])("status=%s: released by a checker - Edit/Delete hidden (the server refuses them)", (status) => {
      const result = getVoucherToolbarVisibility({ moduleConfig: PO, status, can: allowAll });
      expect(result.showEdit).toBe(false);
      expect(result.showDelete).toBe(false);
    });
  });

  test("Debit Memo / Credit Memo Posted: Edit/Delete hidden (Checkpoint 6 modules covered by the same guard)", () => {
    for (const code of ["DM", "CM"]) {
      const result = getVoucherToolbarVisibility({
        moduleConfig: { INV, APV: INV, OR, CV, JV, PO, PCV, DM, CM }[code],
        status: "Posted",
        can: allowAll,
      });
      expect(result.showEdit).toBe(false);
      expect(result.showDelete).toBe(false);
    }
  });

  // Batch 8: OR Email action + a pin on the Phase 7K Draft-APV toolbar.
  describe("Batch 8", () => {
    const OR_EMAILABLE = { moduleKey: "TRANSACTIONS.OR", delete: false, statusModel: "DRAFT_POSTED", emailable: true };

    test("showEmail: Posted emailable OR + EMAIL permission -> true", () => {
      const r = getVoucherToolbarVisibility({ moduleConfig: OR_EMAILABLE, status: "Posted", can: allowAll });
      expect(r.showEmail).toBe(true);
    });

    test("showEmail: Draft OR -> false (BD-1: no lifecycle change; a Draft is not a real receipt)", () => {
      const r = getVoucherToolbarVisibility({ moduleConfig: OR_EMAILABLE, status: "Draft", can: allowAll });
      expect(r.showEmail).toBe(false);
    });

    test("showEmail: without the EMAIL permission -> false", () => {
      const r = getVoucherToolbarVisibility({
        moduleConfig: OR_EMAILABLE,
        status: "Posted",
        can: (m, a) => a !== "EMAIL",
      });
      expect(r.showEmail).toBe(false);
    });

    test("showEmail: a module without emailable never shows Email", () => {
      for (const mc of [INV, OR, CV, JV, PO]) {
        expect(getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll }).showEmail).toBe(false);
      }
    });

    test("Draft APV shows Cancel and NOT a duplicate physical Delete (Phase 7K, re-pinned)", () => {
      const r = getVoucherToolbarVisibility({ moduleConfig: APV_CV, status: "Draft", can: allowAll });
      expect(r.showCancel).toBe(true);
      expect(r.showDelete).toBe(false);
    });
  });
});

describe("isEditableStatus", () => {
  test("DRAFT_POSTED: only Draft is editable (case-insensitive)", () => {
    expect(isEditableStatus("DRAFT_POSTED", "Draft")).toBe(true);
    expect(isEditableStatus("DRAFT_POSTED", "draft")).toBe(true);
    expect(isEditableStatus("DRAFT_POSTED", "Posted")).toBe(false);
    expect(isEditableStatus("DRAFT_POSTED", undefined)).toBe(true); // matches form.status's own "Draft" default
  });

  test("OPEN_CLOSED (Maker-Checker R1): editable only while Draft", () => {
    expect(isEditableStatus("OPEN_CLOSED", "Draft")).toBe(true);
    expect(isEditableStatus("OPEN_CLOSED", "Open")).toBe(false);
    expect(isEditableStatus("OPEN_CLOSED", "Closed")).toBe(false);
    expect(isEditableStatus("OPEN_CLOSED", "Posted")).toBe(false);
  });
});

// Phase 4E: JV / PCV (postedVoid) keep Delete for a Draft and gain Void /
// Reverse for a Posted document; never for a system-generated JV, never once
// reversed, never without the module's VOID permission.
describe("Phase 4E JV / PCV posted Void", () => {
  const JV_4E = { ...JV, postedVoid: true };
  const PCV_4E = { ...PCV, postedVoid: true };
  const only = (key, action) => (k, a) => k === key && a === action;
  test.each([["JV", JV_4E], ["PCV", PCV_4E]])("%s Posted: Void shown with VOID permission; Cancel never; Delete stays Draft-only", (_n, mc) => {
    const posted = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll });
    expect([posted.showVoid, posted.showCancel, posted.showDelete, posted.showEdit]).toEqual([true, false, false, false]);
    expect(getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll, periodClosed: true }).showReverse).toBe(true);
    const draft = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Draft", can: allowAll });
    expect([draft.showVoid, draft.showReverse, draft.showCancel, draft.showDelete]).toEqual([false, false, false, true]);
  });
  test.each([["JV", JV_4E], ["PCV", PCV_4E]])("%s: no VOID permission, already reversed, or system-generated -> no Void / Reverse", (_n, mc) => {
    const noVoid = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: (k, a) => a !== "VOID", periodClosed: true });
    expect([noVoid.showVoid, noVoid.showReverse]).toEqual([false, false]);
    const reversed = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll, alreadyReversed: true, periodClosed: true });
    expect([reversed.showVoid, reversed.showReverse, reversed.isReversed]).toEqual([false, false, true]);
    const system = getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: allowAll, systemGenerated: true, periodClosed: true });
    expect([system.showVoid, system.showReverse]).toEqual([false, false]);
    expect(getVoucherToolbarVisibility({ moduleConfig: mc, status: "Posted", can: only(mc.moduleKey, "VOID") }).showVoid).toBe(true);
  });
  // transactionModuleConfig.js is ESM in a .js file (not importable here - see
  // the fixture note above), so its source text is checked instead.
  test("the real module config marks only JV, PCV, DM and CM postedVoid (APV / CV keep cancelVoid)", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "transactionModuleConfig.js"), "utf8");
    const flagged = src.split(/\r?\n/).filter((l) => /postedVoid: true/.test(l)).map((l) => l.trim().split(":")[0]).sort();
    expect(flagged).toEqual(["CM", "DM", "JV", "PCV"]); // Phase 4F: + DM / CM
    expect(src.split(/\r?\n/).filter((l) => /cancelVoid: true/.test(l)).map((l) => l.trim().split(":")[0]).sort()).toEqual(["APV", "CV"]);
  });
});
