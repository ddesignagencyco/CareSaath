"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { Power } from "lucide-react";
import { useTranslations } from "next-intl";
import { useAction } from "@shared/api/use-action";
import { Switch } from "@shared/ui/switch";
import { profileApi } from "@/features/caregiver/lib/api/caregiver";
import { keys } from "@/features/caregiver/lib/api/keys";

/**
 * Sticky header toggle for Emergency / Urgent visits (`acceptingImmediate`).
 * Live location runs automatically in AppShell whenever the caregiver is active
 * in the app — this toggle ONLY controls whether they also want urgent/emergency
 * requests on top of normal scheduled bookings.
 */
export function CaregiverOnlinePill() {
  const t = useTranslations("caregiverA.onlinePill");
  const profile = useQuery({ queryKey: keys.profile, queryFn: profileApi.get });
  const on = profile.data?.acceptingImmediate ?? false;

  const toggle = useAction((available: boolean) => profileApi.setAvailableNow(available), {
    invalidate: [keys.profile, keys.radar],
    success: null,
  });

  if (!profile.data || profile.data.verificationStatus !== "APPROVED") return null;

  return (
    <div
      className={clsx(
        "inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-bold transition-colors",
        on
          ? "border-success-300 bg-success-50 text-success-800"
          : "border-ink-200 bg-ink-25 text-ink-600",
      )}
    >
      <span className="relative flex size-2.5 shrink-0">
        {on && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success-500 opacity-75" />}
        <span
          className={clsx(
            "relative inline-flex size-2.5 rounded-full",
            on ? "bg-success-500" : "bg-ink-400",
          )}
        />
      </span>
      <span className="hidden sm:inline">{on ? t("online") : t("offline")}</span>
      <Switch
        checked={on}
        onCheckedChange={(v) => toggle.mutate(v)}
        disabled={toggle.isPending}
        aria-label={t("aria")}
        className="h-6 w-10 [&>span]:size-5 ltr:[&>span]:data-[state=checked]:translate-x-[18px]"
      />
    </div>
  );
}

/** Quick button to turn off emergency visit opt-in while keeping normal scheduled bookings active. */
export function GoOfflineMiniButton() {
  const t = useTranslations("caregiverA.onlinePill");
  const off = useAction(() => profileApi.setAvailableNow(false), {
    invalidate: [keys.profile, keys.radar],
    success: null,
  });
  return (
    <button
      type="button"
      onClick={() => off.mutate(undefined)}
      disabled={off.isPending}
      className="inline-flex items-center gap-1 rounded-full border border-ink-200 bg-white px-2.5 py-1 text-xs font-semibold text-ink-600 hover:border-danger-200 hover:bg-danger-50 hover:text-danger-700"
    >
      <Power className="size-3.5" /> {t("goOffline")}
    </button>
  );
}
