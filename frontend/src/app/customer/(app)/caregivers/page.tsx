"use client";

import { useQuery } from "@tanstack/react-query";
import { Clock3, SearchX, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { PageHeader } from "@shared/page-header";
import { Card } from "@shared/ui/card";
import { EmptyState, ErrorState, FilterTabs, Pagination, Skeleton } from "@shared/ui/misc";
import { Select } from "@shared/ui/select";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { CITY_OPTIONS } from "@shared/lib/options";
import type { Specialty } from "@shared/types";
import { CaregiverCard } from "@/features/customer/components/caregiver-bits";
import { addressesApi, caregiversApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";

const SPECIALTIES: (Specialty | "ALL")[] = ["ALL", "NURSING", "PHYSIOTHERAPY", "POST_SURGERY_CARE", "ELDERLY_CARE", "DOCTOR"];
const LIMIT = 12;

export default function FindCarePage() {
  const router = useRouter();
  const t = useTranslations("customerA.find");
  const f = useFmt();
  const L = useLabels();
  const pathname = usePathname();
  const params = useSearchParams();
  // Filters live in the URL so results can be shared and survive back/forward.
  const raw = params.get("specialty");
  const specialty = (SPECIALTIES.includes(raw as Specialty) ? raw : "ALL") as Specialty | "ALL";
  const city = params.get("city");
  const addressId = params.get("addressId");
  const date = params.get("date");
  const from = params.get("from");
  const to = params.get("to");
  const page = Math.max(1, Number(params.get("page")) || 1);

  // Forward location/date/time prefill to caregiver profile & booking form.
  const prefillParams = new URLSearchParams();
  if (addressId) prefillParams.set("addressId", addressId);
  if (date) prefillParams.set("date", date);
  if (from) prefillParams.set("from", from);
  if (to) prefillParams.set("to", to);
  const prefillQuery = prefillParams.toString();

  const setParams = (next: Record<string, string | null>) => {
    const q = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(next)) {
      if (v) q.set(k, v);
      else q.delete(k);
    }
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  };

  // Optional saved-address filter: default shows all caregivers in the city
  // (so adding a new address never silently hides caregivers); picking a saved
  // address narrows results to caregivers covering that exact location.
  const addresses = useQuery({ queryKey: keys.addresses, queryFn: addressesApi.list });
  const selectedAddr = addressId ? addresses.data?.find((a) => a.id === addressId) : undefined;
  const geo =
    selectedAddr && (!city || city === selectedAddr.city)
      ? { lat: Number(selectedAddr.latitude), lng: Number(selectedAddr.longitude) }
      : {};
  const addressOptions = (addresses.data ?? []).map((a) => ({
    value: a.id,
    label: a.label ? `${a.label} — ${a.addressLine}` : a.addressLine,
  }));

  const hasScheduleFilter = Boolean(date && from && to);
  const scheduleParams = hasScheduleFilter
    ? { date: date!, timeWindowStart: from!, timeWindowEnd: to! }
    : {};

  const results = useQuery({
    queryKey: [
      ...keys.caregivers,
      "search",
      specialty,
      city,
      geo.lat ?? "",
      geo.lng ?? "",
      date ?? "",
      from ?? "",
      to ?? "",
      page,
    ],
    queryFn: () =>
      caregiversApi.search({
        specialty: specialty === "ALL" ? undefined : specialty,
        city: city ?? undefined,
        ...geo,
        ...scheduleParams,
        page,
        limit: LIMIT,
      }),
  });

  return (
    <>
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("heroTitle")}
        description={t("heroText")}
      />

      <Card className="mb-5 p-4 sm:p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <FilterTabs
            value={specialty}
            onChange={(v) => setParams({ specialty: v === "ALL" ? null : v, page: null })}
            options={SPECIALTIES.map((s) => ({ value: s, label: s === "ALL" ? t("all") : L.specialty(s) }))}
          />
          <div className="flex w-full flex-col gap-2 sm:flex-row md:w-auto">
            {addressOptions.length > 0 && (
              <div className="w-full sm:w-64">
                <Select
                  aria-label="Filter by saved address"
                  placeholder="All areas (no address filter)"
                  isClearable
                  isSearchable
                  value={addressId}
                  onChange={(v) => setParams({ addressId: v, page: null })}
                  options={addressOptions}
                />
              </div>
            )}
            <div className="w-full sm:w-48">
              <Select
                aria-label={t("city")}
                placeholder={t("allCities")}
                isClearable
                isSearchable
                value={city}
                onChange={(v) => setParams({ city: v, page: null })}
                options={CITY_OPTIONS}
              />
            </div>
          </div>
        </div>
        <p className="mt-3 border-t border-ink-100 pt-3 text-xs text-ink-500">
          {t("trustVerified")} · {t("trustPricing")}
        </p>
      </Card>

      {hasScheduleFilter && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-xl border border-brand-200 bg-brand-50/70 px-3 py-1.5 text-xs font-semibold text-brand-800">
            <Clock3 className="size-3.5 text-brand-600" />
            <span>
              Available on {f.dateLong(date!)} · <span className="tabular">{f.timeWindow(from!, to!)}</span>
            </span>
            <button
              type="button"
              onClick={() => setParams({ date: null, from: null, to: null, page: null })}
              aria-label="Clear date and time filter"
              className="rounded-md p-0.5 text-brand-700 hover:bg-brand-100"
            >
              <X className="size-3.5" />
            </button>
          </span>
        </div>
      )}

      {results.isError ? (
        <Card tint={false}>
          <ErrorState error={results.error} onRetry={() => results.refetch()} />
        </Card>
      ) : !results.data ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-52 rounded-2xl" />
          ))}
        </div>
      ) : results.data.items.length === 0 ? (
        <Card tint={false} className="pb-8 text-center">
          <EmptyState
            icon={SearchX}
            title={t("emptyTitle")}
            description={
              hasScheduleFilter
                ? "No professionals are available during the selected date & time window."
                : t("emptyText")
            }
          />
          {hasScheduleFilter && (
            <button
              type="button"
              onClick={() => setParams({ date: null, from: null, to: null, page: null })}
              className="inline-flex h-10 items-center justify-center rounded-full bg-brand-700 px-5 text-sm font-bold text-white transition-colors hover:bg-brand-800"
            >
              Show all available times
            </button>
          )}
        </Card>
      ) : (
        <>
          <p className="mb-3 text-sm text-ink-500">
            {city ? t("countInCity", { count: results.data.total, city }) : t("count", { count: results.data.total })}
          </p>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {results.data.items.map((c) => (
              <CaregiverCard key={c.id} c={c} hrefQuery={prefillQuery || undefined} />
            ))}
          </div>
          {results.data.total > LIMIT && (
            <Pagination page={results.data.page} limit={results.data.limit} total={results.data.total} onPage={(p) => setParams({ page: String(p) })} />
          )}
        </>
      )}
    </>
  );
}
