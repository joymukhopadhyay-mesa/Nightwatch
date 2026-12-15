/** Dev aid: seed a fresh in-memory database and print a summary of the demo week. */
import { createTestDb } from "@/lib/db/client";

async function main() {
  const t0 = Date.now();
  const db = await createTestDb({ seed: true });
  const q = async (sql: string) => db.query(sql);
  console.log("ms", Date.now() - t0);
  console.log(await q(`SELECT symbol, status, qty, entry_price, exit_price, exit_reason, realised_pnl_pct, outcome_label, score_at_entry, (score_breakdown->>'tau_effective') tau, policy_version FROM trades ORDER BY entry_at`));
  console.log(await q(`SELECT symbol, decision, reject_reason, score, (score_breakdown->>'tau_effective') tau FROM candidates WHERE decision='REJECTED' ORDER BY created_at`));
  console.log(await q(`SELECT s.name, r.alpha, r.beta, r.score, r.observations FROM source_reliability r JOIN sources s ON s.id=r.source_id ORDER BY s.id`));
  console.log(await q(`SELECT taken_at, equity, cash, open_positions, largest_position_pct, benchmark_spy FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 3`));
  console.log(await q(`SELECT version, active, change_summary FROM policies ORDER BY version`));
  console.log(await q(`SELECT action, applied_policy_version FROM inbound_emails`));
  console.log(await q(`SELECT (occurred_at AT TIME ZONE 'America/New_York')::date d, round(sum(total_usd)::numeric, 4) usd FROM cost_ledger GROUP BY 1 ORDER BY 1`));
  console.log(await q(`SELECT count(*) FROM news_items`), await q(`SELECT count(*) FROM job_runs`));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
