"use client";

import { AlertTriangle, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useFmt } from "@shared/i18n/use-fmt";
import { useLabels } from "@shared/i18n/use-labels";
import type { CustomerBookingGuard } from "@shared/customer-types";

/** Shows a blocking live-visit/unpaid alert or a warning when another open booking would be replaced. */
export function BookingGuardBanner({
  guard,
  className,
}: {
  guard: CustomerBookingGuard | undefined;
  className?: string;
}) {
  const tb = useTranslations("customerA.book");
  const L = useLabels();
  const f = useFmt();
  if (!guard) return null;

  const hardBlocked = guard.blockedByLiveVisit || guard.hasUnpaidPayment;
  if (hardBlocked) {
    const href = guard.unpaidVisitId
      ? `/customer/visits/${guard.unpaidVisitId}`
      : guard.liveBookingId
        ? `/customer/bookings/${guard.liveBookingId}`
        : guard.liveVisitId
          ? `/customer/visits/${guard.liveVisitId}`
          : guard.blockingBooking?.id
            ? `/customer/bookings/${guard.blockingBooking.id}`
            : null;
    return (
      <div className={`flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-danger-200 bg-danger-50 px-4 py-3.5 text-sm text-danger-800 ${className ?? ""}`}>
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger-600" />
          <div>
            <p className="font-bold">
              {guard.hasUnpaidPayment ? tb("guard.unpaidBlockedTitle") : tb("guard.liveBlockedTitle")}
            </p>
            <p className="mt-0.5 text-danger-700">
              {guard.hasUnpaidPayment ? tb("guard.unpaidBlockedBody") : tb("guard.liveBlockedBody")}
            </p>
          </div>
        </div>
        {href && (
          <Link href={href} className="shrink-0 font-bold text-danger-800 underline underline-offset-2">
            {tb("guard.viewCurrent")}
          </Link>
        )}
      </div>
    );
  }

  if (!guard.blockingBooking) return null;
  const b = guard.blockingBooking;
  return (
    <div className={`flex items-start gap-2.5 rounded-2xl border border-warning-200 bg-warning-50/80 px-4 py-3 text-sm text-ink-800 ${className ?? ""}`}>
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning-600" />
      <p>
        {tb("guard.scheduledNotice", {
          status: b.status === "REQUESTED" ? "pending" : "scheduled",
          caregiver: b.caregiverName ?? L.specialty(b.serviceType),
          date: b.startDate ? f.date(b.startDate) : "",
          window: f.timeWindow(b.timeWindowStart, b.timeWindowEnd),
        })}
      </p>
    </div>
  );
}
