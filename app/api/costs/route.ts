import { getDb } from "@/lib/db/client";
import { json, opsAuthorised } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!opsAuthorised(req)) return json({ error: "unauthorised" }, 401);
  const db = await getDb();
  const rows = await db.query(
    `SELECT (occurred_at AT TIME ZONE 'America/New_York')::date AS day, service, COALESCE(model,'') AS model, sum(total_usd)::float AS usd, sum(units)::float AS units
       FROM cost_ledger GROUP BY 1,2,3 ORDER BY 1,2,3`,
  );
  return json({ costs: rows });
}
