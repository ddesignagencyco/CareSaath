"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import clsx from "clsx";
import { Bell, ChevronRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { PageHeader } from "@shared/page-header";
import { Card } from "@shared/ui/card";
import { DataTable } from "@shared/ui/data-table";
import { EmptyState, ErrorState } from "@shared/ui/misc";
import { useFmt } from "@shared/i18n/use-fmt";
import { notificationsApi } from "@/features/customer/lib/api/customer";
import { keys } from "@/features/customer/lib/api/keys";
import { useSessionRaw } from "@/features/customer/lib/auth";
import { getSeenAt, markSeen, useDescribe, type NotificationView } from "@/features/customer/lib/labels";
import type { AppNotification } from "@shared/caregiver-types";

const DOT = {
  brand: "bg-brand-500",
  accent: "bg-accent-500",
  danger: "bg-danger-600",
  success: "bg-success-600",
  neutral: "bg-ink-300",
};

type NotificationRow = {
  raw: AppNotification;
  view: NotificationView;
  isNew: boolean;
};

export default function NotificationsPage() {
  const t = useTranslations("customerA.notifications");
  const f = useFmt();
  const router = useRouter();
  const describe = useDescribe();
  const { hydrated } = useSessionRaw();
  const list = useQuery({ queryKey: [...keys.notifications, "list"], queryFn: () => notificationsApi.list({ limit: 50 }) });
  // Snapshot of "seen" before this visit, so new items stay highlighted while the page is open.
  const [seenBefore] = useState(() => (typeof window === "undefined" ? "" : getSeenAt()));

  // The API returns one row per channel (PUSH, SMS, WhatsApp); the in-app feed is PUSH only.
  const items = (list.data?.items ?? []).filter((n) => n.channel === "PUSH");

  const qc = useQueryClient();
  const newest = items[0]?.createdAt;
  useEffect(() => {
    if (!newest) return;
    markSeen(newest);
    void notificationsApi
      .markRead({ before: newest })
      .then(() => qc.invalidateQueries({ queryKey: keys.notifications }))
      .catch(() => undefined);
  }, [newest, qc]);

  const rows: NotificationRow[] = items.map((n) => ({
    raw: n,
    view: describe(n),
    isNew: n.createdAt > seenBefore,
  }));

  const columns: ColumnDef<NotificationRow, unknown>[] = [
    {
      id: "notification",
      header: t("title"),
      accessorFn: (r) => `${r.view.title} ${r.view.body}`,
      cell: ({ row }) => {
        const { view: v, isNew } = row.original;
        return (
          <div className="flex items-start gap-3">
            <span className={clsx("mt-1.5 size-2.5 shrink-0 rounded-full", DOT[v.tone], !isNew && "opacity-40")} aria-hidden />
            <div className="min-w-0">
              <p className={clsx("text-sm", isNew ? "font-bold text-ink-900" : "font-semibold text-ink-700")}>{v.title}</p>
              {v.body && <p className="mt-0.5 text-xs text-ink-500 sm:text-sm">{v.body}</p>}
            </div>
          </div>
        );
      },
    },
    {
      id: "time",
      header: "",
      accessorFn: (r) => r.raw.createdAt,
      meta: { className: "w-32 text-end whitespace-nowrap" },
      cell: ({ row }) => (
        <span className="text-xs text-ink-400">{f.relativeTime(row.original.raw.createdAt)}</span>
      ),
    },
    {
      id: "go",
      header: "",
      enableSorting: false,
      meta: { className: "w-0 text-end" },
      cell: ({ row }) =>
        row.original.view.href ? (
          <ChevronRight className="rtl:-scale-x-100 inline size-4 text-ink-300" />
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader title={t("title")} />
      {list.isError ? (
        <Card tint={false}>
          <ErrorState error={list.error} onRetry={() => list.refetch()} />
        </Card>
      ) : hydrated && list.data && rows.length === 0 ? (
        <Card tint={false}>
          <EmptyState icon={Bell} title={t("empty")} />
        </Card>
      ) : (
        <DataTable
          columns={columns}
          data={rows}
          loading={!hydrated || !list.data}
          pageSize={15}
          searchPlaceholder={t("title")}
          emptyText={t("empty")}
          onRowClick={(r) => {
            if (r.view.href) router.push(r.view.href);
          }}
        />
      )}
    </>
  );
}
