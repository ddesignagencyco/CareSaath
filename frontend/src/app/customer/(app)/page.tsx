"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
  ArrowRight,
  Calendar,
  CalendarCheck2,
  Check,
  ChevronRight,
  HeartPulse,
  MapPin,
  Navigation,
  Plus,
  Send,
  UserPlus,
  Users,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useAction } from "@shared/api/use-action";
import { PageHeader } from "@shared/page-header";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { formatMoney } from "@shared/lib/format";
import { dayKey, localDayKey, visitStart } from "@shared/lib/visit";
import { Badge } from "@shared/ui/badge";
import { Button } from "@shared/ui/button";
import { Card } from "@shared/ui/card";
import { DatePicker } from "@shared/ui/date-picker";
import { Field, Input, Textarea } from "@shared/ui/field";
import { Avatar, Skeleton } from "@shared/ui/misc";
import { RespondCountdown } from "@shared/ui/respond-countdown";
import { Select } from "@shared/ui/select";
import { Switch } from "@shared/ui/switch";
import { TimePicker } from "@shared/ui/time-picker";
import type { Specialty } from "@shared/types";
import type { CareOfferItem, CareRequestDetail } from "@shared/customer-types";
import { BookingGuardBanner } from "@/features/customer/components/booking-guard-banner";
import { Rating, VerifiedTag, useCaregiverMap } from "@/features/customer/components/caregiver-bits";
import { LiveRadarMap } from "@/features/customer/components/live-radar-map";
import {
  addressesApi,
  bookingsApi,
  careRequestsApi,
  caregiversApi,
  patientsApi,
} from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import { useMe } from "@/features/customer/lib/auth";
import { ACTIVE_VISIT, VISIT_TONE } from "@/features/customer/lib/labels";

const SPECIALTY_CHIPS: Specialty[] = [
  "DOCTOR",
  "NURSING",
  "PHYSIOTHERAPY",
  "POST_SURGERY_CARE",
  "ELDERLY_CARE",
];

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Earliest valid arrival today: now + 10 min rounded up to the next 5-min mark. */
function nextBookableTime(nowMs: number): string {
  const d = new Date(nowMs + 10 * 60_000);
  d.setSeconds(0, 0);
  const rem = d.getMinutes() % 5;
  if (rem) d.setMinutes(d.getMinutes() + (5 - rem));
  return hhmm(d);
}

