import { getDb } from "@/lib/db/client";
import { env } from "@/lib/env";
import { json } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const db = await getDb();
  const s = (await db.query(`SELECT taken_at, equity, cash, long_market_value, open_positions, deployed_pct, largest_position_pct, day_pnl_usd, cum_pnl_usd FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0] ?? null;
  const positions = await db.query(`SELECT symbol, qty, avg_entry, market_value, unrealised_pnl, pct_of_equity FROM positions_snapshot WHERE taken_at = (SELECT max(taken_at) FROM positions_snapshot) ORDER BY market_value DESC`);
  return json({ initial_capital: env().pilot.initialCapital, snapshot: s, positions, disclaimer: "Paper trading simulation. No real money. Not investment advice." });
}
