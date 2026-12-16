import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-inter", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Nightwatch", template: "%s · Nightwatch" },
  description: "Paper-trading simulation for the Anchorline pilot. No real money. Not investment advice.",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#070d0a", colorScheme: "dark" };
export const dynamic = "force-dynamic";

/** Every page, the family view included, carries the disclaimer. The operator shell lives in app/(app)/layout.tsx. */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={inter.variable}>
      <body>
        <a href="#main" className="skip">Skip to content</a>
        <div className="banner" role="note">
          <span className="banner-dot" aria-hidden />
          Paper trading simulation. No real money. Not investment advice.
        </div>
        {children}
      </body>
    </html>
  );
}
