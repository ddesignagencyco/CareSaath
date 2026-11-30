"use client";

import clsx from "clsx";
import { Menu, PanelLeftClose, PanelLeftOpen, Settings2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { LanguageToggle } from "@shared/i18n/language-toggle";
import { IconButton } from "@shared/ui/button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRealtime } from "@shared/api/realtime";
import { authApi, meApi } from "@/features/admin/lib/api/admin";
import { http } from "@/features/admin/lib/api/http";
import { session } from "@/features/admin/lib/api/session";
import { sessionReady, sessionRole, subscribeBootstrap } from "@shared/api/session";
import { formatPkMobile } from "@shared/lib/phone";
import { ProfileMenu } from "@shared/ui/profile-menu";
import { HeaderDatePill } from "@shared/ui/header-date-pill";
import { ThemeToggle } from "@shared/ui/theme-toggle";
import { Avatar } from "@shared/ui/misc";
import { useSidebarCollapsed } from "@shared/lib/use-sidebar-collapsed";
import { Sidebar } from "./sidebar";

const SESSION_EVENT = "caresaath:admin-session";

/** Re-read the in-memory session whenever it changes (sign-in / refresh / clear). */
function subscribeSession(onChange: () => void) {
  window.addEventListener(SESSION_EVENT, onChange);
  return () => window.removeEventListener(SESSION_EVENT, onChange);
}
function readPhone(): string | null {
  return session.get()?.phone ?? null;
}

/** Client-side guard: only an ADMIN session may see the console. */
function useAdminSession() {
  const raw = useSyncExternalStore(subscribeSession, readPhone, () => null);
  const hydrated = useSyncExternalStore(subscribeBootstrap, sessionReady, () => false);
  if (!raw) return { hydrated, current: null };
  const current = session.get();
  return { hydrated, current: current && sessionRole() === "ADMIN" ? current : null };
}

export function AdminShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { hydrated, current } = useAdminSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed("caresaath.admin.sidebarCollapsed");
  const t = useTranslations("adminA.shell");
  const tNav = useTranslations("common.nav");

  useEffect(() => {
    if (hydrated && !current) router.replace("/login?next=/admin");
  }, [hydrated, current, router]);

  // The admin's own name (the token carries no name; /customer/me is the shared profile route).
  const me = useQuery({ queryKey: ["a-me"], queryFn: meApi.get, enabled: !!current, staleTime: 300_000 });
  const qc = useQueryClient();
  useRealtime({ session, queryClient: qc, notificationsKey: ["a-notifications"], refresh: () => http.refreshSession(), enabled: !!me.data });

  // Close the mobile menu after navigation.
  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    setLastPath(pathname);
    setMenuOpen(false);
  }

  // Server prerender (and hydration) renders the full shell so Next can
  // validate the page segment; once on the client, unauthenticated visitors
  // see nothing while being redirected to /login.
  if (hydrated && !current) return null;

  async function logout() {
    session.clear();
    await authApi.logout().catch(() => undefined);
    // Full navigation (not router.replace) so the client router cache can't
    // restore the previous login screen with a stale phone/OTP still filled in.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate hard reload to drop all client state on signout
    window.location.assign("/login");
  }

  return (
    <div className={clsx("min-h-screen transition-[padding] duration-200 ease-out", collapsed ? "lg:ps-20" : "lg:ps-64")}>
      <aside
        className={clsx(
          "fixed inset-y-0 start-0 z-30 hidden overflow-hidden border-e border-ink-100 bg-white transition-[width] duration-200 ease-out lg:block",
          collapsed ? "w-20" : "w-64",
        )}
      >
        <Sidebar collapsed={collapsed} enabled={hydrated && !!current} />
      </aside>

      {menuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-ink-900/40" onClick={() => setMenuOpen(false)} aria-hidden />
          <aside className="relative h-full w-72 max-w-[85vw] bg-white shadow-pop">
            <IconButton label={t("closeMenu")} className="absolute top-4 end-3" onClick={() => setMenuOpen(false)}>
              <X className="size-5" />
            </IconButton>
            <Sidebar onNavigate={() => setMenuOpen(false)} />
          </aside>
        </div>
      )}

      <header className="sticky top-0 z-20 flex h-16 items-center gap-2.5 border-b border-ink-100 bg-white/95 px-4 backdrop-blur sm:px-6">
        <IconButton label={t("openMenu")} className="lg:hidden" onClick={() => setMenuOpen(true)}>
          <Menu className="size-5" />
        </IconButton>
        <div className="hidden lg:block">
          <IconButton
            label={collapsed ? tNav("expandSidebar") : tNav("collapseSidebar")}
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen className="rtl:-scale-x-100 size-5" /> : <PanelLeftClose className="rtl:-scale-x-100 size-5" />}
          </IconButton>
        </div>
        <HeaderDatePill scheduleHref="/admin/bookings" scheduleLabel="View bookings" />
        <div className="flex-1" />
        <LanguageToggle />
        <ThemeToggle />
        <div className="hidden h-6 w-px bg-ink-200/80 sm:block" aria-hidden />
        <div>
          <ProfileMenu
            name={me.data?.fullName || t("adminName")}
            phone={current ? formatPkMobile(current.phone) : ""}
            role={t("role")}
            items={[{ href: "/admin/settings", label: t("platformSettings"), icon: Settings2 }]}
            onSignOut={logout}
            renderAvatar={(size) => <Avatar name={me.data?.fullName || t("adminName")} src={me.data?.photoUrl} size={size} />}
          />
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1680px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">{children}</main>
    </div>
  );
}
