"use client";

import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  Calendar,
  CalendarCheck2,
  CheckCircle2,
  ChevronRight,
  Clock3,
  MapPin,
  Navigation,
  Stethoscope,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Card } from "@shared/ui/card";
import { ErrorState, Skeleton } from "@shared/ui/misc";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { VisitRow } from "@/features/caregiver/components/visit-row";
import { ActiveNowSlideCard, AvailableNowCard } from "@/features/caregiver/components/available-now-card";
import { CaregiverLiveRadarPanel } from "@/features/caregiver/components/live-radar-panel";
import { useNow } from "@shared/hooks/use-now";
import { bookingsApi, moneyApi, profileApi, visitsApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";
import { dayKey, localDayKey, mapsUrl, visitStart } from "@shared/lib/visit";

function formatPkr(paisa: number): string {
  return `PKR ${Math.round(paisa / 100).toLocaleString("en-PK")}`;
}

export default function TodayPage() {
  const now = useNow(60_000);
  const t = useTranslations("caregiverA.today");
  const f = useFmt();
  const L = useLabels();

  const visits = useQuery({
    queryKey: [...keys.visits, "all"],
    queryFn: () => visitsApi.list({ limit: 100 }),
    refetchInterval: 30_000,
  });
  const requests = useQuery({
    queryKey: [...keys.bookings, "list", "REQUESTED"],
    queryFn: () => bookingsApi.list({ status: "REQUESTED", limit: 20 }),
    refetchInterval: 30_000,
  });
  const earnings = useQuery({ queryKey: keys.earnings, queryFn: moneyApi.earnings });
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });
  const locationActive = Boolean(profile.data?.locationActive);

  const today = now ? localDayKey(now) : null;
  const all = visits.data?.items ?? [];
  const todays = today
    ? all.filter((v) => dayKey(v.scheduledDate) === today && v.status !== "DECLINED" && v.status !== "CANCELLED")
    : [];
  const upcomingList = all
    .filter((v) => v.status === "CONFIRMED" && now && visitStart(v.scheduledDate, v.timeWindowEnd) > now)
    .sort((a, b) => visitStart(a.scheduledDate, a.timeWindowStart) - visitStart(b.scheduledDate, b.timeWindowStart));
  const next = upcomingList[0];
  const pending = requests.data?.items ?? [];

  return (
    <div className="space-y-6">
      {/* Top 4 KPI Strip — matching Customer dashboard StatCard grid */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <Link href="/caregiver/visits" className="group block h-full">
          <div className="cs-tint-card flex h-full items-center gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 group-hover:-translate-y-0.5 group-hover:border-brand-300 group-hover:shadow-md">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-accent-100 text-accent-700">
              <Calendar className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11px] font-bold tracking-wide text-ink-500 uppercase">
                {t("schedule")}
              </p>
              <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">
                {visits.data ? todays.length : "–"}
              </p>
            </div>
            <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
        </Link>

        <Link href="/caregiver/visits" className="group block h-full">
          <div className="cs-tint-card flex h-full items-center gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 group-hover:-translate-y-0.5 group-hover:border-brand-300 group-hover:shadow-md">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-brand-100 text-brand-700">
              <CalendarCheck2 className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11px] font-bold tracking-wide text-ink-500 uppercase">
                {t("upcomingVisits")}
              </p>
              <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">
                {visits.data ? upcomingList.length : "–"}
              </p>
            </div>
            <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
        </Link>

        <Link href="/caregiver/visits" className="group block h-full">
          <div className="cs-tint-card flex h-full items-center gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 group-hover:-translate-y-0.5 group-hover:border-brand-300 group-hover:shadow-md">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
              <CheckCircle2 className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11px] font-bold tracking-wide text-ink-500 uppercase">
                {t("completedVisits")}
              </p>
              <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">
                {earnings.data ? earnings.data.lifetimeVisits : "–"}
              </p>
            </div>
            <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
        </Link>

        <Link href="/caregiver/earnings" className="group block h-full">
          <div className="cs-tint-card flex h-full items-center gap-3 rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 group-hover:-translate-y-0.5 group-hover:border-brand-300 group-hover:shadow-md">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-info-50 text-info-600">
              <Wallet className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[11px] font-bold tracking-wide text-ink-500 uppercase">
                {t("availableToWithdraw")}
              </p>
              <p className="tabular mt-0.5 text-xl leading-none font-extrabold text-ink-900">
                {earnings.data ? formatPkr(earnings.data.availableAmount) : "–"}
              </p>
            </div>
            <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
        </Link>
      </div>

      {/* 2-Column Caregiver Dashboard: Map + Incoming requests | Availability Controls + Next visit */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.45fr_390px] lg:items-start xl:grid-cols-[1.5fr_410px]">
        {/* Left Column: Live Map, Incoming Requests & Today's Schedule */}
        <div className="min-w-0 space-y-6">
          <CaregiverLiveRadarPanel
            enabled={locationActive}
            directRequests={pending}
            showOfflineMap
            includeDirectInList
          />

          <Card tint={false} className="rounded-2xl border-ink-100 shadow-card">
            <div className="flex items-center justify-between px-5 pt-4 pb-2">
              <h2 className="text-sm font-extrabold text-ink-900">{t("schedule")}</h2>
              <Link href="/caregiver/visits" className="text-xs font-semibold text-brand-700 hover:underline">
                {t("allVisits")}
              </Link>
            </div>
            {!visits.data || !now ? (
              <Skeleton className="mx-5 mb-5 h-16" />
            ) : todays.length === 0 ? (
              <p className="px-5 pb-5 text-xs text-ink-500">{t("noVisitsToday")}</p>
            ) : (
              <div className="divide-y divide-ink-100 border-t border-ink-100">
                {todays.map((v) => (
                  <VisitRow key={v.id} visit={v} />
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Right Column: Online Slider + Emergency Visits + Next / Upcoming Visit */}
        <div className="space-y-4 lg:sticky lg:top-6">
          <ActiveNowSlideCard />
          <AvailableNowCard />

          <Card className="overflow-hidden rounded-2xl border-ink-100 shadow-card">
            {visits.isError ? (
              <ErrorState error={visits.error} onRetry={() => visits.refetch()} />
            ) : !visits.data || !now ? (
              <Skeleton className="m-5 h-36" />
            ) : next ? (
              <div className="p-5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] font-bold tracking-wider text-brand-700 uppercase">{t("nextVisit")}</p>
                  <span className="text-xs font-bold text-ink-600">{f.relativeDay(next.scheduledDate, now)}</span>
                </div>
                <p className="mt-2.5 text-lg font-extrabold text-ink-900">{next.booking.patient.name}</p>
                <p className="mt-0.5 inline-flex items-center gap-1.5 text-xs font-medium text-ink-600">
                  <Stethoscope className="size-3.5 text-brand-600" />
                  {L.specialty(next.booking.serviceType)}
                </p>
                <dl className="mt-3.5 space-y-2 rounded-xl bg-ink-25 p-3 text-xs">
                  <div className="flex items-center gap-2 text-ink-800">
                    <Clock3 className="size-3.5 shrink-0 text-brand-600" />
                    <dd className="tabular font-semibold">{f.timeWindow(next.timeWindowStart, next.timeWindowEnd)}</dd>
                  </div>
                  <div className="flex items-start gap-2 text-ink-700">
                    <MapPin className="mt-0.5 size-3.5 shrink-0 text-ink-400" />
                    <dd dir="auto">
                      {next.booking.address.addressLine}, {next.booking.address.city}
                    </dd>
                  </div>
                </dl>
                <div className="mt-4 grid grid-cols-2 gap-2.5">
                  <a
                    href={mapsUrl(next.booking.address)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-ink-200 bg-white text-xs font-semibold text-ink-800 transition-colors hover:bg-ink-50"
                  >
                    <Navigation className="size-3.5" /> {t("directions")}
                  </a>
                  <Link
                    href={`/caregiver/visits/${next.id}`}
                    className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl bg-brand-700 text-xs font-bold text-white transition-colors hover:bg-brand-800"
                  >
                    {t("openVisit")} <ArrowRight className="rtl:-scale-x-100 size-3.5" />
                  </Link>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center px-5 py-8 text-center">
                <span className="flex size-11 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
                  <Calendar className="size-5" />
                </span>
                <p className="mt-3 text-sm font-bold text-ink-900">{t("noUpcoming")}</p>
                <Link
                  href="/caregiver/visits"
                  className="mt-4 inline-flex h-9 items-center justify-center rounded-xl border border-ink-200 bg-white px-4 text-xs font-bold text-ink-800 transition-colors hover:bg-ink-50"
                >
                  {t("allVisits")}
                </Link>
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
