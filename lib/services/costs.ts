/** Cost metering (§27). Every model call and billable action writes a cost_ledger row with the price frozen at consumption. */
import type { Queryable } from "@/lib/db/client";
import { now } from "@/lib/clock";
import { currentRunId, log } from "@/lib/log";
import type { LlmUsage } from "@/lib/ports";

export async function meterLlm(q: Queryable, usage: LlmUsage, operation: string, ref?: { type: string; id: string | null }): Promise<number> {
  try {
    const p = (await q.query<{ input_per_mtok_usd: number; output_per_mtok_usd: number }>(`SELECT input_per_mtok_usd, output_per_mtok_usd FROM model_pricing WHERE model = $1`, [usage.model]))[0];
    // Unknown model: price at the strong-model rate so cost is over- rather than under-reported.
    const inP = (p?.input_per_mtok_usd ?? 1.25) / 1e6;
    const outP = (p?.output_per_mtok_usd ?? 10) / 1e6;
    const run = currentRunId();
    await q.query(
      `INSERT INTO cost_ledger (service, operation, model, units, unit_type, unit_price_usd, total_usd, ref_type, ref_id, run_id, occurred_at) VALUES
       ('GEMINI',$1,$2,$3,'input_tokens',$4,$5,$8,$9,$10,$12), ('GEMINI',$1,$2,$6,'output_tokens',$7,$11,$8,$9,$10,$12)`,
      [operation, usage.model, usage.tokensIn, inP, usage.tokensIn * inP, usage.tokensOut, outP, ref?.type ?? null, ref?.id ?? null, run, usage.tokensOut * outP, now().toISOString()],
    );
    return usage.tokensIn * inP + usage.tokensOut * outP;
  } catch (e) {
    log.warn("cost.meter_failed", { error: e instanceof Error ? e.message : String(e) });
    return 0;
  }
}

export async function meterService(q: Queryable, service: "RESEND" | "VERCEL" | "NEON" | "ALPACA" | "SCHEDULER", operation: string, units: number, unitType: string, ref?: { type: string; id: string | null }): Promise<void> {
  try {
    const p = (await q.query<{ unit_price_usd: number }>(`SELECT unit_price_usd FROM service_pricing WHERE service = $1 AND unit_type = $2`, [service, unitType]))[0];
    const price = p?.unit_price_usd ?? 0;
    await q.query(`INSERT INTO cost_ledger (service, operation, units, unit_type, unit_price_usd, total_usd, ref_type, ref_id, run_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [service, operation, units, unitType, price, units * price, ref?.type ?? null, ref?.id ?? null, currentRunId(), now().toISOString()]);
  } catch (e) {
    log.warn("cost.meter_failed", { error: e instanceof Error ? e.message : String(e) });
  }
}
