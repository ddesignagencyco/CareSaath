"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { ArrowLeft, ArrowRight, Radio, Zap } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { ACTIVE_STATUSES } from "@shared/lib/visit";
import { useAction } from "@shared/api/use-action";
import { Card } from "@shared/ui/card";
import { Switch } from "@shared/ui/switch";
import { profileApi, visitsApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";
import { useLocationSharing } from "@/features/caregiver/lib/use-live-location";

function SlideToToggle({
  active,
  disabled,
  activateLabel,
  deactivateLabel,
  ariaLabel,
  onToggle,
}: {
  active: boolean;
  disabled: boolean;
  activateLabel: string;
  deactivateLabel: string;
  ariaLabel: string;
  onToggle: (next: boolean) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    maxTravel: number;
    moved: boolean;
    baseProgress: number;
  } | null>(null);
  const [dragProgress, setDragProgress] = useState<number | null>(null);

  const progress = dragProgress ?? (active ? 1 : 0);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const track = trackRef.current;
    if (!track) return;
    const thumbWidth = 44;
    const padding = 8;
    const maxTravel = Math.max(1, track.clientWidth - thumbWidth - padding);
    track.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      maxTravel,
      moved: false,
      baseProgress: active ? 1 : 0,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) > 4) drag.moved = true;
    const next = Math.min(1, Math.max(0, drag.baseProgress + dx / drag.maxTravel));
    setDragProgress(next);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    const current = dragProgress ?? drag.baseProgress;
    setDragProgress(null);

    if (!drag.moved) {
      onToggle(!active);
      return;
    }
    if (!active && current >= 0.65) {
      onToggle(true);
    } else if (active && current <= 0.35) {
      onToggle(false);
    }
  };

  return (
    <div
      ref={trackRef}
      role="switch"
      tabIndex={disabled ? -1 : 0}
      aria-checked={active}
      aria-label={ariaLabel}
      aria-disabled={disabled}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle(!active);
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={() => {
        dragRef.current = null;
        setDragProgress(null);
      }}
      className={clsx(
        "relative flex h-12 w-full shrink-0 cursor-pointer touch-none select-none items-center overflow-hidden rounded-full border p-1 transition-colors focus-visible:ring-2 focus-visible:ring-brand-500/40 focus-visible:outline-none sm:w-56",
        active
          ? "border-emerald-400/50 bg-gradient-to-r from-emerald-600 via-brand-600 to-brand-700 text-white shadow-inner"
          : "border-white/25 bg-gradient-to-b from-ink-500/90 to-ink-700/95 text-white shadow-inner",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span
        className={clsx(
          "pointer-events-none w-full truncate text-center text-xs font-extrabold tracking-wide",
          active ? "pe-12 ps-3" : "ps-12 pe-3",
        )}
      >
        {active ? deactivateLabel : activateLabel}
      </span>

      {/* Position the thumb via `left` inside the padded track so 100% resolves against track width, not thumb width. */}
      <div className="pointer-events-none absolute inset-y-1 right-1 left-1">
        <div
          style={{
            left: `calc(${progress * 100}% - ${progress * 44}px)`,
          }}
          className={clsx(
            "absolute top-0 flex h-10 w-11 items-center justify-center rounded-full border border-white/60 bg-white/25 text-white shadow-md backdrop-blur-sm",
            dragProgress === null && "transition-[left] duration-200 ease-out",
          )}
        >
          {active ? (
            <ArrowLeft className="rtl:-scale-x-100 size-5 stroke-[2.5]" />
          ) : (
            <ArrowRight className="rtl:-scale-x-100 size-5 stroke-[2.5]" />
          )}
        </div>
      </div>
    </div>
  );
}

const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Lahore: { lat: 31.5204, lng: 74.3587 },
  Karachi: { lat: 24.8607, lng: 67.0011 },
  Islamabad: { lat: 33.6844, lng: 73.0479 },
  Rawalpindi: { lat: 33.5651, lng: 73.0169 },
  Faisalabad: { lat: 31.4504, lng: 73.135 },
  Multan: { lat: 30.1575, lng: 71.5249 },
  Peshawar: { lat: 34.0151, lng: 71.5249 },
  Quetta: { lat: 30.1798, lng: 66.975 },
};

/**
 * Card 1: "Active Now" — Slide to go active/offline in the app. Automatically captures
 * live browser GPS location when slid active and stops live location when slid off.
 */
