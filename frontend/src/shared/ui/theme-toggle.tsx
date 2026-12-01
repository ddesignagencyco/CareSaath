"use client";

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "caresaath.theme";
const EVENT = "caresaath:theme";

/**
 * Current theme, read from the attribute the pre-paint script in layout.tsx
 * sets (saved choice, else the OS preference). Keeping the DOM as the single
 * source of truth avoids a hydration mismatch and a state write on mount.
 */
function subscribe(onChange: () => void) {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

const readDark = () => document.documentElement.dataset.theme === "dark";

/**
 * Circular bordered theme toggle matching the CareSaath header icon.
 */
export function ThemeToggle() {
  const dark = useSyncExternalStore(subscribe, readDark, () => false);

  function toggle() {
    const next = !dark;
    if (next) {
      document.documentElement.dataset.theme = "dark";
    } else {
      delete document.documentElement.dataset.theme;
    }
    try {
      localStorage.setItem(STORAGE_KEY, next ? "dark" : "light");
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new Event(EVENT));
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={dark}
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      title={dark ? "Switch to light mode" : "Switch to dark mode"}
      className="inline-flex size-9 items-center justify-center rounded-full border border-ink-200/80 bg-white text-ink-700 transition-colors hover:bg-ink-50 hover:text-ink-900"
    >
      {/* Half-filled sun icon matching the header design */}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-[18px]"
      >
        <circle cx="12" cy="12" r="4" />
        <path d="M12 8a4 4 0 0 1 0 8z" fill="currentColor" />
        <path d="M12 2v2" />
        <path d="M12 20v2" />
        <path d="m4.93 4.93 1.41 1.41" />
        <path d="m17.66 17.66 1.41 1.41" />
        <path d="M2 12h2" />
        <path d="M20 12h2" />
        <path d="m6.34 17.66-1.41 1.41" />
        <path d="m19.07 4.93-1.41 1.41" />
      </svg>
    </button>
  );
}
