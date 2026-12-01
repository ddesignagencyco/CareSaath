"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  Activity,
  ArrowRight,
  Bandage,
  Calendar,
  CalendarCheck2,
  Check,
  ChevronRight,
  Clock3,
  HeartHandshake,
  HeartPulse,
  LayoutGrid,
  MapPin,
  Navigation,
  Siren,
  Stethoscope,
  UserPlus,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { PageHeader } from "@shared/page-header";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { formatMoney } from "@shared/lib/format";
import { dayKey, localDayKey, visitStart } from "@shared/lib/visit";
import { Badge } from "@shared/ui/badge";
import { Card } from "@shared/ui/card";
import { DatePicker } from "@shared/ui/date-picker";
import { Avatar, Skeleton } from "@shared/ui/misc";
import { Select } from "@shared/ui/select";
import { TimePicker } from "@shared/ui/time-picker";
import type { Specialty } from "@shared/types";
import { Rating, useCaregiverMap } from "@/features/customer/components/caregiver-bits";
import { addressesApi, bookingsApi, caregiversApi, patientsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import { useMe } from "@/features/customer/lib/auth";
import { ACTIVE_VISIT, VISIT_TONE } from "@/features/customer/lib/labels";

type QuickSpecialty = Specialty | "ALL";

const QUICK_SERVICES: {
  specialty: QuickSpecialty;
  icon: React.ComponentType<{ className?: string }>;
  tint: string;
}[] = [
  { specialty: "DOCTOR", icon: HeartPulse, tint: "bg-brand-100 text-brand-700" },
  { specialty: "NURSING", icon: Stethoscope, tint: "bg-info-50 text-info-600" },
  { specialty: "PHYSIOTHERAPY", icon: Activity, tint: "bg-success-50 text-success-700" },
  { specialty: "POST_SURGERY_CARE", icon: Bandage, tint: "bg-accent-100 text-accent-700" },
  { specialty: "ELDERLY_CARE", icon: HeartHandshake, tint: "bg-warning-50 text-warning-700" },
  { specialty: "ALL", icon: LayoutGrid, tint: "bg-ink-100 text-ink-700" },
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

export default function CustomerHome() {
  const router = useRouter();
  const now = useNow(60_000);
  const t = useTranslations("customerA.home");
  const tFind = useTranslations("customerA.find");
  const tEmer = useTranslations("customerA.emergency");
  const f = useFmt();
  const L = useLabels();
  const me = useMe();
  const bookings = useQuery({ queryKey: [...keys.bookings, "all"], queryFn: () => bookingsApi.list({ limit: 50 }), refetchInterval: 30_000 });
  const patients = useQuery({ queryKey: keys.patients, queryFn: patientsApi.list });
  const addresses = useQuery({ queryKey: keys.addresses, queryFn: addressesApi.list });
  const featured = useQuery({
    queryKey: [...keys.caregivers, "featured-home"],
    queryFn: () => caregiversApi.search({ page: 1, limit: 3 }),
    staleTime: 60_000,
  });

  const today = now ? localDayKey(now) : "";
  const earliestToday = now ? nextBookableTime(now) : "";

  const [selectedSpecialty, setSelectedSpecialty] = useState<QuickSpecialty>("DOCTOR");
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedFrom, setSelectedFrom] = useState("");
  const [selectedTo, setSelectedTo] = useState("");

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

  const addressOptions = (addresses.data ?? []).map((a) => ({
    value: a.id,
    label: a.label ? `${a.label} — ${a.addressLine}` : a.addressLine,
  }));

  const isTodaySelected = Boolean(selectedDate && today && selectedDate === today);
  const effectiveFrom = selectedFrom;
  const effectiveTo = selectedTo || (effectiveFrom ? plusOneHour(effectiveFrom) : "");

  function handleDateChange(nextDate: string) {
    setSelectedDate(nextDate);
    if (!nextDate) {
      setSelectedFrom("");
      setSelectedTo("");
      return;
    }
    if (!selectedFrom) {
      const baseFrom = nextDate === today && earliestToday ? earliestToday : "09:00";
      setSelectedFrom(baseFrom);
      setSelectedTo(plusOneHour(baseFrom));
    } else if (nextDate === today && earliestToday && selectedFrom < earliestToday) {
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
    if (!selectedDate && today) {
      setSelectedDate(today);
    }
    if (!selectedTo || selectedTo <= nextFrom) {
      setSelectedTo(plusOneHour(nextFrom));
    }
  }

  function handleClearSlot() {
    setSelectedDate("");
    setSelectedFrom("");
    setSelectedTo("");
  }

  function findProfessionals() {
    const q = new URLSearchParams();
    if (selectedSpecialty !== "ALL") q.set("specialty", selectedSpecialty);
    if (selectedAddressId) q.set("addressId", selectedAddressId);
    if (selectedDate) {
      q.set("date", selectedDate);
      if (effectiveFrom && effectiveTo && effectiveTo > effectiveFrom) {
        q.set("from", effectiveFrom);
        q.set("to", effectiveTo);
      }
    }
    const qs = q.toString();
    router.push(qs ? `/customer/caregivers?${qs}` : "/customer/caregivers");
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={now ? f.longDay(localDayKey(now)) : undefined}
        title={firstName ? t("greetingNamed", { period: period(now), name: firstName }) : t("greeting", { period: period(now) })}
        description={t("subtitle")}
        actions={
          <Link
            href="/customer/emergency"
            className="inline-flex h-10 items-center gap-2 rounded-xl border border-danger-200 bg-danger-50/70 px-4 text-sm font-bold text-danger-700 transition-colors hover:bg-danger-100/70"
          >
            <Siren className="size-4 shrink-0" />
            <span>{tEmer("cta")}</span>
            <ArrowRight className="rtl:-scale-x-100 size-3.5" />
          </Link>
        }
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

      {/* Quick-Care planner + live visit / available caregivers */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.55fr_1fr] lg:items-stretch">
        <div className="flex flex-col gap-5">
          <section className="cs-tint-card flex flex-1 flex-col justify-between rounded-2xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-extrabold text-ink-900 sm:text-lg">{t("servicesTitle")}</h2>
                  <p className="mt-0.5 text-xs text-ink-500 sm:text-sm">
                    Select a care type, location, and preferred slot to find matching professionals.
                  </p>
                </div>
                <Link href="/customer/caregivers" className="text-xs font-bold text-brand-700 hover:underline">
                  {t("quickActions.findCare")}
                </Link>
              </div>

            {/* Interactive Specialty Tiles (2x3) */}
            <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {QUICK_SERVICES.map(({ specialty, icon: Icon, tint }) => {
                const activeTile = selectedSpecialty === specialty;
                const label = specialty === "ALL" ? tFind("all") : L.specialty(specialty);
                const desc = specialty === "ALL" ? tFind("resultsTitle") : t(`services.${specialty}`);
                return (
                  <button
                    key={specialty}
                    type="button"
                    onClick={() => setSelectedSpecialty(specialty)}
                    className={clsx(
                      "group relative flex flex-col items-start rounded-2xl border p-3.5 text-start transition-all",
                      activeTile
                        ? "border-brand-500 bg-brand-50/70 shadow-xs ring-2 ring-brand-500/15"
                        : "border-ink-100 bg-white/70 hover:border-brand-300 hover:bg-white",
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className={clsx("flex size-9 items-center justify-center rounded-xl transition-transform group-hover:scale-105", activeTile ? "bg-brand-700 text-white" : tint)}>
                        <Icon className="size-4" />
                      </span>
                      {activeTile && (
                        <span className="flex size-5 items-center justify-center rounded-full bg-brand-700 text-white">
                          <Check className="size-3" />
                        </span>
                      )}
                    </div>
                    <span className={clsx("mt-2.5 text-sm font-extrabold", activeTile ? "text-brand-900" : "text-ink-900")}>
                      {label}
                    </span>
                    <span className="mt-0.5 line-clamp-1 text-[11px] text-ink-500">{desc}</span>
                  </button>
                );
              })}
            </div>

            </div>

            <div>
              {/* Location + Date + From / To aligned cleanly */}
              <div className="mt-4 grid grid-cols-1 gap-3 border-t border-ink-100 pt-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                    <MapPin className="size-3.5 text-brand-600" />
                    Location
                  </label>
                  {addressOptions.length > 0 ? (
                    <Select
                      aria-label="Select saved address"
                      placeholder="All areas"
                      isClearable
                      isSearchable
                      value={selectedAddressId}
                      onChange={setSelectedAddressId}
                      options={addressOptions}
                    />
                  ) : (
                    <Link
                      href="/customer/account/addresses"
                      className="flex h-10 items-center gap-2 rounded-lg border border-dashed border-ink-200 px-3 text-xs font-semibold text-ink-600 transition-colors hover:border-brand-400 hover:text-brand-700"
                    >
                      <MapPin className="size-3.5 text-brand-600" />
                      Add home address
                    </Link>
                  )}
                </div>

                <div>
                  <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                    <Calendar className="size-3.5 text-brand-600" />
                    Date
                  </label>
                  <DatePicker
                    aria-label="Preferred visit date"
                    placeholder="Any date"
                    min={today || undefined}
                    value={selectedDate}
                    onChange={handleDateChange}
                  />
                </div>

                <div>
                  <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                    <Clock3 className="size-3.5 text-brand-600" />
                    From
                  </label>
                  <TimePicker
                    aria-label="Preferred visit start time"
                    placeholder="Any time"
                    min={isTodaySelected ? earliestToday : undefined}
                    value={effectiveFrom}
                    onChange={handleFromChange}
                  />
                </div>

                <div>
                  <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                    <Clock3 className="size-3.5 text-brand-600" />
                    To
                  </label>
                  <TimePicker
                    aria-label="Preferred visit end time"
                    placeholder="End time"
                    min={effectiveFrom || (isTodaySelected ? earliestToday : undefined)}
                    value={effectiveTo}
                    onChange={setSelectedTo}
                  />
                </div>
              </div>

              {/* Compact formatted schedule preview + Find professionals CTA */}
              <div className="mt-4 flex flex-col items-stretch justify-between gap-3 border-t border-ink-100 pt-4 sm:flex-row sm:items-center">
                <div className="text-xs text-ink-600">
                  {selectedDate && now ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="inline-flex items-center gap-1.5 font-semibold text-brand-800">
                        <Clock3 className="size-3.5 text-brand-600" />
                        <span>{f.relativeDay(selectedDate, now)}</span>
                        {effectiveFrom && effectiveTo && (
                          <>
                            <span className="text-ink-300">·</span>
                            <span className="tabular">{f.timeWindow(effectiveFrom, effectiveTo)}</span>
                          </>
                        )}
                      </p>
                      <button
                        type="button"
                        onClick={handleClearSlot}
                        className="font-semibold text-ink-400 underline-offset-2 hover:text-brand-700 hover:underline"
                      >
                        Clear
                      </button>
                    </div>
                  ) : (
                    <p className="text-ink-400">
                      PMDC &amp; PNC verified · {tFind("trustSupport")} · {tFind("trustPricing")}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  onClick={findProfessionals}
                  className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-brand-700 px-6 text-sm font-bold text-white shadow-xs transition-all hover:bg-brand-800 active:scale-[0.99]"
                >
                  <span>Find professionals</span>
                  <ArrowRight className="rtl:-scale-x-100 size-4" />
                </button>
              </div>
            </div>
          </section>

          {noPatients && (
            <Card className="flex flex-col gap-4 border-brand-200 p-5 sm:flex-row sm:items-center">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white">
                <UserPlus className="size-6" />
              </span>
              <div className="flex-1">
                <p className="font-bold text-ink-900">{t("firstTime.title")}</p>
                <p className="text-sm text-ink-600">{t("firstTime.text")}</p>
              </div>
              <Link href="/customer/account/patients" className="inline-flex h-11 items-center justify-center rounded-full bg-brand-700 px-5 text-sm font-bold text-white hover:bg-brand-800">
                {t("firstTime.cta")}
              </Link>
            </Card>
          )}
        </div>

        {/* Right rail: Live Visit + Available Professionals Preview */}
        <div className="flex flex-col gap-5">
          {active && (
            <div className="cs-tint-card overflow-hidden rounded-2xl border border-brand-200 bg-white p-5 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-xs font-bold tracking-wide text-brand-700 uppercase">
                  <span className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                    <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                  </span>
                  {L.visitCustomer(active.v.status)}
                </span>
                <span className="tabular text-xs font-semibold text-ink-500">
                  {f.timeWindow(active.v.timeWindowStart, active.v.timeWindowEnd)}
                </span>
              </div>

              <div className="mt-4 flex items-center gap-3">
                <Avatar
                  name={caregivers[active.b.caregiverId]?.user.fullName ?? "?"}
                  src={caregivers[active.b.caregiverId]?.photoUrl}
                  size="md"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-extrabold text-ink-900">
                    {caregivers[active.b.caregiverId]?.user.fullName ?? t("yourCaregiver")}
                  </p>
                  <p className="truncate text-xs text-ink-600">
                    {L.specialty(active.b.serviceType)} · {patientName(active.b.patientId)}
                  </p>
                </div>
              </div>

              <Link
                href={`/customer/bookings/${active.b.id}?visit=${active.v.id}`}
                className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-full bg-brand-700 px-4 text-xs font-bold text-white transition-colors hover:bg-brand-800 sm:text-sm"
              >
                <Navigation className="size-4" />
                <span>{t("track")}</span>
                <ArrowRight className="rtl:-scale-x-100 size-4" />
              </Link>
            </div>
          )}

          {/* Top Verified Professionals preview */}
          <Card className="flex flex-1 flex-col justify-between p-5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-bold text-ink-900">{tFind("resultsTitle")}</h2>
                <Link href="/customer/caregivers" className="text-xs font-bold text-brand-700 hover:underline">
                  {tFind("all")} →
                </Link>
              </div>

              {!featured.data ? (
                <div className="mt-3 space-y-2.5">
                  {[1, 2, 3].map((i) => (
                    <Skeleton key={i} className="h-14 rounded-xl" />
                  ))}
                </div>
              ) : featured.data.items.length === 0 ? (
                <p className="mt-3 text-xs text-ink-500">{tFind("emptyTitle")}</p>
              ) : (
                <div className="mt-3 space-y-2.5">
                  {featured.data.items.map((cg) => (
                    <Link
                      key={cg.id}
                      href={`/customer/caregivers/${cg.id}`}
                      className="group flex items-center gap-3 rounded-xl border border-ink-100 bg-white/70 p-3 transition-all hover:border-brand-300 hover:bg-white"
                    >
                      <Avatar name={cg.user.fullName} src={cg.photoUrl} size="sm" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-ink-900 group-hover:text-brand-700">{cg.user.fullName}</p>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-500">
                          <span>{L.specialty(cg.specialty)}</span>
                          <span>·</span>
                          <Rating average={cg.ratingAverage} count={cg.ratingCount} />
                        </div>
                      </div>
                      <div className="shrink-0 text-end">
                        <p className="tabular text-xs font-extrabold text-ink-900">{formatMoney(cg.ratePerVisit)}</p>
                        <p className="text-[10px] text-ink-400">per visit</p>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>

      {/* Upcoming visits — full width below the planner */}
      <section className="cs-tint-card rounded-2xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="font-bold text-ink-900">{t("upcomingTitle")}</h2>
            <p className="mt-0.5 text-sm text-ink-500">{t("upcomingSubtitle")}</p>
          </div>
          <Link href="/customer/bookings" className="inline-flex items-center gap-1 text-xs font-bold text-brand-700 hover:underline sm:text-sm">
            {t("allBookings")}
            <ArrowRight className="rtl:-scale-x-100 size-3.5" />
          </Link>
        </div>

        {!bookings.data || !now ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-40 rounded-xl" />
            ))}
          </div>
        ) : upcoming.length === 0 ? (
          <div className="mt-4 flex flex-col items-start gap-3 rounded-xl border border-dashed border-ink-200 bg-white/70 p-6 sm:flex-row sm:items-center">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
              <CalendarCheck2 className="size-5" />
            </span>
            <div className="flex-1">
              <p className="font-semibold text-ink-900">{t("noUpcoming")}</p>
              <p className="text-sm text-ink-500">{t("noUpcomingHint")}</p>
            </div>
            <Link
              href="/customer/caregivers"
              className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-brand-700 px-5 text-sm font-bold text-white hover:bg-brand-800"
            >
              {t("findCaregiver")}
              <ArrowRight className="rtl:-scale-x-100 size-3.5" />
            </Link>
          </div>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {upcoming.map(({ v, b }) => {
              const cg = caregivers[b.caregiverId];
              return (
                <Link
                  key={v.id}
                  href={`/customer/bookings/${b.id}?visit=${v.id}`}
                  className="group flex h-full flex-col rounded-xl border border-ink-100 bg-white/70 p-4 transition-all hover:-translate-y-0.5 hover:border-brand-300 hover:bg-white hover:shadow-sm"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-ink-900">{f.relativeDay(v.scheduledDate, now)}</p>
                      <p className="tabular text-xs text-ink-500">{f.timeWindow(v.timeWindowStart, v.timeWindowEnd)}</p>
                    </div>
                    <Badge tone={VISIT_TONE[v.status]} dot>
                      {L.visitCustomer(v.status)}
                    </Badge>
                  </div>

                  <div className="mt-3 flex items-center gap-2.5">
                    <Avatar name={cg?.user.fullName ?? "?"} src={cg?.photoUrl} size="sm" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-ink-900">{cg?.user.fullName ?? t("caregiverFallback")}</p>
                      <p className="truncate text-[11px] text-ink-500">{L.specialty(b.serviceType)}</p>
                    </div>
                  </div>

                  <div className="mt-auto flex items-center justify-between gap-2 pt-3 text-xs text-ink-500">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <Users className="size-3.5 shrink-0" />
                      <span className="truncate">{patientName(b.patientId)}</span>
                    </span>
                    <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 group-hover:text-brand-600" />
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
