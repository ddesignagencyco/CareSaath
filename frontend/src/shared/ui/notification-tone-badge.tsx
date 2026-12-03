"use client";

import clsx from "clsx";
import { AlertTriangle, Bell, CalendarCheck2, CheckCircle2, Sparkles } from "lucide-react";

export type NotificationTone = "brand" | "accent" | "danger" | "success" | "neutral";

const TONE_BADGE: Record<NotificationTone, string> = {
  brand: "bg-brand-50 text-brand-700 ring-brand-200",
  accent: "bg-accent-50 text-accent-700 ring-accent-200",
  danger: "bg-danger-50 text-danger-700 ring-danger-200",
  success: "bg-success-50 text-success-700 ring-success-200",
  neutral: "bg-ink-50 text-ink-600 ring-ink-200",
};

const TONE_ICON = {
  brand: CalendarCheck2,
  accent: Sparkles,
  danger: AlertTriangle,
  success: CheckCircle2,
  neutral: Bell,
} as const;

/** Shared notification category icon + unread badge used in the header bell & notification feed. */
export function NotificationToneBadge({
  tone,
  unread = false,
  size = "md",
}: {
  tone: NotificationTone;
  unread?: boolean;
  size?: "sm" | "md";
}) {
  const Icon = TONE_ICON[tone];
  return (
    <span
      className={clsx(
        "relative flex shrink-0 items-center justify-center rounded-xl ring-1",
        size === "sm" ? "size-8" : "size-9",
        TONE_BADGE[tone],
      )}
      aria-hidden
    >
      <Icon className={size === "sm" ? "size-3.5" : "size-4"} />
      {unread && (
        <span className="absolute -end-0.5 -top-0.5 size-2.5 rounded-full bg-brand-600 ring-2 ring-white" />
      )}
    </span>
  );
}
