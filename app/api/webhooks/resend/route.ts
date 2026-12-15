/**
 * Resend webhook. Svix signature verified over the RAW body before anything is parsed.
 * email.received carries metadata only: the body is fetched by email_id inside processInbound.
 */
import { getDb } from "@/lib/db/client";
import { ports } from "@/lib/container";
import { env } from "@/lib/env";
import { verifySvixSignature } from "@/lib/email/resend";
import { json } from "@/lib/http/auth";
import { log, withRunContext } from "@/lib/log";
import { processInbound } from "@/lib/services/inbound";
import { randomUUID } from "node:crypto";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const raw = await req.text();
  const secret = env().resend.webhookSecret;
  if (!secret) return json({ error: "webhook secret not configured" }, 401);
  const ok = verifySvixSignature(raw, { id: req.headers.get("svix-id"), timestamp: req.headers.get("svix-timestamp"), signature: req.headers.get("svix-signature") }, secret);
  if (!ok) return json({ error: "invalid signature" }, 401);
  let evt: { type?: string; data?: Record<string, unknown> };
  try {
    evt = JSON.parse(raw);
  } catch {
    return json({ ok: true, ignored: "unparseable" });
  }
  const db = await getDb();
  const data = evt.data ?? {};
  return withRunContext({ runId: randomUUID(), job: "webhook-resend" }, async () => {
    if (evt.type === "email.received") {
      const id = String(data.email_id ?? data.id ?? "");
      if (!id) return json({ ok: true, ignored: "no email_id" });
      const r = await processInbound(db, ports(), id, { signatureValid: true });
      return json({ ok: true, ...r });
    }
    if (typeof evt.type === "string" && evt.type.startsWith("email.")) {
      const pid = String(data.email_id ?? data.id ?? "");
      const status = evt.type.slice(6); // sent|delivered|bounced|complained|delivery_delayed
      if (pid) await db.query(`UPDATE outbound_emails SET delivery_status = $2 WHERE provider_id = $1`, [pid, status]);
      log.info("webhook.delivery", { status });
      return json({ ok: true });
    }
    return json({ ok: true, ignored: evt.type ?? "unknown" });
  });
}
