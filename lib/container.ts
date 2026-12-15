/**
 * Dependency container. Selects real vs fake adapters per port (USE_FAKES=true by default).
 * A port whose key is missing (with USE_FAKES=false) resolves to null: that feature degrades, nothing crashes.
 * Real orders additionally require a durable system of record (Neon): ADR-007 -- no broker side effects
 * against an in-memory database.
 */
import { AlpacaBroker } from "@/lib/broker/alpaca";
import { FakeBroker, type FakeBrokerHydration } from "@/lib/broker/fake";
import { getDb } from "@/lib/db/client";
import { FakeMailer } from "@/lib/email/fake";
import { ResendMailer } from "@/lib/email/resend";
import { env } from "@/lib/env";
import { FakeLlm } from "@/lib/llm/fake";
import { GeminiLlm } from "@/lib/llm/gemini";
import type { BrokerPort, LlmPort, MailerPort, NewsPort } from "@/lib/ports";
import { FakeNews } from "@/lib/sources/fake";
import { now } from "@/lib/clock";
import { zonedDate, ET } from "@/lib/time";
import { RealNews } from "@/lib/sources/real";

export interface Ports {
  broker: BrokerPort | null;
  news: NewsPort;
  llm: LlmPort | null;
  mailer: MailerPort | null;
}

type G = typeof globalThis & { __nwPorts?: Ports };
const g = globalThis as G;

async function hydrateFakeBroker(): Promise<FakeBrokerHydration | null> {
  const db = await getDb();
  const snap = (await db.query<{ cash: number; equity: number }>(`SELECT cash, equity FROM portfolio_snapshots ORDER BY taken_at DESC LIMIT 1`))[0];
  if (!snap) return null;
  // Session P&L base = equity at the last snapshot before today's open (what Alpaca reports as last_equity).
  const today = zonedDate(now(), ET);
  const lastClose = (await db.query<{ equity: number }>(
    `SELECT equity FROM portfolio_snapshots WHERE taken_at < COALESCE((SELECT open_at FROM market_calendar WHERE session_date = $1::date), now()) ORDER BY taken_at DESC LIMIT 1`,
    [today],
  ))[0];
  const open = await db.query<{ symbol: string; qty: number; entry_price: number; take_profit_price: number | null; stop_loss_price: number | null; client_order_id: string }>(
    `SELECT t.symbol, t.qty, t.entry_price, t.take_profit_price, t.stop_loss_price, o.client_order_id
       FROM trades t JOIN orders o ON o.id = t.entry_order_id WHERE t.status = 'OPEN'`,
  );
  return {
    cash: snap.cash,
    lastEquity: lastClose?.equity ?? snap.equity,
    positions: open.map((p) => ({ symbol: p.symbol, qty: p.qty, avgEntry: p.entry_price, takeProfit: p.take_profit_price, stopLoss: p.stop_loss_price, parentClientId: p.client_order_id })),
  };
}

function build(): Ports {
  const e = env();
  if (e.useFakes) {
    return {
      broker: new FakeBroker(e.pilot.initialCapital, hydrateFakeBroker),
      news: new FakeNews(),
      llm: new FakeLlm(),
      mailer: new FakeMailer(),
    };
  }
  const brokerAllowed = e.modes.broker === "real" && e.modes.db === "neon";
  return {
    broker: brokerAllowed ? new AlpacaBroker({ baseUrl: e.alpaca.baseUrl, dataUrl: e.alpaca.dataUrl, keyId: e.alpaca.keyId, secretKey: e.alpaca.secretKey, feed: e.alpaca.feed, volumeScale: process.env.ALPACA_VOLUME_SCALE ? Number(process.env.ALPACA_VOLUME_SCALE) : undefined }) : null,
    news: new RealNews({ alpacaKeyId: e.alpaca.keyId, alpacaSecret: e.alpaca.secretKey, alpacaDataUrl: e.alpaca.dataUrl, edgarUserAgent: e.edgarUserAgent }),
    llm: e.modes.llm === "real" ? new GeminiLlm({ apiKey: e.gemini.apiKey, modelFast: e.gemini.modelFast, modelStrong: e.gemini.modelStrong }) : null,
    mailer: e.modes.mailer === "real" ? new ResendMailer({ apiKey: e.resend.apiKey, from: e.resend.systemAddress, allowedRecipients: [e.reportRecipient, ...e.directiveAllowlist] }) : null,
  };
}

export function ports(): Ports {
  return (g.__nwPorts ??= build());
}

/** Tests: inject specific adapters. */
export function setPorts(p: Partial<Ports>): Ports {
  g.__nwPorts = { ...ports(), ...p };
  return g.__nwPorts;
}

export function resetPorts(): void {
  g.__nwPorts = undefined;
}
