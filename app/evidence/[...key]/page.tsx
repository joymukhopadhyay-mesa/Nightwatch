import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { safe, getEvidence } from "@/lib/queries";
import { day, et } from "@/lib/format";
import { toDate } from "@/lib/time";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Source item" };

/** Demo mode's news links resolve here: the stored item as the simulated feed delivered it. */
export default async function Evidence({ params }: { params: Promise<{ key: string[] }> }) {
  const { key } = await params;
  const ext = key.at(-1) ?? "";
  const r = await safe((db) => getEvidence(db, decodeURIComponent(ext)));
  if (!r.ok) return <main><p className="degraded" style={{ marginTop: 32 }}>This source item could not be loaded right now.</p></main>;
  if (!r.data) notFound();
  const n = r.data;
  const at = toDate(n.published_at);
  return (
    <main>
      <article className="evidence">
        <span className="chip">Simulated news item (demo feed)</span>
        <h1>{n.headline}</h1>
        <p className="muted" style={{ marginTop: 8, fontSize: "var(--fs-sm)" }}>
          {n.publisher ?? n.source}, {day(at)} at {et(at)} ET. Tagged: {n.symbols.join(", ") || "none"}.
        </p>
        <div className="prose">{n.body_excerpt}</div>
        <p className="faint" style={{ marginTop: 24, fontSize: "var(--fs-xs)" }}>
          The companies in the demo week are fictional. With live keys, this link is the original filing or press release.
        </p>
      </article>
    </main>
  );
}
