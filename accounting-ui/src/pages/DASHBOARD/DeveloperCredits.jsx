import { useEffect, useRef } from "react";

// Test Case 1 Phase A - the developer-credits popup, restored from the original
// Dashboard (git show 3a3a76b^:accounting-ui/src/pages/DASHBOARD/dashboard.jsx,
// introduced in 6b6f07b; removed by the A1 header change 3a3a76b). Same text
// and the same small centred box (.simple-dev-*, Dashboard.css). APPROVED
// hidden interaction: the final period of "Figures from your posted accounting
// records." opens it. Never opens by itself. Do not remove in future redesigns.
export const DEVELOPER_CREDITS_TEXT = "Developed by JJ and DJ with JR ";

// The sentence's final period - a real button (mouse + Enter / Space), with
// an accessible name, that looks exactly like the period it replaces.
export function CreditsPeriod({ onOpen, triggerRef }) {
  return (
    <button
      type="button"
      ref={triggerRef}
      className="secret-period"
      onClick={onOpen}
      aria-label="Developer credits"
      aria-haspopup="dialog"
      data-testid="dash-credits-trigger"
    >
      .
    </button>
  );
}

// The popup: closes with its × button, Escape or a click outside the box; focus
// moves to the close button, stays in the dialog while it is open, and goes
// back to the period (returnFocusRef) when the dialog closes.
export function DeveloperCreditsDialog({ onClose, returnFocusRef }) {
  const closeRef = useRef(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab") {
        // the close button is the dialog's only control
        e.preventDefault();
        closeRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const trigger = returnFocusRef?.current;
    return () => {
      document.removeEventListener("keydown", onKey);
      trigger?.focus();
    };
  }, [onClose, returnFocusRef]);
  return (
    <div className="simple-dev-modal" onClick={onClose} data-testid="dash-credits-backdrop">
      <div
        className="simple-dev-box"
        role="dialog"
        aria-modal="true"
        aria-label="Developer credits"
        aria-describedby="dash-credits-text"
        onClick={(e) => e.stopPropagation()}
        data-testid="dash-credits-dialog"
      >
        <button type="button" ref={closeRef} className="simple-dev-close" onClick={onClose} aria-label="Close developer credits">
          ×
        </button>

        <p id="dash-credits-text">{DEVELOPER_CREDITS_TEXT}</p>
      </div>
    </div>
  );
}
