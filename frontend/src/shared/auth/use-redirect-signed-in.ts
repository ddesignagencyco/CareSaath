"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useHydrated, useSessionRole } from "@shared/api/session";

/**
 * Redirects already-authenticated users away from /login or /signup after
 * reload-time session hydration completes.
 */
export function useRedirectSignedIn({
  next,
  resolveCaregiverHome,
}: {
  next?: string | null;
  resolveCaregiverHome: () => Promise<string>;
}) {
  const router = useRouter();
  const hydrated = useHydrated();
  const role = useSessionRole();

  useEffect(() => {
    if (!hydrated || !role) return;
    let active = true;
    if (role === "ADMIN") {
      router.replace(next && next.startsWith("/admin") ? next : "/admin");
      return;
    }
    if (role === "CAREGIVER") {
      if (next && next.startsWith("/caregiver")) {
        router.replace(next);
        return;
      }
      resolveCaregiverHome()
        .then((href) => {
          if (active) router.replace(href);
        })
        .catch(() => {
          if (active) router.replace("/caregiver");
        });
      return () => {
        active = false;
      };
    }
    router.replace(next && next.startsWith("/customer") ? next : "/customer");
    return () => {
      active = false;
    };
  }, [hydrated, role, next, resolveCaregiverHome, router]);

  return { checking: !hydrated || Boolean(role) };
}
