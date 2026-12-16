/**
 * Resend adapter, both directions (ADR-004).
 * Inbound: the email.received webhook carries METADATA ONLY -- body/headers are fetched with
 * GET /emails/receiving/{email_id}. Outbound recipients are constrained to an allowlist in code (§34.1).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { MailerPort, OutboundMessage, ReceivedEmail } from "@/lib/ports";

const API = "https://api.resend.com";

export interface ResendConfig {
  apiKey: string;
  from: string;
  allowedRecipients: string[];
}

export class MailerError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = "MailerError";
  }
}

export class ResendMailer implements MailerPort {
  readonly mode = "real" as const;
  constructor(private cfg: ResendConfig) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.cfg.apiKey}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
      cache: "no-store",
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new MailerError(`resend ${res.status} ${path}: ${JSON.stringify(body)?.slice(0, 200)}`, res.status);
    return body as T;
  }

  async send(msg: OutboundMessage): Promise<{ providerId: string }> {
    const to = msg.to.trim().toLowerCase();
    if (!this.cfg.allowedRecipients.includes(to)) throw new MailerError(`recipient ${to} is not on the outbound allowlist`, null);
    const headers: Record<string, string> = {};
    if (msg.inReplyTo) headers["In-Reply-To"] = msg.inReplyTo;
    if (msg.references ?? msg.inReplyTo) headers["References"] = (msg.references ?? msg.inReplyTo)!;
    const r = await this.call<{ id: string }>("/emails", {
      method: "POST",
      headers: msg.idempotencyKey ? { "Idempotency-Key": msg.idempotencyKey.slice(0, 256) } : {},
      body: JSON.stringify({ from: this.cfg.from, to: [to], subject: msg.subject, html: msg.html, text: msg.text, headers }),
    });
    return { providerId: r.id };
  }

  async getReceived(emailId: string): Promise<ReceivedEmail | null> {
    try {
      const e = await this.call<Record<string, unknown>>(`/emails/receiving/${encodeURIComponent(emailId)}`);
      return mapReceived(e);
    } catch (err) {
      if (err instanceof MailerError && err.status === 404) return null;
      throw err;
    }
  }

  async listReceived(since: Date): Promise<{ id: string; createdAt: string; to?: string[] }[]> {
    const out: { id: string; createdAt: string; to?: string[] }[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ limit: "100", start_date: since.toISOString() });
      if (after) q.set("after", after);
      const r = await this.call<{ data: { id: string; created_at: string; to?: string[] }[]; has_more: boolean }>(`/emails/receiving?${q}`);
      for (const d of r.data) out.push({ id: d.id, createdAt: d.created_at, to: Array.isArray(d.to) ? d.to : undefined });
      if (!r.has_more || r.data.length === 0) break;
      after = r.data[r.data.length - 1]!.id;
    }
    return out;
  }
}

export function mapReceived(e: Record<string, unknown>): ReceivedEmail {
  const headers = (e.headers && typeof e.headers === "object" ? e.headers : {}) as Record<string, string>;
  return {
    id: String(e.id),
    from: String(e.from ?? ""),
    to: Array.isArray(e.to) ? (e.to as string[]) : [String(e.to ?? "")],
    subject: String(e.subject ?? ""),
    text: (e.text as string) ?? null,
    html: (e.html as string) ?? null,
    messageId: (e.message_id as string) ?? headers["message-id"] ?? null,
    createdAt: String(e.created_at ?? new Date().toISOString()),
    headers: { ...headers, ...(e.authentication ? { "x-nw-authentication": JSON.stringify(e.authentication) } : {}) },
    attachments: Array.isArray(e.attachments) ? (e.attachments as Record<string, unknown>[]).map((a) => ({ filename: String(a.filename), contentType: String(a.content_type), size: Number(a.size ?? 0) })) : [],
    raw: e,
  };
}

/**
 * Svix webhook verification (Resend signs webhooks with Svix).
 * signed content = `${svix-id}.${svix-timestamp}.${rawBody}`; key = base64-decoded secret after "whsec_";
 * HMAC-SHA256, base64; header "svix-signature" holds space-separated "v1,<sig>" entries. 5-minute tolerance.
 */
export function verifySvixSignature(rawBody: string, headers: { id: string | null; timestamp: string | null; signature: string | null }, secret: string, nowMs = Date.now()): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = createHmac("sha256", key).update(`${headers.id}.${headers.timestamp}.${rawBody}`).digest();
  for (const part of headers.signature.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    const got = Buffer.from(sig, "base64");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return true;
  }
  return false;
}

export function signSvix(rawBody: string, id: string, timestamp: string, secret: string): string {
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64")}`;
}
