/** POST {"enabled": false, "reason": "..."} halts new entries immediately (exits and reconciliation keep running). */
import { getDb } from "@/lib/db/client";
import { adminAuthorised, json } from "@/lib/http/auth";
import { setKillSwitch } from "@/lib/services/ops";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!adminAuthorised(req)) return json({ error: "unauthorised" }, 401);
  const body = (await req.json().catch(() => ({}))) as { enabled?: boolean; reason?: string };
  const enabled = body.enabled === true;
  await setKillSwitch(await getDb(), enabled, String(body.reason ?? "operator kill switch").slice(0, 300));
  return json({ ok: true, trading_enabled: enabled });
}
