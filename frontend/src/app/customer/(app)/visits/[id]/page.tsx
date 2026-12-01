"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect } from "react";
import { PageLoader } from "@shared/ui/brand-loader";
import { visitsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";

/**
 * A visit always belongs to a booking, and the booking detail page already
 * renders the full visit view (tracker, records, payment, cancellation).
 * Resolve the visit to its booking so the same visit is never rendered on two
 * different URLs again.
 */
export default function VisitRedirectPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const visit = useQuery({
    queryKey: [...keys.visit, id, "redirect"],
    queryFn: () => visitsApi.get(id),
    retry: 1,
  });

  const bookingId = visit.data?.bookingId;

  useEffect(() => {
    if (bookingId) router.replace(`/customer/bookings/${bookingId}?visit=${id}`);
  }, [bookingId, id, router]);

  if (visit.isError) {
    return (
      <div className="mx-auto max-w-md py-16 text-center">
        <p className="text-sm text-ink-500">This visit could not be loaded.</p>
        <Link href="/customer/bookings" className="mt-3 inline-block text-sm font-bold text-brand-700 hover:underline">
          Back to bookings
        </Link>
      </div>
    );
  }

  return <PageLoader />;
}
