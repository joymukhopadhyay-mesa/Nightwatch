import { getDb } from "@/lib/db/client";
import { json } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const db = await getDb();
  const rows = await db.query(
    `SELECT s.id, s.name, s.kind, s.tier, s.enabled, s.suspended_at, s.suspend_reason, s.last_success_at, s.consecutive_failures, r.alpha, r.beta, r.score, r.observations
       FROM sources s JOIN source_reliability r ON r.source_id = s.id ORDER BY s.id`,
  );
  return json({ sources: rows });
}
