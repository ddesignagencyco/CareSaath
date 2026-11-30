"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  Activity,
  ArrowRight,
  Bandage,
  Calendar,
  Clock3,
  HeartHandshake,
  HeartPulse,
  LayoutGrid,
  MapPin,
  Navigation,
  Siren,
  Stethoscope,
  UserPlus,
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
  const upcoming = visits
    .filter(({ v }) => (v.status === "CONFIRMED" || v.status === "REQUESTED") && now && dayKey(v.scheduledDate) >= today && visitStart(v.scheduledDate, v.timeWindowEnd) > now)
    .sort((a, b) => visitStart(a.v.scheduledDate, a.v.timeWindowStart) - visitStart(b.v.scheduledDate, b.v.timeWindowStart))
    .slice(0, 4);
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

      {/* Balanced 2-column desktop workspace: Quick-Care planner left, Live & Upcoming right */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[1.55fr_1fr]">
        {/* Left: Quick-Care Planner Card */}
        <div className="space-y-5">
          <section className="rounded-2xl border border-ink-100 bg-white p-5 shadow-card sm:p-6">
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
            <Card className="flex flex-col gap-4 border-brand-200 bg-brand-50/50 p-5 sm:flex-row sm:items-center">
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

        {/* Right: Compact Live Visit Card + Upcoming Visits */}
        <div className="space-y-5">
          {active && (
            <div className="overflow-hidden rounded-2xl border border-brand-200 bg-gradient-to-br from-brand-50/90 via-white to-white p-5 shadow-card">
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
                href={`/customer/visits/${active.v.id}`}
                className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-full bg-brand-700 px-4 text-xs font-bold text-white transition-colors hover:bg-brand-800 sm:text-sm"
              >
                <Navigation className="size-4" />
                <span>{t("track")}</span>
                <ArrowRight className="rtl:-scale-x-100 size-4" />
              </Link>
            </div>
          )}

          <Card>
            <div className="flex items-center justify-between px-5 pt-5 pb-3">
              <h2 className="font-bold text-ink-900">{t("upcomingTitle")}</h2>
              <Link href="/customer/bookings" className="text-xs font-bold text-brand-700 hover:underline sm:text-sm">
                {t("allBookings")}
              </Link>
            </div>
            {!bookings.data || !now ? (
              <Skeleton className="mx-5 mb-5 h-24" />
            ) : upcoming.length === 0 ? (
              <div className="px-5 pb-5">
                <p className="text-sm text-ink-500">{t("noUpcoming")}</p>
                <Link href="/customer/caregivers" className="mt-2.5 inline-flex items-center gap-1 text-xs font-bold text-brand-700 hover:underline sm:text-sm">
                  {t("findCaregiver")} <ArrowRight className="rtl:-scale-x-100 size-3.5" />
                </Link>
              </div>
            ) : (
              <ul className="divide-y divide-ink-100 border-t border-ink-100">
                {upcoming.map(({ v, b }) => {
                  const cg = caregivers[b.caregiverId];
                  return (
                    <li key={v.id}>
                      <Link href={`/customer/visits/${v.id}`} className="flex items-center gap-3 px-5 py-3.5 hover:bg-brand-50/40">
                        <Avatar name={cg?.user.fullName ?? "?"} src={cg?.photoUrl} size="sm" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-ink-900">{cg?.user.fullName ?? t("caregiverFallback")}</p>
                          <p className="truncate text-xs text-ink-500">
                            {f.relativeDay(v.scheduledDate, now)} · <span className="tabular">{f.time(v.timeWindowStart)}</span>
                          </p>
                        </div>
                        <Badge tone={VISIT_TONE[v.status]} dot>
                          {L.visitCustomer(v.status)}
                        </Badge>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
