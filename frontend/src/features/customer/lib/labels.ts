import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { useLabels } from "@shared/i18n/use-labels";
import type { Tone } from "@shared/ui/badge";
import { formatMoney } from "@shared/lib/format";
import type { AppNotification, CaregiverBookingStatus } from "@shared/caregiver-types";
import type { IncidentStatus, VisitStatus } from "@shared/types";

// Same palette as the Flutter app: green done, teal in progress, muted pending,
// red ended badly. EN_ROUTE keeps the travel accent.
export const VISIT_TONE: Record<VisitStatus, Tone> = {
  REQUESTED: "neutral",
  CONFIRMED: "neutral",
  EN_ROUTE: "accent",
  CHECKED_IN: "brand",
  IN_PROGRESS: "brand",
  CHECKED_OUT: "success",
  COMPLETED: "success",
  DECLINED: "danger",
  CANCELLED: "danger",
};

export const BOOKING_TONE: Record<CaregiverBookingStatus, Tone> = {
  REQUESTED: "neutral",
  CONFIRMED: "neutral",
  DECLINED: "danger",
  CANCELLED: "danger",
  COMPLETED: "success",
};

export const ACTIVE_VISIT: VisitStatus[] = ["EN_ROUTE", "CHECKED_IN", "IN_PROGRESS", "CHECKED_OUT"];

export { SOS_ELIGIBLE_STATUSES } from "@shared/lib/visit";


/**
 * The backend now sets a booking to COMPLETED when its last open visit completes,
 * and that status is passed straight through. As a fallback (and for older data),
 * a still-CONFIRMED booking whose remaining visits are all completed is also shown
 * as completed. Derived from the visits the API returned, never invented.
 */
export function bookingDisplayStatus(b: { status: CaregiverBookingStatus; visits: { status: VisitStatus }[] }): CaregiverBookingStatus {
  if (b.status !== "CONFIRMED") return b.status;
  const live = b.visits.filter((v) => v.status !== "CANCELLED" && v.status !== "DECLINED");
  return live.length > 0 && live.every((v) => v.status === "COMPLETED") ? "COMPLETED" : b.status;
}

/**
 * Returns the active live visit status (EN_ROUTE / CHECKED_IN / IN_PROGRESS / CHECKED_OUT)
 * when a booking has a visit currently in progress, so customer list rows never stay stuck
 * on "Confirmed" while the caregiver is already on the way or providing care.
 */
export function bookingActiveVisitStatus(b: { visits: { status: VisitStatus }[] }): VisitStatus | null {
  const priority: VisitStatus[] = ["IN_PROGRESS", "CHECKED_IN", "EN_ROUTE", "CHECKED_OUT"];
  for (const s of priority) {
    if (b.visits.some((v) => v.status === s)) return s;
  }
  return null;
}

/** True when a booking still has visits the cancel route would cancel (REQUESTED/CONFIRMED). */
export function hasCancellableVisits(b: { status: CaregiverBookingStatus; visits: { status: VisitStatus }[] }): boolean {
  return (b.status === "REQUESTED" || b.status === "CONFIRMED") && b.visits.some((v) => v.status === "REQUESTED" || v.status === "CONFIRMED");
}

