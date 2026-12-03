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
import { useToast } from "@shared/ui/toast";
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
    const rawDx = e.clientX - drag.startX;
    // In RTL, sliding left activates (negative delta) and sliding right deactivates.
    const isRtl = typeof document !== "undefined" && document.dir === "rtl";
    const dx = isRtl ? -rawDx : rawDx;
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
        "relative flex h-12 w-full shrink-0 cursor-pointer touch-none select-none items-center overflow-hidden rounded-full border p-1 transition-colors focus-visible:ring-2 focus-visible:ring-brand-500/40 focus-visible:outline-none",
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

      {/* Position the thumb via logical inset-inline-start so 100% flips cleanly in RTL. */}
      <div className="pointer-events-none absolute inset-y-1 right-1 left-1">
        <div
          style={{
            insetInlineStart: `calc(${progress * 100}% - ${progress * 44}px)`,
          }}
          className={clsx(
            "absolute top-0 flex h-10 w-10 items-center justify-center rounded-full bg-white text-[#0B5D4B] shadow-md",
            dragProgress === null && "transition-[inset-inline-start] duration-200 ease-out",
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
  const toast = useToast();
  const [sharing, setSharing] = useLocationSharing();
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });
  const visits = useQuery({ queryKey: [...keys.visits, "all"], queryFn: () => visitsApi.list({ limit: 100 }) });
  const [busy, setBusy] = useState(false);
  const [gpsBlocked, setGpsBlocked] = useState(false);

  const hasLiveVisit = Boolean(visits.data?.items?.some((v) => ACTIVE_STATUSES.includes(v.status)));
  const isActive = Boolean(sharing && (profile.data?.locationActive ?? false));
  const primaryCity = (profile.data?.serviceArea as { cities?: string[] } | undefined)?.cities?.[0] ?? "";
  const fallbackCoords = primaryCity ? CITY_CENTERS[primaryCity] : undefined;

  const goOnlineWithFallbackCity = () => {
    if (!fallbackCoords) {
      toast.error(t("gpsBlocked"));
      return;
    }
    setBusy(true);
    setGpsBlocked(false);
    setSharing(true);
    profileApi
      .updateLocation(fallbackCoords.lat, fallbackCoords.lng)
      .then(() => {
        void qc.invalidateQueries({ queryKey: keys.profile });
        void qc.invalidateQueries({ queryKey: keys.radar });
        toast.success(t("statusActive"));
      })
      .catch((err: unknown) => {
        setGpsBlocked(true);
        toast.error(err instanceof Error ? err.message : t("gpsBlocked"));
      })
      .finally(() => setBusy(false));
  };

  const handleToggle = (next: boolean) => {
    if (busy) return;
    setGpsBlocked(false);
    if (!next) {
      if (hasLiveVisit) {
        toast.error(t("activeVisitLock"));
        return;
      }
      setBusy(true);
      profileApi
        .stopLocation()
        .then(() => {
          setSharing(false);
          void qc.invalidateQueries({ queryKey: keys.profile });
          void qc.invalidateQueries({ queryKey: keys.radar });
          toast.info(t("statusOffline"));
        })
        .catch((err: unknown) => {
          setSharing(true);
          toast.error(err instanceof Error ? err.message : t("activeVisitLock"));
        })
        .finally(() => setBusy(false));
      return;
    }

    setSharing(true);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGpsBlocked(true);
      toast.error(t("gpsBlocked"));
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
            toast.success(t("statusActive"));
          })
          .catch((err: unknown) => {
            toast.error(err instanceof Error ? err.message : t("gpsBlocked"));
          })
          .finally(() => setBusy(false));
      },
      () => {
        setBusy(false);
        setGpsBlocked(true);
        toast.error(t("gpsBlocked"));
      },
      { enableHighAccuracy: false, maximumAge: 30_000, timeout: 10_000 },
    );
  };

  return (
    <Card className="flex flex-col justify-between gap-3.5 rounded-2xl border border-ink-100 bg-white p-4 shadow-card sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span
            className={clsx(
              "flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors",
              isActive ? "bg-brand-700 text-white" : "bg-ink-100 text-ink-400",
            )}
          >
            <Radio className={clsx("size-4.5", isActive && "animate-pulse")} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-bold text-ink-900">{t("title")}</p>
            <p className="mt-0.5 truncate text-xs text-ink-500">{isActive ? t("live") : t("hint")}</p>
          </div>
        </div>
        <span
          className={clsx(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold",
            isActive ? "bg-emerald-50 text-emerald-700" : "bg-ink-100 text-ink-600",
          )}
        >
          <span className={clsx("size-2 rounded-full", isActive ? "bg-emerald-500" : "bg-ink-400")} />
          {isActive ? t("statusActive") : t("statusOffline")}
        </span>
      </div>

      {gpsBlocked && !isActive && (
        <button
          type="button"
          onClick={goOnlineWithFallbackCity}
          disabled={busy}
          className="inline-flex h-9 w-full items-center justify-center rounded-xl border border-brand-300 bg-brand-50 px-3 text-xs font-bold text-brand-800 hover:bg-brand-100"
        >
          {t("useCityCenter", { city: primaryCity })}
        </button>
      )}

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
 * Card 2: "Emergency visits" — simple Switch toggle controlling ONLY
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

  const subtitle = on ? t("shortLive") : t("shortHint");

  return (
    <Card className="flex items-center justify-between gap-3.5 rounded-2xl border border-ink-100 bg-white p-4 shadow-card sm:px-5 sm:py-4">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className={clsx("flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors", on ? "bg-brand-100 text-brand-700" : "bg-ink-100 text-ink-400")}>
          <Zap className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-bold text-ink-900">{t("shortTitle")}</p>
          <p className="mt-0.5 truncate text-xs text-ink-500">{subtitle}</p>
        </div>
      </div>
      <Switch checked={on} onCheckedChange={(v) => toggle.mutate(v)} aria-label={t("shortTitle")} disabled={toggle.isPending || !profile.data} />
    </Card>
  );
}
