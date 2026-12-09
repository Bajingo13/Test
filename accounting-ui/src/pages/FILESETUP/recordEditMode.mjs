// Phase C2.4a-F1 - the View -> Edit -> Save / Cancel record workflow shared by
// General Libraries and the Chart of Accounts. Pure helpers (no React), so the
// rules are unit-tested directly.
//
//   view : an existing record is shown read-only; Edit (EDIT permission only)
//          opens an edit session. Focusing or clicking a field never does.
//   edit : the saved values are snapshotted when Edit is clicked; Save and
//          Cancel are shown. Cancel restores the snapshot without a request.
//   add  : a blank record (CREATE permission only); nothing is written until
//          Save. Cancel discards it and returns to the previous record.
//
// "Unsaved changes" means the form differs from the snapshot - entering Edit
// alone is not a change, so no discard confirmation is shown for it.

// Comparable form of a value: null / undefined / "" are the same empty value,
// numbers compare as text (a select returns "3" for a stored 3), object keys
// in a fixed order, arrays in their own order.
function normalize(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      const v = normalize(value[k]);
      if (v !== "") out[k] = v;
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return value;
}

// True when the two record values are the same for the user (see normalize).
export function sameRecordValues(a, b) {
  return JSON.stringify(normalize(a ?? {})) === JSON.stringify(normalize(b ?? {}));
}

// The record's snapshot for an edit session: a deep copy, so later form
// changes never reach it.
export function snapshotRecord(record) {
  return record ? JSON.parse(JSON.stringify(record)) : null;
}

// What the page may show and do for the current mode. Permissions that are
// still loading (or failed to load) grant nothing: `can()` returns false until
// they are known, so every flag below is false then (fail closed).
export function recordEditState({ mode = "view", canCreate = false, canEdit = false, hasRecord = false, changed = false, saving = false } = {}) {
  const inSession = mode === "add" || mode === "edit";
  const allowed = mode === "add" ? !!canCreate : mode === "edit" ? !!canEdit : false;
  const fieldsEditable = inSession && allowed;
  return {
    inSession,
    // the record's fields accept input only inside an authorised session
    fieldsEditable,
    // Edit: view mode, a saved record, EDIT permission
    showEdit: !inSession && !!canEdit && !!hasRecord,
    // Save / Cancel: only inside a session
    showSaveCancel: inSession,
    // unsaved changes: a session whose form differs from its snapshot
    hasChanges: inSession && !!changed,
    // Save: a new record may be saved as typed (validation decides); an
    // existing one only once something changed; never while a save runs
    canSave: fieldsEditable && !saving && (mode === "add" || !!changed),
  };
}

// Where Cancel on a new record returns to: the record that was selected
// before Add when it still exists, else the first record, else none.
export function cancelAddTarget(records, previousId) {
  const list = Array.isArray(records) ? records : [];
  if (previousId !== null && previousId !== undefined) {
    const prev = list.find((r) => String(r.id) === String(previousId));
    if (prev) return prev;
  }
  return list[0] || null;
}

export const DISCARD_MESSAGES = {
  cancel: "Discard your unsaved changes?",
  switchRecord: "You have unsaved changes. Discard them and open another record?",
  add: "You have unsaved changes. Discard them and start a new record?",
  leave: "You have unsaved changes. Discard them and leave this page?",
  delete: "You have unsaved changes. Discard them before deleting this record?",
};
