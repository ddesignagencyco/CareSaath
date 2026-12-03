"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { AlertTriangle, ArrowLeft, ArrowRight, Check, Clock3, FileText, MapPin, Plus, UploadCloud, UserRound, X, Zap } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useAction, useApiErrorText } from "@shared/api/use-action";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { formatBytes, formatMoney } from "@shared/lib/format";
import { localDayKey } from "@shared/lib/visit";
import { Button } from "@shared/ui/button";
import { Card } from "@shared/ui/card";
import { Field, Input } from "@shared/ui/field";
import { DatePicker } from "@shared/ui/date-picker";
import { ConfirmDialog } from "@shared/ui/confirm-dialog";
import { QuickTimePicker } from "@shared/ui/time-picker";
import { Avatar, Skeleton } from "@shared/ui/misc";
import { useToast } from "@shared/ui/toast";
import type { Address, PatientProfile } from "@shared/caregiver-types";
import type { BlockingBookingSummary, CreateBookingInput, PromoQuote, PublicCaregiver } from "@shared/customer-types";
import { Rating, useCaregiver } from "@/features/customer/components/caregiver-bits";
import { BookingGuardBanner } from "@/features/customer/components/booking-guard-banner";
import { AddressForm, PatientForm } from "@/features/customer/components/forms";
import { addressesApi, bookingsApi, patientsApi, promosApi } from "@/features/customer/lib/api/customer";
import { ApiError } from "@/features/customer/lib/api/http";
import { keys } from "@/features/customer/lib/api/keys";
import { isUnreadableMedical } from "@/features/customer/lib/labels";

const STEPS = ["who", "where", "when", "review"] as const;
/** ISO weekday (1 = Mon … 7 = Sun), as the bookings API expects. */
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
const MAX_RANGE_DAYS = 60;
const ACCEPT = "image/jpeg,image/png,image/webp,application/pdf";

