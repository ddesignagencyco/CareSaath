"use client";

import { BadgeCheck, MapPinned, Siren } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback } from "react";
import { decodeToken, setSessionRole } from "@shared/api/session";
import { LoginScreen } from "@shared/auth/login-screen";
import { useRedirectSignedIn } from "@shared/auth/use-redirect-signed-in";
import { makeRequestOtp, tokensFromOtp } from "@shared/auth/firebase-otp";
import { session as adminSession } from "@/features/admin/lib/api/session";
import { meApi as caregiverMe } from "@/features/caregiver/lib/api/caregiver";
import { session as caregiverSession } from "@/features/caregiver/lib/api/session";
// The OTP endpoints are public and identical across sections; use one client.
import { authApi } from "@/features/customer/lib/api/customer";
import { session as customerSession } from "@/features/customer/lib/api/session";
import { homeFor } from "@/features/caregiver/lib/auth";

const FEATURES = [
  { icon: BadgeCheck, title: "Verified caregivers", text: "Every nurse and physiotherapist is licence-checked before they appear." },
  { icon: MapPinned, title: "Live visit tracking", text: "Follow each visit to the door, confirmed by an OTP check-in." },
  { icon: Siren, title: "SOS safety", text: "One tap during a visit alerts our team and your emergency contact." },
];

function LoginInner() {
  const router = useRouter();
  const next = useSearchParams().get("next");
  const resolveCaregiverHome = useCallback(() => caregiverMe.get().then(homeFor), []);
  const { checking } = useRedirectSignedIn({ next, resolveCaregiverHome });

  /** Only follow `next` into the section that matches the role (plus caregiver sign-up). */
  const destinationFor = (base: string) => (next && (next.startsWith(base) || next.startsWith("/caregiver/onboarding")) ? next : base);

  if (checking) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas px-4">
        <div className="flex items-center gap-3 rounded-2xl border border-ink-100 bg-white px-5 py-3.5 text-sm font-semibold text-ink-600 shadow-card">
          <span className="size-4 animate-spin rounded-full border-2 border-brand-600 border-t-transparent" aria-hidden />
          Checking session…
        </div>
      </div>
    );
  }

  return (
    <LoginScreen
      product="CareSaath"
      headline="Sign in to CareSaath"
      features={FEATURES}
      heroFooter="Home nursing & physiotherapy · Pakistan"
      phoneTitle="Sign in"
      phoneDescription="Enter your registered mobile number and we'll send you a one-time code."
      footerNote="We'll take you to the right place based on your account."
      altAction={
        <>
          New to CareSaath?{" "}
          <Link href="/signup" className="font-semibold text-brand-700 hover:underline">
            Create an account
          </Link>
        </>
      }
      requestOtp={makeRequestOtp(authApi.requestOtp)}
      verifyOtp={async (phone, code) => {
        const tokens = await tokensFromOtp({ code, firebaseVerify: authApi.firebaseVerify, backendVerify: () => authApi.verifyOtp(phone, code) });
        const role = decodeToken(tokens.accessToken)?.role;
        setSessionRole(role); // keep the in-memory role in sync for section guards
        const value = { phone };
        if (role === "ADMIN") {
          adminSession.set(value);
          router.replace(destinationFor("/admin"));
        } else if (role === "CAREGIVER") {
          caregiverSession.set(value);
          if (next && next.startsWith("/caregiver")) {
            router.replace(next);
          } else {
            const me = await caregiverMe.get();
            router.replace(homeFor(me));
          }
        } else {
          customerSession.set(value);
          router.replace(destinationFor("/customer"));
        }
      }}
    />
  );
}

export default function LoginPage() {
  // useSearchParams requires a Suspense boundary under Next 16.
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  );
}
