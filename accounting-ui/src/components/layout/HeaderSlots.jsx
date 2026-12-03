import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { createPortal } from "react-dom";

// Test Case 1 Phase A - the one global header (GlobalHeader.jsx) exposes three
// slots that a page may fill with ITS OWN working controls (the Dashboard puts
// its company, branch, period, Settings and signed-in user there), so the
// header is shared without duplicating any control or moving any page logic.
//   start - left side (Dashboard: Company)
//   tools - right side, before the theme switch (Dashboard: Branch, Period)
//   user  - right end (Dashboard: Settings, signed-in user)
const SlotsContext = createContext(null);
const RegisterContext = createContext(null);

export function HeaderSlotsProvider({ children }) {
  const [slots, setSlots] = useState({ start: null, tools: null, user: null });
  const register = useCallback((name, el) => {
    setSlots((s) => (s[name] === el ? s : { ...s, [name]: el }));
  }, []);
  const refs = useMemo(
    () => ({
      start: (el) => register("start", el),
      tools: (el) => register("tools", el),
      user: (el) => register("user", el),
    }),
    [register]
  );
  return (
    <RegisterContext.Provider value={refs}>
      <SlotsContext.Provider value={slots}>{children}</SlotsContext.Provider>
    </RegisterContext.Provider>
  );
}

// Ref callbacks for the header's slot elements (stable for the app's life).
export function useHeaderSlotRefs() {
  return useContext(RegisterContext);
}

// Renders children into the named header slot when the global header is on
// screen; otherwise returns null so the caller can render them in place
// (pages rendered outside the app shell keep working unchanged).
export function useHeaderPortal() {
  const slots = useContext(SlotsContext);
  return useCallback(
    (name, children) => {
      const el = slots?.[name];
      return el ? createPortal(children, el) : null;
    },
    [slots]
  );
}

export function useHasHeaderSlots() {
  const slots = useContext(SlotsContext);
  return !!(slots && slots.start && slots.tools && slots.user);
}
