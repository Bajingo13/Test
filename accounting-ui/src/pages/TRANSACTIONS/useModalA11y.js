import { useEffect, useRef } from "react";

// Keyboard / screen-reader behaviour for a modal dialog (Phase 4, R3):
//   - remembers what had focus when the dialog opened and gives focus back
//     to it when the dialog closes (the "+ Add Entry" / VAT / Cash button);
//   - keeps Tab / Shift+Tab inside the dialog while it is open;
//   - optional: Escape closes it (escape) and focus moves into it on open
//     (initialFocus) - dialogs that already do either keep their own code.
// UI behaviour only: no field, value or accounting logic is touched.
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function useModalA11y(open, onClose, { escape = true, initialFocus = true } = {}) {
  const ref = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // The opener is read while rendering the opening frame - before any effect
  // runs - because a dialog's own effect may already move focus inside it.
  const wasOpen = useRef(false);
  const openerRef = useRef(null);
  if (open && !wasOpen.current && typeof document !== "undefined") openerRef.current = document.activeElement;
  wasOpen.current = open;

  useEffect(() => {
    if (!open) return undefined;
    const opener = openerRef.current;
    const box = ref.current;
    const focusables = () => (box ? [...box.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement) : []);

    if (initialFocus && box && !box.contains(document.activeElement)) {
      // first field in the body, else the first control (the close button)
      const body = box.querySelector(".tax-entry-modal-body");
      const first = (body && [...body.querySelectorAll(FOCUSABLE)].find((el) => el.offsetParent !== null)) || focusables()[0];
      (first || box).focus();
    }

    const onKey = (e) => {
      if (escape && e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      if (e.key !== "Tab" || !box) return;
      const items = focusables();
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener && typeof opener.focus === "function" && document.contains(opener)) opener.focus();
    };
  }, [open, escape, initialFocus]);

  return ref;
}
