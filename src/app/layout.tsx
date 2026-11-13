import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { ToastProvider } from "@/components/ui/Toast";

const sans = Geist({
  variable: "--font-app-sans",
  subsets: ["latin"],
  display: "swap",
});

const mono = Geist_Mono({
  variable: "--font-app-mono",
  subsets: ["latin"],
  display: "swap",
});

const DESCRIPTION =
  "Find local businesses, audit the website they have, score the opportunity with the reasoning shown, and write the outreach. Nothing sends, builds or spends without you.";

export const metadata: Metadata = {
  title: {
    default: "Lead → Launch",
    template: "%s · Lead → Launch",
  },
  description: DESCRIPTION,
  applicationName: "Lead → Launch",
  openGraph: {
    type: "website",
    siteName: "Lead → Launch",
    title: "Lead → Launch — find local businesses worth contacting",
    description: DESCRIPTION,
  },
  twitter: {
    card: "summary",
    title: "Lead → Launch",
    description: DESCRIPTION,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    {
      media: "(prefers-color-scheme: dark)",
      color: "#0c0c0e",
    },
    {
      media: "(prefers-color-scheme: light)",
      color: "#f6f5f3",
    },
  ],
};

/**
 * The root layout owns only the document, fonts, theme and toasts.
 * Application chrome lives in the (app) route group so authentication
 * screens render without the application sidebar.
 */
export default function RootLayout({
  children,
}: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${sans.variable} ${mono.variable} h-full`}
      suppressHydrationWarning
    >
      <head>
        <Script id="lead-launch-theme" strategy="beforeInteractive">
          {`
            try {
              var t = localStorage.getItem("ll:theme");

              if (t !== "light" && t !== "dark") {
                t = window.matchMedia("(prefers-color-scheme: light)").matches
                  ? "light"
                  : "dark";
              }

              document.documentElement.dataset.theme = t;
            } catch (e) {
              document.documentElement.dataset.theme = "dark";
            }
          `}
        </Script>
      </head>

      <body className="h-full">
        <a href="#content" className="skip-link">
          Skip to content
        </a>
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}