/** Same expansion as the backend: every date in range whose ISO weekday is selected. */
function countVisits(type: "SINGLE" | "RECURRING", start: string, end: string, weekdays: number[]): string[] {
  if (!start) return [];
  if (type === "SINGLE") return [start];
  if (!end || end < start) return [];
  const out: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor <= last) {
    const iso = cursor.getUTCDay() === 0 ? 7 : cursor.getUTCDay();
    if (weekdays.includes(iso)) out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/** Dates in the customer's plan that overlap any of the caregiver's committed/live slots. */
function conflictingDates(c: PublicCaregiver, dates: string[], start: string, end: string): string[] {
  const slots = c.busySlots ?? [];
  if (slots.length === 0) return [];
  return dates.filter((d) =>
    slots.some((s) => s.date === d && start < s.timeWindowEnd && end > s.timeWindowStart),
  );
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Today's earliest valid arrival: now + 10 min, rounded up to the next 5-min slot (same rule as the app). */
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

function Choice({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={clsx(
        "flex w-full items-start gap-3.5 rounded-xl border-2 p-4 text-start transition-all duration-200",
        selected
          ? "cs-tint-card border-brand-500 shadow-card"
          : "border-ink-100 bg-white hover:-translate-y-0.5 hover:border-ink-200 hover:shadow-card",
      )}
    >
      <span
        className={clsx(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
          selected ? "border-brand-600 bg-brand-600 text-white" : "border-ink-300",
        )}
      >
        {selected && <Check className="size-3" />}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}

export default function BookPage() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const toast = useToast();
  const now = useNow(60_000);
  const t = useTranslations("customerA.book");
  const tc = useTranslations("common.actions");
  const f = useFmt();
  const L = useLabels();
  const apiError = useApiErrorText();
  const caregiver = useCaregiver(id);
  const patients = useQuery({ queryKey: keys.patients, queryFn: patientsApi.list });
  const addresses = useQuery({ queryKey: keys.addresses, queryFn: addressesApi.list });
  const guard = useQuery({ queryKey: [...keys.bookings, "active-guard"], queryFn: bookingsApi.activeGuard });

  const [step, setStep] = useState(0);
  const [replaceTarget, setReplaceTarget] = useState<BlockingBookingSummary | null>(null);
  const [patientId, setPatientId] = useState<string | null>(null);
  const [addressId, setAddressId] = useState<string | null>(null);
  const [type, setType] = useState<"SINGLE" | "RECURRING">("SINGLE");
  const [immediate, setImmediate] = useState(false);
  // The emergency flow links here with ?immediate=1 — default to ASAP once the param resolves.
  const forceImmediate = search.get("immediate") === "1";
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time default synced from the URL
    if (forceImmediate) setImmediate(true);
    const presetAddress = search.get("addressId");
    if (presetAddress) setAddressId(presetAddress);
  }, [search, forceImmediate]);
  // On the emergency path, if the family has exactly one patient, pre-select them so the ASAP
  // flow is effectively one confirm — multi-patient still has to choose who needs care.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time default once patients load
    if (immediate && !patientId && patients.data?.length === 1) setPatientId(patients.data[0].id);
  }, [immediate, patientId, patients.data]);
  const [start, setStart] = useState(() => search.get("date") ?? "");
  const [end, setEnd] = useState("");
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [from, setFrom] = useState(() => search.get("from") ?? "10:00");
  const [to, setTo] = useState(() => {
    const presetFrom = search.get("from");
    const presetTo = search.get("to");
    if (presetTo) return presetTo;
    return presetFrom ? plusOneHour(presetFrom) : "11:00";
  });
  const [promo, setPromo] = useState("");
  const [promoError, setPromoError] = useState<string | null>(null);
  const [applied, setApplied] = useState<PromoQuote | null>(null);
  const [offeredPkr, setOfferedPkr] = useState("");
  const [rx, setRx] = useState<File | null>(null);
  const [rxError, setRxError] = useState<string | null>(null);
  const [adding, setAdding] = useState<"patient" | "address" | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const didInitWhenRef = useRef(false);

  const c = caregiver.data;
  // Urgent/ASAP is only offered when the caregiver is actually available right now
  // (or the customer came from the emergency link), exactly like the app.
  const showImmediate = !!c?.availableNow || forceImmediate;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- react to profile arriving
    if (c && !showImmediate && immediate) setImmediate(false);
  }, [c, showImmediate, immediate]);
  const today = now ? localDayKey(now) : "";
  const nowHHmm = now ? hhmm(new Date(now)) : "";
  const earliestHHmm = now ? nextBookableTime(now) : "";

  useEffect(() => {
    if (!today || !earliestHHmm || didInitWhenRef.current) return;
    didInitWhenRef.current = true;
    const presetDate = search.get("date");
    const presetFrom = search.get("from");
    const presetTo = search.get("to");
    const effectiveStart = presetDate || start || today;
    if (!presetDate && !start) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time default to today on client mount
      setStart(today);
    }
    if (!presetFrom && effectiveStart === today) {
      if (earliestHHmm < nowHHmm) {
        setFrom("23:50");
        if (!presetTo) setTo("23:59");
      } else {
        setFrom(earliestHHmm);
        if (!presetTo) setTo(plusOneHour(earliestHHmm));
      }
    }
  }, [today, earliestHHmm, nowHHmm, search, start]);

  /** Pick the start date; when it's today, pre-fill a future window (now + 10 min,
   *  rounded to the next 5-min slot) so the customer never picks a past time. */
  const pickStartDate = (value: string) => {
    setStart(value);
    if (value && value === today && earliestHHmm) {
      if (earliestHHmm < nowHHmm) { // buffer rolled past midnight
        setFrom("23:50");
        setTo("23:59");
        return;
      }
      setFrom(earliestHHmm);
      setTo(plusOneHour(earliestHHmm));
    }
  };
  const pickFromTime = (value: string) => {
    setFrom(value);
    if (value && (!to || value >= to)) {
      setTo(plusOneHour(value));
    }
  };
  const maxEnd = start ? new Date(new Date(`${start}T00:00:00Z`).getTime() + MAX_RANGE_DAYS * 86_400_000).toISOString().slice(0, 10) : "";
  const dates = countVisits(type, start, end, weekdays);
  const visitCount = immediate ? 1 : dates.length;
  const conflicts = c && dates.length ? conflictingDates(c, dates, from, to) : [];
  const patient = patients.data?.find((p) => p.id === patientId);
  const address = addresses.data?.find((a) => a.id === addressId);

  // Block BEFORE Review/Submit if the caregiver already has a confirmed/active visit on the chosen slot.
  const availabilityError = !immediate && !!c && conflicts.length > 0
    ? t("when.slotBusy", {
        name: c.user.fullName.split(" ")[0],
        days: f.list(conflicts),
        window: f.timeWindow(from, to),
      })
    : null;

  const minFeePaisa = c ? (c.minRatePerVisit ?? c.ratePerVisit) : 0;
  const maxFeePaisa = c?.maxRatePerVisit ?? null;
  const parsedOfferedPaisa = offeredPkr.trim() !== "" && Number.isFinite(Number(offeredPkr))
    ? Math.round(Number(offeredPkr) * 100)
    : (c?.ratePerVisit ?? 0);
  const offeredRateError = !c || offeredPkr.trim() === ""
    ? null
    : !Number.isFinite(parsedOfferedPaisa) || parsedOfferedPaisa < minFeePaisa
      ? t("review.offeredMinError", { min: formatMoney(minFeePaisa) })
      : maxFeePaisa !== null && parsedOfferedPaisa > maxFeePaisa
        ? t("review.offeredMaxError", { max: formatMoney(maxFeePaisa) })
        : null;
  const effectiveOfferedRate = c && !offeredRateError ? parsedOfferedPaisa : (c?.ratePerVisit ?? 0);

  const whenError = immediate
    ? null
    : !start
    ? t("errors.chooseDate")
    : start < today
      ? t("errors.past")
      : start === today && !!earliestHHmm && from < earliestHHmm
        ? t("errors.pastTime")
      : from >= to
        ? t("errors.endTime")
        : type === "RECURRING" && !end
          ? t("errors.chooseEnd")
          : type === "RECURRING" && end < start
            ? t("errors.endBefore")
            : type === "RECURRING" && end > maxEnd
              ? t("errors.maxRange", { n: MAX_RANGE_DAYS })
              : type === "RECURRING" && weekdays.length === 0
                ? t("errors.pickDay")
                : dates.length === 0
                  ? t("errors.noDates")
                  : null;
  const daysText = type === "RECURRING" ? f.weekdays(weekdays) : start ? f.longDay(start) : "";
  const windowText = f.timeWindow(from, to);
  // Block booking a caregiver for an address outside their service area.
  const addressOutOfArea = !!(c && address && !c.serviceArea.cities.includes(address.city));
  const hardBlocked = !!(guard.data?.blockedByLiveVisit || guard.data?.hasUnpaidPayment);
  const stepOk = [
    !!patientId,
    !!addressId && !addressOutOfArea,
    !whenError && !availabilityError,
    !availabilityError && !hardBlocked && !offeredRateError,
  ][step];

  const book = useAction(
    async (replaceExistingBookingId?: string) => {
      const startNow = new Date();
      const startDay = localDayKey(startNow.getTime());
      const endAt = new Date(startNow.getTime() + 60 * 60_000);
      const immediateEnd = localDayKey(endAt.getTime()) !== startDay ? "23:59" : hhmm(endAt);
      const customOffer = offeredPkr.trim() !== "" && !offeredRateError && effectiveOfferedRate !== c?.ratePerVisit
        ? { offeredRate: effectiveOfferedRate }
        : {};
      const payload: CreateBookingInput = immediate
        ? {
            patientId: patientId!,
            caregiverId: id,
            addressId: addressId!,
            type: "SINGLE",
            isImmediate: true,
            startDate: startDay,
            endDate: startDay,
            timeWindowStart: hhmm(startNow),
            timeWindowEnd: immediateEnd,
            ...customOffer,
            ...(promo.trim() ? { promoCode: promo.trim().toUpperCase() } : {}),
            ...(replaceExistingBookingId ? { replaceExistingBookingId } : {}),
          }
        : {
            patientId: patientId!,
            caregiverId: id,
            addressId: addressId!,
            type,
            startDate: start,
            endDate: type === "SINGLE" ? start : end,
            timeWindowStart: from,
            timeWindowEnd: to,
            ...customOffer,
            ...(type === "RECURRING" ? { weekdays } : {}),
            ...(promo.trim() ? { promoCode: promo.trim().toUpperCase() } : {}),
            ...(replaceExistingBookingId ? { replaceExistingBookingId } : {}),
          };
      const booking = await bookingsApi.create(payload);
      if (rx) {
        try {
          await bookingsApi.uploadPrescription(booking.id, rx);
        } catch {
          toast.error(t("rxFailed"));
        }
      }
      return booking;
    },
    {
      invalidate: [keys.bookings],
      success: t("success"),
      onSuccess: (b) => {
        // Clear the form so the next booking starts fresh (App Router can reuse this instance).
        setStep(0);
        setPatientId(null);
        setAddressId(null);
        setType("SINGLE");
        setStart("");
        setEnd("");
        setWeekdays([1, 2, 3, 4, 5]);
        setFrom("10:00");
        setTo("11:00");
        setPromo("");
        setPromoError(null);
        setApplied(null);
        setOfferedPkr("");
        setRx(null);
        setRxError(null);
        setReplaceTarget(null);
        didInitWhenRef.current = false;
        if (fileInput.current) fileInput.current.value = "";
        router.replace(`/customer/bookings/${b.id}`);
      },
      onError: (err) => {
        if (err instanceof ApiError && err.code === "REPLACEABLE_BOOKING_EXISTS") {
          const existing = (err.details as { existingBooking?: BlockingBookingSummary } | undefined)?.existingBooking;
          if (existing) {
            setReplaceTarget(existing);
            return true;
          }
        }
        if (err instanceof ApiError && err.message.startsWith("Promo code")) {
          setPromoError(apiError(err));
          return true;
        }
      },
    },
  );

  const quote = useAction(
    () =>
      promosApi.quote(
        promo.trim().toUpperCase(),
        id,
        effectiveOfferedRate !== c?.ratePerVisit ? effectiveOfferedRate : undefined,
      ),
    {
      invalidate: [],
      success: null,
      onSuccess: (q) => {
        setApplied(q);
        setPromoError(null);
      },
      onError: (err) => {
        setApplied(null);
        setPromoError(apiError(err));
        return true;
      },
    },
  );

  if (caregiver.isError) {
    return <p className="text-sm text-danger-600">{apiError(caregiver.error)}</p>;
  }

  const perVisit = effectiveOfferedRate;
  const effectivePerVisit = applied ? applied.perVisitAfterDiscount : perVisit;

  return (
    <div className="space-y-5 pb-6">
      <Link href={`/customer/caregivers/${id}`} className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-500 hover:text-ink-900">
        <ArrowLeft className="rtl:-scale-x-100 size-4" /> {t("back")}
      </Link>

      {!c ? (
        <Skeleton className="h-20 rounded-2xl" />
      ) : (
        <Card className="flex items-center gap-3 p-4">
          <Avatar name={c.user.fullName} src={c.photoUrl} />
          <div className="min-w-0 flex-1">
            <p className="truncate font-bold text-ink-900">{t("title", { name: c.user.fullName })}</p>
            <div className="flex flex-wrap items-center gap-x-3 text-sm text-ink-500">
              {L.specialty(c.specialty)} <Rating average={c.ratingAverage} count={c.ratingCount} />
            </div>
          </div>
          <p className="tabular shrink-0 text-end font-extrabold text-ink-900">
            {formatMoney(c.ratePerVisit)}
            <span className="block text-[11px] font-normal text-ink-500">{t("perVisit")}</span>
          </p>
        </Card>
      )}

      {c?.onActiveVisit && (
        <div className="flex items-start gap-2.5 rounded-2xl border border-warning-200 bg-warning-50/85 p-4 text-sm text-warning-900">
          <Clock3 className="mt-0.5 size-4 shrink-0 text-warning-700" />
          <p>{t("when.activeVisitNotice", { name: c.user.fullName.split(" ")[0] })}</p>
        </div>
      )}

      <BookingGuardBanner guard={guard.data} />

      <ol className="grid grid-cols-4 gap-2 sm:gap-3" aria-label={t("stepsLabel")}>
        {STEPS.map((key, i) => {
          const done = i < step;
          const active = i === step;
          return (
            <li key={key} aria-current={active ? "step" : undefined}>
              <button
                type="button"
                onClick={() => done && setStep(i)}
                disabled={!done}
                aria-label={t(`steps.${key}`)}
                className={clsx("group block w-full text-start", done && "cursor-pointer")}
              >
                <span className={clsx("block h-1.5 rounded-full transition-colors", i <= step ? "bg-brand-600" : "bg-ink-200")} />
                <span className="mt-2 flex items-center gap-1.5">
                  <span
                    className={clsx(
                      "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold transition-colors",
                      done
                        ? "bg-brand-600 text-white"
                        : active
                          ? "bg-brand-50 text-brand-700 ring-1 ring-brand-300"
                          : "bg-ink-100 text-ink-400",
                    )}
                  >
                    {done ? <Check className="size-3" /> : i + 1}
                  </span>
                  <span
                    className={clsx(
                      "truncate text-xs font-semibold transition-colors",
                      i <= step ? "text-ink-900" : "text-ink-400",
                      done && "group-hover:text-brand-700",
                    )}
                  >
                    {t(`steps.${key}`)}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <Card className="p-5 sm:p-6">
        {step === 0 && (
          <div className="space-y-4" role="radiogroup" aria-label={t("who.aria")}>
            <div>
              <h2 className="text-lg font-extrabold text-ink-900">{t("who.title")}</h2>
              <p className="text-sm text-ink-500">{t("who.text")}</p>
            </div>
            {!patients.data ? (
              <Skeleton className="h-20" />
            ) : (
              patients.data.map((p: PatientProfile) => (
                <Choice key={p.id} selected={patientId === p.id} onClick={() => setPatientId(p.id)}>
                  <span className="block font-bold text-ink-900">
                    {p.name} <span dir="auto" className="font-normal text-ink-500">· {p.relationship === "SELF" ? t("who.you") : t("who.family")}</span>
                  </span>
                  {p.medicalContext && !isUnreadableMedical(p.medicalContext) && <span dir="auto" className="mt-0.5 line-clamp-2 block text-sm text-ink-500">{p.medicalContext}</span>}
                </Choice>
              ))
            )}
            <Button variant="secondary" onClick={() => setAdding("patient")}>
              <Plus className="size-4" /> {t("who.add")}
            </Button>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4" role="radiogroup" aria-label={t("where.aria")}>
            <div>
              <h2 className="text-lg font-extrabold text-ink-900">{t("where.title")}</h2>
              {c && <p className="text-sm text-ink-500">{t("where.cities", { name: c.user.fullName.split(" ")[0], cities: f.list(c.serviceArea.cities) })}</p>}
            </div>
            {!addresses.data ? (
              <Skeleton className="h-20" />
            ) : (
              addresses.data.map((a: Address) => {
                const outOfArea = c && !c.serviceArea.cities.includes(a.city);
                return (
                  <Choice key={a.id} selected={addressId === a.id} onClick={() => setAddressId(a.id)}>
                    <span className="block font-bold text-ink-900">{a.label || a.city}</span>
                    <span dir="auto" className="block text-sm text-ink-500">
                      {a.addressLine}, {a.city}
                    </span>
                    {outOfArea && (
                      <span className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-warning-700">
                        <AlertTriangle className="size-3.5" /> {t("where.outOfArea")}
                      </span>
                    )}
                  </Choice>
                );
              })
            )}
            <Button variant="secondary" onClick={() => setAdding("address")}>
              <Plus className="size-4" /> {t("where.add")}
            </Button>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-5">
            <h2 className="text-lg font-extrabold text-ink-900">{t("when.title")}</h2>
            <div className={clsx("grid gap-1 rounded-xl bg-ink-50 p-1", showImmediate ? "grid-cols-3" : "grid-cols-2")} role="radiogroup" aria-label={t("when.typeAria")}>
              {(
                [
                  ...(showImmediate ? [["IMMEDIATE", t("when.immediate")] as const] : []),
                  ["SINGLE", t("when.single")],
                  ["RECURRING", t("when.recurring")],
                ] as const
              ).map(([value, label]) => {
                const active = value === "IMMEDIATE" ? immediate : !immediate && type === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      if (value === "IMMEDIATE") setImmediate(true);
                      else {
                        setImmediate(false);
                        setType(value);
                      }
                    }}
                    className={clsx("rounded-lg py-2.5 text-xs font-semibold transition-colors sm:text-sm", active ? "bg-white text-ink-900 shadow-card" : "text-ink-500")}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            {immediate && (
              <div className="flex items-start gap-3 rounded-xl border border-ink-200 bg-white p-4">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
                  <Zap className="size-5" />
                </span>
                <div className="min-w-0">
                  <p className="font-bold text-ink-900">{t("when.asapTitle")}</p>
                  <p dir="auto" className="mt-0.5 text-sm text-ink-500">{t("when.asapBody")}</p>
                </div>
              </div>
            )}
            {!immediate && (
            <div className={clsx("grid grid-cols-1 gap-4", type === "SINGLE" ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
              <Field label={type === "SINGLE" ? t("when.date") : t("when.from")} required>
                {(fid) => <DatePicker id={fid} min={today} value={start} onChange={pickStartDate} />}
              </Field>
              {type === "RECURRING" && (
                <Field label={t("when.until")} required hint={t("when.upTo", { n: MAX_RANGE_DAYS })}>
                  {(fid) => <DatePicker id={fid} min={start || today} max={maxEnd || undefined} value={end} onChange={setEnd} />}
                </Field>
              )}
              {type === "SINGLE" && (
                <>
                  <Field label={t("when.arriveBetween")} required>
                    {(fid) => <QuickTimePicker id={fid} min={start === today ? earliestHHmm || undefined : undefined} value={from} onChange={pickFromTime} quickLabel={t("when.quickSlots")} />}
                  </Field>
                  <Field label={t("when.and")} required>
                    {(fid) => <QuickTimePicker id={fid} min={from || undefined} value={to} onChange={setTo} quickLabel={t("when.quickSlots")} />}
                  </Field>
                </>
              )}
            </div>
            )}
            {!immediate && type === "RECURRING" && (
              <div>
                <p className="mb-2 text-sm font-semibold text-ink-800">{t("when.onDays")}</p>
                <div className="flex flex-wrap gap-2">
                  {WEEKDAYS.map((iso) => {
                    const on = weekdays.includes(iso);
                    return (
                      <button
                        key={iso}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setWeekdays((w) => (on ? w.filter((x) => x !== iso) : [...w, iso].sort()))}
                        className={clsx(
                          "h-10 w-12 rounded-lg border text-sm font-semibold transition-colors",
                          on ? "border-brand-600 bg-brand-600 text-white" : "border-ink-200 text-ink-600 hover:bg-ink-50",
                        )}
                      >
                        {f.dayOfWeek(iso === 7 ? 0 : iso)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {!immediate && type === "RECURRING" && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label={t("when.arriveBetween")} required>
                  {(fid) => <QuickTimePicker id={fid} min={start === today ? earliestHHmm || undefined : undefined} value={from} onChange={pickFromTime} quickLabel={t("when.quickSlots")} />}
                </Field>
                <Field label={t("when.and")} required>
                  {(fid) => <QuickTimePicker id={fid} min={from || undefined} value={to} onChange={setTo} quickLabel={t("when.quickSlots")} />}
                </Field>
              </div>
            )}
            {!immediate &&
              (whenError ? (
                start && <p className="text-sm font-medium text-danger-600">{whenError}</p>
              ) : availabilityError ? (
                <p className="flex items-start gap-2 rounded-xl bg-danger-50 px-4 py-3 text-sm font-medium text-danger-700">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  {availabilityError}
                </p>
              ) : (
                <div className="space-y-2">
                  <p className="rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800">
                    {t.rich("when.summary", { count: dates.length, days: daysText, window: windowText, b: (chunks) => <b>{chunks}</b> })}
                  </p>
                </div>
              ))}
          </div>
        )}

        {step === 3 && c && (
          <div className="space-y-5">
            <h2 className="text-lg font-extrabold text-ink-900">{t("review.title")}</h2>
            {availabilityError && (
              <p className="flex items-start gap-2 rounded-xl bg-danger-50 px-4 py-3 text-sm font-medium text-danger-700">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                {availabilityError} <button type="button" className="ms-auto font-bold underline" onClick={() => setStep(2)}>{t("when.title")}</button>
              </p>
            )}
            <dl className="divide-y divide-ink-100 rounded-xl border border-ink-100">
              {[
                { icon: UserRound, label: t("review.patient"), value: patient?.name },
                { icon: MapPin, label: t("review.address"), value: address ? `${address.addressLine}, ${address.city}` : "" },
                {
                  icon: Check,
                  label: t("review.schedule"),
                  value: immediate ? t("when.asapShort") : t("review.scheduleValue", { count: dates.length, days: daysText, window: windowText }),
                },
              ].map(({ icon: Icon, label, value }) => (
                <div key={label} className="flex gap-3 px-4 py-3 text-sm">
                  <Icon className="mt-0.5 size-4 shrink-0 text-ink-400" />
                  <dt className="w-20 shrink-0 text-ink-500">{label}</dt>
                  <dd className="min-w-0 font-semibold text-ink-900">{value}</dd>
                </div>
              ))}
            </dl>

            <div>
              <p className="mb-2 text-sm font-semibold text-ink-800">{t("review.rxTitle")}</p>
              {rx ? (
                <div className="flex items-center gap-3 rounded-xl border border-ink-100 p-3">
                  <FileText className="size-5 text-brand-600" />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink-900">
                    {rx.name} <span className="font-normal text-ink-500">· {formatBytes(rx.size)}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={t("review.removeFile")}
                    onClick={() => {
                      setRx(null);
                      if (fileInput.current) fileInput.current.value = "";
                    }}
                    className="text-ink-400 hover:text-ink-700"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInput.current?.click()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-ink-200 py-4 text-sm font-semibold text-brand-700 hover:border-brand-300 hover:bg-brand-50/40"
                >
                  <UploadCloud className="size-5" /> {t("review.rxAdd")}
                </button>
              )}
              <input
                ref={fileInput}
                type="file"
                accept={ACCEPT}
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const bad = !ACCEPT.split(",").includes(file.type) ? t("review.rxBadType") : file.size > 10 * 1024 * 1024 ? t("review.rxTooBig") : null;
                  setRxError(bad);
                  setRx(bad ? null : file);
                }}
              />
              {rxError && <p className="mt-1 text-sm text-danger-600">{rxError}</p>}
            </div>

            {(c.minRatePerVisit != null || c.maxRatePerVisit != null) && (
              <Field
                label={t("review.offeredFee")}
                error={offeredRateError}
                hint={t("review.offeredFeeHint", {
                  min: formatMoney(minFeePaisa),
                  max: formatMoney(maxFeePaisa ?? c.ratePerVisit),
                  rate: formatMoney(c.ratePerVisit),
                })}
              >
                {(fid) => (
                  <Input
                    id={fid}
                    type="number"
                    inputMode="numeric"
                    min={Math.round(minFeePaisa / 100)}
                    max={maxFeePaisa != null ? Math.round(maxFeePaisa / 100) : undefined}
                    dir="ltr"
                    className="tabular"
                    placeholder={String(Math.round(c.ratePerVisit / 100))}
                    value={offeredPkr}
                    onChange={(e) => {
                      setOfferedPkr(e.target.value);
                      setApplied(null);
                    }}
                  />
                )}
              </Field>
            )}

            <Field label={t("review.promo")} error={promoError} hint={applied ? undefined : t("review.promoHint")}>
              {(fid) => (
                <div className="flex gap-2">
                  <Input
                    id={fid}
                    value={promo}
                    maxLength={24}
                    className="uppercase"
                    placeholder={t("review.promoPlaceholder")}
                    dir="ltr"
                    onChange={(e) => {
                      setPromo(e.target.value.replace(/[^a-zA-Z0-9]/g, ""));
                      setPromoError(null);
                      setApplied(null);
                    }}
                  />
                  <Button variant="secondary" type="button" loading={quote.isPending} disabled={!promo.trim()} onClick={() => quote.mutate(undefined)}>
                    {t("review.promoApply")}
                  </Button>
                </div>
              )}
            </Field>
            {applied && (
              <p className="-mt-2 flex items-center gap-1.5 text-sm font-semibold text-success-700">
                <Check className="size-4" /> {t("review.promoOk", { amount: formatMoney(applied.discountAmount) })}
              </p>
            )}

            <div className="space-y-1.5 rounded-xl bg-ink-25 p-4 text-sm">
              <div className="flex justify-between">
                <span className="text-ink-600">{t("review.price", { price: formatMoney(perVisit), count: visitCount })}</span>
                <span className={clsx("tabular", applied ? "text-ink-400 line-through" : "font-bold text-ink-900")}>{formatMoney(perVisit * visitCount)}</span>
              </div>
              {applied && (
                <>
                  <div className="flex justify-between text-success-700">
                    <span>{t("review.promoLine", { code: applied.code })}</span>
                    <span className="tabular">−{formatMoney(applied.discountAmount * visitCount)}</span>
                  </div>
                  <div className="flex justify-between border-t border-ink-100 pt-1.5">
                    <span className="font-semibold text-ink-900">{t("review.total")}</span>
                    <span className="tabular font-bold text-ink-900">{formatMoney(effectivePerVisit * visitCount)}</span>
                  </div>
                </>
              )}
              <p className="pt-1 text-xs text-ink-500">{t("review.payNote")}</p>
            </div>
          </div>
        )}
      </Card>

      <div className="flex items-center justify-between gap-3">
        {step > 0 ? (
          <Button variant="ghost" onClick={() => setStep(step - 1)}>
            <ArrowLeft className="rtl:-scale-x-100 size-4" /> {tc("back")}
          </Button>
        ) : (
          <span />
        )}
        {step < 3 ? (
          <Button size="lg" disabled={!stepOk} onClick={() => setStep(step + 1)}>
            {tc("continue")} <ArrowRight className="rtl:-scale-x-100 size-4" />
          </Button>
        ) : (
          <Button
            size="lg"
            loading={book.isPending}
            disabled={!stepOk}
            onClick={() => {
              const blocking = guard.data?.blockingBooking;
              if (blocking && !hardBlocked) {
                setReplaceTarget(blocking);
                return;
              }
              book.mutate(undefined);
            }}
          >
            {t("send")}
          </Button>
        )}
      </div>

      {adding === "patient" && <PatientForm patient={null} onClose={() => setAdding(null)} onSaved={(p) => setPatientId(p.id)} />}
      {adding === "address" && <AddressForm address={null} onClose={() => setAdding(null)} onSaved={(a) => setAddressId(a.id)} />}
      <ConfirmDialog
        open={!!replaceTarget}
        onClose={() => setReplaceTarget(null)}
        danger
        loading={book.isPending}
        title={t("guard.confirmTitle")}
        description={
          replaceTarget
            ? `${t("guard.confirmBody", {
                caregiver: replaceTarget.caregiverName ?? L.specialty(replaceTarget.serviceType),
                date: replaceTarget.startDate ? f.date(replaceTarget.startDate) : "",
                window: f.timeWindow(replaceTarget.timeWindowStart, replaceTarget.timeWindowEnd),
              })}${replaceTarget.type === "RECURRING" ? t("guard.confirmRecurringNote") : ""}`
            : undefined
        }
        confirmLabel={t("guard.confirmAction")}
        onConfirm={() => {
          const targetId = replaceTarget?.id;
          setReplaceTarget(null);
          book.mutate(targetId);
        }}
      />
    </div>
  );
}
