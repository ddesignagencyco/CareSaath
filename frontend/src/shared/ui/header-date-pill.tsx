"use client";

import { CalendarDays, ChevronDown } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useNow } from "@shared/hooks/use-now";

/**
 * Header date pill matching the clean CareSaath top bar design:
 * [Calendar icon] Monday, 30 November [ChevronDown]
 */
export function HeaderDatePill({
  scheduleHref,
  scheduleLabel = "View schedule",
}: {
  scheduleHref?: string;
  scheduleLabel?: string;
}) {
  const now = useNow(60_000);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const date = now ? new Date(now) : null;
  const label = date
    ? new Intl.DateTimeFormat("en-GB", {
        weekday: "long",
        day: "numeric",
        month: "long",
      }).format(date)
    : "Today";
  const fullYear = date
    ? new Intl.DateTimeFormat("en-GB", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(date)
    : "";

  return (
    <div className="relative hidden sm:block" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex h-9 items-center gap-2 rounded-full border border-ink-200/80 bg-ink-50/80 px-3.5 text-sm font-semibold text-ink-800 transition-colors hover:border-ink-300 hover:bg-ink-100/70"
      >
        <CalendarDays className="size-4 shrink-0 text-brand-700" />
        <span className="whitespace-nowrap">{label}</span>
        <ChevronDown className={`size-3.5 shrink-0 text-ink-500 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="absolute start-0 top-full z-40 mt-2 w-64 rounded-2xl border border-ink-100 bg-white p-4 shadow-pop">
          <p className="text-[11px] font-bold tracking-[0.1em] text-ink-400 uppercase">Today</p>
          <p className="mt-1 text-sm font-bold text-ink-900">{fullYear || label}</p>
          {scheduleHref && (
            <Link
              href={scheduleHref}
              onClick={() => setOpen(false)}
              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-brand-50 px-3 py-2 text-xs font-bold text-brand-700 transition-colors hover:bg-brand-100"
            >
              <CalendarDays className="size-3.5" />
              {scheduleLabel}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