function plusOneHour(value: string): string {
  const [h, m] = value.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return "23:59";
  const total = h * 60 + m + 60;
  if (total >= 24 * 60) return "23:59";
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function period(now: number) {
  if (!now) return "welcome";
  const h = new Date(now).getHours();
  return h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
}

function radiusStageLabel(
  meters: number,
  radiusGlobalLabel: string,
  radiusKmLabel: string,
): string {
  return meters >= 50_000 ? radiusGlobalLabel : radiusKmLabel;
}

const WEEKDAY_PILLS = [
  { iso: 1, short: "Mon" },
  { iso: 2, short: "Tue" },
  { iso: 3, short: "Wed" },
  { iso: 4, short: "Thu" },
  { iso: 5, short: "Fri" },
  { iso: 6, short: "Sat" },
  { iso: 7, short: "Sun" },
] as const;

function plusDaysIso(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function countPlannedVisits(
  startDate: string,
  endDate: string,
  planType: "SINGLE" | "RECURRING",
  weekdays: number[],
): number {
  if (!startDate) return 0;
  if (planType === "SINGLE") return 1;
  if (!endDate || endDate < startDate || weekdays.length === 0) return 0;
  let count = 0;
  const cursor = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  let guard = 0;
  while (cursor <= end && guard < 185) {
    const iso = cursor.getUTCDay() === 0 ? 7 : cursor.getUTCDay();
    if (weekdays.includes(iso)) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return count;
}

const STAT_TONE = {
  brand: "bg-brand-100 text-brand-700",
  accent: "bg-accent-100 text-accent-700",
  info: "bg-info-50 text-info-600",
  danger: "bg-danger-50 text-danger-600",
} as const;

/** Compact interactive dashboard metric tile. */
function StatCard({
  icon: Icon,
  label,
  value,
  hint,
  href,
  tone = "brand",
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number | string;
  hint?: string;
  href?: string;
  tone?: keyof typeof STAT_TONE;
}) {
  const body = (
    <div className="cs-tint-card flex h-full items-center gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 group-hover:-translate-y-0.5 group-hover:border-brand-300 group-hover:shadow-md">
      <span className={clsx("flex size-11 shrink-0 items-center justify-center rounded-xl", STAT_TONE[tone])}>
        <Icon className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-bold tracking-wide text-ink-500 uppercase">{label}</p>
        <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">{value}</p>
        {hint && <p className="mt-1 truncate text-[11px] text-ink-400">{hint}</p>}
      </div>
      {href && <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />}
    </div>
  );

  return href ? (
    <Link href={href} className="group block h-full">
      {body}
    </Link>
  ) : (
    body
  );
}

function HeroCountdownRing({ expiresAt }: { expiresAt: string }) {
  const now = useNow(1000);
  const remainingSec = now ? Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 1000)) : 0;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  const pct = Math.max(0, Math.min(100, Math.round((remainingSec / 600) * 100)));

  return (
    <div className="relative flex size-16 shrink-0 items-center justify-center">
      <svg className="-rotate-90 size-16" viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="27" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="4.5" />
        <circle
          cx="32"
          cy="32"
          r="27"
          fill="none"
          stroke="#f59e0b"
          strokeWidth="4.5"
          strokeLinecap="round"
          strokeDasharray={169.6}
          strokeDashoffset={169.6 - (169.6 * pct) / 100}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-white">
        <span className="tabular text-xs font-extrabold leading-none">
          {String(mins).padStart(2, "0")}:{String(secs).padStart(2, "0")}
        </span>
        <span className="mt-0.5 text-[9px] font-semibold text-white/75 uppercase">left</span>
      </div>
    </div>
  );
}

function OfferCard({
  offer,
  request,
  isBestMatch,
  onAccept,
  onDecline,
  acceptingId,
  decliningId,
}: {
  offer: CareOfferItem;
  request: CareRequestDetail;
  isBestMatch: boolean;
  onAccept: (offerId: string) => void;
  onDecline: (offerId: string) => void;
  acceptingId: string | null;
  decliningId: string | null;
}) {
  const t = useTranslations("customerA.home");
  const tEmer = useTranslations("customerA.emergency");
  const L = useLabels();
  const km = (offer.distanceMeters / 1000).toFixed(1);
  const matchedFare = offer.offeredRate <= request.offeredRate;
  const etaBarPct = Math.max(18, Math.min(100, Math.round(100 - offer.etaMinutes * 1.4)));

  return (
    <Card
      className={clsx(
        "p-4 shadow-card transition-all",
        isBestMatch ? "border-2 border-brand-600 ring-2 ring-brand-500/15" : "border border-ink-100",
      )}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Avatar name={offer.caregiver.fullName} src={offer.caregiver.photoUrl} size="md" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-sm font-extrabold text-ink-900">{offer.caregiver.fullName}</p>
              <VerifiedTag />
              {isBestMatch && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                  {t("bestMatchTag")}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-600">
              <span>{L.specialty(offer.caregiver.specialty)}</span>
              <span>·</span>
              <Rating average={offer.caregiver.ratingAverage} count={offer.caregiver.ratingCount} />
              <span>·</span>
              <span className="font-semibold text-ink-700">{t("awayKm", { km })}</span>
            </div>
            <div className="flex items-center gap-2.5 pt-0.5">
              <div className="h-1.5 flex-1 max-w-[160px] overflow-hidden rounded-full bg-ink-100">
                <div className="h-full rounded-full bg-brand-700" style={{ width: `${etaBarPct}%` }} />
              </div>
              <span className="text-[11px] font-semibold text-ink-600">
                {t("arrivesInEta", { min: offer.etaMinutes })}
              </span>
            </div>
            {offer.note && (
              <p className="mt-1 rounded-lg bg-ink-25 px-2.5 py-1.5 text-xs text-ink-700">{offer.note}</p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 pt-2.5 sm:shrink-0 sm:border-t-0 sm:pt-0">
          <div className="sm:text-end">
            <p className="tabular text-lg font-extrabold text-ink-900">{formatMoney(offer.offeredRate)}</p>
            <p className="text-[10px] font-semibold text-ink-500">
              {matchedFare ? tEmer("matchedFare") : tEmer("counterFare")}
            </p>
            <div className="mt-0.5">
              <RespondCountdown respondBy={offer.expiresAt} />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              loading={decliningId === offer.id}
              disabled={acceptingId !== null || decliningId !== null}
              onClick={() => onDecline(offer.id)}
            >
              <X className="size-4" /> {tEmer("declineOffer")}
            </Button>
            <Button
              size="sm"
              loading={acceptingId === offer.id}
              disabled={acceptingId !== null || decliningId !== null}
              onClick={() => onAccept(offer.id)}
            >
              <Check className="size-4" /> {tEmer("acceptOffer")}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

export default function CustomerHome() {
  const router = useRouter();
  const qc = useQueryClient();
  const now = useNow(60_000);
  const t = useTranslations("customerA.home");
  const tEmer = useTranslations("customerA.emergency");
  const f = useFmt();
  const L = useLabels();
  const me = useMe();

  const bookings = useQuery({ queryKey: [...keys.bookings, "all"], queryFn: () => bookingsApi.list({ limit: 50 }), refetchInterval: 30_000 });
  const guard = useQuery({ queryKey: [...keys.bookings, "active-guard"], queryFn: bookingsApi.activeGuard });
  const patients = useQuery({ queryKey: keys.patients, queryFn: patientsApi.list });
  const addresses = useQuery({ queryKey: keys.addresses, queryFn: addressesApi.list });
  const activeRequest = useQuery({
    queryKey: keys.careRequest,
    queryFn: careRequestsApi.getActive,
    refetchInterval: 6_000,
  });

  const today = now ? localDayKey(now) : "";
  const earliestToday = now ? nextBookableTime(now) : "";

  const [urgentMode, setUrgentMode] = useState(false);
  const [planType, setPlanType] = useState<"SINGLE" | "RECURRING">("SINGLE");
  const [selectedSpecialty, setSelectedSpecialty] = useState<Specialty>("DOCTOR");
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const [selectedPatientId, setSelectedPatientId] = useState<string | null>(null);
  const [customFarePkr, setCustomFarePkr] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [acceptingOfferId, setAcceptingOfferId] = useState<string | null>(null);
  const [decliningOfferId, setDecliningOfferId] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedEndDate, setSelectedEndDate] = useState("");
  const [selectedFrom, setSelectedFrom] = useState("");
  const [selectedTo, setSelectedTo] = useState("");
  const [recurrenceDays, setRecurrenceDays] = useState<number[]>([1, 3, 5]);

  const liveReq = activeRequest.data ?? null;
  const broadcastSpecialty: Specialty = selectedSpecialty;

  const effectiveAddr = addresses.data?.find((a) => a.id === selectedAddressId) ?? addresses.data?.[0];
  const effectivePatient = patients.data?.find((p) => p.id === selectedPatientId) ?? patients.data?.[0];

  const feeGuide = useQuery({
    queryKey: [...keys.careRequest, "fee-guide", broadcastSpecialty, effectiveAddr?.city ?? ""],
    queryFn: () => careRequestsApi.feeGuide(broadcastSpecialty, effectiveAddr?.city),
    enabled: !liveReq,
    staleTime: 30_000,
  });

  const mapLat = liveReq ? liveReq.lat : effectiveAddr ? Number(effectiveAddr.latitude) : 31.5204;
  const mapLng = liveReq ? liveReq.lng : effectiveAddr ? Number(effectiveAddr.longitude) : 74.3587;
  const mapSpecialty = liveReq ? liveReq.specialty : selectedSpecialty;
  const mapRadius = liveReq ? liveReq.currentRadiusMeters : 50_000;
  const mapUrgentOnly = liveReq ? liveReq.isUrgent : urgentMode;

  const nearbyOnline = useQuery({
    queryKey: [...keys.caregivers, "nearby", mapLat, mapLng, mapSpecialty ?? "ALL", mapRadius, mapUrgentOnly],
    queryFn: () => caregiversApi.nearbyNow(mapLat, mapLng, mapSpecialty, mapRadius, mapUrgentOnly),
    enabled: Boolean(effectiveAddr || liveReq),
    refetchInterval: 10_000,
  });

  const minRatePaisa = feeGuide.data?.minRate ?? 100_000;
  const maxRatePaisa = feeGuide.data?.maxRate ?? 500_000;
  const suggestedPaisa = feeGuide.data?.suggestedRate ?? 200_000;
  const minFarePkr = Math.ceil(minRatePaisa / 100);
  const farePkr = customFarePkr ?? String(Math.round(suggestedPaisa / 100));
  const parsedFarePkr = Number(farePkr);
  const offeredPaisa = Number.isFinite(parsedFarePkr) ? Math.round(parsedFarePkr * 100) : 0;
  const fareValid =
    Number.isFinite(parsedFarePkr) &&
    offeredPaisa >= minRatePaisa &&
    parsedFarePkr <= 500_000;
  const bands = feeGuide.data?.rateBands ?? [];
  const directMatchCount = bands.filter((b) => offeredPaisa >= b.min).length;
  const counterMatchCount = bands.filter(
    (b) => offeredPaisa < b.min && offeredPaisa >= Math.round(b.min * 0.65),
  ).length;

  const hardBlocked = Boolean(
    guard.data?.hasUnpaidPayment ||
      (urgentMode && (guard.data?.blockedByLiveVisit || guard.data?.blockingBooking)),
  );

  const effectiveDate = selectedDate || today;
  const effectiveFrom = selectedFrom || (effectiveDate === today && earliestToday ? earliestToday : "10:00");
  const effectiveTo = selectedTo || (effectiveFrom ? plusOneHour(effectiveFrom) : "12:00");
  const effectiveEndDate =
    planType === "RECURRING"
      ? selectedEndDate || (effectiveDate ? plusDaysIso(effectiveDate, 14) : "")
      : effectiveDate;
  const plannedVisitsCount = urgentMode
    ? 1
    : countPlannedVisits(effectiveDate, effectiveEndDate, planType, recurrenceDays);
  const scheduleValid =
    urgentMode ||
    (Boolean(effectiveDate && effectiveFrom && effectiveTo && effectiveTo > effectiveFrom) &&
      plannedVisitsCount > 0 &&
      plannedVisitsCount <= 120 &&
      (planType === "SINGLE" || (effectiveEndDate >= effectiveDate && recurrenceDays.length > 0)));

  const broadcast = useAction(
    () =>
      careRequestsApi.create({
        patientId: effectivePatient!.id,
        addressId: effectiveAddr!.id,
        specialty: broadcastSpecialty,
        offeredRate: Math.round(parsedFarePkr * 100),
        isUrgent: urgentMode,
        bookingType: urgentMode ? "SINGLE" : planType,
        ...(urgentMode
          ? {}
          : {
              startDate: effectiveDate,
              endDate: effectiveEndDate,
              timeWindowStart: effectiveFrom,
              timeWindowEnd: effectiveTo,
              ...(planType === "RECURRING" ? { recurrenceDays } : {}),
            }),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      }),
    {
      invalidate: [keys.careRequest, keys.bookings],
      success: tEmer("broadcastStarted"),
      onSuccess: () => {
        setNotes("");
        setCustomFarePkr(null);
      },
    },
  );

  const boostRate = useAction(
    (deltaPkr: number) =>
      careRequestsApi.boostRate(liveReq!.id, liveReq!.offeredRate + deltaPkr * 100),
    {
      invalidate: [keys.careRequest],
      success: tEmer("fareBoosted"),
    },
  );

  const cancelBroadcast = useAction(() => careRequestsApi.cancel(liveReq!.id), {
    invalidate: [keys.careRequest, keys.bookings],
    success: tEmer("broadcastCancelled"),
  });

  const acceptOffer = useAction(
    (offerId: string) => {
      setAcceptingOfferId(offerId);
      return careRequestsApi.acceptOffer(liveReq!.id, offerId);
    },
    {
      invalidate: [keys.careRequest, keys.bookings],
      success: tEmer("offerAcceptedToast"),
      onSuccess: (res) => {
        setAcceptingOfferId(null);
        void qc.invalidateQueries({ queryKey: keys.caregivers });
        router.replace(`/customer/bookings/${res.bookingId}`);
      },
      onError: () => setAcceptingOfferId(null),
    },
  );

  const declineOffer = useAction(
    (offerId: string) => {
      setDecliningOfferId(offerId);
      return careRequestsApi.declineOffer(liveReq!.id, offerId);
    },
    {
      invalidate: [keys.careRequest],
      success: tEmer("offerDeclinedToast"),
      onSuccess: () => setDecliningOfferId(null),
      onError: () => setDecliningOfferId(null),
    },
  );

  const all = bookings.data?.items ?? [];
  const caregivers = useCaregiverMap(all.map((b) => b.caregiverId));
  const patientName = (id: string) => patients.data?.find((p) => p.id === id)?.name ?? "";

  const visits = all
    .filter((b) => b.status === "CONFIRMED" || b.status === "REQUESTED")
    .flatMap((b) => b.visits.map((v) => ({ v, b })));
  const active = visits.find(({ v }) => ACTIVE_VISIT.includes(v.status));
  const upcomingAll = visits
    .filter(({ v }) => (v.status === "CONFIRMED" || v.status === "REQUESTED") && now && dayKey(v.scheduledDate) >= today && visitStart(v.scheduledDate, v.timeWindowEnd) > now)
    .sort((a, b) => visitStart(a.v.scheduledDate, a.v.timeWindowStart) - visitStart(b.v.scheduledDate, b.v.timeWindowStart));
  const upcoming = upcomingAll.slice(0, 4);
  const firstName = now ? me.data?.fullName.split(" ")[0] : undefined;
  const noPatients = patients.data && patients.data.length === 0;
  const noAddresses = addresses.data && addresses.data.length === 0;

  const addressOptions = (addresses.data ?? []).map((a) => ({
    value: a.id,
    label: a.label ? `${a.label} — ${a.addressLine}` : a.addressLine,
  }));

  const isTodaySelected = Boolean(effectiveDate && today && effectiveDate === today);

  function handleDateChange(nextDate: string) {
    setSelectedDate(nextDate);
    if (nextDate && selectedEndDate && selectedEndDate < nextDate) {
      setSelectedEndDate(plusDaysIso(nextDate, 7));
    }
    if (!nextDate) {
      setSelectedFrom("");
      setSelectedTo("");
      return;
    }
    if (nextDate === today && earliestToday && (!selectedFrom || selectedFrom < earliestToday)) {
      setSelectedFrom(earliestToday);
      setSelectedTo(plusOneHour(earliestToday));
    }
  }

  function handleFromChange(nextFrom: string) {
    setSelectedFrom(nextFrom);
    if (!nextFrom) {
      setSelectedTo("");
      return;
    }
    if (!selectedTo || selectedTo <= nextFrom) {
      setSelectedTo(plusOneHour(nextFrom));
    }
  }

  function toggleWeekday(isoDay: number) {
    setRecurrenceDays((prev) =>
      prev.includes(isoDay) ? (prev.length > 1 ? prev.filter((d) => d !== isoDay) : prev) : [...prev, isoDay].sort((a, b) => a - b),
    );
  }

  const browseParams = new URLSearchParams();
  browseParams.set("specialty", selectedSpecialty);
  if (effectiveAddr?.id) browseParams.set("addressId", effectiveAddr.id);
  if (!urgentMode && effectiveDate) {
    browseParams.set("date", effectiveDate);
    if (effectiveFrom && effectiveTo && effectiveTo > effectiveFrom) {
      browseParams.set("from", effectiveFrom);
      browseParams.set("to", effectiveTo);
    }
  }
  const browseQs = browseParams.toString();
  const browseHref = browseQs ? `/customer/caregivers?${browseQs}` : "/customer/caregivers";

  const currentRadius = liveReq ? liveReq.currentRadiusMeters : 50_000;
  const currentRadiusLabel = radiusStageLabel(
    currentRadius,
    tEmer("radiusGlobal"),
    tEmer("radiusKm", { km: Math.round(currentRadius / 1000) }),
  );
  const onlineList = nearbyOnline.data?.items ?? [];

  const liveScheduleLabel = liveReq
    ? liveReq.isUrgent
      ? t("scheduleBadgeUrgent")
      : liveReq.bookingType === "RECURRING"
        ? t("scheduleBadgeRegular", {
            count: liveReq.visitCount,
            window:
              liveReq.timeWindowStart && liveReq.timeWindowEnd
                ? f.timeWindow(liveReq.timeWindowStart, liveReq.timeWindowEnd)
                : "",
          })
        : t("scheduleBadgeScheduled", {
            date: liveReq.startDate && now ? f.relativeDay(liveReq.startDate, now) : (liveReq.startDate ?? ""),
            window:
              liveReq.timeWindowStart && liveReq.timeWindowEnd
                ? f.timeWindow(liveReq.timeWindowStart, liveReq.timeWindowEnd)
                : "",
          })
    : "";

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={now ? f.longDay(localDayKey(now)) : undefined}
        title={firstName ? t("greetingNamed", { period: period(now), name: firstName }) : t("greeting", { period: period(now) })}
      />

      {/* At-a-glance metrics */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatCard
          icon={HeartPulse}
          label={t("stats.active")}
          value={active ? 1 : 0}
          hint={active ? f.timeWindow(active.v.timeWindowStart, active.v.timeWindowEnd) : t("stats.none")}
          tone="danger"
          href={active ? `/customer/bookings/${active.b.id}?visit=${active.v.id}` : undefined}
        />
        <StatCard
          icon={CalendarCheck2}
          label={t("stats.upcoming")}
          value={upcomingAll.length}
          hint={upcoming[0] ? t("stats.next", { day: f.relativeDay(upcoming[0].v.scheduledDate, now) }) : t("stats.none")}
          href="/customer/bookings"
        />
        <StatCard
          icon={Users}
          label={t("stats.patients")}
          value={patients.data?.length ?? "—"}
          hint={noPatients ? t("firstTime.cta") : undefined}
          href="/customer/account/patients"
          tone="info"
        />
        <StatCard
          icon={MapPin}
          label={t("stats.addresses")}
          value={addresses.data?.length ?? "—"}
          href="/customer/account/addresses"
          tone="accent"
        />
      </div>

      <BookingGuardBanner guard={guard.data} />

      {/* Live Request Dark Emerald Hero Banner when a broadcast is running */}
      {liveReq && (
        <section className="overflow-hidden rounded-3xl bg-[#0B3B32] p-5 text-white shadow-pop sm:p-6">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0 space-y-1">
              <p className="text-[11px] font-bold tracking-wider text-emerald-300 uppercase">
                {t("heroRequestLabel", { specialty: L.specialty(liveReq.specialty) })} · {liveScheduleLabel}
              </p>
              <h2 className="text-xl font-extrabold tracking-tight text-white sm:text-2xl">
                {t("heroRespondedTitle", {
                  count: liveReq.offers.length,
                  specialty: L.specialty(liveReq.specialty),
                  patient: liveReq.patient?.name ?? "",
                })}
              </h2>
              <p className="text-xs text-emerald-100/85 sm:text-sm">
                {liveReq.address?.addressLine ?? ""}, {liveReq.city} · {tEmer("yourOfferedFare")}:{" "}
                <strong className="text-white">{formatMoney(liveReq.offeredRate)}</strong>
                {liveReq.visitCount > 1 && ` / visit (${liveReq.visitCount} visits)`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <HeroCountdownRing expiresAt={liveReq.expiresAt} />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={boostRate.isPending}
                  onClick={() => boostRate.mutate(200)}
                  className="inline-flex h-10 items-center gap-1 rounded-xl bg-emerald-400 px-3.5 text-xs font-extrabold text-[#06241e] transition-colors hover:bg-emerald-300 disabled:opacity-60"
                >
                  <Plus className="size-3.5" /> Rs 200
                </button>
                <button
                  type="button"
                  disabled={boostRate.isPending}
                  onClick={() => boostRate.mutate(500)}
                  className="inline-flex h-10 items-center gap-1 rounded-xl bg-emerald-400 px-3.5 text-xs font-extrabold text-[#06241e] transition-colors hover:bg-emerald-300 disabled:opacity-60"
                >
                  <Plus className="size-3.5" /> Rs 500
                </button>
                <button
                  type="button"
                  disabled={cancelBroadcast.isPending}
                  onClick={() => cancelBroadcast.mutate(undefined)}
                  className="inline-flex h-10 items-center gap-1 rounded-xl border border-white/25 bg-white/10 px-3.5 text-xs font-bold text-white transition-colors hover:bg-white/20 disabled:opacity-60"
                >
                  <X className="size-3.5" /> {tEmer("cancelBroadcast")}
                </button>
              </div>
            </div>
          </div>

          <ol className="mt-5 grid grid-cols-2 gap-3 border-t border-white/15 pt-4 sm:grid-cols-5">
            {[
              { key: "sent", label: t("stepSent"), sub: new Date(liveReq.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), state: "done" as const },
              { key: "radius", label: t("stepMatched"), sub: currentRadiusLabel, state: "done" as const },
              {
                key: "offers",
                label: t("stepOffers"),
                sub: `${liveReq.offers.length}`,
                state: liveReq.offers.length > 0 ? ("active" as const) : ("waiting" as const),
              },
              { key: "confirm", label: t("stepConfirm"), sub: tEmer("acceptOffer"), state: "pending" as const },
              { key: "onway", label: t("stepOnWay"), sub: t("track"), state: "pending" as const },
            ].map((step, i) => (
              <li key={step.key} className="flex items-center gap-2.5">
                <span
                  className={clsx(
                    "flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-extrabold",
                    step.state === "done" && "bg-emerald-400 text-[#06241e]",
                    step.state === "active" && "bg-amber-400 text-[#1e1502]",
                    step.state === "waiting" && "animate-pulse bg-amber-400/90 text-[#1e1502]",
                    step.state === "pending" && "border border-white/30 bg-white/5 text-white/60",
                  )}
                >
                  {step.state === "done" ? <Check className="size-3.5" /> : i + 1}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-xs font-bold text-white">{step.label}</p>
                  <p className="truncate text-[11px] text-emerald-100/75">{step.sub}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}

      {/* 2-Column Workspace: Left = Map + Incoming Offers | Right = New Live Request + Active Visit */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.45fr_390px] xl:grid-cols-[1.5fr_410px] lg:items-start">
        <div className="flex flex-col gap-5">
          {effectiveAddr || liveReq ? (
            <LiveRadarMap
              lat={mapLat}
              lng={mapLng}
              customerLabel={effectiveAddr?.label || tEmer("youPin")}
              radiusMeters={currentRadius}
              broadcastActive={Boolean(liveReq)}
              caregivers={onlineList}
              onlineLabel={tEmer("onlineCount", { count: onlineList.length })}
              radiusLabel={currentRadiusLabel}
              className={liveReq ? "h-72 sm:h-80 lg:h-96" : "h-80 sm:h-[380px] lg:h-[420px]"}
            />
          ) : (
            <Card className="flex h-80 flex-col items-center justify-center gap-2 p-5 text-center text-sm text-ink-500 sm:h-96">
              <MapPin className="size-6 text-brand-600" />
              <p>{tEmer("noAddressText")}</p>
            </Card>
          )}

          {liveReq && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-extrabold text-ink-900">
                  {t("offersTitle")} ({liveReq.offers.length})
                </h2>
                <span className="text-xs font-semibold text-ink-500">{t("sortedBestMatch")}</span>
              </div>

              {liveReq.offers.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-ink-200 bg-white p-6 text-center text-sm text-ink-500">
                  {tEmer("waitingOffers")}
                </div>
              ) : (
                <div className="space-y-3">
                  {liveReq.offers.map((offer, idx) => (
                    <OfferCard
                      key={offer.id}
                      offer={offer}
                      request={liveReq}
                      isBestMatch={idx === 0}
                      acceptingId={acceptingOfferId}
                      decliningId={decliningOfferId}
                      onAccept={(offerId) => acceptOffer.mutate(offerId)}
                      onDecline={(offerId) => declineOffer.mutate(offerId)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {noPatients && !liveReq && (
            <Card className="flex flex-col gap-4 border-brand-200 p-5 sm:flex-row sm:items-center">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white">
                <UserPlus className="size-6" />
              </span>
              <div className="flex-1">
                <p className="font-bold text-ink-900">{t("firstTime.title")}</p>
              </div>
              <Link href="/customer/account/patients" className="inline-flex h-11 items-center justify-center rounded-full bg-brand-700 px-5 text-sm font-bold text-white hover:bg-brand-800">
                {t("firstTime.cta")}
              </Link>
            </Card>
          )}

          {/* Upcoming visits — row style matching Caregiver's Today's schedule */}
          <section className="cs-tint-card overflow-hidden rounded-2xl border border-ink-100 bg-white shadow-card">
            <div className="flex items-center justify-between px-5 pt-4 pb-3">
              <h2 className="text-sm font-extrabold text-ink-900">{t("upcomingTitle")}</h2>
              <Link href="/customer/bookings" className="text-xs font-semibold text-brand-700 hover:underline">
                {t("allBookings")}
              </Link>
            </div>

            {!bookings.data || !now ? (
              <div className="space-y-2 border-t border-ink-100 p-4">
                <Skeleton className="h-14 rounded-xl" />
                <Skeleton className="h-14 rounded-xl" />
              </div>
            ) : upcoming.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 px-5 py-4">
                <p className="text-xs text-ink-500">{t("noUpcoming")}</p>
                <Link
                  href="/customer/caregivers"
                  className="inline-flex h-8 items-center gap-1 rounded-full bg-brand-700 px-3.5 text-xs font-bold text-white hover:bg-brand-800"
                >
                  {t("findCaregiver")}
                  <ArrowRight className="rtl:-scale-x-100 size-3.5" />
                </Link>
              </div>
            ) : (
              <div className="divide-y divide-ink-100 border-t border-ink-100">
                {upcoming.map(({ v, b }) => {
                  const cg = caregivers[b.caregiverId];
                  const isActiveRow = ACTIVE_VISIT.includes(v.status);
                  return (
                    <Link
                      key={v.id}
                      href={`/customer/bookings/${b.id}?visit=${v.id}`}
                      className={clsx(
                        "group flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-brand-50/40 sm:px-5",
                        isActiveRow && "bg-brand-50/60",
                      )}
                    >
                      <div className="w-16 shrink-0 text-center">
                        <p className="tabular text-sm font-extrabold text-ink-900">{f.time(v.timeWindowStart).replace(" ", " ")}</p>
                        <p className="text-[11px] text-ink-500">{t("to", { time: f.time(v.timeWindowEnd) })}</p>
                      </div>
                      <div
                        className={clsx(
                          "h-10 w-1 shrink-0 rounded-full",
                          isActiveRow ? "bg-accent-500" : "bg-brand-300",
                        )}
                        aria-hidden
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-bold text-ink-900">
                          {cg?.user.fullName ?? t("caregiverFallback")}
                        </p>
                        <p className="mt-0.5 truncate text-xs text-ink-500">
                          {f.relativeDay(v.scheduledDate, now)} · {L.specialty(b.serviceType)} · {patientName(b.patientId)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Badge tone={VISIT_TONE[v.status]} dot>
                          {L.visitCustomer(v.status)}
                        </Badge>
                        <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300 group-hover:text-ink-600" />
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right rail: Active visit (top) + "New live request" Composer */}
        <div className="flex flex-col gap-5">
          {!bookings.data ? (
            <Skeleton className="h-24 rounded-2xl" />
          ) : active ? (
            <div className="rounded-2xl border border-ink-100 bg-white p-4 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold tracking-wider text-ink-500 uppercase">
                  <span className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                    <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                  </span>
                  {t("activeVisitEyebrow")}
                </span>
                <span className="tabular text-xs font-semibold text-ink-500">
                  {f.timeWindow(active.v.timeWindowStart, active.v.timeWindowEnd)}
                </span>
              </div>

              <div className="mt-3 flex items-center gap-3">
                <Avatar
                  name={caregivers[active.b.caregiverId]?.user.fullName ?? "?"}
                  src={caregivers[active.b.caregiverId]?.photoUrl}
                  size="sm"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-extrabold text-ink-900">
                    {caregivers[active.b.caregiverId]?.user.fullName ?? t("yourCaregiver")}
                  </p>
                  <p className="truncate text-xs text-ink-500">
                    {L.specialty(active.b.serviceType)} · {patientName(active.b.patientId)}
                  </p>
                </div>
              </div>

              <div className="mt-3.5 grid grid-cols-2 gap-2">
                <Link
                  href={`/customer/bookings/${active.b.id}?visit=${active.v.id}`}
                  className="inline-flex h-9 items-center justify-center rounded-xl border border-ink-200 bg-white text-xs font-bold text-ink-800 hover:bg-ink-25"
                >
                  {t("openVisit")}
                </Link>
                <Link
                  href={`/customer/bookings/${active.b.id}?visit=${active.v.id}`}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-brand-800 text-xs font-bold text-white hover:bg-brand-900"
                >
                  <Navigation className="size-3.5" />
                  <span>{t("track")}</span>
                </Link>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card">
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
                  <HeartPulse className="size-5" />
                </span>
                <div className="min-w-0">
                  <p className="text-[11px] font-extrabold tracking-wider text-ink-500 uppercase">
                    {t("activeVisitEyebrow")}
                  </p>
                  <p className="truncate text-xs font-medium text-ink-500">{t("noActiveVisit")}</p>
                </div>
              </div>
              <Link
                href="/customer/bookings"
                className="shrink-0 text-xs font-semibold text-brand-700 hover:underline"
              >
                {t("allBookings")}
              </Link>
            </div>
          )}

          <section className="rounded-2xl border border-ink-100 bg-white p-5 shadow-card space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-extrabold text-ink-900">{t("newLiveRequest")}</h2>
              <Link href={browseHref} className="text-xs font-bold text-brand-700 hover:underline">
                {t("quickActions.findCare")}
              </Link>
            </div>

            {/* Specialty Pill Chips */}
            <div className="flex flex-wrap gap-1.5">
              {SPECIALTY_CHIPS.map((specialty) => {
                const activeChip = broadcastSpecialty === specialty;
                return (
                  <button
                    key={specialty}
                    type="button"
                    disabled={Boolean(liveReq)}
                    onClick={() => {
                      setSelectedSpecialty(specialty);
                      setCustomFarePkr(null);
                    }}
                    className={clsx(
                      "rounded-full border px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-60",
                      activeChip
                        ? "border-brand-900 bg-brand-900 text-white"
                        : "border-ink-200 bg-white text-ink-700 hover:border-brand-400",
                    )}
                  >
                    {L.specialty(specialty)}
                  </button>
                );
              })}
            </div>

            {/* Warm Amber Urgent Toggle Strip */}
            <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/90 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <Zap className={clsx("size-4 shrink-0", urgentMode ? "text-amber-600" : "text-amber-500")} />
                <p className="truncate text-xs font-extrabold text-ink-900">{t("urgentToggleTitle")}</p>
              </div>
              <Switch
                checked={urgentMode}
                disabled={Boolean(liveReq)}
                onCheckedChange={(v) => setUrgentMode(v)}
                aria-label={t("urgentToggleTitle")}
              />
            </div>

            {noPatients || noAddresses ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ink-200 bg-ink-25 p-4 text-sm text-ink-700">
                <p>{noPatients ? tEmer("noPatientText") : tEmer("noAddressText")}</p>
                <Link
                  href={noPatients ? "/customer/account/patients" : "/customer/account/addresses"}
                  className="font-bold text-brand-700 hover:underline"
                >
                  {noPatients ? tEmer("addPatient") : tEmer("addAddress")}
                </Link>
              </div>
            ) : (
              <div className="space-y-3">
                {!urgentMode && (
                  <div className="space-y-2.5 rounded-xl border border-ink-100 bg-ink-25/70 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-wide text-ink-600 uppercase">
                        <Calendar className="size-3.5 text-brand-700" />
                        {t("visitPlanLabel")}
                      </span>
                      <div className="inline-flex rounded-full border border-ink-200 bg-white p-0.5">
                        {(["SINGLE", "RECURRING"] as const).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            disabled={Boolean(liveReq)}
                            onClick={() => setPlanType(mode)}
                            className={clsx(
                              "rounded-full px-2.5 py-0.5 text-[11px] font-bold transition-colors",
                              planType === mode
                                ? "bg-brand-800 text-white"
                                : "text-ink-600 hover:text-ink-900",
                            )}
                          >
                            {mode === "SINGLE" ? t("singleVisit") : t("regularPlan")}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <Field label={planType === "RECURRING" ? t("startDateRangeLabel") : t("startDateLabel")}>
                        {() => (
                          <DatePicker
                            aria-label={t("startDateLabel")}
                            min={today || undefined}
                            value={effectiveDate}
                            onChange={handleDateChange}
                          />
                        )}
                      </Field>
                      {planType === "RECURRING" && (
                        <Field label={t("endDateLabel")}>
                          {() => (
                            <DatePicker
                              aria-label={t("endDateLabel")}
                              min={effectiveDate || today || undefined}
                              value={effectiveEndDate}
                              onChange={setSelectedEndDate}
                            />
                          )}
                        </Field>
                      )}
                      <Field label={t("fromLabel")}>
                        {() => (
                          <TimePicker
                            aria-label={t("fromLabel")}
                            min={isTodaySelected ? earliestToday : undefined}
                            value={effectiveFrom}
                            onChange={handleFromChange}
                          />
                        )}
                      </Field>
                      <Field label={t("toLabel")}>
                        {() => (
                          <TimePicker
                            aria-label={t("toLabel")}
                            min={effectiveFrom || (isTodaySelected ? earliestToday : undefined)}
                            value={effectiveTo}
                            onChange={setSelectedTo}
                          />
                        )}
                      </Field>
                    </div>

                    {planType === "RECURRING" && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-bold text-ink-600">{t("repeatDaysLabel")}</p>
                        <div className="flex flex-wrap gap-1">
                          {WEEKDAY_PILLS.map((d) => {
                            const selected = recurrenceDays.includes(d.iso);
                            return (
                              <button
                                key={d.iso}
                                type="button"
                                disabled={Boolean(liveReq)}
                                onClick={() => toggleWeekday(d.iso)}
                                className={clsx(
                                  "rounded-full border px-2 py-0.5 text-[11px] font-bold transition-colors",
                                  selected
                                    ? "border-brand-800 bg-brand-800 text-white"
                                    : "border-ink-200 bg-white text-ink-600 hover:border-brand-300",
                                )}
                              >
                                {d.short}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {!scheduleValid ? (
                      <p className="text-xs font-semibold text-danger-600">
                        {planType === "RECURRING" ? t("scheduleErrorDays") : t("scheduleErrorFuture")}
                      </p>
                    ) : (
                      planType === "RECURRING" &&
                      fareValid && (
                        <p className="text-xs font-semibold text-brand-800">
                          {t("plannedVisitsSummary", {
                            count: plannedVisitsCount,
                            total: formatMoney(offeredPaisa * plannedVisitsCount),
                            perVisit: formatMoney(offeredPaisa),
                          })}
                        </p>
                      )
                    )}
                  </div>
                )}

                <Field label={tEmer("patientLabel")}>
                  {(id) => (
                    <Select
                      inputId={id}
                      value={effectivePatient?.id ?? null}
                      isSearchable={false}
                      onChange={(v) => setSelectedPatientId(v)}
                      options={(patients.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
                    />
                  )}
                </Field>

                <Field label={tEmer("whereLabel")}>
                  {(id) => (
                    <Select
                      inputId={id}
                      value={effectiveAddr?.id ?? null}
                      isSearchable={false}
                      onChange={(v) => setSelectedAddressId(v)}
                      options={addressOptions}
                    />
                  )}
                </Field>

                <div className="space-y-2">
                  <Field
                    label={tEmer("offerFareLabel")}
                    hint={
                      feeGuide.data
                        ? tEmer("dynamicFeeHint", {
                            min: formatMoney(minRatePaisa),
                            max: formatMoney(maxRatePaisa),
                          })
                        : tEmer("offerFareHint")
                    }
                    error={
                      !fareValid && customFarePkr !== null
                        ? tEmer("minFeeError", { min: formatMoney(minRatePaisa) })
                        : undefined
                    }
                  >
                    {(id) => (
                      <Input
                        id={id}
                        type="number"
                        min={minFarePkr}
                        max={500000}
                        step={50}
                        value={farePkr}
                        disabled={Boolean(liveReq)}
                        onChange={(e) => setCustomFarePkr(e.target.value)}
                      />
                    )}
                  </Field>
                  {feeGuide.data && feeGuide.data.presets.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {feeGuide.data.presets.map((paisa) => {
                        const pkrVal = Math.round(paisa / 100);
                        const selectedChip = Math.round(parsedFarePkr) === pkrVal;
                        return (
                          <button
                            key={paisa}
                            type="button"
                            disabled={Boolean(liveReq)}
                            onClick={() => setCustomFarePkr(String(pkrVal))}
                            className={clsx(
                              "rounded-full border px-3 py-1 text-xs font-bold transition-colors",
                              selectedChip
                                ? "border-brand-900 bg-brand-900 text-white"
                                : "border-ink-200 bg-white text-ink-700 hover:border-brand-400",
                            )}
                          >
                            {formatMoney(paisa)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {bands.length > 0 && Number.isFinite(parsedFarePkr) && (
                    <p
                      className={clsx(
                        "text-xs font-semibold",
                        directMatchCount > 0
                          ? "text-success-700"
                          : counterMatchCount > 0
                            ? "text-accent-700"
                            : "text-warning-700",
                      )}
                    >
                      {directMatchCount > 0
                        ? tEmer("budgetMatchDirect", { direct: directMatchCount, counter: counterMatchCount })
                        : counterMatchCount > 0
                          ? tEmer("budgetMatchCounter", { counter: counterMatchCount })
                          : tEmer("budgetMatchLow")}
                    </p>
                  )}
                </div>

                <Field label={tEmer("notesLabel")}>
                  {(id) => (
                    <Textarea
                      id={id}
                      value={notes}
                      maxLength={500}
                      rows={2}
                      disabled={Boolean(liveReq)}
                      placeholder={tEmer("notesPlaceholder")}
                      onChange={(e) => setNotes(e.target.value)}
                    />
                  )}
                </Field>

                <Button
                  className="w-full"
                  loading={broadcast.isPending}
                  disabled={Boolean(liveReq) || !effectiveAddr || !effectivePatient || !fareValid || !scheduleValid || hardBlocked}
                  onClick={() => broadcast.mutate(undefined)}
                >
                  <Send className="size-4" /> {urgentMode ? tEmer("broadcastBtn") : t("sendRequestBtn")}
                </Button>

                <div className="text-center">
                  <Link
                    href={browseHref}
                    className="text-xs font-bold text-ink-600 underline-offset-2 hover:text-brand-700 hover:underline"
                  >
                    {t("orPickSpecific")}
                  </Link>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
