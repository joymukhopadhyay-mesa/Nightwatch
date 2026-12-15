/** POST: close every open position now (cancel legs, market sell). Also engages the kill switch so nothing re-enters. */
import { getDb } from "@/lib/db/client";
import { ports } from "@/lib/container";
import { adminAuthorised, json } from "@/lib/http/auth";
import { flattenAll } from "@/lib/services/lifecycle";
import { setKillSwitch } from "@/lib/services/ops";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!adminAuthorised(req)) return json({ error: "unauthorised" }, 401);
  const broker = ports().broker;
  if (!broker) return json({ ok: false, error: "broker unavailable" });
  const db = await getDb();
  await setKillSwitch(db, false, "operator flatten");
  return json({ ok: true, closed: await flattenAll(db, broker, "END_OF_PILOT") });
}
