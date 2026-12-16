import { getDb } from "@/lib/db/client";
import { json } from "@/lib/http/auth";
import { readableLink } from "@/lib/sources/links";

export const dynamic = "force-dynamic";

export async function GET() {
  const db = await getDb();
  const rows = await db.query(
    `SELECT t.id, t.symbol, t.status, t.thesis, t.news_url, n.external_id, t.entry_price, t.entry_at, t.exit_price, t.exit_at, t.exit_reason, t.qty, t.realised_pnl_usd, t.realised_pnl_pct, t.outcome_label, t.planned_exit_date, t.policy_version
       FROM trades t JOIN news_items n ON n.id = t.news_id WHERE t.status NOT IN ('REJECTED','EXPIRED') ORDER BY t.created_at DESC LIMIT 200`,
  );
  // news_link always opens: the publisher's article, or our evidence page when the feed only gave a section page. news_url is the stored original.
  return json({ trades: rows.map(({ external_id, ...t }) => ({ ...t, news_link: readableLink(String(t.news_url), external_id as string | null) })) });
}
