import { getDb } from "@/lib/db/client";
import { json } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const db = await getDb();
  const rows = await db.query(
    `SELECT id, symbol, status, thesis, news_url, entry_price, entry_at, exit_price, exit_at, exit_reason, qty, realised_pnl_usd, realised_pnl_pct, outcome_label, planned_exit_date, policy_version
       FROM trades WHERE status NOT IN ('REJECTED','EXPIRED') ORDER BY created_at DESC LIMIT 200`,
  );
  return json({ trades: rows });
}
