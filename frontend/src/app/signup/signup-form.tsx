"use client";

import clsx from "clsx";
import { BadgeCheck, MapPinned, Siren } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { setSessionRole } from "@shared/api/session";
import { LoginScreen } from "@shared/auth/login-screen";
import { useRedirectSignedIn } from "@shared/auth/use-redirect-signed-in";
import { makeRequestOtp, tokensFromOtp } from "@shared/auth/firebase-otp";
import { meApi as caregiverMe } from "@/features/caregiver/lib/api/caregiver";
import { homeFor, storeTokens as caregiverStoreTokens } from "@/features/caregiver/lib/auth";
import { authApi } from "@/features/customer/lib/api/customer";
import { session as customerSession } from "@/features/customer/lib/api/session";
import { clearSession } from "@/features/customer/lib/auth";

const FEATURES = [
  { icon: BadgeCheck, title: "Verified caregivers", text: "Every nurse and physiotherapist is licence-checked before they appear." },
  { icon: MapPinned, title: "Live visit tracking", text: "Follow each visit to the door, confirmed by an OTP check-in." },
  { icon: Siren, title: "SOS safety", text: "One tap during a visit alerts our team and your emergency contact." },
];

const ROLES = [
  ["customer", "I need care"],
  ["caregiver", "I provide care"],
] as const;

/**
 * The sign-up form. `initialRole` comes from the page's `?role=` (resolved on the
 * server, so the right tab is active from the first paint — no static-prerender /
 * hydration guesswork); the toggle lets the user switch. Sign-up hits the real
 * backend `/auth/signup` (+ `/auth/signup/verify`): an already-registered number is
 * rejected with 409 at the OTP-request step, so you can't sign up "into" someone
 * else's account. The backend creates the account with the chosen role + name/email.
 */
export function SignupForm({ initialRole }: { initialRole: "customer" | "caregiver" }) {
  const router = useRouter();
  const [role, setRole] = useState<"customer" | "caregiver">(initialRole);
  const resolveCaregiverHome = useCallback(() => caregiverMe.get().then(homeFor), []);
  const { checking } = useRedirectSignedIn({ resolveCaregiverHome });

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

  // Switching the tab also updates ?role= in the URL (shareable / survives refresh),
  // without a navigation/re-render — the local state drives the UI.
  const pickRole = (value: "customer" | "caregiver") => {
    setRole(value);
    try {
      window.history.replaceState(null, "", `/signup?role=${value}`);
    } catch {
      // ignore (older browsers / blocked history)
    }
  };

  return (
    <LoginScreen
      product="CareSaath"
      headline="Create your CareSaath account"
      features={FEATURES}
      heroFooter="Home nursing & physiotherapy · Pakistan"
      phoneTitle="Create your account"
      phoneDescription="Tell us who you are, then verify your number with a 6-digit code."
      footerNote="We never share your number without your permission."
      aboveFields={
        <div role="radiogroup" aria-label="I want to" className="grid grid-cols-2 gap-1 rounded-xl bg-ink-50 p-1">
          {ROLES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={role === value}
              onClick={() => pickRole(value)}
              className={clsx("rounded-lg py-2.5 text-sm font-semibold transition-colors", role === value ? "bg-white text-ink-900 shadow-card" : "text-ink-500")}
            >
              {label}
            </button>
          ))}
        </div>
      }
      collectName
      nameLabel="Full name"
      namePlaceholder="e.g. Ayesha Khan"
      collectEmail
      emailLabel="Email (optional, for receipts & updates)"
      emailPlaceholder="you@example.com"
      altAction={
        <>
          Already have an account?{" "}
          <Link href="/login" className="font-semibold text-brand-700 hover:underline">
            Log in
          </Link>
        </>
      }
      requestOtp={async (phone, name, email) => {
        // Reject a taken phone/email BEFORE any OTP is sent — in the Firebase SMS
        // path the backend's /auth/signup checks never run (the SDK sends the code
        // client-side), so this precheck is what tells the user on the form instead
        // of after they've entered a code. In the backend path it is a harmless
        // early guard (/auth/signup re-checks and is what actually sends the code).
        await authApi.signupPrecheck({ phone, ...(email ? { email } : {}) });
        return makeRequestOtp((p, n, e) =>
          authApi.signup({ phone: p, fullName: (n ?? "").trim(), ...(e ? { email: e } : {}), role: role === "caregiver" ? "CAREGIVER" : "CUSTOMER" }),
        )(phone, name, email);
      }}
      verifyOtp={async (phone, code, name, email) => {
        // Email-OTP path: the backend already has name/email/role from /auth/signup.
        // Firebase path: no prior /auth/signup call, so carry name/email/role to firebase/verify.
        await tokensFromOtp({
          code,
          firebaseVerify: authApi.firebaseVerify,
          backendVerify: () => authApi.signupVerify(phone, code),
          signup: { fullName: (name ?? "").trim() || undefined, email: (email ?? "").trim() || undefined, role: role === "caregiver" ? "CAREGIVER" : "CUSTOMER" },
        });
        setSessionRole(role === "caregiver" ? "CAREGIVER" : "CUSTOMER");
        if (role === "caregiver") {
          clearSession();
          caregiverStoreTokens(phone);
          router.replace("/caregiver/onboarding");
          return;
        }
        customerSession.set({ phone });
        router.replace("/customer");
      }}
    />
  );
}
