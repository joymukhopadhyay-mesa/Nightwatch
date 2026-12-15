import { getDb } from "@/lib/db/client";
import { json, opsAuthorised } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!opsAuthorised(req)) return json({ error: "unauthorised" }, 401);
  const db = await getDb();
  const rows = await db.query(`SELECT id, news_id, symbol, score, decision, reject_reason, policy_version, created_at, score_breakdown, gate_summary, sizing FROM candidates ORDER BY created_at DESC LIMIT 300`);
  return json({ candidates: rows });
}
