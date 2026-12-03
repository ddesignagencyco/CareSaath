"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  BadgeCheck,
  Bandage,
  Briefcase,
  ChevronRight,
  Dumbbell,
  HeartHandshake,
  MapPin,
  Star,
  Stethoscope,
  Syringe,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatMoney } from "@shared/lib/format";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { TierBadge } from "@shared/ui/tier-badge";
import type { CaregiverSearchItem, PublicCaregiver } from "@shared/customer-types";
import type { Specialty } from "@shared/types";
import { caregiversApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";

export { TierBadge };

export function Stars({ value, size = "sm", className }: { value: number; size?: "sm" | "lg"; className?: string }) {
  const t = useTranslations("customerA.bits");
  return (
    <span className={clsx("inline-flex items-center gap-0.5", className)} aria-label={t("starsAria", { value: value.toFixed(1) })}>
      {Array.from({ length: 5 }, (_, i) => (
        <Star
          key={i}
          className={clsx(size === "lg" ? "size-5" : "size-3.5", i < Math.round(value) ? "fill-accent-500 text-accent-500" : "fill-ink-100 text-ink-200")}
        />
      ))}
    </span>
  );
}

export function Rating({ average, count }: { average: string; count: number }) {
  const t = useTranslations("customerA.bits");
  if (count === 0) return <span className="text-xs font-semibold text-brand-700">{t("newOn")}</span>;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-ink-600">
      <Stars value={Number(average)} />
      <b className="tabular text-ink-900">{Number(average).toFixed(1)}</b>
      <span className="text-ink-400">({count})</span>
    </span>
  );
}

export function VerifiedTag({ className }: { className?: string }) {
  const t = useTranslations("customerA.bits");
  return (
    <span className={clsx("inline-flex items-center gap-1 text-xs font-semibold text-brand-700", className)}>
      <BadgeCheck className="size-3.5" /> {t("verified")}
    </span>
  );
}

/**
 * Photo placeholder: a specialty icon (doctor, nurse, physio…) instead of
 * initials, so families can tell at a glance who they are looking at.
 */
const SPECIALTY_ICON: Record<Specialty, LucideIcon> = {
  DOCTOR: Stethoscope,
  NURSING: Syringe,
  PHYSIOTHERAPY: Dumbbell,
  POST_SURGERY_CARE: Bandage,
  ELDERLY_CARE: HeartHandshake,
};

/** Search result card. */
export function CaregiverCard({ c, hrefQuery }: { c: CaregiverSearchItem; hrefQuery?: string }) {
  const t = useTranslations("customerA.bits");
  const L = useLabels();
  const f = useFmt();
  const href = hrefQuery ? `/customer/caregivers/${c.id}?${hrefQuery}` : `/customer/caregivers/${c.id}`;
  const PhotoIcon = SPECIALTY_ICON[c.specialty] ?? UserRound;
  return (
    <Link
      href={href}
      className="cs-tint-card group flex h-full flex-col rounded-2xl border border-ink-100 bg-white p-5 shadow-card transition-all duration-150 hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-md"
    >
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <p className="truncate font-bold text-ink-900 group-hover:text-brand-700">{c.user.fullName}</p>
          <p className="text-sm text-ink-500">{L.specialty(c.specialty)}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            {c.badge && <TierBadge badge={c.badge} />}
            <VerifiedTag />
            {c.onActiveVisit && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-50 px-2 py-0.5 text-[11px] font-semibold text-warning-800 ring-1 ring-warning-200">
                <span className="size-1.5 rounded-full bg-warning-500" />
                {t("onActiveVisit")}
              </span>
            )}
          </div>
          <div className="mt-1.5">
            <Rating average={c.ratingAverage} count={c.ratingCount} />
          </div>
        </div>
        <div className="relative size-20 shrink-0 overflow-hidden rounded-xl bg-brand-100 ring-1 ring-ink-100 sm:size-24">
          {/* No photo (or a broken one): show the specialty icon, never initials. */}
          <span aria-hidden className="absolute inset-0 flex items-center justify-center text-brand-700">
            <PhotoIcon className="size-8 sm:size-9" strokeWidth={1.6} />
          </span>
          {c.photoUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- remote presigned URL, not a static asset
            <img
              src={c.photoUrl}
              alt={c.user.fullName}
              loading="lazy"
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
              className="absolute inset-0 size-full object-cover"
            />
          )}
        </div>
      </div>
      <div className="mt-auto flex items-end justify-between gap-3 border-t border-ink-100/80 pt-3.5 mt-4">
        <div className="space-y-1 text-xs text-ink-500">
          {c.experienceYears !== null && (
            <p className="flex items-center gap-1.5">
              <Briefcase className="size-3.5 text-brand-600" /> {t("experience", { n: c.experienceYears })}
            </p>
          )}
          <p className="flex items-center gap-1.5">
            <MapPin className="size-3.5 text-brand-600" /> {f.list(c.serviceArea.cities)}
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-end">
          <div>
            {c.onActiveVisit ? (
              <span className="inline-flex items-center rounded-full bg-warning-100 px-2.5 py-1 text-[11px] font-bold text-warning-800">
                {t("bookingDisabledOnVisit")}
              </span>
            ) : (
              <>
                <p className="tabular text-lg font-extrabold text-ink-900">{formatMoney(c.ratePerVisit)}</p>
                <p className="text-[11px] text-ink-500">{t("perVisit")}</p>
              </>
            )}
          </div>
          <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-600" />
        </div>
      </div>
    </Link>
  );
}

export function useCaregiver(id: string | undefined) {
  return useQuery({ queryKey: [...keys.caregivers, "profile", id], queryFn: () => caregiversApi.get(id!), enabled: !!id, staleTime: 30_000 });
}

/** Public profiles for a set of caregiver ids (bookings only carry the id). */
export function useCaregiverMap(ids: string[]): Record<string, PublicCaregiver | undefined> {
  const unique = [...new Set(ids)];
  const results = useQueries({
    queries: unique.map((id) => ({
      queryKey: [...keys.caregivers, "profile", id],
      queryFn: () => caregiversApi.get(id),
      staleTime: 5 * 60_000,
    })),
  });
  return Object.fromEntries(unique.map((id, i) => [id, results[i].data]));
}
