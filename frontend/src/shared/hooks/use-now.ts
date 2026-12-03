"use client";

import { useSyncExternalStore } from "react";
import { serverNowMs } from "../api/http";

/**
 * Current server-calibrated time, re-rendering every `intervalMs`. Returns 0
 * during server prerender (Next 16 rejects clock reads there), so callers treat
 * 0 as "unknown" and render a neutral fallback.
 */
export function useNow(intervalMs = 1000): number {
  return useSyncExternalStore(
    (onChange) => {
      const id = setInterval(onChange, intervalMs);
      return () => clearInterval(id);
    },
    () => Math.floor(serverNowMs() / intervalMs) * intervalMs,
    () => 0,
  );
}
