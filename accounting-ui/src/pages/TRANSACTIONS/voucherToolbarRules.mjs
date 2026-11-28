// Phase 7B: pure, framework-free toolbar-gating logic, extracted out of
// TransactionFormLayout.jsx specifically so it's unit-testable without a
// React/jsdom test harness (none exists in this repo yet - see
// __tests__/voucherToolbarRules.test.js, section 30 of the Phase 7B spec:
// "Add data-driven frontend/unit/component tests where practical"). The
// frontend's job is only to REFLECT the backend's actual authority, never
// to be the real security boundary - see hooks/usePermissions.js - so
// every rule here mirrors a real backend check from Phase 7A.1/the
// permission catalog, not a new invented restriction.
//
// .mjs (not .js): Vite's dev server does NOT apply Rollup's CJS/ESM
// interop to local project files the way its production `build` does - a
// CommonJS `module.exports` version of this file built cleanly but broke
// `npm run dev` with "does not provide an export named..." (caught via
// Playwright before this shipped). The unambiguous .mjs extension lets
// this one file be real ESM for Vite/the browser AND be loaded via a
// dynamic import() from the still-CommonJS Jest backend suite (see
// __tests__/voucherToolbarRules.test.js) without adding a babel/ESM
// toolchain just for one test file.

// PO's Open/Closed/Draft lifecycle has no backend status restriction on
// Edit/Delete at all (Phase 7A.1 finding) - every other module follows the
// ordinary Draft/Posted rule the Phase 7A.1 immutability guard enforces.
// Maker-Checker Release 1: a Purchase Order (OPEN_CLOSED) is released by a
// checker when it leaves Draft; from then on it is not the maker's to edit or
// delete (the server refuses it) - the same Draft-only rule as every module.
export function isEditableStatus(statusModel, status) {
  return String(status || "Draft").toUpperCase() === "DRAFT";
}

// can(moduleKey, action) is hooks/usePermissions.js's lookup - passed in
// rather than imported so this stays a pure function of its inputs.
// Phase 4E: systemGenerated - a JV created by the system (reversal, bank
// reconciliation adjustment, FX revaluation); the server refuses Void /
// Reverse of it, so neither is offered.
export function getVoucherToolbarVisibility({ moduleConfig, status, can, alreadyReversed = false, periodClosed = false, systemGenerated = false }) {
  const moduleKey = moduleConfig?.moduleKey ?? null;
  const editable = isEditableStatus(moduleConfig?.statusModel, status);
  const statusUp = String(status || "Draft").toUpperCase();
  const isDraft = statusUp === "DRAFT";
  const isPosted = statusUp === "POSTED";

  const canEdit = !!moduleKey && can(moduleKey, "EDIT");
  const canDelete = !!moduleKey && can(moduleKey, "DELETE");
  const canVoid = !!moduleKey && can(moduleKey, "VOID");
  const canPrint = !!moduleKey && can(moduleKey, "PRINT");
  const canEmail = !!moduleKey && can(moduleKey, "EMAIL");
  const cancelVoid = !!moduleConfig?.cancelVoid;
  const voidable = (cancelVoid || !!moduleConfig?.postedVoid) && !systemGenerated;

  return {
    showEdit: editable && canEdit && !alreadyReversed,
    // OR/CV have no DELETE route at all (moduleConfig.delete === false) -
    // never offered regardless of status/permission. Phase 7K: a module
    // with cancelVoid (APV) hides the physical Delete from the normal
    // toolbar entirely - Cancel is the safe Draft replacement (the backend
    // DELETE route is retained only for legacy/direct callers). Delete
    // stays for INV/JV/PCV/DM/CM which have no Cancel action.
    showDelete: !!moduleConfig?.delete && !cancelVoid && editable && canDelete,
    // Phase 7K: APV/CV (moduleConfig.cancelVoid) get explicit Cancel on a
    // Draft (authorized by the module's DELETE permission) and Void on a
    // Posted document (new VOID permission).
    showCancel: cancelVoid && isDraft && canDelete,
    // Phase 7K.1: Void is for an OPEN original period. Once the document has
    // a linked Posted reversal JV it is logically reversed - hide Void.
    showVoid: voidable && isPosted && canVoid && !alreadyReversed,
    // Reverse (closed-period path) is only shown when the frontend has
    // positively determined the original period is closed; otherwise the
    // Void -> 409 REVERSAL_REQUIRED flow drives it. Never both for the same
    // document.
    showReverse: voidable && isPosted && canVoid && !alreadyReversed && !!periodClosed,
    showPrint: canPrint,
    // Batch 8: Email the customer-facing document. OR only (moduleConfig.
    // emailable), Posted only (BD-1: no new lifecycle state - a Draft OR is
    // not a real receipt yet), gated by the module's EMAIL permission.
    showEmail: !!moduleConfig?.emailable && isPosted && canEmail,
    isReversed: (cancelVoid || !!moduleConfig?.postedVoid) && isPosted && alreadyReversed,
  };
}
