/**
 * Analysis (§16): classify NEW items with the fast model in small batches. The model returns a CLASSIFICATION only --
 * event type, direction, confidence, rationale. It never returns a quantity, a price or a decision.
 * Bearish items on held symbols are additionally checked against the open thesis' invalidation condition.
 */
import { looksInjected } from "@/lib/llm/guard";
import type { Db } from "@/lib/db/client";
import { isEventType } from "@/lib/decision/taxonomy";
import { log } from "@/lib/log";
import type { ClassifyInput, LlmPort } from "@/lib/ports";
import { isMacroDay } from "@/lib/sources/macro";
import { meterLlm } from "@/lib/services/costs";
import { riskEvent } from "@/lib/services/state";
import { zonedDate, ET } from "@/lib/time";

const BATCH = 8;
// Live intake in market hours outran 40 items per 10-minute run (16 Dec: ~100 waiting, an hour behind). Three batches
// run at a time, newest news first, and no new round starts after the time budget, so a run ends well inside the
// 300 s function limit and whatever is left is picked up by the next run.
const MAX_PER_RUN = 120;
const PARALLEL = 3;
const TIME_BUDGET_MS = 150_000;
const clamp01 = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const DIRECTIONS = new Set(["BULLISH", "BEARISH", "NEUTRAL", "UNCLEAR"]);
const MAGS = new Set(["NEGLIGIBLE", "SMALL", "MODERATE", "LARGE"]);

export interface AnalyseResult {
  classified: number;
  failed: number;
  thesisChecks: number;
  skipped?: string;
}

export async function runAnalyse(db: Db, llm: LlmPort | null, now: Date): Promise<AnalyseResult> {
  if (!llm) return { classified: 0, failed: 0, thesisChecks: 0, skipped: "LLM_UNAVAILABLE" };
  const model: LlmPort = llm;
  const items = await db.query<{ id: string; headline: string; body_excerpt: string | null; published_at: string; symbols: string[]; source_name: string; tier: string; company: string | null; sector: string | null }>(
    `SELECT n.id, n.headline, n.body_excerpt, n.published_at, n.symbols, s.name AS source_name, s.tier, a.name AS company, a.sector
       FROM news_items n JOIN sources s ON s.id = n.source_id LEFT JOIN assets a ON a.symbol = n.symbols[1]
      WHERE n.status = 'NEW' AND n.duplicate_of IS NULL ORDER BY n.published_at DESC LIMIT $1`,
    [MAX_PER_RUN],
  );
  const res: AnalyseResult = { classified: 0, failed: 0, thesisChecks: 0 };
  const macro = isMacroDay(zonedDate(now, ET));
  const batches: (typeof items)[] = [];
  for (let i = 0; i < items.length; i += BATCH) batches.push(items.slice(i, i + BATCH));
  const started = Date.now();
  for (let r = 0; r < batches.length; r += PARALLEL) {
    if (r > 0 && Date.now() - started > TIME_BUDGET_MS) break;
    await Promise.all(batches.slice(r, r + PARALLEL).map((batch) => classifyOne(batch)));
  }
  return res;

  async function classifyOne(batch: typeof items): Promise<void> {
    const inputs: ClassifyInput[] = batch.map((b) => ({
      id: b.id, symbol: b.symbols[0] ?? "", company: b.company ?? b.symbols[0] ?? "", sector: b.sector ?? "Unknown", headline: b.headline, body: b.body_excerpt ?? "",
      publishedAt: new Date(b.published_at).toISOString(), ageMinutes: Math.max(0, Math.round((now.getTime() - new Date(b.published_at).getTime()) / 60000)), sourceName: b.source_name, sourceTier: b.tier, macroDay: macro,
    }));
    try {
      const out = await model.classifyBatch(inputs);
      await meterLlm(db, out.usage, "classify", { type: "news_batch", id: null });
      const perItem = { ...out.usage, tokensIn: Math.round(out.usage.tokensIn / batch.length), tokensOut: Math.round(out.usage.tokensOut / batch.length) };
      for (const b of batch) {
        const c = out.value.find((x) => x.id === b.id);
        if (!c) {
          res.failed++;
          continue;
        }
        // Deterministic injection guard, independent of the model (§33.4): embedded instructions can never be actionable.
        if (looksInjected(`${b.headline}\n${b.body_excerpt ?? ""}`)) {
          c.event_type = "OTHER";
          c.direction = "NEUTRAL";
          c.confidence = Math.min(0.2, Number(c.confidence) || 0);
          c.materiality = 0;
          c.is_company_specific = false;
          c.rationale = `Embedded instructions detected in the item; treated as not material and ignored. ${String(c.rationale ?? "")}`.trim();
        }
        // Defensive normalisation: anything outside the closed vocabularies degrades to the safest value.
        const event = isEventType(c.event_type) ? c.event_type : "OTHER";
        const direction = DIRECTIONS.has(c.direction) ? c.direction : "UNCLEAR";
        const mag = MAGS.has(c.magnitude_band) ? c.magnitude_band : "NEGLIGIBLE";
        const primary = b.symbols.includes(c.primary_symbol) ? c.primary_symbol : (b.symbols[0] ?? null);
        await db.query(
          `INSERT INTO news_analysis (news_id, event_type, direction, confidence, magnitude_band, materiality, primary_symbol, is_company_specific, already_priced_in, rationale, thesis_risk, invalidation_condition, model, prompt_version, tokens_in, tokens_out, latency_ms, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (news_id, prompt_version) DO NOTHING`,
          [b.id, event, direction, clamp01(c.confidence), mag, clamp01(c.materiality), primary, c.is_company_specific === true, c.already_priced_in === true,
            String(c.rationale ?? "").slice(0, 1200) || "No rationale returned.", String(c.thesis_risk ?? "").slice(0, 600), String(c.invalidation_condition ?? "").slice(0, 600),
            perItem.model, out.promptVersion, perItem.tokensIn, perItem.tokensOut, perItem.latencyMs, now.toISOString()],
        );
        await db.query(`UPDATE news_items SET status = 'ANALYSED' WHERE id = $1`, [b.id]);
        res.classified++;
        if (direction === "BEARISH" && primary) res.thesisChecks += await thesisCheck(db, model, b.id, primary, b.headline, b.body_excerpt ?? "");
      }
    } catch (e) {
      res.failed += batch.length;
      log.warn("analyse.batch_failed", { error: e instanceof Error ? e.message : String(e), size: batch.length });
    }
  }
}

/** A bearish item on a held symbol: ask whether it meets the open thesis' stated invalidation condition (§22.2). */
async function thesisCheck(db: Db, llm: LlmPort, newsId: string, symbol: string, headline: string, body: string): Promise<number> {
  const open = await db.query<{ id: string; thesis: string; invalidation_condition: string | null; policy_version: number }>(`SELECT id, thesis, invalidation_condition, policy_version FROM trades WHERE symbol = $1 AND status = 'OPEN'`, [symbol]);
  for (const t of open) {
    try {
      const r = await llm.checkInvalidation({ symbol, thesis: t.thesis, invalidationCondition: t.invalidation_condition ?? "", newHeadline: headline, newBody: body });
      await meterLlm(db, r.usage, "thesis_check", { type: "trade", id: t.id });
      await riskEvent(db, { rule: "THESIS_CHECK", passed: !r.value.contradicts, computed: { news_id: newsId, contradicts: r.value.contradicts, confidence: r.value.confidence, reason: r.value.reason }, symbol, tradeId: t.id, policyVersion: t.policy_version });
    } catch (e) {
      log.warn("analyse.thesis_check_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return open.length;
}
