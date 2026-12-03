"use client";

import { useEffect, useSyncExternalStore } from "react";
import { profileApi, visitsApi } from "./api/caregiver";

const PREF_KEY = "caresaath.caregiver.shareLocation";
const PREF_EVENT = "caresaath:location-pref";

/** Live-location tracking preference (default on while caregiver is active in the app). */
export function getLocationSharing(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setLocationSharing(on: boolean) {
  try {
    localStorage.setItem(PREF_KEY, on ? "on" : "off");
  } catch {
    // ignore (private mode / quota)
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREF_EVENT));
}

function subscribe(cb: () => void) {
  window.addEventListener(PREF_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(PREF_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

export function useLocationSharing(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, getLocationSharing, () => true);
  return [on, (v: boolean) => setLocationSharing(v)];
}

/**
 * While the caregiver app is open and active ("Active now"), automatically stream
 * GPS (`PATCH /caregiver/location`) so live proximity stays current.
 */
export function useLiveLocation(enabled: boolean) {
  const [sharing] = useLocationSharing();
  useEffect(() => {
    if (!enabled || !sharing || typeof navigator === "undefined" || !navigator.geolocation) return;
    let stopped = false;
    const push = () => {
      if (document.visibilityState !== "visible") return;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!stopped) profileApi.updateLocation(pos.coords.latitude, pos.coords.longitude).catch(() => undefined);
        },
        () => undefined,
        { enableHighAccuracy: false, maximumAge: 30_000, timeout: 10_000 },
      );
    };
    push();
    const iv = window.setInterval(push, 20_000);
    document.addEventListener("visibilitychange", push);
    return () => {
      stopped = true;
      window.clearInterval(iv);
      document.removeEventListener("visibilitychange", push);
    };
  }, [enabled, sharing]);
}

const activeStreams = new Map<string, { count: number; intervalId: number }>();

/**
 * While a specific visit is EN_ROUTE, stream GPS fixes to
 * `POST /caregiver/visits/:id/location` every ~12s.
 */
export function useVisitLocationStream(visitId: string, active: boolean) {
  useEffect(() => {
    if (!active || !visitId || typeof navigator === "undefined" || !navigator.geolocation) return;

    let entry = activeStreams.get(visitId);
    if (!entry) {
      const push = () => {
        if (document.visibilityState !== "visible") return;
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            visitsApi.postLocation(visitId, pos.coords.latitude, pos.coords.longitude).catch(() => undefined);
          },
          () => undefined,
          { enableHighAccuracy: false, maximumAge: 10_000, timeout: 10_000 },
        );
      };
      push();
      const iv = window.setInterval(push, 12_000);
      entry = { count: 1, intervalId: iv };
      activeStreams.set(visitId, entry);
    } else {
      entry.count += 1;
    }

    return () => {
      const current = activeStreams.get(visitId);
      if (current) {
        current.count -= 1;
        if (current.count <= 0) {
          window.clearInterval(current.intervalId);
          activeStreams.delete(visitId);
        }
      }
    };
  }, [visitId, active]);
}
