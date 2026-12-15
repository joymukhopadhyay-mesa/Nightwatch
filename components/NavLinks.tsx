"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/summary", label: "Summary" },
  { href: "/ops", label: "Operations" },
];

export function NavLinks() {
  const path = usePathname();
  return (
    <nav className="nav" aria-label="Views">
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={path.startsWith(l.href) ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
