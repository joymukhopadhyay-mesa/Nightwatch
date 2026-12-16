/**
 * Inbound directives (§25). The email is untrusted input end to end:
 * allowlist -> strip quoted history -> intent -> extract (model) -> VALIDATE (deterministic) -> apply / handshake / refuse.
 * The model proposes parameter changes; only the validator decides, and invariants are re-checked at activation.
 */
import type { Change } from "@/lib/policy/validator";
import { visibleText } from "@/lib/llm/guard";
import { createHash, randomInt } from "node:crypto";
import { now as clockNow } from "@/lib/clock";
import type { Db } from "@/lib/db/client";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { DIRECTIVE_SCHEMA, DEFAULT_POLICY } from "@/lib/policy/schema";
import { describeChange, validateDirective, type ValidationResult } from "@/lib/policy/validator";
import type { LlmPort, MailerPort, ReceivedEmail } from "@/lib/ports";
import { meterLlm, meterService } from "@/lib/services/costs";
import { activatePolicy, activePolicy, audit } from "@/lib/services/state";

export function stripQuoted(text: string): { top: string; quoted: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^On .{4,200}wrote:\s*$/.test(l) || /^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^From:\s.+/.test(l) && i > 0 && lines[i - 1]!.trim() === "" || /^>/.test(l)) {
      cut = i;
      break;
    }
  }
  return { top: lines.slice(0, cut).join("\n").trim().slice(0, 4000), quoted: lines.slice(cut).join("\n").trim().slice(0, 8000) };
}

/** Visible text only: hidden HTML (white-on-white, display:none, zero-size) is removed before anything reads it. */
export function htmlToText(html: string): string {
  return visibleText(html);
}

export function bareAddress(from: string): string {
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1]! : from).trim().toLowerCase();
}

export function schemaDescription(): string {
  return Object.entries(DIRECTIVE_SCHEMA).map(([k, s]) => `${k}: ${s.label} (${s.kind}${s.min !== undefined ? `, ${s.min}..${s.max}` : ""}${s.unit ? `, ${s.unit}` : ""})`).join("\n");
}

const TOKEN_RE = /\bNW-[A-Z0-9]{6}\b/;
export function newToken(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return `NW-${Array.from({ length: 6 }, () => A[randomInt(A.length)]).join("")}`;
}

export function composeAck(v: ValidationResult, ctx: { version: number | null; token: string | null; interpretation: string; superseded?: string[] }): { subject: string; text: string } {
  const parts: string[] = [];
  parts.push(`I read your instruction as: ${ctx.interpretation}`);
  if (v.applied.length) parts.push(`Applied now (policy v${ctx.version}):\n${v.applied.map((c) => `  - ${describeChange(c)}`).join("\n")}`);
  if (ctx.superseded?.length) parts.push(`This replaces an earlier instruction (the later one wins):\n${ctx.superseded.map((x) => `  - ${x}`).join("\n")}`);
  if (v.handshake.length)
    parts.push(`These would loosen limits beyond the committee's baseline, so they need confirmation:\n${v.handshake.map((c) => `  - ${describeChange(c)}`).join("\n")}\nReply with the code ${ctx.token} within 24 hours to confirm.`);
  if (v.refused.length) parts.push(`Not applied:\n${v.refused.map((r) => `  - ${r.reason}`).join("\n")}`);
  if (!v.applied.length && !v.handshake.length && !v.refused.length) parts.push("Nothing needed to change: the current policy already says this.");
  parts.push("Paper trading simulation. No real money. Not investment advice.");
  const subject = v.applied.length ? `Applied: policy v${ctx.version}` : v.handshake.length ? "Confirmation needed" : v.refused.length ? "Instruction not applied" : "No change needed";
  return { subject: `Nightwatch: ${subject}`, text: parts.join("\n\n") };
}

export interface InboundOutcome {
  emailId: string;
  action: string;
  policyVersion?: number | null;
  duplicate?: boolean;
}