const CIPHERTEXT = /^[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/;

/**
 * medicalContext is AES-GCM encrypted at rest as "iv:tag:ciphertext". When the
 * backend can't decrypt it (key mismatch) it returns that raw string; it must
 * never be shown or saved back as if it were the patient's notes.
 */
export function isUnreadableMedical(value: string | null | undefined): boolean {
  return !!value && CIPHERTEXT.test(value);
}

export interface NotificationView {
  title: string;
  body: string;
  href: string | null;
  tone: "brand" | "accent" | "danger" | "success" | "neutral";
}

const INCIDENT_STATUSES: readonly string[] = ["OPEN", "IN_REVIEW", "RESOLVED"];

export function useDescribe(): (n: AppNotification) => NotificationView {
  const t = useTranslations("customerA.notifications.events");
  const L = useLabels();
  return useCallback(
    (n: AppNotification): NotificationView => {
      const p = n.payload;
      const visit = typeof p.visitId === "string" ? `/customer/visits/${p.visitId}` : null;
      const booking = typeof p.bookingId === "string" ? `/customer/bookings/${p.bookingId}` : null;
      switch (n.event) {
        case "booking.confirmed":
          return { title: t("bookingConfirmed.title"), body: t("bookingConfirmed.body"), href: booking, tone: "success" };
        case "booking.declined":
          return { title: t("bookingDeclined.title"), body: t("bookingDeclined.body"), href: booking, tone: "neutral" };
        case "visit.confirmed":
          return { title: t("visitConfirmed.title"), body: t("visitConfirmed.body"), href: visit, tone: "brand" };
        case "visit.en_route":
          return { title: t("enRoute.title"), body: t("enRoute.body"), href: visit, tone: "brand" };
        case "visit.checked_in":
          return { title: t("checkedIn.title"), body: t("checkedIn.body"), href: visit, tone: "brand" };
        case "visit.in_progress":
          return { title: t("inProgress.title"), body: "", href: visit, tone: "brand" };
        case "visit.checked_out":
          return { title: t("checkedOut.title"), body: t("checkedOut.body"), href: visit, tone: "brand" };
        case "visit.completed":
          return { title: t("completed.title"), body: t("completed.body"), href: visit, tone: "success" };
        case "visit.declined":
          return { title: t("visitDeclined.title"), body: t("visitDeclined.body"), href: booking, tone: "neutral" };
        case "visit.cancelled":
          return { title: t("visitCancelled.title"), body: t("visitCancelled.body"), href: visit, tone: "neutral" };
        case "booking.completed":
          return { title: t("bookingCompleted.title"), body: t("bookingCompleted.body"), href: booking, tone: "success" };
        case "visit.rescheduled":
          return { title: t("rescheduled.title"), body: "", href: visit, tone: "brand" };
        case "payment.paid":
          return {
            title: t("paymentPaid.title"),
            body: typeof p.amount === "number" ? t("paymentPaid.body", { amount: formatMoney(p.amount) }) : "",
            href: "/customer/account/payments",
            tone: "success",
          };
        case "payment.cash.caregiver_confirmed":
          return { title: t("cashCaregiverConfirmed.title"), body: t("cashCaregiverConfirmed.body"), href: visit, tone: "accent" };
        case "payment.failed":
          return { title: t("paymentFailed.title"), body: t("paymentFailed.body"), href: "/customer/account/payments", tone: "danger" };
        case "dispute.raised":
          return { title: t("disputeRaised.title"), body: t("disputeRaised.body"), href: null, tone: "danger" };
        case "dispute.resolved":
          return { title: t("disputeResolved.title"), body: t("disputeResolved.body"), href: null, tone: "success" };
        case "safety_incident.sos.contact":
          // One row per emergency contact alerted (the SMS goes to the contact; this PUSH row is the customer's copy).
          return {
            title: t("sosContact.title"),
            body: typeof p.contact === "string" ? t("sosContact.body", { contact: p.contact }) : "",
            href: visit,
            tone: "danger",
          };
        case "safety_incident.updated": {
          const raw = String(p.status ?? "");
          const status = INCIDENT_STATUSES.includes(raw) ? L.incidentStatus(raw as IncidentStatus).toLowerCase() : raw.replace("_", " ").toLowerCase();
          return { title: t("safetyUpdated.title"), body: t("safetyUpdated.body", { status }), href: null, tone: "neutral" };
        }
        case "medical_order.created":
          return { title: t("medicalOrder.title"), body: t("medicalOrder.body"), href: visit, tone: "brand" };
        case "care_offer.received":
          return {
            title: t("careOfferReceived.title"),
            body:
              typeof p.caregiverName === "string" && typeof p.offeredRate === "number"
                ? t("careOfferReceived.bodyDetailed", {
                    name: p.caregiverName,
                    amount: formatMoney(p.offeredRate),
                  })
                : n.body?.trim() || t("careOfferReceived.body"),
            href: "/customer",
            tone: "accent",
          };
        case "call.missed":
          return { title: t("callMissed.title"), body: t("callMissed.body"), href: visit ?? "/customer/messages", tone: "accent" };
        default:
          return {
            title: n.title?.trim() || n.event.replace(/[._]/g, " "),
            body: n.body?.trim() ?? "",
            href: null,
            tone: "neutral",
          };
      }
    },
    [t, L],
  );
}

const SEEN_KEY = "caresaath.customer.notificationsSeenAt";
export const SEEN_EVENT = "caresaath:customer-notifications-seen";

export function getSeenAt(): string {
  try {
    return localStorage.getItem(SEEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function markSeen(iso: string) {
  try {
    localStorage.setItem(SEEN_KEY, iso);
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event(SEEN_EVENT));
}
