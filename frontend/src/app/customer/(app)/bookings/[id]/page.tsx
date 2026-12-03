"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import {
  ArrowLeft,
  BadgeCheck,
  CalendarClock,
  ChevronRight,
  Clock,
  FileText,
  FileWarning,
  ImageIcon,
  MapPin,
  MessagesSquare,
  Navigation,
  NotebookPen,
  Phone,
  Repeat,
  Scale,
  Siren,
  Stethoscope,
  UploadCloud,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useParams, useSearchParams } from "next/navigation";
import { useRef, useState } from "react";
import { saveBlob } from "@shared/api/http";
import { useAction } from "@shared/api/use-action";
import { useNow } from "@shared/hooks/use-now";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import { formatBytes, formatMoney } from "@shared/lib/format";
import { mapsUrl, visitStart } from "@shared/lib/visit";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@shared/ui/alert-dialog";
import { Badge } from "@shared/ui/badge";
import { Button } from "@shared/ui/button";
import { Card, CardBody, CardHeader } from "@shared/ui/card";
import { Field, Textarea } from "@shared/ui/field";
import { FileViewer } from "@shared/ui/file-viewer";
import { LiveRouteMap } from "@shared/ui/live-route-map";
import { MedicalOrdersView } from "@shared/ui/medical-orders";
import { Avatar, ErrorState, Skeleton } from "@shared/ui/misc";
import { RespondCountdown } from "@shared/ui/respond-countdown";
import { SosDialog } from "@shared/ui/sos-dialog";
import type { PrescriptionSummary, Visit } from "@shared/caregiver-types";
import { Rating, useCaregiver } from "@/features/customer/components/caregiver-bits";
import { RescheduleDialog } from "@/features/customer/components/reschedule-dialog";
import {
  ArrivalCodeNotice,
  DisputeDialog,
  DisputeItems,
  LiveLocationMap,
  PaymentPanel,
  ReportConcernDialog,
  ReviewPanel,
  useMyDisputes,
  VisitTracker,
} from "@/features/customer/components/visit-panels";
import { bookingsApi, visitsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import {
  ACTIVE_VISIT,
  BOOKING_TONE,
  bookingDisplayStatus,
  hasCancellableVisits,
  SOS_ELIGIBLE_STATUSES,
  VISIT_TONE,
} from "@/features/customer/lib/labels";

const ACCEPT = "image/jpeg,image/png,image/webp,application/pdf";
type MobileTab = "overview" | "records" | "details";

function pickPrimaryVisit(visits: Visit[]): Visit | undefined {
  if (visits.length === 0) return undefined;
  const live = visits.find((v) => ["EN_ROUTE", "CHECKED_IN", "IN_PROGRESS", "CHECKED_OUT"].includes(v.status));
  if (live) return live;
  const upcoming = visits.find((v) => v.status === "CONFIRMED" || v.status === "REQUESTED");
  if (upcoming) return upcoming;
  return visits[0];
}

export default function BookingDetailPage() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const t = useTranslations("customerB.booking");
  const tv = useTranslations("customerB.visit");
  const tc = useTranslations("common.actions");
  const ts = useTranslations("shared");
  const f = useFmt();
  const L = useLabels();
  const now = useNow(60_000);

  const booking = useQuery({
    queryKey: [...keys.bookings, "detail", id],
    queryFn: () => bookingsApi.get(id),
    refetchInterval: 20_000,
  });
  const b = booking.data;

  // Visit links land here with ?visit=<id> so the exact visit stays selected.
  const [selectedVisitId, setSelectedVisitId] = useState<string | null>(() => search.get("visit"));
  const activeVisitSummary =
    (selectedVisitId ? b?.visits.find((v) => v.id === selectedVisitId) : undefined) ??
    (b ? pickPrimaryVisit(b.visits) : undefined);
  const activeVisitId = activeVisitSummary?.id;

  const visitDetail = useQuery({
    queryKey: [...keys.visit, activeVisitId],
    queryFn: () => visitsApi.get(activeVisitId!),
    enabled: Boolean(activeVisitId),
    refetchInterval: (q) => (q.state.data && ACTIVE_VISIT.includes(q.state.data.status) ? 10_000 : 30_000),
  });
  const v = visitDetail.data;

  const caregiver = useCaregiver(b?.caregiverId);
  const disputes = useMyDisputes();
  const visitDisputes = activeVisitId ? (disputes.data ?? []).filter((d) => d.visitId === activeVisitId) : [];

  const medicalOrders = useQuery({
    queryKey: [...keys.visit, activeVisitId, "medical-orders"],
    queryFn: () => visitsApi.medicalOrders(activeVisitId!),
    enabled: Boolean(activeVisitId) && b?.serviceType === "DOCTOR",
    refetchInterval: 20_000,
  });
  const downloadOrder = useAction(
    async (orderId: string) => {
      if (!activeVisitId) return;
      const { blob, filename } = await visitsApi.medicalOrderPdf(activeVisitId, orderId);
      saveBlob(blob, filename);
    },
    { invalidate: [], success: null },
  );

  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [dialog, setDialog] = useState<"sos" | "concern" | "dispute" | "reschedule" | null>(null);
  const [viewing, setViewing] = useState<PrescriptionSummary | null>(null);
  const [tab, setTab] = useState<MobileTab>("overview");
  const fileInput = useRef<HTMLInputElement>(null);

  const cancel = useAction((cancelReason: string) => bookingsApi.cancel(id, cancelReason || undefined), {
    invalidate: [keys.bookings, keys.visit],
    success: t("cancelSuccess"),
    onSuccess: () => {
      setCancelling(false);
      setReason("");
    },
  });
  const upload = useAction((file: File) => bookingsApi.uploadPrescription(id, file), {
    invalidate: [keys.bookings],
    success: t("uploadSuccess"),
  });

  if (booking.isError) {
    return (
      <Card>
        <ErrorState error={booking.error} onRetry={() => booking.refetch()} />
      </Card>
    );
  }

  const c = caregiver.data;
  const open = b && (b.status === "REQUESTED" || b.status === "CONFIRMED");
  const shownStatus = b ? bookingDisplayStatus(b) : null;
  const perVisit = b ? b.rateSnapshot - b.discountAmount : 0;
  const currentStatus = v?.status ?? activeVisitSummary?.status;
  const canSos = Boolean(activeVisitId && currentStatus && SOS_ELIGIBLE_STATUSES.includes(currentStatus));
  const canMessage = Boolean(
    c &&
      b?.status === "CONFIRMED" &&
      currentStatus &&
      !["REQUESTED", "COMPLETED", "DECLINED", "CANCELLED"].includes(currentStatus),
  );
  const canReschedule = Boolean(
    activeVisitSummary &&
      (activeVisitSummary.status === "REQUESTED" || activeVisitSummary.status === "CONFIRMED") &&
      now &&
      visitStart(activeVisitSummary.scheduledDate, activeVisitSummary.timeWindowStart) > now,
  );
  const addrLat = b ? Number(b.address.latitude) : NaN;
  const addrLng = b ? Number(b.address.longitude) : NaN;
  const hasValidCoords = Number.isFinite(addrLat) && Number.isFinite(addrLng) && (addrLat !== 0 || addrLng !== 0);
  const recordsCount = (v?.note ? 1 : 0) + (medicalOrders.data?.length ?? 0) + (b?.prescriptions.length ?? 0);

  return (
    <div className="space-y-5">
      <Link href="/customer/bookings" className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-500 hover:text-ink-900">
        <ArrowLeft className="rtl:-scale-x-100 size-4" /> {t("back")}
      </Link>

      {!b ? (
        <div className="space-y-4">
          <Skeleton className="h-36 rounded-2xl" />
          <Skeleton className="h-72 rounded-2xl" />
        </div>
      ) : (
        <>
          {/* Unified Hero Card */}
          <section className="cs-tint-card rounded-2xl bg-white p-5 shadow-card ring-1 ring-ink-100">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex min-w-0 items-center gap-3.5">
                {c ? (
                  <Link href={`/customer/caregivers/${c.id}`} className="shrink-0">
                    <Avatar name={c.user.fullName} src={c.photoUrl} size="lg" />
                  </Link>
                ) : caregiver.isError ? (
                  <Avatar name="?" size="lg" />
                ) : (
                  <Skeleton className="size-12 rounded-full" />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="truncate text-lg font-extrabold tracking-tight text-ink-900 sm:text-xl">
                      {c ? (
                        <Link href={`/customer/caregivers/${c.id}`} className="hover:text-brand-700">
                          {c.user.fullName}
                        </Link>
                      ) : (
                        tv("yourCaregiver")
                      )}
                    </h1>
                    {c && <Rating average={c.ratingAverage} count={c.ratingCount} />}
                  </div>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-ink-600">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-ink-800">
                      <Stethoscope className="size-3.5 text-brand-600" />
                      {tv("serviceFor", { service: L.specialty(b.serviceType), patient: b.patient.name })}
                    </span>
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {currentStatus ? (
                  <Badge
                    tone={VISIT_TONE[currentStatus]}
                    dot
                    pulse={["EN_ROUTE", "CHECKED_IN", "IN_PROGRESS"].includes(currentStatus)}
                    className="text-xs sm:text-sm"
                  >
                    {L.visitCustomer(currentStatus)}
                  </Badge>
                ) : shownStatus ? (
                  <Badge tone={BOOKING_TONE[shownStatus]} dot className="text-xs sm:text-sm">
                    {L.bookingCustomer(shownStatus)}
                  </Badge>
                ) : null}
                {canSos && (
                  <button
                    type="button"
                    onClick={() => setDialog("sos")}
                    className="inline-flex items-center gap-1.5 rounded-lg border-2 border-danger-600 bg-danger-50 px-3 py-1.5 text-xs font-extrabold tracking-wide text-danger-700 uppercase transition-colors hover:bg-danger-600 hover:text-white"
                  >
                    <Siren className="size-4" /> {ts("sos.button")}
                  </button>
                )}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 pt-3.5">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs font-medium text-ink-600 sm:text-sm">
                {activeVisitSummary && (
                  <span className="inline-flex items-center gap-1.5 font-semibold text-ink-900">
                    <Clock className="size-4 text-brand-600" />
                    {f.longDay(activeVisitSummary.scheduledDate)} ·{" "}
                    <span className="tabular">{f.timeWindow(activeVisitSummary.timeWindowStart, activeVisitSummary.timeWindowEnd)}</span>
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5 rounded-full bg-ink-50 px-3 py-0.5 font-bold text-ink-800 ring-1 ring-ink-200/80 tabular">
                  {formatMoney(perVisit)} <span className="font-normal text-ink-500">/ visit</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-ink-500">
                  <MapPin className="size-3.5 shrink-0 text-ink-400" />
                  <span className="truncate max-w-[200px] sm:max-w-xs">{b.address.label ? `${b.address.label} · ` : ""}{b.address.city}</span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {canMessage && (
                  <Link
                    href={`/customer/messages/${b.id}`}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-brand-700 sm:text-sm"
                  >
                    <MessagesSquare className="size-4" /> {t("messageCaregiver")}
                  </Link>
                )}
                {canReschedule && (
                  <button
                    type="button"
                    onClick={() => setDialog("reschedule")}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-white px-3 py-2 text-xs font-semibold text-ink-700 transition-colors hover:bg-ink-50 sm:text-sm"
                  >
                    <CalendarClock className="size-4 text-brand-600" /> {tv("rescheduleThis")}
                  </button>
                )}
                {hasCancellableVisits(b) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setCancelling(true)}
                    className="border-danger-200 text-danger-700 hover:bg-danger-50 hover:text-danger-800"
                  >
                    <XCircle className="size-4 text-danger-600" /> {t("cancelBooking")}
                  </Button>
                )}
              </div>
            </div>
          </section>

          {b.status === "REQUESTED" && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-accent-50 p-4 ring-1 ring-accent-400/30">
              <p className="text-sm text-accent-700">
                {t.rich("waitingBanner", { name: c?.user.fullName.split(" ")[0] ?? t("theCaregiver"), b: (chunks) => <b>{chunks}</b> })}
              </p>
              <RespondCountdown respondBy={b.respondBy} />
            </div>
          )}
          {b.status === "DECLINED" && (
            <div className="rounded-2xl bg-ink-100 p-4 text-sm text-ink-700">
              <p dir="auto" className="font-bold">{t("declinedTitle")}</p>
              {b.cancelReason && <p dir="auto" className="mt-1">&ldquo;{b.cancelReason}&rdquo;</p>}
              <Link href={`/customer/caregivers?specialty=${b.serviceType}`} className="mt-2 inline-block font-semibold text-brand-700 hover:underline">
                {t("findAnother")}
              </Link>
            </div>
          )}
          {b.status === "CANCELLED" && (
            <div className="rounded-2xl bg-ink-100 p-4 text-sm text-ink-700">
              {b.cancelReason
                ? t("cancelledWithReason", { date: f.dateTime(b.cancelledAt), reason: b.cancelReason })
                : t("cancelledAt", { date: f.dateTime(b.cancelledAt) })}
            </div>
          )}

          {/* Recurring multi-visit selector strip (only when booking has > 1 visit) */}
          {b.visits.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-ink-500">
                <Repeat className="size-3.5 text-brand-600" /> Visits ({b.visits.length}):
              </span>
              {b.visits.map((item) => {
                const selected = item.id === activeVisitId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedVisitId(item.id)}
                    className={clsx(
                      "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ring-1",
                      selected
                        ? "bg-brand-700 text-white ring-brand-700"
                        : "bg-white text-ink-700 ring-ink-200 hover:bg-ink-50",
                    )}
                  >
                    <span>{f.relativeDay(item.scheduledDate, now)}</span>
                    <span className={clsx("text-[10px]", selected ? "text-brand-100" : "text-ink-400")}>
                      · {L.visitCustomer(item.status)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Responsive Mobile Tab Bar — Overview · Records · Details */}
          <div className="flex gap-1.5 rounded-xl bg-ink-100/80 p-1 lg:hidden" role="tablist">
            {(
              [
                { id: "overview" as const, label: "Overview" },
                { id: "records" as const, label: recordsCount > 0 ? `Records (${recordsCount})` : "Records" },
                { id: "details" as const, label: "Details" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={clsx(
                  "flex-1 rounded-lg px-3 py-2 text-xs font-bold transition-all",
                  tab === item.id ? "bg-white text-brand-700 shadow-xs" : "text-ink-600 hover:text-ink-900",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.45fr_1fr]">
            {/* Primary Column */}
            <div className="space-y-5">
              {/* Overview: Live tracker, live route map, arrival code, payment, review */}
              <div className={clsx("space-y-5", tab !== "overview" && "hidden lg:block")}>
                {v ? (
                  <>
                    <Card>
                      <CardBody className="space-y-5">
                        {v.status === "REQUESTED" ? (
                          <p className="text-sm text-ink-600">{tv("waiting")}</p>
                        ) : v.status === "DECLINED" || v.status === "CANCELLED" ? (
                          <p dir="auto" className="text-sm text-ink-600">
                            {v.booking.cancelReason
                              ? tv("closedWithReason", { status: v.status, reason: v.booking.cancelReason })
                              : tv("closed", { status: v.status })}
                          </p>
                        ) : (
                          <VisitTracker visit={v} />
                        )}
                        {v.status === "EN_ROUTE" && (
                          <LiveLocationMap
                            visitId={v.id}
                            caregiverName={c?.user.fullName}
                            destLat={hasValidCoords ? addrLat : undefined}
                            destLng={hasValidCoords ? addrLng : undefined}
                            directionsUrl={mapsUrl(b.address)}
                          />
                        )}
                        {(v.status === "CONFIRMED" || v.status === "EN_ROUTE") && (
                          <ArrivalCodeNotice phone={v.booking.customer.phone} />
                        )}
                        <PaymentPanel visit={v} />
                      </CardBody>
                    </Card>

                    {(v.status === "COMPLETED" || v.review) && (
                      <Card>
                        <CardBody>
                          <ReviewPanel visit={v} caregiverName={c?.user.fullName ?? tv("yourCaregiverLower")} />
                        </CardBody>
                      </Card>
                    )}
                  </>
                ) : activeVisitId ? (
                  <Skeleton className="h-56 rounded-2xl" />
                ) : null}
              </div>

              {/* Records: Visit note, doctor prescriptions/orders, customer uploaded prescriptions */}
              <div className={clsx("space-y-5", tab !== "records" && "hidden lg:block")}>
                {v?.note && (
                  <Card>
                    <CardHeader title={tv("noteTitle")} description={tv("noteBy", { date: f.dateTime(v.note.submittedAt) })} />
                    <CardBody>
                      <p dir="auto" className="flex gap-3 rounded-xl bg-ink-25 p-4 text-sm leading-relaxed whitespace-pre-line text-ink-800">
                        <NotebookPen className="mt-0.5 size-4 shrink-0 text-brand-600" />
                        {v.note.summary}
                      </p>
                    </CardBody>
                  </Card>
                )}

                {medicalOrders.data && medicalOrders.data.length > 0 && (
                  <Card>
                    <CardHeader title={tv("doctorOrders")} />
                    <CardBody>
                      <MedicalOrdersView
                        orders={medicalOrders.data}
                        onDownload={(orderId) => downloadOrder.mutate(orderId)}
                        downloadingId={downloadOrder.isPending ? downloadOrder.variables ?? null : null}
                      />
                    </CardBody>
                  </Card>
                )}

                <Card>
                  <CardHeader
                    title={t("prescriptions")}
                    description={t("prescriptionsHint")}
                    action={
                      open && (
                        <Button size="sm" variant="secondary" loading={upload.isPending} onClick={() => fileInput.current?.click()}>
                          <UploadCloud className="size-4" /> {tc("add")}
                        </Button>
                      )
                    }
                  />
                  <input
                    ref={fileInput}
                    type="file"
                    accept={ACCEPT}
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) upload.mutate(file);
                      e.target.value = "";
                    }}
                  />
                  <CardBody>
                    {b.prescriptions.length === 0 ? (
                      <p className="text-sm text-ink-500">{t("prescriptionsEmpty")}</p>
                    ) : (
                      <ul className="space-y-2">
                        {b.prescriptions.map((p) => {
                          const Icon = p.mimeType.startsWith("image/") ? ImageIcon : FileText;
                          return (
                            <li key={p.id}>
                              <button
                                onClick={() => setViewing(p)}
                                className="flex w-full items-center gap-3 rounded-xl border border-ink-100 p-3 text-start hover:border-brand-300 hover:bg-brand-50/40"
                              >
                                <span className="flex size-10 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
                                  <Icon className="size-5" />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block text-sm font-semibold text-ink-900">{t("prescription")}</span>
                                  <span className="block text-xs text-ink-500">
                                    {formatBytes(p.sizeBytes)} · {f.dateTime(p.createdAt)}
                                  </span>
                                </span>
                                <span className="text-sm font-semibold text-brand-700">{tc("view")}</span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </CardBody>
                </Card>
              </div>
            </div>

            {/* Sidebar Column (Details) */}
            <div className={clsx("space-y-5", tab !== "details" && "hidden lg:block")}>
              {c && (
                <Card>
                  <CardHeader title={tv("yourCaregiver")} />
                  <CardBody className="space-y-3.5">
                    <Link href={`/customer/caregivers/${c.id}`} className="flex items-center gap-3 rounded-xl p-1 transition-colors hover:bg-ink-50">
                      <Avatar name={c.user.fullName} src={c.photoUrl} size="lg" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-bold text-ink-900">{c.user.fullName}</p>
                        <Rating average={c.ratingAverage} count={c.ratingCount} />
                      </div>
                      <ChevronRight className="rtl:-scale-x-100 size-4 text-ink-300" />
                    </Link>
                    <p className="flex items-start gap-2 rounded-xl bg-brand-50/70 p-3 text-xs text-brand-800">
                      <BadgeCheck className="mt-px size-4 shrink-0" />
                      <span>
                        {tv.rich("checkId", {
                          name: c.user.fullName,
                          body: L.licenseBody(c.licenseBody),
                          b: (chunks) => <b>{chunks}</b>,
                        })}
                      </span>
                    </p>
                  </CardBody>
                </Card>
              )}

              <Card>
                <CardHeader title={t("address")} />
                <CardBody className="space-y-3">
                  {hasValidCoords && v?.status !== "EN_ROUTE" && (
                    <LiveRouteMap
                      lat={addrLat}
                      lng={addrLng}
                      destLabel={b.address.label ?? "Home"}
                      heightClass="h-44"
                      directionsUrl={mapsUrl(b.address)}
                      modalTitle={b.address.addressLine}
                    />
                  )}
                  <p dir="auto" className="text-sm text-ink-800">
                    <b>{b.address.label ?? t("address")}</b>
                    <br />
                    {b.address.addressLine}, {b.address.city}
                  </p>
                  <a href={mapsUrl(b.address)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700 hover:underline">
                    <Navigation className="size-4" /> {t("openInMaps")}
                  </a>
                </CardBody>
              </Card>

              <Card>
                <CardHeader title={t("price")} />
                <CardBody>
                  <dl className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <dt className="text-ink-500">{t("perVisit")}</dt>
                      <dd className="tabular font-semibold text-ink-900">{formatMoney(b.rateSnapshot)}</dd>
                    </div>
                    {b.discountAmount > 0 && (
                      <div className="flex justify-between text-success-700">
                        <dt>{t("promoDiscount")}</dt>
                        <dd className="tabular font-semibold">−{formatMoney(b.discountAmount)}</dd>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-ink-100 pt-2">
                      <dt className="font-semibold text-ink-800">{t("youPayPerVisit")}</dt>
                      <dd className="tabular font-extrabold text-ink-900">{formatMoney(perVisit)}</dd>
                    </div>
                  </dl>
                  {b.recurrenceRule && (
                    <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-500">
                      <Repeat className="size-3.5" /> {t("payEachVisit")}
                    </p>
                  )}
                </CardBody>
              </Card>

              {visitDisputes.length > 0 && v && (
                <Card tint={false}>
                  <CardHeader title={tv("disputesTitle")} />
                  <CardBody>
                    <DisputeItems disputes={visitDisputes} userId={v.booking.customerId} />
                  </CardBody>
                </Card>
              )}

              {v && v.statusHistory.length > 0 && (
                <Card tint={false}>
                  <CardHeader title={tv("updates")} />
                  <CardBody>
                    <ol className="relative space-y-3 border-s-2 border-ink-100 ps-5">
                      {[...v.statusHistory].reverse().map((h) => (
                        <li key={h.id} className="relative">
                          <span className="absolute top-1 -start-[27px] size-3 rounded-full border-2 border-white bg-brand-500" />
                          <p className="text-sm font-semibold text-ink-800">{L.visitCustomer(h.toStatus)}</p>
                          <p className="text-xs text-ink-500">{f.dateTime(h.at)}</p>
                        </li>
                      ))}
                    </ol>
                  </CardBody>
                </Card>
              )}

              {activeVisitId && (
                <Card tint={false} className="divide-y divide-ink-100 overflow-hidden">
                  <a href="tel:1122" className="flex w-full items-center gap-3 px-5 py-3.5 text-start text-sm font-semibold text-ink-700 hover:bg-ink-50">
                    <Phone className="size-4 text-danger-600" /> {tv("call1122")}
                  </a>
                  <button onClick={() => setDialog("concern")} className="flex w-full items-center gap-3 px-5 py-3.5 text-start text-sm font-semibold text-ink-700 hover:bg-ink-50">
                    <FileWarning className="size-4 text-warning-600" /> {tv("reportConcern")}
                  </button>
                  <button onClick={() => setDialog("dispute")} className="flex w-full items-center gap-3 px-5 py-3.5 text-start text-sm font-semibold text-ink-700 hover:bg-ink-50">
                    <Scale className="size-4 text-ink-400" /> {tv("raiseDispute")}
                  </button>
                </Card>
              )}
            </div>
          </div>
        </>
      )}

      <AlertDialog open={cancelling} onOpenChange={setCancelling}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("cancelTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("cancelDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-4">
            <Field label={ts("reason.label")}>
              {(fid) => <Textarea id={fid} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder={t("cancelPlaceholder")} />}
            </Field>
          </div>
          <AlertDialogFooter>
            <Button variant="secondary" onClick={() => setCancelling(false)}>
              {tc("back")}
            </Button>
            <Button variant="danger" loading={cancel.isPending} onClick={() => cancel.mutate(reason)}>
              {t("cancelBooking")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {dialog === "reschedule" && activeVisitSummary && b && (
        <RescheduleDialog bookingId={b.id} visit={activeVisitSummary} onClose={() => setDialog(null)} />
      )}
      {dialog === "concern" && activeVisitId && <ReportConcernDialog visitId={activeVisitId} onClose={() => setDialog(null)} />}
      {dialog === "dispute" && activeVisitId && <DisputeDialog visitId={activeVisitId} onClose={() => setDialog(null)} />}
      {dialog === "sos" && activeVisitId && b && (
        <SosDialog
          description={`${L.specialty(b.serviceType)} · ${b.patient.name}`}
          send={(note) => visitsApi.sos({ visitId: activeVisitId, note })}
          onClose={() => setDialog(null)}
        />
      )}
      {viewing && b && (
        <FileViewer
          id={viewing.id}
          title={t("prescriptionTitle", { patient: b.patient.name })}
          mimeType={viewing.mimeType}
          load={() => bookingsApi.prescriptionUrl(b.id, viewing.id)}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}
