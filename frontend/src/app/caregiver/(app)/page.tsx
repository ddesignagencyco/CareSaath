"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  ArrowRight,
  CalendarCheck2,
  ChevronRight,
  Clock3,
  Inbox,
  MapPin,
  Navigation,
  Stethoscope,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { PageHeader } from "@shared/page-header";
import { Card } from "@shared/ui/card";
import { EmptyState, ErrorState, Skeleton } from "@shared/ui/misc";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { RespondCountdown } from "@shared/ui/respond-countdown";
import { VisitRow } from "@/features/caregiver/components/visit-row";
import { ActiveNowSlideCard, AvailableNowCard } from "@/features/caregiver/components/available-now-card";
import { CaregiverLiveRadarPanel } from "@/features/caregiver/components/live-radar-panel";
import { useNow } from "@shared/hooks/use-now";
import { bookingsApi, moneyApi, profileApi, visitsApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";
import { useMe } from "@/features/caregiver/lib/auth";
import { ACTIVE_STATUSES, dayKey, localDayKey, mapsUrl, visitStart } from "@shared/lib/visit";

function greetingKey(now: number) {
  if (!now) return "welcome" as const;
  const h = new Date(now).getHours();
  return h < 12 ? ("morning" as const) : h < 17 ? ("afternoon" as const) : ("evening" as const);
}

export default function TodayPage() {
  const now = useNow(60_000);
  const me = useMe();
  const t = useTranslations("caregiverA.today");
  const f = useFmt();
  const L = useLabels();
  const visits = useQuery({ queryKey: [...keys.visits, "all"], queryFn: () => visitsApi.list({ limit: 100 }), refetchInterval: 30_000 });
  const requests = useQuery({ queryKey: [...keys.bookings, "list", "REQUESTED"], queryFn: () => bookingsApi.list({ status: "REQUESTED", limit: 20 }), refetchInterval: 30_000 });
  const earnings = useQuery({ queryKey: keys.earnings, queryFn: moneyApi.earnings });
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });

  const today = now ? localDayKey(now) : null;
  const all = visits.data?.items ?? [];
  const active = all.find((v) => ACTIVE_STATUSES.includes(v.status));
  const todays = today ? all.filter((v) => dayKey(v.scheduledDate) === today && v.status !== "DECLINED" && v.status !== "CANCELLED") : [];
  const next = all
    .filter((v) => v.status === "CONFIRMED" && now && visitStart(v.scheduledDate, v.timeWindowEnd) > now)
    .sort((a, b) => visitStart(a.scheduledDate, a.timeWindowStart) - visitStart(b.scheduledDate, b.timeWindowStart))[0];
  const pending = requests.data?.items ?? [];
  const soonest = [...pending].sort((a, b) => a.respondBy.localeCompare(b.respondBy))[0];
  const firstName = now ? me.data?.fullName.split(" ")[0] : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={now ? f.longDay(localDayKey(now)) : undefined}
        title={
          firstName
            ? t("greetingName", { greeting: t(`greeting.${greetingKey(now)}`), name: firstName })
            : t(`greeting.${greetingKey(now)}`)
        }
        actions={
          <Link
            href="/caregiver/earnings"
            className="inline-flex h-10 items-center gap-2.5 rounded-xl border border-ink-200 bg-white px-3.5 text-sm font-bold text-ink-900 shadow-card transition-colors hover:border-brand-300"
          >
            <Wallet className="size-4 text-brand-700" />
            <span className="tabular">{earnings.data ? f.money(earnings.data.availableAmount) : "–"}</span>
            <ChevronRight className="rtl:-scale-x-100 size-3.5 text-ink-400" />
          </Link>
        }
      />

      {/* Top KPI strip — matching Customer & Admin dashboard rhythm */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:gap-4">
        <Link
          href="/caregiver/requests"
          className="cs-tint-card group flex flex-col justify-between rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex size-9 items-center justify-center rounded-xl border border-ink-100 bg-ink-25 text-accent-700">
              <Inbox className="size-4" />
            </span>
            <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
          <div className="mt-3">
            <p className="tabular text-2xl font-extrabold tracking-tight text-ink-900 sm:text-3xl">
              {requests.data ? pending.length : "–"}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-600">
              {t("requestsWaiting", { count: pending.length })}
            </p>
          </div>
        </Link>

        <Link
          href="/caregiver/visits"
          className="cs-tint-card group flex flex-col justify-between rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex size-9 items-center justify-center rounded-xl border border-ink-100 bg-ink-25 text-brand-700">
              <Stethoscope className="size-4" />
            </span>
            <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
          <div className="mt-3">
            <p className="tabular text-2xl font-extrabold tracking-tight text-ink-900 sm:text-3xl">
              {visits.data ? todays.length : "–"}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-600">{t("schedule")}</p>
          </div>
        </Link>

        <Link
          href="/caregiver/earnings"
          className="cs-tint-card group flex flex-col justify-between rounded-2xl border border-ink-100 bg-white p-4 shadow-card transition-all duration-150 hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex size-9 items-center justify-center rounded-xl border border-ink-100 bg-ink-25 text-brand-700">
              <Wallet className="size-4" />
            </span>
            <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
          </div>
          <div className="mt-3">
            <p className="tabular text-2xl font-extrabold tracking-tight text-ink-900 sm:text-3xl">
              {earnings.data ? f.money(earnings.data.availableAmount) : "–"}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-600">{t("availableToWithdraw")}</p>
          </div>
        </Link>
      </div>

      {/* Active live visit banner */}
      {active && (
        <Link
          href={`/caregiver/visits/${active.id}`}
          className="group relative flex items-center gap-4 overflow-hidden rounded-2xl bg-gradient-to-r from-brand-700 via-brand-600 to-brand-800 p-4 text-white shadow-pop transition-all hover:shadow-lg active:scale-[0.99]"
        >
          <div className="relative flex size-11 shrink-0 items-center justify-center rounded-xl bg-white/15">
            <span className="absolute -top-0.5 -end-0.5 flex size-3">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex size-3 rounded-full bg-emerald-400" />
            </span>
            <Navigation className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[11px] font-bold tracking-wider text-brand-100 uppercase">
              <span>{L.visitCaregiver(active.status)}</span>
              <span className="text-brand-300">·</span>
              <span className="text-emerald-200">Live</span>
            </div>
            <p className="truncate text-base font-bold text-white">{active.booking.patient.name}</p>
            <p className="truncate text-xs text-brand-100/90">{active.booking.address.addressLine}, {active.booking.address.city}</p>
          </div>
          <span className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-white px-4 text-xs font-bold text-brand-800 transition-colors group-hover:bg-brand-50">
            {t("continue")} <ArrowRight className="rtl:-scale-x-100 size-3.5" />
          </span>
        </Link>
      )}

      {/* Active Now (live app location slide) + Emergency Visits opt-in toggle side by side */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ActiveNowSlideCard />
        <AvailableNowCard />
      </div>

      {/* Live Broadcast Radar + Map (Urgent, Scheduled & Regular requests while online) */}
      <CaregiverLiveRadarPanel enabled={Boolean(profile.data?.locationActive)} />

      {/* Main Caregiver Control Grid: Up Next + Today's Overview */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.45fr_1fr]">
        {/* Up next / next confirmed visit */}
        <Card className="overflow-hidden">
          {visits.isError ? (
            <ErrorState error={visits.error} onRetry={() => visits.refetch()} />
          ) : !visits.data || !now ? (
            <Skeleton className="m-5 h-44" />
          ) : next ? (
            <div className="flex h-full flex-col justify-between p-5">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-bold tracking-wide text-brand-700 uppercase">{t("nextVisit")}</p>
                  <span className="text-xs font-bold text-ink-700">{f.relativeDay(next.scheduledDate, now)}</span>
                </div>
                <p className="mt-3 text-xl font-extrabold text-ink-900">{next.booking.patient.name}</p>
                <p className="mt-0.5 inline-flex items-center gap-1.5 text-sm font-medium text-ink-600">
                  <Stethoscope className="size-3.5 text-brand-600" />
                  {L.specialty(next.booking.serviceType)}
                </p>
                <dl className="mt-4 space-y-2 rounded-xl bg-ink-25 p-3.5 text-sm">
                  <div className="flex items-center gap-2.5 text-ink-800">
                    <Clock3 className="size-4 shrink-0 text-brand-600" />
                    <dd className="tabular font-semibold">{f.timeWindow(next.timeWindowStart, next.timeWindowEnd)}</dd>
                  </div>
                  <div className="flex items-start gap-2.5 text-ink-700">
                    <MapPin className="mt-0.5 size-4 shrink-0 text-ink-400" />
                    <dd dir="auto">
                      {next.booking.address.addressLine}, {next.booking.address.city}
                    </dd>
                  </div>
                </dl>
              </div>
              <div className="mt-5 grid grid-cols-2 gap-2.5">
                <a
                  href={mapsUrl(next.booking.address)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-full border border-ink-200 bg-white text-sm font-semibold text-ink-800 transition-colors hover:bg-ink-50"
                >
                  <Navigation className="size-4" /> {t("directions")}
                </a>
                <Link
                  href={`/caregiver/visits/${next.id}`}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-brand-700 text-sm font-bold text-white transition-colors hover:bg-brand-800"
                >
                  {t("openVisit")} <ArrowRight className="rtl:-scale-x-100 size-4" />
                </Link>
              </div>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center p-5">
              <EmptyState icon={CalendarCheck2} title={t("noUpcoming")} description={t("noUpcomingHint")} />
              <Link
                href="/caregiver/visits"
                className="-mt-4 inline-flex h-10 items-center gap-1.5 rounded-full bg-brand-700 px-5 text-xs font-bold text-white transition-colors hover:bg-brand-800"
              >
                {t("allVisits")} <ArrowRight className="rtl:-scale-x-100 size-3.5" />
              </Link>
            </div>
          )}
        </Card>

        {/* Unified Today Summary Card (healthcare-focused: Requests + Today's visits + single CTA) */}
        <Card className="flex flex-col justify-between p-5">
          <div className="space-y-3">
            <p className="text-xs font-bold tracking-wide text-ink-500 uppercase">Today at a glance</p>

            <Link
              href="/caregiver/requests"
              className={clsx(
                "flex items-center gap-3.5 rounded-xl border p-3.5 transition-colors",
                pending.length > 0
                  ? "border-accent-300 bg-accent-50/70 hover:border-accent-400"
                  : "cs-tint-card border-ink-200 bg-white/70 hover:border-brand-300 hover:bg-white",
              )}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-100 text-accent-700">
                <Inbox className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="tabular text-xl font-extrabold leading-none text-ink-900">
                    {requests.data ? pending.length : "–"}
                  </p>
                  {soonest && <RespondCountdown respondBy={soonest.respondBy} />}
                </div>
                <p className="mt-1 truncate text-xs font-semibold text-ink-600">
                  {t("requestsWaiting", { count: pending.length })}
                </p>
              </div>
              <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-400" />
            </Link>

            <Link
              href="/caregiver/visits"
              className="cs-tint-card flex items-center gap-3.5 rounded-xl border border-ink-200 bg-white/70 p-3.5 transition-colors hover:border-brand-300 hover:bg-white"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
                <Stethoscope className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="tabular text-xl font-extrabold leading-none text-ink-900">
                  {visits.data ? todays.length : "–"}
                </p>
                <p className="mt-1 truncate text-xs font-semibold text-ink-600">{t("schedule")}</p>
              </div>
              <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-400" />
            </Link>
          </div>

          <Link
            href={pending.length > 0 ? "/caregiver/requests" : "/caregiver/visits"}
            className="mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-brand-700 px-5 text-sm font-bold text-white transition-colors hover:bg-brand-800"
          >
            {pending.length > 0 ? `Review requests (${pending.length})` : t("allVisits")}
            <ArrowRight className="rtl:-scale-x-100 size-4" />
          </Link>
        </Card>
      </div>

      {/* Today's schedule */}
      <Card tint={false}>
        <div className="flex items-center justify-between px-5 pt-5 pb-3">
          <h2 className="font-bold text-ink-900">{t("schedule")}</h2>
          <Link href="/caregiver/visits" className="text-sm font-semibold text-brand-700 hover:underline">
            {t("allVisits")}
          </Link>
        </div>
        {!visits.data || !now ? (
          <Skeleton className="mx-5 mb-5 h-24" />
        ) : todays.length === 0 ? (
          <p className="px-5 pb-6 text-sm text-ink-500">{t("noVisitsToday")}</p>
        ) : (
          <div className="divide-y divide-ink-100 border-t border-ink-100">
            {todays.map((v) => (
              <VisitRow key={v.id} visit={v} />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
