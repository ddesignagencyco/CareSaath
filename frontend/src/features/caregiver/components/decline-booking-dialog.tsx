"use client";

import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useAction } from "@shared/api/use-action";
import type { CaregiverBookingListItem } from "@shared/caregiver-types";
import { Button } from "@shared/ui/button";
import { Field, Textarea } from "@shared/ui/field";
import { Modal } from "@shared/ui/overlay";
import { bookingsApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";

const DECLINE_REASONS = ["notAvailable", "tooFar", "outsideSpecialty", "fullyBooked"] as const;

/** Confirmation dialog allowing caregivers to decline a direct booking with an optional reason. */
export function DeclineBookingDialog({ booking, onClose }: { booking: CaregiverBookingListItem; onClose: () => void }) {
  const t = useTranslations("caregiverA.requests.decline");
  const [reason, setReason] = useState("");
  const qc = useQueryClient();
  const decline = useAction(() => bookingsApi.decline(booking.id, reason.trim() || undefined), {
    invalidate: [keys.bookings, keys.visits],
    success: t("success"),
    onSuccess: onClose,
    // If the request is already gone (customer cancelled/another caregiver took it), drop the stale card.
    onError: () => {
      qc.invalidateQueries({ queryKey: keys.bookings });
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={t("title")}
      description={t("description", { name: booking.patient.name, count: booking.visits.length })}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("keep")}
          </Button>
          <Button variant="danger" loading={decline.isPending} onClick={() => decline.mutate(undefined)}>
            {t("confirm")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {DECLINE_REASONS.map((k) => t(`reasons.${k}`)).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setReason(r)}
              className={clsx(
                "rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors",
                reason === r ? "border-brand-500 bg-brand-50 text-brand-800" : "border-ink-200 text-ink-600 hover:bg-ink-50",
              )}
            >
              {r}
            </button>
          ))}
        </div>
        <Field label={t("reasonLabel")} hint={t("reasonHint", { count: reason.length })}>
          {(id) => <Textarea id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      </div>
    </Modal>
  );
}
