"use client";
/** During market hours, re-render from Postgres every 30 s. New stream entries get a single brief highlight; nothing else moves. */
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function LiveRefresh({ active, intervalMs = 30_000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    const seen = new Set<string>();
    const mark = (first: boolean) => {
      document.querySelectorAll<HTMLElement>("[data-entry-id]").forEach((el) => {
        const id = el.dataset.entryId!;
        if (!seen.has(id)) {
          seen.add(id);
          if (!first) el.dataset.new = "true";
        }
      });
    };
    mark(true);
    if (!active) return;
    const obs = new MutationObserver(() => mark(false));
    obs.observe(document.body, { childList: true, subtree: true });
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, intervalMs);
    return () => {
      clearInterval(t);
      obs.disconnect();
    };
  }, [active, intervalMs, router]);
  return null;
}
