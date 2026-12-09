import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import "./UnsavedChangesDialog.css";

// Phase C2.4a-F1 - "You have unsaved changes": a non-blocking Stay / Discard
// dialog (replaces the blocking browser confirm box the File Set-Up record pages
// used). Stay keeps the draft and the current record; Discard lets the
// requested action continue. Escape, the backdrop and Stay all mean Stay.
export function UnsavedChangesDialog({ message, onStay, onDiscard }) {
  const stayRef = useRef(null);
  const discardRef = useRef(null);

  useEffect(() => {
    const previous = document.activeElement;
    stayRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
    };
  }, []);

  function onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      onStay();
      return;
    }
    // keep keyboard focus inside the dialog (two buttons)
    if (e.key === "Tab") {
      e.preventDefault();
      (document.activeElement === stayRef.current ? discardRef : stayRef).current?.focus();
    }
  }

  return createPortal(
    <div className="ucd-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onStay(); }}>
      <div
        className="ucd-box"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ucd-title"
        aria-describedby="ucd-message"
        onKeyDown={onKeyDown}
        data-testid="unsaved-dialog"
      >
        <h2 id="ucd-title" className="ucd-title">Unsaved changes</h2>
        <p id="ucd-message" className="ucd-message">{message}</p>
        <div className="ucd-actions">
          <button type="button" ref={stayRef} className="ucd-btn" onClick={onStay} data-testid="unsaved-stay">Stay</button>
          <button type="button" ref={discardRef} className="ucd-btn ucd-btn-danger" onClick={onDiscard} data-testid="unsaved-discard">Discard</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// ask(message) -> Promise<boolean>: true = Discard, false = Stay. Render
// `dialog` once in the page. A newer request answers an older one with Stay.
export function useDiscardConfirm() {
  const [request, setRequest] = useState(null);
  const resolverRef = useRef(null);

  const ask = useCallback(
    (message) =>
      new Promise((resolve) => {
        resolverRef.current?.(false);
        resolverRef.current = resolve;
        setRequest({ message });
      }),
    []
  );

  const settle = useCallback((value) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setRequest(null);
    resolve?.(value);
  }, []);

  // a page that unmounts with the dialog open keeps nothing waiting
  useEffect(() => () => resolverRef.current?.(false), []);

  const dialog = request ? (
    <UnsavedChangesDialog message={request.message} onStay={() => settle(false)} onDiscard={() => settle(true)} />
  ) : null;

  return { ask, dialog };
}

// While `active` (the page has unsaved changes):
//   * an in-app link (sidebar, header, any <a href> to this site) asks first;
//     Discard then opens it, Stay keeps the page and its draft;
//   * reloading or closing the tab shows the browser's own leave-page prompt
//     (the only one browsers allow for unload).
// The router is a <BrowserRouter> (no navigation blocker), so the browser's
// Back / Forward buttons are not intercepted.
export function useUnsavedNavigationGuard(active, ask, message) {
  const navigate = useNavigate();
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    function onBeforeUnload(e) {
      if (!activeRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    }

    function onClick(e) {
      if (!activeRef.current || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const to = `${url.pathname}${url.search}${url.hash}`;
      if (to === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
      // capture phase on the document: runs before React's own link handler
      e.preventDefault();
      e.stopPropagation();
      ask(message).then((discard) => {
        if (discard) {
          activeRef.current = false;
          navigate(to);
        }
      });
    }

    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [ask, navigate, message]);
}
