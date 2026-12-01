import type { Metadata, Viewport } from "next";
import { Gulzar, Plus_Jakarta_Sans } from "next/font/google";
import { AppProviders } from "@shared/app/providers";
import { Splash } from "@shared/app/splash";
import { SessionBootstrap } from "./session-bootstrap";
import "./globals.css";

const jakarta = Plus_Jakarta_Sans({
  variable: "--font-jakarta",
  subsets: ["latin"],
});

/** All Urdu text: Gulzar — a modern, web-optimised Nastaliq (single weight). */
const urdu = Gulzar({
  variable: "--font-urdu",
  subsets: ["arabic"],
  weight: "400",
});

export const metadata: Metadata = {
  title: { default: "CareSaath", template: "%s · CareSaath" },
  description: "Verified home nursing and physiotherapy in Pakistan.",
};

export const viewport: Viewport = {
  themeColor: "#167267",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${jakarta.variable} ${urdu.variable} h-full antialiased`} suppressHydrationWarning>
      {/* suppressHydrationWarning: browser extensions inject attributes on <body> */}
      <body className="min-h-full" suppressHydrationWarning>
        {/* Apply the saved/OS theme before paint so there is no light flash. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{var t=localStorage.getItem('caresaath.theme');var d=t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.dataset.theme='dark';}catch(e){}",
          }}
        />
        <Splash />
        <SessionBootstrap />
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
