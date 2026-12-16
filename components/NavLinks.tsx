"use client";
/**
 * Sidebar navigation. Keeps the operator token across views, so leaving Operations and coming back never locks you out,
 * and on the Operations page lists its sections with the one in view highlighted.
 */
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { IconActivity, IconChart, IconGrid, IconPulse } from "./Icons";

const OPS_SECTIONS = [
  { id: "stream", label: "Decision stream" },
  { id: "risk", label: "Risk limits" },
  { id: "proof", label: "Compliance" },
  { id: "trust", label: "Source trust" },
  { id: "cost", label: "Running cost" },
  { id: "mail", label: "Instructions" },
  { id: "jobs", label: "Scheduled jobs" },
  { id: "rejected", label: "Turned down" },
  { id: "trades", label: "Every trade" },
];

export function NavLinks() {
  const path = usePathname();
  const sp = useSearchParams();
  const token = sp.get("token");
  const withToken = (href: string) => (token ? `${href}?token=${encodeURIComponent(token)}` : href);
  const onOps = path.startsWith("/ops");
  const links = [
    { href: withToken("/"), label: "Overview", icon: IconGrid, active: path === "/" },
    { href: withToken("/summary"), label: "Summary", icon: IconChart, active: path.startsWith("/summary") },
    { href: withToken("/ops"), label: "Operations", icon: IconActivity, active: onOps },
  ];

  return (
    <nav className="side-nav" aria-label="Views">
      <ul className="nav-list">
        {links.map((l) => (
          <li key={l.label}>
            <Link href={l.href} className="nav-item" aria-current={l.active ? "page" : undefined}>
              <l.icon />
              <span>{l.label}</span>
            </Link>
          </li>
        ))}
        <li>
          <a href="/api/health" className="nav-item" target="_blank" rel="noreferrer">
            <IconPulse />
            <span>Health</span>
            <span className="sr-only"> (opens machine-readable status in a new tab)</span>
          </a>
        </li>
      </ul>
      {onOps && <OpsSections />}
    </nav>
  );
}

function OpsSections() {
  const [active, setActive] = useState<string>(OPS_SECTIONS[0]!.id);
  useEffect(() => {
    const els = OPS_SECTIONS.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    if (els.length === 0) return;
    const seen = new Map<string, number>();
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting ? e.boundingClientRect.top : Number.POSITIVE_INFINITY);
        const visible = [...seen.entries()].filter(([, top]) => Number.isFinite(top)).sort((a, b) => a[1] - b[1]);
        if (visible[0]) setActive(visible[0][0]);
      },
      { rootMargin: "-10% 0px -55% 0px" },
    );
    els.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, []);
  return (
    <div className="nav-sections">
      <p className="nav-caption">On this page</p>
      <ul>
        {OPS_SECTIONS.map((s) => (
          <li key={s.id}>
            <a href={`#${s.id}`} aria-current={active === s.id ? "location" : undefined} onClick={() => setActive(s.id)}>
              {s.label}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
