"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { Radio, Send, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAction } from "@shared/api/use-action";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import type { CaregiverBookingListItem, CaregiverRadarRequest } from "@shared/caregiver-types";
import { Button } from "@shared/ui/button";
import { Input } from "@shared/ui/field";
import { Avatar } from "@shared/ui/misc";
import { RespondCountdown } from "@shared/ui/respond-countdown";
import { bookingsApi, radarApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";
import { CaregiverRadarMap, type CaregiverMapPin } from "./caregiver-radar-map";
import { DeclineBookingDialog } from "./decline-booking-dialog";

function formatPkr(paisa: number): string {
  return `PKR ${Math.round(paisa / 100).toLocaleString("en-PK")}`;
}

function RadarRequestRow({
  req,
  selected,
  onSelect,
  onDismiss,
}: {
  req: CaregiverRadarRequest;
  selected?: boolean;
  onSelect?: () => void;
  onDismiss: (id: string) => void;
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

  const windowStartOnly = req.timeWindowStart ? f.time(req.timeWindowStart) : "";
  const dateLabel = req.startDate && now ? f.relativeDay(req.startDate, now) : (req.startDate ?? "");
  const whenSummary = req.isUrgent
    ? t("nowLabel")
    : req.bookingType === "RECURRING"
      ? `${req.visitCount}x · ${windowStartOnly || dateLabel}`
      : [dateLabel, windowStartOnly].filter(Boolean).join(" · ");

  const subtitle = [
    req.notes?.trim() || undefined,
    `${km} km`,
    req.addressPreview,
    whenSummary,
  ]
    .filter(Boolean)
    .join(" · ");

  const hasPendingOffer =
    req.myOffer?.status === "PENDING" &&
    (!req.myOffer.expiresAt || !now || new Date(req.myOffer.expiresAt).getTime() > now);
  const wasDeclinedByCustomer = req.myOffer?.status === "REJECTED";
  const counterChips = Array.from(
    new Set(
      [20000, 50000, 100000].map((bump) =>
        Math.min(maxAllowed, Math.max(minAllowed, req.offeredRate + bump)),
      ),
    ),
  ).filter((candidate) => candidate !== req.offeredRate || minAllowed === maxAllowed);
  const showChips = counterChips.length > 1 || (counterChips.length === 1 && counterChips[0] !== req.offeredRate);

  return (
    <div
      id={`radar-req-${req.id}`}
      role={onSelect ? "button" : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (onSelect && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={clsx(
        "rounded-2xl border bg-white p-4 shadow-xs transition-all",
        onSelect && "cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#0B5D4B]/30",
        selected ? "border-[#0B5D4B] ring-2 ring-[#0B5D4B]/15" : "border-ink-200/80 hover:border-brand-300",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Avatar
            name={req.patientFirstName}
            size="md"
            className={clsx(
              "!rounded-xl font-extrabold",
              req.isUrgent ? "!bg-[#0B5D4B] !text-white" : "!bg-brand-50 !text-brand-800",
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="truncate text-sm font-bold text-ink-900">
                {req.patientFirstName} · {L.specialty(req.specialty)}
              </p>
              {req.isUrgent ? (
                <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-700">
                  {t("urgentTag")}
                </span>
              ) : req.bookingType === "RECURRING" ? (
                <span className="inline-flex items-center rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-bold text-sky-700">
                  {t("regularTag")}
                </span>
              ) : (
                <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                  {t("scheduledTag")}
                </span>
              )}
              <RespondCountdown respondBy={req.expiresAt} />
            </div>
            <p className="mt-1 truncate text-xs text-ink-500">{subtitle}</p>
          </div>
        </div>

        <div className="shrink-0 text-end">
          <p className="tabular text-base font-extrabold text-ink-900">{formatPkr(req.offeredRate)}</p>
          <p className="text-[11px] text-ink-400">
            {req.visitCount > 1 ? `/ visit · ${req.visitCount}x` : t("offeredFee")}
          </p>
        </div>
      </div>

      {hasPendingOffer && req.myOffer && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs font-semibold text-emerald-900"
        >
          <span>{t("waitingCustomer", { amount: formatPkr(req.myOffer.offeredRate) })}</span>
          <button
            type="button"
            onClick={() => withdraw.mutate(undefined)}
            disabled={withdraw.isPending}
            className="inline-flex items-center gap-1 font-bold text-danger-700 hover:underline disabled:opacity-50"
          >
            <X className="size-3.5" /> {t("withdraw")}
          </button>
        </div>
      )}

      {!hasPendingOffer && wasDeclinedByCustomer && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mt-3 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs font-medium text-amber-900"
        >
          {t("offerDeclinedNotice")}
        </div>
      )}

      {!hasPendingOffer && (
        <>
          <div
            onClick={(e) => e.stopPropagation()}
            className="mt-3 flex flex-wrap items-center gap-2"
          >
            <Button
              size="sm"
              variant="secondary"
              className="!h-8 !rounded-lg !px-3.5 text-xs font-semibold"
              disabled={sendOffer.isPending || withdraw.isPending}
              onClick={() => onDismiss(req.id)}
            >
              {t("decline")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="!h-8 !rounded-lg !px-3.5 text-xs font-semibold"
              disabled={sendOffer.isPending || withdraw.isPending}
              onClick={() => setCounterOpen((v) => !v)}
            >
              {counterOpen ? t("hideCounter") : t("counterShort")}
            </Button>
            {canDirectAccept ? (
              <Button
                size="sm"
                className="!h-8 !rounded-lg !bg-[#0B5D4B] !px-4 text-xs font-bold text-white hover:!bg-[#08493b]"
                loading={sendOffer.isPending}
                disabled={sendOffer.isPending || withdraw.isPending}
                onClick={() => sendOffer.mutate({ offeredRate: req.offeredRate })}
              >
                {t("acceptShort")}
              </Button>
            ) : (
              <Button
                size="sm"
                className="!h-8 !rounded-lg !bg-[#0B5D4B] !px-4 text-xs font-bold text-white hover:!bg-[#08493b]"
                disabled={sendOffer.isPending || withdraw.isPending}
                onClick={() => setCounterOpen(true)}
              >
                {t("acceptShort")}
              </Button>
            )}
          </div>

          {counterOpen && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="mt-3 space-y-2.5 rounded-xl border border-ink-100 bg-ink-25 p-3"
            >
              {showChips && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {counterChips.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => setCounterPkr(String(Math.round(candidate / 100)))}
                      className={clsx(
                        "rounded-full border px-2.5 py-1 text-xs font-bold transition-colors",
                        parsedCounterPkr === candidate
                          ? "border-[#0B5D4B] bg-emerald-50 text-[#0B5D4B]"
                          : "border-ink-200 bg-white text-ink-700 hover:border-brand-300",
                      )}
                    >
                      {formatPkr(candidate)}
                    </button>
                  ))}
                </div>
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_1fr_auto]">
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
                <Button
                  size="sm"
                  className="w-full !bg-[#0B5D4B] text-white hover:!bg-[#08493b] sm:w-auto"
                  loading={sendOffer.isPending}
                  disabled={!counterValid || sendOffer.isPending}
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
                  {t("bracketHint", { min: formatPkr(minAllowed), max: formatPkr(maxAllowed) })}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DirectRequestCompactRow({
  booking,
  selected,
  onSelect,
  onDecline,
}: {
  booking: CaregiverBookingListItem;
  selected?: boolean;
  onSelect?: () => void;
  onDecline: (b: CaregiverBookingListItem) => void;
}) {
  const t = useTranslations("caregiverA.radar");
  const tCard = useTranslations("caregiverA.requests.card");
  const L = useLabels();
  const f = useFmt();
  const router = useRouter();
  const accept = useAction(() => bookingsApi.accept(booking.id), {
    invalidate: [keys.bookings, keys.visits],
    success: tCard("accepted", { count: booking.visits.length }),
    onSuccess: (res) => {
      const visitId = booking.visits[0]?.id;
      const target = res.status === "CONFIRMED" && visitId ? `/caregiver/visits/${visitId}` : "/caregiver/visits";
      router.push(target);
    },
  });

  // Server-provided fee snapshot (`rateSnapshot`) already represents the full care fee; promo discounts do not reduce caregiver payout.
  const netRate = booking.rateSnapshot;
  const firstVisit = booking.visits[0];
  const whenLabel = firstVisit
    ? `${f.date(firstVisit.scheduledDate)} · ${f.time(firstVisit.timeWindowStart)}`
    : f.date(booking.startDate);
  const subtitle = [`${booking.address.addressLine}, ${booking.address.city}`, whenLabel].filter(Boolean).join(" · ");

  return (
    <div
      id={`radar-req-${booking.id}`}
      role={onSelect ? "button" : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (onSelect && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={clsx(
        "rounded-2xl border bg-white p-4 shadow-xs transition-all",
        onSelect && "cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#0B5D4B]/30",
        selected ? "border-[#0B5D4B] ring-2 ring-[#0B5D4B]/15" : "border-ink-200/80 hover:border-brand-300",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Avatar name={booking.patient.name} size="md" className="!rounded-xl !bg-brand-50 !text-brand-800 font-extrabold" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="truncate text-sm font-bold text-ink-900">
                {booking.patient.name} · {L.specialty(booking.serviceType)}
              </p>
              {booking.isImmediate ? (
                <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-700">
                  {t("urgentTag")}
                </span>
              ) : (
                <span className="inline-flex items-center rounded-full bg-ink-100 px-2 py-0.5 text-[11px] font-bold text-ink-700">
                  {t("directTag")}
                </span>
              )}
              <RespondCountdown respondBy={booking.respondBy} />
            </div>
            <p className="mt-1 truncate text-xs text-ink-500">{subtitle}</p>
          </div>
        </div>

        <div className="shrink-0 text-end">
          <p className="tabular text-base font-extrabold text-ink-900">{formatPkr(netRate)}</p>
          <p className="text-[11px] text-ink-400">
            {booking.visits.length > 1 ? `/ visit · ${booking.visits.length}x` : t("offeredFee")}
          </p>
        </div>
      </div>

      <div onClick={(e) => e.stopPropagation()} className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          className="!h-8 !rounded-lg !px-3.5 text-xs font-semibold"
          onClick={() => onDecline(booking)}
        >
          {t("decline")}
        </Button>
        <Button
          size="sm"
          className="!h-8 !rounded-lg !bg-[#0B5D4B] !px-4 text-xs font-bold text-white hover:!bg-[#08493b]"
          loading={accept.isPending}
          onClick={() => accept.mutate(undefined)}
        >
          {t("acceptShort")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Live radar map + clean Incoming requests list for caregivers across urgent,
 * scheduled, regular broadcasts, and optional direct family booking requests.
 */
export function CaregiverLiveRadarPanel({
  enabled,
  directRequests = [],
  showOfflinePrompt = false,
  showOfflineMap = false,
  includeDirectInList = false,
}: {
  enabled: boolean;
  directRequests?: CaregiverBookingListItem[];
  showOfflinePrompt?: boolean;
  showOfflineMap?: boolean;
  includeDirectInList?: boolean;
}) {
  const t = useTranslations("caregiverA.radar");
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [decliningDirect, setDecliningDirect] = useState<CaregiverBookingListItem | null>(null);

  const radar = useQuery({
    queryKey: keys.radar,
    queryFn: radarApi.radar,
    enabled,
    refetchInterval: 8_000,
  });

  const isOnline = Boolean(radar.data?.online ?? radar.data?.availableNow);
  const items = (radar.data?.items ?? [])
    .filter((req) => !dismissedIds.includes(req.id))
    .slice()
    .sort((a, b) => a.distanceMeters - b.distanceMeters);

  if (!enabled || !isOnline) {
    if (!showOfflineMap) {
      if (!showOfflinePrompt) return null;
      return (
        <section className="rounded-2xl border border-dashed border-ink-200 bg-ink-25/80 p-4 text-xs font-medium text-ink-600 sm:p-5">
          {t("offlineHint")}
        </section>
      );
    }

    // Dashboard layout keeps map silhouette + any direct requests visible even before sliding Active now.
    return (
      <section className="space-y-4">
        <div className="relative flex h-80 items-center justify-center overflow-hidden rounded-2xl border border-emerald-950/20 bg-[#103D33] p-6 text-center text-white shadow-card sm:h-[360px] lg:h-[420px]">
          <div className="pointer-events-none absolute size-52 rounded-full border border-dashed border-emerald-300/20" aria-hidden />
          <div className="pointer-events-none absolute size-32 rounded-full border border-emerald-300/25" aria-hidden />
          <span className="absolute top-3 left-3 rounded-full bg-[#091815]/80 px-3 py-1.5 text-xs font-bold text-white">
            {t("mapSummary", { count: includeDirectInList ? directRequests.length : 0 })}
          </span>
          <div className="relative z-10 max-w-sm space-y-2">
            <span className="mx-auto inline-flex size-10 items-center justify-center rounded-full bg-emerald-400/20 text-emerald-300">
              <Radio className="size-5" />
            </span>
            <p className="text-xs leading-relaxed text-emerald-100/90">{t("offlineHint")}</p>
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-extrabold text-ink-900">{t("incomingTitle")}</h2>
            <span className="text-xs font-medium text-ink-400">{t("closestFirst")}</span>
          </div>
          {includeDirectInList && directRequests.length > 0 ? (
            <div className="space-y-2.5">
              {directRequests.map((b) => (
                <DirectRequestCompactRow
                  key={b.id}
                  booking={b}
                  selected={selectedPinId === b.id}
                  onSelect={() => setSelectedPinId(b.id)}
                  onDecline={setDecliningDirect}
                />
              ))}
            </div>
          ) : (
            <div className="rounded-2xl border border-ink-200/80 bg-white px-5 py-6 text-center">
              <p className="text-sm font-semibold text-ink-800">{t("emptyIncoming")}</p>
            </div>
          )}
        </div>
        {decliningDirect && <DeclineBookingDialog booking={decliningDirect} onClose={() => setDecliningDirect(null)} />}
      </section>
    );
  }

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

  const visibleDirect = includeDirectInList ? directRequests : [];
  const hasAnyIncoming = items.length > 0 || visibleDirect.length > 0;

  return (
    <section className="space-y-4">
      <CaregiverRadarMap
        caregiverLat={cgLat}
        caregiverLng={cgLng}
        youLabel={t("youOnlinePin")}
        pins={pins}
        selectedId={selectedPinId}
        onSelectPin={handleSelectPin}
        summaryLabel={t("mapSummary", { count: pins.length })}
        className="h-80 sm:h-[360px] lg:h-[420px]"
      />

      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-extrabold text-ink-900">{t("incomingTitle")}</h2>
          <span className="text-xs font-medium text-ink-400">{t("closestFirst")}</span>
        </div>

        {!hasAnyIncoming ? (
          <div className="rounded-2xl border border-ink-200/80 bg-white px-5 py-6 text-center">
            <p className="text-sm font-semibold text-ink-800">{t("emptyIncoming")}</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {items.map((req) => (
              <RadarRequestRow
                key={req.id}
                req={req}
                selected={selectedPinId === req.id}
                onSelect={() => setSelectedPinId(req.id)}
                onDismiss={(id) => setDismissedIds((prev) => (prev.includes(id) ? prev : [...prev, id]))}
              />
            ))}
            {visibleDirect.map((b) => (
              <DirectRequestCompactRow
                key={b.id}
                booking={b}
                selected={selectedPinId === b.id}
                onSelect={() => setSelectedPinId(b.id)}
                onDecline={setDecliningDirect}
              />
            ))}
          </div>
        )}
      </div>

      {decliningDirect && <DeclineBookingDialog booking={decliningDirect} onClose={() => setDecliningDirect(null)} />}
    </section>
  );
}