async function reply(db: Db, mailer: MailerPort | null, inboundId: string, to: string, subject: string, text: string, inReplyTo: string | null, type: "ACK" | "ANSWER"): Promise<string | null> {
  const html = `<pre style="font-family:system-ui,sans-serif;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`;
  const row = await db.query<{ id: string }>(`INSERT INTO outbound_emails (type, to_address, subject, body_html, body_text, in_reply_to, related_inbound_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [type, to, subject, html, text, inReplyTo, inboundId, clockNow().toISOString()]);
  const id = row[0]!.id;
  if (!mailer) {
    await db.query(`UPDATE outbound_emails SET delivery_status = 'not_sent_no_mailer' WHERE id = $1`, [id]);
    return id;
  }
  try {
    const r = await mailer.send({ to, subject, html, text, inReplyTo: inReplyTo ?? undefined, idempotencyKey: `reply-${inboundId}` });
    await db.query(`UPDATE outbound_emails SET provider_id = $2, delivery_status = 'sent', sent_at = $3, attempts = 1 WHERE id = $1`, [id, r.providerId, clockNow().toISOString()]);
    await meterService(db, "RESEND", "send", 1, "email", { type: "outbound_email", id });
  } catch (e) {
    await db.query(`UPDATE outbound_emails SET delivery_status = 'failed', error = $2, attempts = 1 WHERE id = $1`, [id, e instanceof Error ? e.message : String(e)]);
  }
  return id;
}

/** Process one received email by provider id. Idempotent: a webhook retry or a poll overlap is a no-op. */
export async function processInbound(db: Db, ports: { mailer: MailerPort | null; llm: LlmPort | null }, emailId: string, opts: { signatureValid: boolean; prefetched?: ReceivedEmail | null } = { signatureValid: true }): Promise<InboundOutcome> {
  const seen = await db.query<{ action: string | null }>(`SELECT action FROM inbound_emails WHERE provider_message_id = $1`, [emailId]);
  if (seen.length) return { emailId, action: seen[0]!.action ?? "PENDING", duplicate: true };
  if (!ports.mailer) return { emailId, action: "MAILER_UNAVAILABLE" };
  // Resend webhooks carry metadata only: fetch the body by id.
  const mail = opts.prefetched ?? (await ports.mailer.getReceived(emailId));
  if (!mail) return { emailId, action: "NOT_FOUND" };
  const e = env();
  // The Resend account may receive mail for other projects: every inbound webhook sees every message.
  // Only mail addressed to this system's address is ours; anything else is not stored or acted on.
  if (!e.useFakes && !mail.to.map((t) => bareAddress(t)).includes(e.resend.systemAddress.toLowerCase())) return { emailId, action: "NOT_FOR_US" };
  const from = bareAddress(mail.from);
  const allowlisted = e.directiveAllowlist.map((a) => a.toLowerCase()).includes(from);
  // When an HTML part exists, read its VISIBLE text: a plain-text alternative can carry content the sender hid in HTML.
  const body = mail.html ? htmlToText(mail.html) : (mail.text ?? "");
  const { top, quoted } = stripQuoted(body);
  const received = new Date(mail.createdAt || clockNow().toISOString());
  const ins = await db.query<{ id: string }>(
    `INSERT INTO inbound_emails (provider_message_id, from_address, to_address, subject, body_text, body_html, quoted_text, message_id_header, received_at, signature_valid, sender_allowlisted, raw, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (provider_message_id) DO NOTHING RETURNING id`,
    [emailId, from, mail.to.join(", "), mail.subject, top, mail.html, quoted, mail.messageId, received.toISOString(), opts.signatureValid, allowlisted, JSON.stringify({ headers: mail.headers, attachments: mail.attachments }), clockNow().toISOString()],
  );
  if (!ins.length) return { emailId, action: "PENDING", duplicate: true };
  const id = ins[0]!.id;
  const finish = async (action: string, extra: { intent?: string; extracted?: unknown; validation?: unknown; token?: string | null; version?: number | null; ack?: string | null } = {}) => {
    await db.query(`UPDATE inbound_emails SET action = $2, intent = $3, extracted = $4, validation_result = $5, confirmation_token = $6, applied_policy_version = $7, ack_email_id = $8, processed_at = $9 WHERE id = $1`, [
      id, action, extra.intent ?? null, extra.extracted ? JSON.stringify(extra.extracted) : null, extra.validation ? JSON.stringify(extra.validation) : null, extra.token ?? null, extra.version ?? null, extra.ack ?? null, clockNow().toISOString(),
    ]);
    await audit(db, { actor: "DIRECTIVE", action: `INBOUND_${action}`, entityType: "inbound_email", entityId: id, after: { from, subject: mail.subject, version: extra.version ?? null } });
    return { emailId, action, policyVersion: extra.version ?? null };
  };

  // Non-allowlisted senders are logged and never answered (no confirmation that the address is live).
  if (!allowlisted) return finish("IGNORED_SENDER");
  if (!ports.llm) {
    await reply(db, ports.mailer, id, from, `Re: ${mail.subject}`, "I received your message but the language model is unavailable, so I cannot interpret instructions right now. Nothing was changed.", mail.messageId, "ACK");
    return finish("LOGGED", { intent: "UNKNOWN" });
  }

  const input = { from, subject: mail.subject, body: top };
  const pol = await activePolicy(db);

  // Handshake confirmation: a token issued earlier by this system, quoted back by the same sender within 24h.
  const tok = `${mail.subject} ${top}`.match(TOKEN_RE)?.[0];
  if (tok) {
    const pending = (await db.query<{ id: string; extracted: unknown; received_at: string }>(`SELECT id, extracted, received_at FROM inbound_emails WHERE confirmation_token = $1 AND from_address = $2 AND action = 'HANDSHAKE_REQUESTED'`, [tok, from]))[0];
    if (pending && clockNow().getTime() - new Date(pending.received_at).getTime() <= 24 * 3600_000) {
      const ex = (typeof pending.extracted === "string" ? JSON.parse(pending.extracted) : pending.extracted) as { changes: Record<string, unknown>; interpretation: string };
      const v = validateDirective({ changes: ex.changes }, { current: pol.params, baseline: DEFAULT_POLICY, confirmed: true, knownSources: await knownSources(db), knownSymbols: await knownSymbols(db) });
      let version: number | null = null;
      if (v.applied.length) version = await activatePolicy(db, { params: v.newParams, derivedFrom: pol.version, summary: `Confirmed by ${tok}: ${v.applied.map(describeChange).join("; ")}`, sourceEmailId: id, actor: "DIRECTIVE", at: clockNow() });
      await db.query(`UPDATE inbound_emails SET action = 'HANDSHAKE_CONFIRMED' WHERE id = $1`, [pending.id]);
      const ack = composeAck(v, { version, token: null, interpretation: ex.interpretation });
      const ackId = await reply(db, ports.mailer, id, from, ack.subject, ack.text, mail.messageId, "ACK");
      return finish(version ? "APPLIED" : "REFUSED", { intent: "DIRECTIVE", extracted: ex, validation: v, version, ack: ackId });
    }
  }

  const intent = await ports.llm.classifyIntent(input);
  await meterLlm(db, intent.usage, "classify_intent", { type: "inbound_email", id });
  if (intent.value.intent === "QUESTION") {
    const facts = await answerFacts(db);
    const ans = await ports.llm.phrase("ANSWER", facts, top);
    await meterLlm(db, ans.usage, "answer_question", { type: "inbound_email", id });
    const ackId = await reply(db, ports.mailer, id, from, `Re: ${mail.subject}`, `${ans.value}\n\nPaper trading simulation. No real money. Not investment advice.`, mail.messageId, "ANSWER");
    return finish("ANSWERED", { intent: "QUESTION", ack: ackId });
  }
  if (intent.value.intent !== "DIRECTIVE") return finish("LOGGED", { intent: intent.value.intent });

  const ex = await ports.llm.extractDirective(input, schemaDescription());
  await meterLlm(db, ex.usage, "extract_directive", { type: "inbound_email", id });
  if (ex.value.needs_clarification) {
    const ackId = await reply(db, ports.mailer, id, from, `Re: ${mail.subject}`, `${ex.value.clarifying_question ?? "Could you say exactly which limit to change and to what value?"}\n\nNothing has been changed yet.`, mail.messageId, "ACK");
    return finish("CLARIFY", { intent: "DIRECTIVE", extracted: ex.value, ack: ackId });
  }
  const v = validateDirective({ changes: ex.value.changes, forbidden: ex.value.forbidden }, { current: pol.params, baseline: DEFAULT_POLICY, knownSources: await knownSources(db), knownSymbols: await knownSymbols(db) });
  let version: number | null = null;
  if (v.applied.length) {
    try {
      version = await activatePolicy(db, { params: v.newParams, derivedFrom: pol.version, summary: v.applied.map(describeChange).join("; "), sourceEmailId: id, actor: "DIRECTIVE", at: clockNow() });
    } catch (err) {
      log.error("inbound.activation_refused", { error: err instanceof Error ? err.message : String(err) });
      v.refused.push({ param: "policy", requested: null, reason: "The change would break a fixed safety invariant, so it was not applied." });
      v.applied.length = 0;
    }
  }
  const token = v.handshake.length ? newToken() : null;
  const superseded = version ? await supersededBy(db, id, v.applied.map((c) => c.param)) : [];
  const ack = composeAck(v, { version, token, interpretation: ex.value.interpretation, superseded });
  const ackId = await reply(db, ports.mailer, id, from, ack.subject, ack.text, mail.messageId, "ACK");
  const action = version ? "APPLIED" : token ? "HANDSHAKE_REQUESTED" : v.refused.length ? "REFUSED" : "LOGGED";
  return finish(action, { intent: "DIRECTIVE", extracted: ex.value, validation: { outcome: v.outcome, applied: v.applied, handshake: v.handshake, refused: v.refused }, token, version, ack: ackId });
}

async function knownSources(db: Db): Promise<Set<string>> {
  return new Set((await db.query<{ name: string }>(`SELECT name FROM sources`)).map((r) => r.name));
}
async function knownSymbols(db: Db): Promise<Set<string>> {
  return new Set((await db.query<{ symbol: string }>(`SELECT symbol FROM assets`)).map((r) => r.symbol));
}

/** Facts for answering a question: from Postgres only. The model phrases; it may not add numbers. */
export async function answerFacts(db: Db): Promise<Record<string, unknown>> {
  const s = (await db.query<{ equity: number; cash: number; largest_position_pct: number; open_positions: number }>(`SELECT equity, cash, largest_position_pct, open_positions FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
  const t = (await db.query<{ n: number; open: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'OPEN')::int AS open FROM trades WHERE status NOT IN ('REJECTED','EXPIRED')`))[0];
  const pol = await activePolicy(db);
  return { equity: s?.equity ?? null, cash: s?.cash ?? null, largest_position_pct: s?.largest_position_pct ?? null, open_positions: t?.open ?? 0, trades_total: t?.n ?? 0, policy_version: pol.version, max_position_pct: pol.params.max_position_pct };
}

export async function runInboundPoll(db: Db, ports: { mailer: MailerPort | null; llm: LlmPort | null }, now: Date): Promise<{ fetched: number; processed: InboundOutcome[] }> {
  if (!ports.mailer) return { fetched: 0, processed: [] };
  const list = await ports.mailer.listReceived(new Date(now.getTime() - 48 * 3600_000));
  const out: InboundOutcome[] = [];
  const e = env();
  const ours = e.resend.systemAddress.toLowerCase();
  for (const m of list) {
    // Skip mail for other projects on the same Resend account without fetching it.
    if (!e.useFakes && m.to && !m.to.map((t) => bareAddress(t)).includes(ours)) continue;
    const r = await processInbound(db, ports, m.id, { signatureValid: true });
    if (!r.duplicate) out.push(r);
  }
  return { fetched: list.length, processed: out };
}

export function hashBody(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Earlier applied instructions (last 7 days) whose changes to the same limits this one overrides: named in the reply. */
async function supersededBy(db: Db, selfId: string, params: string[]): Promise<string[]> {
  if (!params.length) return [];
  const since = new Date(clockNow().getTime() - 7 * 86400_000).toISOString();
  const rows = await db.query<{ subject: string; received_at: string; validation_result: unknown }>(
    `SELECT subject, received_at, validation_result FROM inbound_emails WHERE action = 'APPLIED' AND id <> $1 AND received_at >= $2 ORDER BY received_at DESC`,
    [selfId, since],
  );
  const out: string[] = [];
  const left = new Set(params);
  for (const r of rows) {
    const vr = (typeof r.validation_result === "string" ? JSON.parse(r.validation_result) : r.validation_result) as { applied?: Change[] } | null;
    const hit = (vr?.applied ?? []).filter((c) => left.has(c.param));
    if (!hit.length) continue;
    const when = new Date(r.received_at);
    out.push(`"${r.subject || "(no subject)"}" received ${when.toISOString().slice(0, 16).replace("T", " ")} UTC, which set ${hit.map((c) => describeChange(c)).join("; ")}`);
    hit.forEach((c) => left.delete(c.param));
    if (!left.size) break;
  }
  return out;
}
