/**
 * Fake mode only: drop an email into the fake inbox and process it exactly as the webhook would.
 * POST {"from": "...", "subject": "...", "text": "..."}. 404 whenever a real mailer is configured.
 */
import { getDb } from "@/lib/db/client";
import { ports } from "@/lib/container";
import { FakeMailer } from "@/lib/email/fake";
import { json } from "@/lib/http/auth";
import { processInbound } from "@/lib/services/inbound";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const p = ports();
  if (!(p.mailer instanceof FakeMailer)) return json({ error: "not found" }, 404);
  const b = (await req.json().catch(() => ({}))) as { from?: string; subject?: string; text?: string };
  const { id } = p.mailer.deliver({ from: String(b.from ?? ""), subject: String(b.subject ?? ""), text: String(b.text ?? "") });
  return json(await processInbound(await getDb(), p, id, { signatureValid: true }));
}
