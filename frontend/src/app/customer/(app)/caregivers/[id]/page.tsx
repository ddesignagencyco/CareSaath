"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, BadgeCheck, Briefcase, CalendarCheck2, ChevronRight, Clock3, History, MapPin, Repeat, ShieldCheck, Siren } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { formatMoney } from "@shared/lib/format";
import { VisitStatusBadge } from "@shared/status";
import { Badge } from "@shared/ui/badge";
import { Card, CardBody, CardHeader } from "@shared/ui/card";
import { Avatar, ErrorState, Skeleton } from "@shared/ui/misc";
import { bookingsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import { Rating, TierBadge, useCaregiver } from "@/features/customer/components/caregiver-bits";

export default function CaregiverProfilePage() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const c = useCaregiver(id);
  const t = useTranslations("customerA.profile");
  const f = useFmt();
  const L = useLabels();

  const bookQuery = new URLSearchParams();
  for (const key of ["addressId", "date", "from", "to"]) {
    const val = search.get(key);
    if (val) bookQuery.set(key, val);
  }
  const bookHref = bookQuery.toString()
    ? `/customer/caregivers/${id}/book?${bookQuery.toString()}`
    : `/customer/caregivers/${id}/book`;

  // Visit history with *this* caregiver, drawn from the customer's own bookings.
  const bookings = useQuery({
    queryKey: [...keys.bookings, "list", "all"],
    queryFn: () => bookingsApi.list({ limit: 100 }),
    enabled: !!id,
  });
  const myVisits = (bookings.data?.items ?? [])
    .filter((b) => b.caregiverId === id)
    .flatMap((b) => b.visits)
    .sort((a, b) => (a.scheduledDate < b.scheduledDate ? 1 : -1));
  const completedCount = myVisits.filter((v) => v.status === "COMPLETED").length;
  const recentVisits = myVisits.slice(0, 5);

  if (c.isError) {
    return (
      <Card>
        <ErrorState error={c.error} onRetry={() => c.refetch()} />
      </Card>
    );
  }
  const p = c.data;

  return (
    <div className="space-y-5 pb-20 lg:pb-0">
      <Link href="/customer/caregivers" className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-500 hover:text-ink-900">
        <ArrowLeft className="rtl:-scale-x-100 size-4" /> {t("back")}
      </Link>

      {!p ? (
        <Skeleton className="h-80 rounded-2xl" />
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.5fr_1fr]">
          <div className="space-y-5">
            <Card className="p-5 sm:p-6">
              <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
                <Avatar name={p.user.fullName} src={p.photoUrl} size="lg" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h1 className="text-2xl font-extrabold tracking-tight text-ink-900">{p.user.fullName}</h1>
                    {p.availableNow && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-success-700">
                        <span className="size-2 rounded-full bg-success-500" />
                        {t("availableNow")}
                      </span>
                    )}
                    {p.onActiveVisit && (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-warning-50 px-2.5 py-0.5 text-xs font-semibold text-warning-800 ring-1 ring-warning-200">
                        <span className="size-1.5 rounded-full bg-warning-500" />
                        {t("onActiveVisit")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-sm font-medium text-ink-500">{L.specialty(p.specialty)}</p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <Rating average={p.ratingAverage} count={p.ratingCount} />
                    {p.badge && <TierBadge badge={p.badge} />}
                    {completedCount > 0 && (
                      <Badge tone="brand">
                        <Repeat className="size-3" /> {t("visitsTogether", { count: completedCount })}
                      </Badge>
                    )}
                  </div>
                </div>
              </div>

              {p.onActiveVisit && (
                <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-warning-200 bg-warning-50/80 p-3.5 text-sm text-warning-900">
                  <Clock3 className="mt-0.5 size-4 shrink-0 text-warning-700" />
                  <p>{t("onActiveVisitBanner", { name: p.user.fullName.split(" ")[0] })}</p>
                </div>
              )}

              <div className="mt-5 flex items-start gap-3 rounded-xl border border-brand-100 bg-brand-50/60 p-4">
                <BadgeCheck className="mt-0.5 size-5 shrink-0 text-brand-600" />
                <div className="text-sm">
                  <p className="font-bold text-ink-900">{t("licenseVerified")}</p>
                  <p className="text-ink-600">{L.licenseBody(p.licenseBody)}</p>
                </div>
              </div>

              <dl className="mt-5 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                {p.experienceYears !== null && (
                  <div className="flex items-center gap-2.5 text-ink-700">
                    <Briefcase className="size-4 text-ink-400" />
                    <dd>{t("experience", { years: p.experienceYears })}</dd>
                  </div>
                )}
                <div className="flex items-center gap-2.5 text-ink-700">
                  <MapPin className="size-4 text-ink-400" />
                  <dd>{t("cities", { cities: f.list(p.serviceArea.cities) })}</dd>
                </div>
              </dl>

              {p.bio && (
                <div className="mt-5">
                  <p className="mb-1.5 text-xs font-bold tracking-wide text-ink-500 uppercase">{t("about")}</p>
                  <p dir="auto" className="text-sm leading-relaxed text-ink-800">{p.bio}</p>
                </div>
              )}
            </Card>

            {p.busySlots && p.busySlots.length > 0 && (
              <Card tint={false}>
                <CardHeader title={t("busySlotsTitle")} description={t("busySlotsHint")} />
                <CardBody>
                  <ul className="divide-y divide-ink-100">
                    {p.busySlots.map((slot, idx) => (
                      <li key={`${slot.date}-${slot.timeWindowStart}-${idx}`} className="flex items-center justify-between gap-3 py-2 text-sm">
                        <span className="font-semibold text-ink-800">{f.longDay(slot.date)}</span>
                        <span className="tabular inline-flex items-center gap-1 rounded-full bg-ink-100 px-2.5 py-0.5 text-xs font-semibold text-ink-700">
                          <Clock3 className="size-3" /> {f.timeWindow(slot.timeWindowStart, slot.timeWindowEnd)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardBody>
              </Card>
            )}
          </div>

          <div className="space-y-5 lg:sticky lg:top-24">
            <Card className="hidden p-5 sm:p-6 lg:block">
              <div className="flex items-baseline justify-between border-b border-ink-100 pb-4">
                <span className="text-xs font-semibold uppercase tracking-wider text-ink-400">{t("perVisit")}</span>
                <span className="tabular text-2xl font-extrabold text-ink-900">{formatMoney(p.ratePerVisit)}</span>
              </div>
              {p.minRatePerVisit != null && p.maxRatePerVisit != null && p.minRatePerVisit !== p.maxRatePerVisit && (
                <p className="mt-2 text-xs font-medium text-ink-500">
                  {t("rateRange", { min: formatMoney(p.minRatePerVisit), max: formatMoney(p.maxRatePerVisit) })}
                </p>
              )}
              <p className="mt-3.5 text-sm leading-relaxed text-ink-600">
                {p.onActiveVisit ? t("onActiveVisitNotice") : t("bookHint", { name: p.user.fullName.split(" ")[0] })}
              </p>
              {p.onActiveVisit ? (
                <button
                  type="button"
                  disabled
                  className="mt-4 inline-flex h-12 w-full cursor-not-allowed items-center justify-center gap-2 rounded-full bg-ink-200 font-semibold text-ink-500"
                >
                  <CalendarCheck2 className="size-4" /> {t("bookDisabledOnVisit")}
                </button>
              ) : (
                <Link
                  href={bookHref}
                  className="mt-4 inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-brand-600 font-semibold text-white shadow-card transition-colors hover:bg-brand-700"
                >
                  <CalendarCheck2 className="size-4" /> {t("bookVisit")}
                </Link>
              )}
            </Card>
            <Card>
              <CardHeader title={t("safeTitle")} />
              <CardBody>
                <ul className="space-y-3 text-sm text-ink-700">
                  <li className="flex gap-3">
                    <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand-600" /> {t("safety.identity")}
                  </li>
                  <li className="flex gap-3">
                    <MapPin className="mt-0.5 size-4 shrink-0 text-brand-600" /> {t("safety.notified")}
                  </li>
                  <li className="flex gap-3">
                    <Siren className="mt-0.5 size-4 shrink-0 text-brand-600" /> {t("safety.sos")}
                  </li>
                </ul>
              </CardBody>
            </Card>

            <Card tint={false}>
              <CardHeader title={t("recentVisitsTitle")} description={t("recentVisitsHint")} />
              <CardBody>
                {!bookings.data ? (
                  <div className="space-y-2.5">
                    <Skeleton className="h-10 rounded-lg" />
                    <Skeleton className="h-10 rounded-lg" />
                  </div>
                ) : recentVisits.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 py-6 text-center">
                    <History className="size-7 text-ink-300" />
                    <p className="text-sm text-ink-500">{t("recentVisitsEmpty")}</p>
                  </div>
                ) : (
                  <ul className="divide-y divide-ink-100">
                    {recentVisits.map((v) => (
                      <li key={v.id}>
                        <Link
                          href={`/customer/bookings/${v.bookingId}?visit=${v.id}`}
                          className="-mx-2 flex items-center justify-between gap-3 rounded-lg px-2 py-2.5 hover:bg-ink-50"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-ink-800">{f.date(v.scheduledDate)}</p>
                            <p className="tabular text-xs text-ink-500">{f.timeWindow(v.timeWindowStart, v.timeWindowEnd)}</p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <VisitStatusBadge status={v.status} />
                            <ChevronRight className="rtl:-scale-x-100 size-4 shrink-0 text-ink-300" />
                          </div>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </CardBody>
            </Card>
          </div>
        </div>
      )}

      {p && (
        <div className="fixed inset-x-0 bottom-[calc(64px+env(safe-area-inset-bottom))] z-20 border-t border-ink-100 bg-white/95 px-4 py-3 backdrop-blur lg:hidden">
          {p.onActiveVisit ? (
            <button
              type="button"
              disabled
              className="flex h-12 w-full cursor-not-allowed items-center justify-center gap-2 rounded-lg bg-ink-200 font-semibold text-ink-500"
            >
              <CalendarCheck2 className="size-4" /> {t("bookDisabledOnVisit")}
            </button>
          ) : (
            <Link
              href={bookHref}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-brand-600 font-semibold text-white shadow-card"
            >
              <CalendarCheck2 className="size-4" /> {t("bookMobile", { name: p.user.fullName.split(" ")[0], price: formatMoney(p.ratePerVisit) })}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
