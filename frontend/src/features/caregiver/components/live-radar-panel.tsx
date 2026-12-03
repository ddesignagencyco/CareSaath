"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { CalendarDays, Check, Clock3, MapPin, Navigation, Repeat, Send, X, Zap } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useAction } from "@shared/api/use-action";
import { formatMoney } from "@shared/lib/format";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import type { CaregiverBookingListItem, CaregiverRadarRequest } from "@shared/caregiver-types";
import { Badge } from "@shared/ui/badge";
import { Button } from "@shared/ui/button";
import { Card } from "@shared/ui/card";
import { Input } from "@shared/ui/field";
import { RespondCountdown } from "@shared/ui/respond-countdown";
import { radarApi, profileApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";
import { CaregiverRadarMap, type CaregiverMapPin } from "./caregiver-radar-map";

function RadarRequestCard({
  req,
  selected,
}: {
  req: CaregiverRadarRequest;
  selected?: boolean;
}) {
  const t = useTranslations("caregiverA.radar");
  const L = useLabels();
  const f = useFmt();
  const now = useNow(60_000);
  const minAllowed = req.minRatePerVisit ?? 1000;
  const maxAllowed = req.maxRatePerVisit ?? 50_000_000;
  const canDirectAccept = req.offeredRate >= minAllowed && req.offeredRate <= maxAllowed;

  const [counterPkr, setCounterPkr] = useState(() =>
    String(Math.round((req.myOffer?.offeredRate ?? Math.max(req.offeredRate, minAllowed)) / 100)),
  );
  const [note, setNote] = useState(req.myOffer?.note ?? "");
  const [counterOpen, setCounterOpen] = useState(!canDirectAccept);

  const sendOffer = useAction(
    (payload: { offeredRate?: number; note?: string }) => radarApi.submitOffer(req.id, payload),
    { invalidate: [keys.radar], success: t("offerSentToast") },
  );
  const withdraw = useAction(() => radarApi.withdrawOffer(req.id), {
    invalidate: [keys.radar],
    success: t("withdrawnToast"),
  });

  const km = (req.distanceMeters / 1000).toFixed(1);
  const parsedPkr = Number(counterPkr);
  const parsedCounterPkr = Number.isFinite(parsedPkr) ? Math.round(parsedPkr * 100) : NaN;
  const counterValid =
    Number.isFinite(parsedCounterPkr) && parsedCounterPkr >= minAllowed && parsedCounterPkr <= maxAllowed;

  const windowLabel =
    req.timeWindowStart && req.timeWindowEnd ? f.timeWindow(req.timeWindowStart, req.timeWindowEnd) : "";
  const dateLabel = req.startDate && now ? f.relativeDay(req.startDate, now) : (req.startDate ?? "");
  const scheduleBadge = req.isUrgent
    ? t("urgentBadge")
    : req.bookingType === "RECURRING"
      ? t("regularBadge", { count: req.visitCount, window: windowLabel })
      : t("scheduledBadge", { date: dateLabel, window: windowLabel });

  return (
    <div id={`radar-req-${req.id}`}>
      <Card
        className={clsx(
          "overflow-hidden border-2 bg-white shadow-card transition-all",
          selected ? "border-brand-600 ring-2 ring-brand-500/25" : "border-brand-200",
        )}
      >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-brand-100 bg-brand-50/70 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={req.isUrgent ? "accent" : req.bookingType === "RECURRING" ? "info" : "brand"}>
            {req.isUrgent ? (
              <Zap className="size-3" />
            ) : req.bookingType === "RECURRING" ? (
              <Repeat className="size-3" />
            ) : (
              <CalendarDays className="size-3" />
            )}
            {scheduleBadge}
          </Badge>
          <span className="text-xs font-extrabold text-brand-900">{L.specialty(req.specialty)}</span>
        </div>
        <RespondCountdown respondBy={req.expiresAt} />
      </div>

      <div className="space-y-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-base font-extrabold text-ink-900">{req.patientFirstName}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-ink-600">
              <span className="inline-flex items-center gap-1 font-semibold text-brand-700">
                <Navigation className="size-3" /> {km} km (~{req.etaMinutes} min)
              </span>
              <span className="inline-flex items-center gap-1 truncate">
                <MapPin className="size-3 text-ink-400" /> {req.addressPreview}, {req.city}
              </span>
            </p>
            {!req.isUrgent && req.bookingType === "RECURRING" && req.recurrenceDays.length > 0 && (
              <p className="mt-1 inline-flex items-center gap-1.5 text-xs font-semibold text-ink-600">
                <Clock3 className="size-3.5 text-brand-600" />
                {req.startDate} → {req.endDate} · {f.weekdays(req.recurrenceDays)}
              </p>
            )}
            {req.notes && <p className="mt-2 rounded-lg bg-ink-25 px-3 py-2 text-xs text-ink-700">{req.notes}</p>}
          </div>
          <div className="shrink-0 rounded-xl border border-brand-200 bg-brand-50 px-3 py-2 text-end">
            <p className="text-[11px] font-semibold text-brand-700">{t("customerOffer")}</p>
            <p className="tabular text-lg font-extrabold text-brand-900">{formatMoney(req.offeredRate)}</p>
            {req.visitCount > 1 && (
              <p className="text-[10px] font-bold text-brand-700">
                / visit · {req.visitCount} visits
              </p>
            )}
          </div>
        </div>

        {req.myOffer && req.myOffer.status === "PENDING" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success-200 bg-success-50 px-3 py-2 text-xs font-semibold text-success-800">
            <span>{t("waitingCustomer", { amount: formatMoney(req.myOffer.offeredRate) })}</span>
            <button
              type="button"
              onClick={() => withdraw.mutate(undefined)}
              disabled={withdraw.isPending}
              className="inline-flex items-center gap-1 font-bold text-danger-700 hover:underline"
            >
              <X className="size-3.5" /> {t("withdraw")}
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {canDirectAccept && (
            <Button
              size="sm"
              loading={sendOffer.isPending}
              onClick={() => sendOffer.mutate({ offeredRate: req.offeredRate })}
            >
              <Check className="size-4" /> {t("acceptAt", { amount: formatMoney(req.offeredRate) })}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setCounterOpen((v) => !v)}
          >
            {counterOpen ? t("hideCounter") : t("counterOffer")}
          </Button>
        </div>

        {counterOpen && (
          <div className="space-y-2.5 rounded-xl border border-ink-100 bg-ink-25 p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {[20000, 50000, 100000].map((bump) => {
                const candidate = Math.min(maxAllowed, Math.max(minAllowed, req.offeredRate + bump));
                return (
                  <button
                    key={bump}
                    type="button"
                    onClick={() => setCounterPkr(String(Math.round(candidate / 100)))}
                    className={clsx(
                      "rounded-full border px-2.5 py-1 text-xs font-bold transition-colors",
                      parsedCounterPkr === candidate
                        ? "border-brand-500 bg-brand-50 text-brand-800"
                        : "border-ink-200 bg-white text-ink-700 hover:border-brand-300",
                    )}
                  >
                    {formatMoney(candidate)}
                  </button>
                );
              })}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_1fr]">
              <Input
                type="number"
                min={Math.ceil(minAllowed / 100)}
                max={Math.floor(maxAllowed / 100)}
                step={50}
                value={counterPkr}
                onChange={(e) => setCounterPkr(e.target.value)}
                aria-label={t("yourOfferLabel")}
              />
              <Input
                value={note}
                maxLength={200}
                placeholder={t("notePlaceholder")}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end">
              <Button
                size="sm"
                className="w-full sm:w-auto"
                loading={sendOffer.isPending}
                disabled={!counterValid}
                onClick={() =>
                  sendOffer.mutate({
                    offeredRate: parsedCounterPkr,
                    ...(note.trim() ? { note: note.trim() } : {}),
                  })
                }
              >
                <Send className="size-3.5" /> {t("sendOffer")}
              </Button>
            </div>
            {!counterValid && (
              <p className="text-xs font-semibold text-danger-600">
                {t("bracketHint", { min: formatMoney(minAllowed), max: formatMoney(maxAllowed) })}
              </p>
            )}
          </div>
        )}
      </div>
    </Card>
    </div>
  );
}

