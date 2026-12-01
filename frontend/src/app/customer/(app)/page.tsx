"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  Activity,
  ArrowRight,
  Bandage,
  Calendar,
  CalendarCheck2,
  ChevronRight,
  Clock3,
  HeartHandshake,
  HeartPulse,
  LayoutGrid,
  MapPin,
  MessagesSquare,
  Navigation,
  Search,
  Siren,
  Stethoscope,
  UserPlus,
  Users,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { dayKey, localDayKey, visitStart } from "@shared/lib/visit";
import { Badge } from "@shared/ui/badge";
import { Card } from "@shared/ui/card";
import { DatePicker } from "@shared/ui/date-picker";
import { Avatar, Skeleton } from "@shared/ui/misc";
import { Select } from "@shared/ui/select";
import { TimePicker } from "@shared/ui/time-picker";
import type { Specialty } from "@shared/types";
import { useCaregiverMap } from "@/features/customer/components/caregiver-bits";
import { addressesApi, bookingsApi, patientsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import { useMe } from "@/features/customer/lib/auth";
import { ACTIVE_VISIT, VISIT_TONE } from "@/features/customer/lib/labels";

type QuickSpecialty = Specialty | "ALL";

const QUICK_SERVICES: { specialty: QuickSpecialty; icon: React.ComponentType<{ className?: string }> }[] = [
  { specialty: "DOCTOR", icon: HeartPulse },
  { specialty: "NURSING", icon: Stethoscope },
  { specialty: "PHYSIOTHERAPY", icon: Activity },
  { specialty: "POST_SURGERY_CARE", icon: Bandage },
  { specialty: "ELDERLY_CARE", icon: HeartHandshake },
  { specialty: "ALL", icon: LayoutGrid },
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

/** Compact dashboard metric. */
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
    <div className="cs-tint-card flex h-full items-start gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-colors group-hover:border-brand-300">
      <span className={clsx("flex size-10 shrink-0 items-center justify-center rounded-xl", STAT_TONE[tone])}>
        <Icon className="size-5" />
      </span>
      <div className="min-w-0">
        <p className="text-[11px] font-bold tracking-wide text-ink-500 uppercase">{label}</p>
        <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">{value}</p>
        {hint && <p className="mt-1 truncate text-[11px] text-ink-400">{hint}</p>}
      </div>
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

function QuickAction({
  href,
  icon: Icon,
  label,
}: {
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
}) {
  return (
    <Link
      href={href}
      className="cs-tint-card group flex items-center gap-2.5 rounded-xl border border-ink-100 bg-white/70 px-3 py-2.5 text-sm font-semibold text-ink-700 transition-colors hover:border-brand-300 hover:bg-white hover:text-ink-900"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700 transition-colors group-hover:bg-brand-100">
        <Icon className="size-4" />
      </span>
      <span className="truncate">{label}</span>
    </Link>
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

  const today = now ? localDayKey(now) : "";
  const earliestToday = now ? nextBookableTime(now) : "";

  const [selectedSpecialty, setSelectedSpecialty] = useState<QuickSpecialty>("DOCTOR");
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedFrom, setSelectedFrom] = useState("");

  // Seed today's date + next valid current time once client clock hydrates.
  useEffect(() => {
    if (!today || !earliestToday) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time client clock default
    setSelectedDate((prev) => prev || today);
    setSelectedFrom((prev) => prev || earliestToday);
  }, [today, earliestToday]);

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
  const effectiveFrom = selectedFrom || earliestToday || "10:00";
  const effectiveTo = plusOneHour(effectiveFrom);

  function handleDateChange(nextDate: string) {
    setSelectedDate(nextDate);
    if (nextDate === today && earliestToday && (!selectedFrom || selectedFrom < earliestToday)) {
      setSelectedFrom(earliestToday);
    }
  }

  function findProfessionals() {
    const q = new URLSearchParams();
    if (selectedSpecialty !== "ALL") q.set("specialty", selectedSpecialty);
    if (selectedAddressId) q.set("addressId", selectedAddressId);
    if (selectedDate) {
      q.set("date", selectedDate);
      if (effectiveFrom) {
        q.set("from", effectiveFrom);
        q.set("to", effectiveTo);
      }
    }
    const qs = q.toString();
    router.push(qs ? `/customer/caregivers?${qs}` : "/customer/caregivers");
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-ink-900 sm:text-3xl">
            {firstName ? t("greetingNamed", { period: period(now), name: firstName }) : t("greeting", { period: period(now) })}
          </h1>
          <p className="mt-1 text-ink-500">{t("subtitle")}</p>
        </div>
        <Link
          href="/customer/emergency"
          className="inline-flex items-center gap-1.5 rounded-full border border-danger-200 bg-danger-50 px-4 py-2 text-xs font-bold text-danger-700 transition-colors hover:bg-danger-600 hover:text-white"
        >
          <Siren className="size-3.5" />
          {tEmer("cta")}
        </Link>
      </div>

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

      {/* Quick-Care planner + live visit / quick actions */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[1.55fr_1fr]">
        <div className="space-y-5">
          <section className="cs-tint-card rounded-2xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
            <h2 className="text-base font-extrabold text-ink-900 sm:text-lg">{t("servicesTitle")}</h2>
            <p className="mt-0.5 text-xs text-ink-500 sm:text-sm">
              Choose care type, location, and preferred time — we&apos;ll carry your details straight into booking.
            </p>

            {/* Clean service pills */}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {QUICK_SERVICES.map(({ specialty, icon: Icon }) => {
                const activePill = selectedSpecialty === specialty;
                const label = specialty === "ALL" ? tFind("all") : L.specialty(specialty);
                return (
                  <button
                    key={specialty}
                    type="button"
                    onClick={() => setSelectedSpecialty(specialty)}
                    className={clsx(
                      "inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-bold transition-all sm:text-sm",
                      activePill
                        ? "bg-brand-700 text-white shadow-xs"
                        : "bg-ink-50 text-ink-700 hover:bg-brand-50 hover:text-brand-800",
                    )}
                  >
                    <Icon className={clsx("size-4", activePill ? "text-white" : "text-brand-600")} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            {/* Location + Date + Time aligned cleanly on one row */}
            <div className="mt-5 grid grid-cols-1 gap-3 border-t border-ink-100 pt-5 sm:grid-cols-12">
              <div className="sm:col-span-5">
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

              <div className="sm:col-span-4">
                <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                  <Calendar className="size-3.5 text-brand-600" />
                  Date
                </label>
                <DatePicker
                  aria-label="Preferred visit date"
                  placeholder="Select date"
                  min={today || undefined}
                  value={selectedDate}
                  onChange={handleDateChange}
                />
              </div>

              <div className="sm:col-span-3">
                <label className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink-600">
                  <Clock3 className="size-3.5 text-brand-600" />
                  Time
                </label>
                <TimePicker
                  aria-label="Preferred visit time"
                  min={isTodaySelected ? earliestToday : undefined}
                  value={effectiveFrom}
                  onChange={setSelectedFrom}
                />
              </div>
            </div>

            {/* Compact formatted schedule preview + Find professionals CTA */}
            <div className="mt-5 flex flex-col items-stretch justify-between gap-3 border-t border-ink-100 pt-4 sm:flex-row sm:items-center">
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-600">
                {selectedDate && now ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1.5 font-semibold text-brand-800">
                    <Clock3 className="size-3.5 text-brand-600" />
                    <span>{f.relativeDay(selectedDate, now)}</span>
                    <span className="text-brand-400">·</span>
                    <span className="tabular">{f.timeWindow(effectiveFrom, effectiveTo)}</span>
                  </span>
                ) : (
                  <span className="text-ink-400">Pick a date &amp; time for your visit</span>
                )}
              </div>

              <button
                type="button"
                onClick={findProfessionals}
                className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-full bg-brand-700 px-6 text-sm font-bold text-white shadow-xs transition-colors hover:bg-brand-800 active:scale-[0.99]"
              >
                <span>Find professionals</span>
                <ArrowRight className="rtl:-scale-x-100 size-4" />
              </button>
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

        {/* Live visit + quick actions */}
        <div className="space-y-5">
          {active && (
            <div className="cs-tint-card overflow-hidden rounded-2xl bg-white p-5 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 rounded-full bg-brand-100/80 px-2.5 py-1 text-[11px] font-bold tracking-wide text-brand-800 uppercase">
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

          <Card className="p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-bold text-ink-900">{t("quickActions.title")}</h2>
              <span className="flex size-8 items-center justify-center rounded-full bg-brand-50 text-brand-700">
                <LayoutGrid className="size-4" />
              </span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <QuickAction href="/customer/caregivers" icon={Search} label={t("quickActions.findCare")} />
              <QuickAction href="/customer/bookings" icon={CalendarCheck2} label={t("quickActions.bookings")} />
              <QuickAction href="/customer/messages" icon={MessagesSquare} label={t("quickActions.messages")} />
              <QuickAction href="/customer/account/payments" icon={Wallet} label={t("quickActions.payments")} />
              <QuickAction href="/customer/account/patients" icon={Users} label={t("quickActions.patients")} />
              <QuickAction href="/customer/account/addresses" icon={MapPin} label={t("quickActions.addresses")} />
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
          <div className="cs-tint-card mt-4 flex flex-col items-start gap-3 rounded-xl border border-dashed border-ink-200 bg-white/70 p-6 sm:flex-row sm:items-center">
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
                  className="cs-tint-card group flex h-full flex-col rounded-xl border border-ink-100 bg-white/70 p-4 transition-colors hover:border-brand-300 hover:bg-white"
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
