import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { safe, getEvidence } from "@/lib/queries";
import { day, et } from "@/lib/format";
import { toDate } from "@/lib/time";
import { env } from "@/lib/env";
import { isListingUrl } from "@/lib/sources/links";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Source item" };

/** The stored news item as the feed delivered it. In demo mode every link resolves here; live, it stands in whenever the feed gave a section page instead of the article. */
export default async function Evidence({ params }: { params: Promise<{ key: string[] }> }) {
  const { key } = await params;
  const ext = key.at(-1) ?? "";
  const r = await safe((db) => getEvidence(db, decodeURIComponent(ext)));
  if (!r.ok) return <main><p className="degraded">This source item could not be loaded right now.</p></main>;
  if (!r.data) notFound();
  const n = r.data;
  const at = toDate(n.published_at);
  const demo = env().useFakes;
  const external = /^https?:\/\//i.test(n.url) ? n.url : null;
  return (
    <main>
      <article className="card evidence">
        <span className="chip">{demo ? "Simulated news item (demo feed)" : "Stored copy of the news item"}</span>
        <h1>{n.headline}</h1>
        <p className="muted" style={{ marginTop: 8, fontSize: "var(--fs-sm)" }}>
          {n.publisher ?? n.source}, {day(at)} at {et(at)} ET. Tagged: {n.symbols.join(", ") || "none"}.
        </p>
        <div className="prose">{n.body_excerpt || <p className="muted">The feed sent a headline only for this item, with no further text.</p>}</div>
        {demo ? (
          <p className="faint" style={{ marginTop: 24, fontSize: "var(--fs-xs)" }}>
            The companies in the demo week are fictional. With live keys, this link is the original filing or press release.
          </p>
        ) : (
          <p className="faint" style={{ marginTop: 24, fontSize: "var(--fs-xs)" }}>
            This is the text exactly as our news feed delivered it, stored when the trade was decided.
            {external && isListingUrl(external) && " The publisher link the feed gave us is a section page listing many releases, not this one, so we show the stored item here instead."}
            {external && (
              <>
                {" "}
                <a href={external} target="_blank" rel="noreferrer">{isListingUrl(external) ? "Publisher section page" : "Original page at the publisher"}</a>
              </>
            )}
          </p>
        )}
      </article>
    </main>
  );
}
