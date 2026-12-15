/**
 * Structured JSON logging with run_id propagation (§29.4, NFR-OBS-1) and secret redaction (INV-12).
 * Every line: { ts, level, event, run_id, job, ...fields }. Never a bare string.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface RunContext {
  runId: string;
  job: string;
}

const als = new AsyncLocalStorage<RunContext>();

export function withRunContext<T>(ctx: RunContext, fn: () => Promise<T>): Promise<T> {
  return als.run(ctx, fn);
}

export function currentRun(): RunContext | undefined {
  return als.getStore();
}

export function currentRunId(): string | null {
  return als.getStore()?.runId ?? null;
}

// Known secret shapes. Anything matching is replaced before output.
const SECRET_PATTERNS: RegExp[] = [
  /\b(PK|AK|CK)[A-Z0-9]{16,}\b/g, // Alpaca key ids
  /\bAIza[0-9A-Za-z_\-]{30,}\b/g, // Google API keys
  /\bre_[0-9A-Za-z_]{16,}\b/g, // Resend API keys
  /\bwhsec_[0-9A-Za-z+/=]{16,}\b/g, // Svix webhook secrets
  /postgres(?:ql)?:\/\/[^\s"']+/gi, // connection strings
  /\bBearer\s+[A-Za-z0-9._\-]{12,}/gi,
];

export function redact(input: string): string {
  let s = input;
  for (const p of SECRET_PATTERNS) s = s.replace(p, "[REDACTED]");
  // Also redact the literal values of configured secrets, whatever their shape.
  for (const name of ["ALPACA_SECRET_KEY", "ALPACA_KEY_ID", "GEMINI_API_KEY", "RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "CRON_SECRET", "ADMIN_TOKEN", "OPS_TOKEN", "DATABASE_URL"]) {
    const v = process.env[name];
    if (v && v.length >= 8) s = s.split(v).join(`[REDACTED:${name}]`);
  }
  return s;
}

type Level = "debug" | "info" | "warn" | "error";

function emit(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  if (level === "debug" && process.env.LOG_LEVEL !== "debug") return;
  if (process.env.NODE_ENV === "test" && level !== "error" && process.env.LOG_IN_TESTS !== "1") return;
  const ctx = als.getStore();
  const line = {
    ts: new Date().toISOString(),
    level,
    event,
    run_id: ctx?.runId ?? null,
    job: ctx?.job ?? null,
    ...fields,
  };
  let text: string;
  try {
    text = JSON.stringify(line, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : typeof v === "bigint" ? v.toString() : v));
  } catch {
    text = JSON.stringify({ ts: line.ts, level, event, run_id: line.run_id, note: "unserialisable fields" });
  }
  const out = redact(text);
  if (level === "error") console.error(out);
  else if (level === "warn") console.warn(out);
  else console.log(out);
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit("error", event, fields),
};
