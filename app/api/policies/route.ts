import { getDb } from "@/lib/db/client";
import { json, opsAuthorised } from "@/lib/http/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!opsAuthorised(req)) return json({ error: "unauthorised" }, 401);
  const db = await getDb();
  const rows = await db.query(`SELECT version, active, effective_from, derived_from, change_summary, source_email_id, params FROM policies ORDER BY version`);
  return json({ policies: rows });
}