export function ActiveNowSlideCard() {
  const t = useTranslations("caregiverA.activeNow");
  const qc = useQueryClient();
  const [sharing, setSharing] = useLocationSharing();
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });
  const visits = useQuery({ queryKey: [...keys.visits, "all"], queryFn: () => visitsApi.list({ limit: 100 }) });
  const [busy, setBusy] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  const hasLiveVisit = Boolean(visits.data?.items?.some((v) => ACTIVE_STATUSES.includes(v.status)));
  const isActive = Boolean(sharing && (profile.data?.locationActive ?? false));
  const primaryCity = (profile.data?.serviceArea as { cities?: string[] } | undefined)?.cities?.[0] || "Lahore";

  const goOnlineWithFallbackCity = () => {
    const coords = CITY_CENTERS[primaryCity] ?? CITY_CENTERS.Lahore!;
    setBusy(true);
    setGpsError(null);
    setSharing(true);
    profileApi
      .updateLocation(coords.lat, coords.lng)
      .then(() => {
        void qc.invalidateQueries({ queryKey: keys.profile });
        void qc.invalidateQueries({ queryKey: keys.radar });
      })
      .catch((err: unknown) => {
        setGpsError(err instanceof Error ? err.message : t("gpsBlocked"));
      })
      .finally(() => setBusy(false));
  };

  const handleToggle = (next: boolean) => {
    if (busy) return;
    setGpsError(null);
    if (!next) {
      if (hasLiveVisit) {
        setGpsError(t("activeVisitLock"));
        return;
      }
      setBusy(true);
      profileApi
        .stopLocation()
        .then(() => {
          setSharing(false);
          void qc.invalidateQueries({ queryKey: keys.profile });
          void qc.invalidateQueries({ queryKey: keys.radar });
        })
        .catch((err: unknown) => {
          setSharing(true);
          setGpsError(err instanceof Error ? err.message : t("activeVisitLock"));
        })
        .finally(() => setBusy(false));
      return;
    }

    setSharing(true);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGpsError(t("gpsBlocked"));
      return;
    }
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        profileApi
          .updateLocation(pos.coords.latitude, pos.coords.longitude)
          .then(() => {
            void qc.invalidateQueries({ queryKey: keys.profile });
            void qc.invalidateQueries({ queryKey: keys.radar });
          })
          .finally(() => setBusy(false));
      },
      () => {
        setBusy(false);
        setGpsError(t("gpsBlocked"));
      },
      { enableHighAccuracy: false, maximumAge: 30_000, timeout: 10_000 },
    );
  };

  return (
    <Card className="flex h-full flex-col justify-between gap-4 p-5">
      <div className="flex items-start gap-3.5">
        <span
          className={clsx(
            "flex size-11 shrink-0 items-center justify-center rounded-xl transition-colors",
            isActive ? "bg-emerald-600 text-white" : "bg-ink-100 text-ink-400",
          )}
        >
          <Radio className={clsx("size-5", isActive && "animate-pulse")} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-bold text-ink-900">
            <span>{t("title")}</span>
            <span
              className={clsx(
                "inline-flex items-center gap-1.5 text-xs font-semibold",
                isActive ? "text-success-700" : "text-ink-500",
              )}
            >
              <span className={clsx("size-1.5 rounded-full", isActive ? "bg-success-500" : "bg-ink-400")} />
              {isActive ? t("statusActive") : t("statusOffline")}
            </span>
          </p>
          <p className="mt-0.5 min-h-[2.5rem] text-sm text-ink-500">
            {isActive ? (hasLiveVisit ? t("activeVisitStayOnline") : t("live")) : t("hint")}
          </p>
          {gpsError && (
            <div className="mt-1 space-y-1.5">
              <p className="text-xs font-semibold text-danger-600">{gpsError}</p>
              {!isActive && (
                <button
                  type="button"
                  onClick={goOnlineWithFallbackCity}
                  disabled={busy}
                  className="inline-flex items-center rounded-full border border-brand-300 bg-brand-50 px-3 py-1 text-xs font-bold text-brand-800 hover:bg-brand-100"
                >
                  {t("useCityCenter", { city: primaryCity })}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <SlideToToggle
        active={isActive}
        disabled={busy || !profile.data}
        activateLabel={t("slideOn")}
        deactivateLabel={t("slideOff")}
        ariaLabel={t("title")}
        onToggle={handleToggle}
      />
    </Card>
  );
}

/**
 * Card 2: "Available for emergency visits" — simple Switch toggle controlling ONLY
 * urgent/emergency visit opt-in (`acceptingImmediate`), independent of scheduled bookings.
 */
export function AvailableNowCard() {
  const t = useTranslations("caregiverA.availableNow");
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });
  const on = profile.data?.acceptingImmediate ?? false;

  const toggle = useAction((available: boolean) => profileApi.setAvailableNow(available), {
    invalidate: [keys.profile, keys.radar],
    success: null,
  });

  const subtitle = on ? t("live") : t("hint");

  return (
    <Card className="flex h-full items-center justify-between gap-4 p-5">
      <div className="flex min-w-0 flex-1 items-start gap-3.5">
        <span className={clsx("flex size-11 shrink-0 items-center justify-center rounded-xl transition-colors", on ? "bg-brand-600 text-white" : "bg-ink-100 text-ink-400")}>
          <Zap className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-bold text-ink-900">
            <span>{t("title")}</span>
            <span className={clsx("inline-flex items-center gap-1.5 text-xs font-semibold", on ? "text-success-700" : "text-ink-500")}>
              <span className={clsx("size-1.5 rounded-full", on ? "bg-success-500" : "bg-ink-400")} />
              {on ? t("statusLive") : t("statusPaused")}
            </span>
          </p>
          <p className="mt-0.5 min-h-[2.5rem] text-sm text-ink-500">{subtitle}</p>
        </div>
      </div>
      <Switch checked={on} onCheckedChange={(v) => toggle.mutate(v)} aria-label={t("title")} disabled={toggle.isPending || !profile.data} />
    </Card>
  );
}
