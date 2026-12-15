/**
 * Gemini adapter (ADR-003, §16.5). Schema-constrained JSON (responseMimeType + responseSchema), tiered models,
 * one repair attempt on invalid output then discard -- never a partial parse, never a default guess.
 * Token usage is returned for metering. No tools are bound to any call.
 */
import { z } from "zod";
import { EVENT_TYPES } from "@/lib/decision/taxonomy";
import {
  CLASSIFY_SCHEMA, CLASSIFY_SYSTEM, DIRECTIVE_SCHEMA_JSON, DIRECTIVE_SYSTEM, INTENT_SCHEMA, INTENT_SYSTEM, INVALIDATE_SCHEMA, INVALIDATE_SYSTEM,
  PHRASE_SCHEMA, PHRASE_SYSTEM, PROMPT_VERSIONS, RESOLVE_SCHEMA, RESOLVE_SYSTEM, wrapUntrusted,
} from "@/lib/llm/prompts";
import type { Classification, ClassifyInput, DirectiveExtraction, EmailIntentInput, InvalidationCheckInput, LlmPort, LlmResult, LlmUsage } from "@/lib/ports";

export class LlmError extends Error {
  constructor(message: string, readonly code: "PARSE_FAILED" | "RATE_LIMITED" | "UNAVAILABLE" | "BAD_REQUEST") {
    super(message);
    this.name = "LlmError";
  }
}

/** Convert a JSON-schema-ish object to Gemini's OpenAPI subset (uppercase types). */
export function toGeminiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  if (!s || typeof s !== "object") return s;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (k === "type" && typeof v === "string") out.type = v.toUpperCase();
    else if (k === "maxLength" || k === "minimum" || k === "maximum" || k === "maxItems" || k === "description") continue;
    else out[k] = toGeminiSchema(v);
  }
  return out;
}

const ClassificationZ = z.object({
  id: z.string(),
  event_type: z.enum(EVENT_TYPES),
  direction: z.enum(["BULLISH", "BEARISH", "NEUTRAL", "UNCLEAR"]),
  confidence: z.number().min(0).max(1),
  magnitude_band: z.enum(["NEGLIGIBLE", "SMALL", "MODERATE", "LARGE"]),
  materiality: z.number().min(0).max(1),
  primary_symbol: z.string(),
  secondary_symbols: z.array(z.string()).max(5).optional(),
  is_company_specific: z.boolean(),
  rationale: z.string().min(1).max(1200),
  thesis_risk: z.string().max(600),
  invalidation_condition: z.string().max(600),
  already_priced_in: z.boolean(),
});

export interface GeminiConfig {
  apiKey: string;
  modelFast: string;
  modelStrong: string;
  timeoutMs?: number;
}

export class GeminiLlm implements LlmPort {
  readonly mode = "real" as const;
  private lastCall = 0;
  constructor(private cfg: GeminiConfig) {}