/**
 * Live radar map + broadcast request cards for online caregivers across urgent,
 * scheduled, and regular requests, plus pending direct booking pins on the map.
 */
export function CaregiverLiveRadarPanel({
  enabled,
  directRequests = [],
  showOfflinePrompt = false,
}: {
  enabled: boolean;
  directRequests?: CaregiverBookingListItem[];
  showOfflinePrompt?: boolean;
}) {
  const t = useTranslations("caregiverA.radar");
  const L = useLabels();
  const router = useRouter();
  const qc = useQueryClient();
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<"ALL" | "urgent" | "scheduled" | "regular">("ALL");

  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get, enabled });
  const radar = useQuery({
    queryKey: keys.radar,
    queryFn: radarApi.radar,
    enabled,
    refetchInterval: 8_000,
  });

  useEffect(() => {
    const onAccepted = (ev: Event) => {
      const detail = (ev as CustomEvent<{ visitId?: string }>).detail;
      if (detail?.visitId) {
        void qc.invalidateQueries({ queryKey: keys.visits });
        void qc.invalidateQueries({ queryKey: keys.bookings });
        router.push(`/caregiver/visits/${detail.visitId}`);
      }
    };
    window.addEventListener("caresaath:offer-accepted", onAccepted);
    return () => window.removeEventListener("caresaath:offer-accepted", onAccepted);
  }, [qc, router]);

  const isOnline = Boolean(radar.data?.online ?? radar.data?.availableNow);
  if (!enabled || !isOnline) {
    if (!showOfflinePrompt) return null;
    return (
      <section className="rounded-2xl border border-dashed border-ink-200 bg-ink-25/80 p-4 text-xs font-medium text-ink-600 sm:p-5">
        {t("offlineHint")}
      </section>
    );
  }

  const items = radar.data?.items ?? [];
  const cgLat = radar.data?.caregiverLat ?? 31.5204;
  const cgLng = radar.data?.caregiverLng ?? 74.3587;

  const pins: CaregiverMapPin[] = [
    ...items.map((req) => ({
      id: req.id,
      lat: req.lat,
      lng: req.lng,
      title: req.patientFirstName,
      offeredRate: req.offeredRate,
      kind: req.isUrgent ? ("urgent" as const) : req.bookingType === "RECURRING" ? ("regular" as const) : ("scheduled" as const),
    })),
    ...directRequests
      .filter((b) => Number.isFinite(Number(b.address.latitude)) && Number.isFinite(Number(b.address.longitude)))
      .map((b) => ({
        id: b.id,
        lat: Number(b.address.latitude),
        lng: Number(b.address.longitude),
        title: b.patient.name,
        offeredRate: b.rateSnapshot - b.discountAmount,
        kind: "direct" as const,
      })),
  ];

  const handleSelectPin = (id: string) => {
    setSelectedPinId(id);
    const el = document.getElementById(`radar-req-${id}`);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const filteredItems = items.filter((req) => {
    if (kindFilter === "ALL") return true;
    const reqKind = req.isUrgent ? "urgent" : req.bookingType === "RECURRING" ? "regular" : "scheduled";
    return reqKind === kindFilter;
  });
  const specialtyLabel = profile.data?.specialty ? L.specialty(profile.data.specialty) : "CareSaath";
  const urgentEnabled = Boolean(radar.data?.acceptingImmediate);

  return (
    <section className="space-y-4">
      <div className="rounded-3xl bg-[#0B3B32] p-5 text-white shadow-pop sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1">
            <p className="text-[11px] font-bold tracking-wider text-emerald-300 uppercase">
              {t("dispatchEyebrow", { specialty: specialtyLabel })}
            </p>
            <h2 className="flex items-center gap-2 text-lg font-extrabold tracking-tight text-white sm:text-xl">
              <span className="relative flex size-2.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex size-2.5 rounded-full bg-emerald-400" />
              </span>
              {t("sectionTitle")} ({items.length})
            </h2>
            <p className="text-xs text-emerald-100/80">
              {t("dispatchSubtitle", { urgent: urgentEnabled ? "true" : "false" })}
            </p>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ["ALL", t("filterAll")],
                ["urgent", t("filterUrgent")],
                ["scheduled", t("filterScheduled")],
                ["regular", t("filterRegular")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setKindFilter(val)}
                className={clsx(
                  "rounded-full border px-3 py-1 text-xs font-bold transition-colors",
                  kindFilter === val
                    ? "border-emerald-400 bg-emerald-400 text-[#06241e]"
                    : "border-white/25 bg-white/10 text-white hover:bg-white/20",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <CaregiverRadarMap
        caregiverLat={cgLat}
        caregiverLng={cgLng}
        youLabel={t("youOnlinePin")}
        pins={pins}
        selectedId={selectedPinId}
        onSelectPin={handleSelectPin}
        summaryLabel={`${t("sectionTitle")} · ${pins.length}`}
        emptyHint={t("mapEmptyHint")}
        className="h-72 sm:h-80"
      />

      {filteredItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-ink-200 bg-white p-5 text-center text-xs text-ink-600">
          {t("listeningHint")}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filteredItems.map((req) => (
            <RadarRequestCard key={req.id} req={req} selected={selectedPinId === req.id} />
          ))}
        </div>
      )}
    </section>
  );
}
