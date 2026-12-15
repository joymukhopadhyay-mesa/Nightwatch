import type { Metadata, Viewport } from "next";
import { IBM_Plex_Sans, Newsreader } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { NavLinks } from "@/components/NavLinks";
import { StatusPulse } from "@/components/StatusPulse";
import { degradations, env } from "@/lib/env";
import { safe, getStatus } from "@/lib/queries";

const plex = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex", display: "swap" });
const newsreader = Newsreader({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-newsreader", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Nightwatch", template: "%s · Nightwatch" },
  description: "Paper-trading simulation for the Anchorline pilot. No real money. Not investment advice.",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#f3f4f1" };
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const status = await safe(getStatus);
  const notes = (() => {
    try {
      return degradations(env());
    } catch {
      return [];
    }
  })();
  const demo = notes.find((n) => n.key === "USE_FAKES");
  const other = notes.filter((n) => n.key !== "USE_FAKES");
  return (
    <html lang="en" className={`${plex.variable} ${newsreader.variable}`}>
      <body>
        <div className="banner" role="note">Paper trading simulation. No real money. Not investment advice.</div>
        {(demo || other.length > 0) && (
          <div className="notice" role="status">
            {demo && (
              <span>
                <strong>Demo data.</strong> {demo.message}
              </span>
            )}
            {other.map((n) => (
              <span key={n.key}>{n.message}</span>
            ))}
          </div>
        )}
        <header className="top">
          <Link href="/" className="wordmark">
            Nightwatch
          </Link>
          <StatusPulse status={status.ok ? status.data : null} />
          <NavLinks />
        </header>
        {children}
        <footer className="footer">Anchorline Capital news-driven pilot, 14–18 December 2026. Simulated orders against a paper account only.</footer>
      </body>
    </html>
  );
}