  private async generate(model: string, system: string, user: string, schema: unknown, temperature: number): Promise<{ json: unknown; usage: LlmUsage }> {
    // Simple token bucket: at most ~1 request/second; jittered backoff on 429.
    const gap = Date.now() - this.lastCall;
    if (gap < 1000) await new Promise((r) => setTimeout(r, 1000 - gap));
    let attempt = 0;
    for (;;) {
      this.lastCall = Date.now();
      const t0 = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs ?? 25_000);
      let res: Response;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json", "x-goog-api-key": this.cfg.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: user }] }],
            generationConfig: { temperature, responseMimeType: "application/json", responseSchema: toGeminiSchema(schema) },
          }),
        });
      } catch (e) {
        throw new LlmError(`gemini unreachable: ${(e as Error).message}`, "UNAVAILABLE");
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 429 && attempt < 2) {
        attempt++;
        await new Promise((r) => setTimeout(r, 1500 * attempt + Math.random() * 500));
        continue;
      }
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) throw new LlmError(`gemini ${res.status}: ${JSON.stringify(body)?.slice(0, 300)}`, res.status === 429 ? "RATE_LIMITED" : res.status >= 500 ? "UNAVAILABLE" : "BAD_REQUEST");
      const cand = (body?.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined)?.[0];
      const text = cand?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      const um = (body?.usageMetadata ?? {}) as { promptTokenCount?: number; candidatesTokenCount?: number };
      const usage: LlmUsage = { model, tokensIn: um.promptTokenCount ?? 0, tokensOut: um.candidatesTokenCount ?? 0, latencyMs: Date.now() - t0 };
      try {
        return { json: JSON.parse(text), usage };
      } catch {
        throw Object.assign(new LlmError("invalid JSON from model", "PARSE_FAILED"), { usage, text });
      }
    }
  }

  /** Call, validate; on failure retry ONCE with the validation error appended; then give up (caller discards). */
  private async structured<T>(model: string, system: string, user: string, schema: unknown, temperature: number, validate: (j: unknown) => T): Promise<{ value: T; usage: LlmUsage }> {
    let usageTotal: LlmUsage = { model, tokensIn: 0, tokensOut: 0, latencyMs: 0 };
    const add = (u: LlmUsage) => (usageTotal = { model, tokensIn: usageTotal.tokensIn + u.tokensIn, tokensOut: usageTotal.tokensOut + u.tokensOut, latencyMs: usageTotal.latencyMs + u.latencyMs });
    let lastErr = "";
    for (let i = 0; i < 2; i++) {
      const prompt = i === 0 ? user : `${user}\n\nYour previous output was invalid: ${lastErr}\nReturn ONLY valid JSON matching the schema.`;
      try {
        const { json, usage } = await this.generate(model, system, prompt, schema, temperature);
        add(usage);
        return { value: validate(json), usage: usageTotal };
      } catch (e) {
        const u = (e as { usage?: LlmUsage }).usage;
        if (u) add(u);
        if (e instanceof LlmError && e.code !== "PARSE_FAILED") throw e;
        lastErr = (e as Error).message.slice(0, 300);
      }
    }
    throw Object.assign(new LlmError(`MODEL_PARSE_FAILED: ${lastErr}`, "PARSE_FAILED"), { usage: usageTotal });
  }

  async classifyBatch(items: ClassifyInput[]): Promise<LlmResult<Classification[]>> {
    const user = items
      .map((it) =>
        [
          `ARTICLE id=${it.id}`,
          `CONTEXT (trusted, system-generated): symbol: ${it.symbol} company: ${it.company} sector: ${it.sector} published: ${it.publishedAt} age_minutes: ${Math.round(it.ageMinutes)} source: ${it.sourceName} source_tier: ${it.sourceTier} macro_day: ${it.macroDay}`,
          wrapUntrusted("ARTICLE", `${it.headline}\n${it.body.slice(0, 4800)}`),
        ].join("\n"),
      )
      .join("\n\n");
    const { value, usage } = await this.structured(this.cfg.modelFast, CLASSIFY_SYSTEM, user, CLASSIFY_SCHEMA, 0.1, (j) => {
      const results = z.object({ results: z.array(z.unknown()) }).parse(j).results;
      // Per-item validation: a bad item is dropped (and later discarded as MODEL_PARSE_FAILED), never guessed.
      return results.flatMap((r) => {
        const p = ClassificationZ.safeParse(r);
        return p.success ? [p.data as Classification] : [];
      });
    });
    return { value, usage, promptVersion: PROMPT_VERSIONS.CLASSIFY };
  }

  async resolveTickers(headline: string, body: string): Promise<LlmResult<string[]>> {
    const { value, usage } = await this.structured(this.cfg.modelFast, RESOLVE_SYSTEM, wrapUntrusted("ARTICLE", `${headline}\n${body.slice(0, 2000)}`), RESOLVE_SCHEMA, 0, (j) =>
      z.object({ tickers: z.array(z.string()).max(5) }).parse(j).tickers.map((t) => t.toUpperCase().trim()),
    );
    return { value, usage, promptVersion: PROMPT_VERSIONS.RESOLVE };
  }

  async checkInvalidation(i: InvalidationCheckInput): Promise<LlmResult<{ contradicts: boolean; confidence: number; reason: string }>> {
    const user = `EXISTING THESIS (trusted): ${i.symbol}: ${i.thesis}\nINVALIDATION CONDITION (trusted): ${i.invalidationCondition}\n${wrapUntrusted("NEW ITEM", `${i.newHeadline}\n${i.newBody.slice(0, 2000)}`)}`;
    const { value, usage } = await this.structured(this.cfg.modelStrong, INVALIDATE_SYSTEM, user, INVALIDATE_SCHEMA, 0, (j) =>
      z.object({ contradicts: z.boolean(), confidence: z.number().min(0).max(1), reason: z.string().max(500) }).parse(j),
    );
    return { value, usage, promptVersion: PROMPT_VERSIONS.INVALIDATE };
  }

  async classifyIntent(i: EmailIntentInput): Promise<LlmResult<{ intent: "DIRECTIVE" | "QUESTION" | "INFORMATIONAL" | "UNKNOWN"; confidence: number }>> {
    const { value, usage } = await this.structured(this.cfg.modelStrong, INTENT_SYSTEM, wrapUntrusted("EMAIL", `Subject: ${i.subject}\n\n${i.body.slice(0, 4000)}`), INTENT_SCHEMA, 0, (j) =>
      z.object({ intent: z.enum(["DIRECTIVE", "QUESTION", "INFORMATIONAL", "UNKNOWN"]), confidence: z.number().min(0).max(1) }).parse(j),
    );
    return { value, usage, promptVersion: PROMPT_VERSIONS.INTENT };
  }

  async extractDirective(i: EmailIntentInput, schemaDescription: string): Promise<LlmResult<DirectiveExtraction>> {
    const { value, usage } = await this.structured(this.cfg.modelStrong, DIRECTIVE_SYSTEM + schemaDescription, wrapUntrusted("EMAIL", `Subject: ${i.subject}\n\n${i.body.slice(0, 4000)}`), DIRECTIVE_SCHEMA_JSON, 0, (j) => {
      const p = z
        .object({
          changes: z.record(z.string(), z.unknown()).default({}),
          forbidden: z.array(z.string()).default([]),
          interpretation: z.string().max(600),
          needs_clarification: z.boolean(),
          clarifying_question: z.string().max(600).nullable().optional(),
          confirmation_token: z.string().max(40).nullable().optional(),
        })
        .parse(j);
      return { ...p, clarifying_question: p.clarifying_question || null, confirmation_token: p.confirmation_token || null };
    });
    return { value, usage, promptVersion: PROMPT_VERSIONS.DIRECTIVE };
  }

  async phrase(kind: "VERDICT" | "ANSWER" | "SUMMARY", facts: Record<string, unknown>, question?: string): Promise<LlmResult<string>> {
    const user = `FACTS (trusted, from the database): ${JSON.stringify(facts)}${question ? `\n${wrapUntrusted("QUESTION", question)}` : ""}`;
    const model = kind === "VERDICT" ? this.cfg.modelFast : this.cfg.modelStrong;
    const { value, usage } = await this.structured(model, PHRASE_SYSTEM[kind], user, PHRASE_SCHEMA, kind === "VERDICT" ? 0.4 : 0.3, (j) => z.object({ text: z.string().min(1).max(1500) }).parse(j).text);
    return { value, usage, promptVersion: PROMPT_VERSIONS[kind] };
  }
}
