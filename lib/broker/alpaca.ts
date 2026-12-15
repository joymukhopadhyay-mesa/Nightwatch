/**
 * Alpaca PAPER adapter (§21). Guards inside the adapter (§21.3):
 *  - INV-1: re-checks the base URL on EVERY call, before any network I/O. Throws if not the paper host.
 *  - Side assertion: only buy-to-open (bracket) and sell-to-close (market). sell_short is unreachable.
 *  - Quantity assertion: positive integer.
 *  - The complete broker response is returned as `raw` for persistence.
 */
import { assertPaperHost } from "@/lib/env";
import type { Session } from "@/lib/broker/calendar";
import { zonedToUtc, ET } from "@/lib/time";
import {
  BrokerError,
  type AssetInfo,
  type BracketOrderRequest,
  type BrokerAccount,
  type BrokerClock,
  type BrokerOrder,
  type BrokerPort,
  type BrokerPosition,
  type MarketSellRequest,
  type Quote,
} from "@/lib/ports";

export interface AlpacaConfig {
  baseUrl: string;
  dataUrl: string;
  keyId: string;
  secretKey: string;
  feed: string;
  /** IEX prints ~2-3% of consolidated volume; scale so the 1M-share screen means consolidated shares (ASSUMPTIONS A-IEX). */
  volumeScale?: number;
  timeoutMs?: number;
}

type J = Record<string, unknown>;
const n = (v: unknown): number => (v === null || v === undefined || v === "" ? NaN : Number(v));
const nn = (v: unknown): number | null => {
  const x = n(v);
  return Number.isFinite(x) ? x : null;
};

export function mapOrder(o: J): BrokerOrder {
  return {
    id: String(o.id),
    clientOrderId: String(o.client_order_id),
    symbol: String(o.symbol),
    side: o.side === "sell" ? "sell" : "buy",
    type: String(o.type ?? o.order_type),
    qty: n(o.qty) || 0,
    filledQty: n(o.filled_qty) || 0,
    filledAvgPrice: nn(o.filled_avg_price),
    limitPrice: nn(o.limit_price),
    stopPrice: nn(o.stop_price),
    status: String(o.status) as BrokerOrder["status"],
    orderClass: (o.order_class as string) || null,
    submittedAt: (o.submitted_at as string) ?? null,
    filledAt: (o.filled_at as string) ?? null,
    legs: Array.isArray(o.legs) ? (o.legs as J[]).map(mapOrder) : [],
    raw: o,
  };
}

export class AlpacaBroker implements BrokerPort {
  readonly mode = "real" as const;
  constructor(private cfg: AlpacaConfig) {
    assertPaperHost(cfg.baseUrl);
  }

  private async call<T>(base: "trade" | "data", path: string, init: RequestInit = {}): Promise<T> {
    // INV-1 -- checked on every call, not only at boot.
    assertPaperHost(this.cfg.baseUrl);
    const root = base === "trade" ? this.cfg.baseUrl : this.cfg.dataUrl;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs ?? 10_000);
    let res: Response;
    try {
      res = await fetch(`${root}${path}`, {
        ...init,
        signal: ctrl.signal,
        headers: { "APCA-API-KEY-ID": this.cfg.keyId, "APCA-API-SECRET-KEY": this.cfg.secretKey, "Content-Type": "application/json", ...(init.headers ?? {}) },
        cache: "no-store",
      });
    } catch (e) {
      throw new BrokerError(`alpaca ${path} unreachable: ${(e as Error).message}`, null, (e as Error).name === "AbortError" ? "TIMEOUT" : "UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok) {
      const msg = typeof body === "object" && body && "message" in body ? String((body as J).message) : text.slice(0, 200);
      const code = res.status === 404 ? "NOT_FOUND" : /client_order_id/i.test(msg) && /unique|exist|duplicate/i.test(msg) ? "DUPLICATE_CLIENT_ID" : /buying power|insufficient/i.test(msg) ? "INSUFFICIENT_BUYING_POWER" : res.status >= 500 ? "UNAVAILABLE" : "REJECTED";
      throw new BrokerError(`alpaca ${res.status} ${path}: ${msg}`, res.status, code, body);
    }
    return body as T;
  }

  async getClock(): Promise<BrokerClock> {
    const c = await this.call<J>("trade", "/v2/clock");
    return { timestamp: new Date(String(c.timestamp)), isOpen: Boolean(c.is_open), nextOpen: new Date(String(c.next_open)), nextClose: new Date(String(c.next_close)) };
  }

  async getCalendar(start: string, end: string): Promise<Session[]> {
    const rows = await this.call<J[]>("trade", `/v2/calendar?start=${start}&end=${end}`);
    return rows.map((r) => {
      const date = String(r.date);
      const close = String(r.close);
      return { date, openAt: zonedToUtc(date, String(r.open), ET), closeAt: zonedToUtc(date, close, ET), isEarlyClose: close < "16:00" };
    });
  }

  async getAccount(): Promise<BrokerAccount> {
    const a = await this.call<J>("trade", "/v2/account");
    return { equity: n(a.equity), cash: n(a.cash), buyingPower: n(a.buying_power), lastEquity: n(a.last_equity), longMarketValue: n(a.long_market_value) || 0, status: String(a.status) };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const rows = await this.call<J[]>("trade", "/v2/positions");
    return rows.map((p) => ({ symbol: String(p.symbol), qty: n(p.qty), avgEntryPrice: n(p.avg_entry_price), marketValue: n(p.market_value), currentPrice: n(p.current_price), unrealizedPl: n(p.unrealized_pl) }));
  }

  async getOrders(opts: { status: "open" | "closed" | "all"; after?: Date; symbols?: string[]; nested?: boolean }): Promise<BrokerOrder[]> {
    const q = new URLSearchParams({ status: opts.status, limit: "500", nested: String(opts.nested ?? true), direction: "desc" });
    if (opts.after) q.set("after", opts.after.toISOString());
    if (opts.symbols?.length) q.set("symbols", opts.symbols.join(","));
    return (await this.call<J[]>("trade", `/v2/orders?${q}`)).map(mapOrder);
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    try {
      return mapOrder(await this.call<J>("trade", `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`));
    } catch (e) {
      if (e instanceof BrokerError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  async submitBracketBuy(req: BracketOrderRequest): Promise<BrokerOrder> {
    if (!Number.isInteger(req.qty) || req.qty < 1) throw new BrokerError(`invalid qty ${req.qty}`, null, "REJECTED");
    if (!(req.takeProfitPrice > req.limitPrice && req.stopLossPrice < req.limitPrice)) throw new BrokerError("malformed bracket", null, "REJECTED");
    const body = {
      symbol: req.symbol,
      qty: String(req.qty),
      side: "buy", // buy to open -- the only entry side that exists
      type: "limit",
      limit_price: req.limitPrice.toFixed(2),
      time_in_force: "day",
      order_class: "bracket",
      take_profit: { limit_price: req.takeProfitPrice.toFixed(2) },
      stop_loss: { stop_price: req.stopLossPrice.toFixed(2) },
      client_order_id: req.clientOrderId,
    };
    return mapOrder(await this.call<J>("trade", "/v2/orders", { method: "POST", body: JSON.stringify(body) }));
  }

  async submitMarketSell(req: MarketSellRequest): Promise<BrokerOrder> {
    if (!Number.isInteger(req.qty) || req.qty < 1) throw new BrokerError(`invalid qty ${req.qty}`, null, "REJECTED");
    // Sell to close: never more than the held quantity (checked by the caller against /v2/positions).
    const body = { symbol: req.symbol, qty: String(req.qty), side: "sell", type: "market", time_in_force: "day", client_order_id: req.clientOrderId };
    return mapOrder(await this.call<J>("trade", "/v2/orders", { method: "POST", body: JSON.stringify(body) }));
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    try {
      await this.call("trade", `/v2/orders/${encodeURIComponent(brokerOrderId)}`, { method: "DELETE" });
    } catch (e) {
      if (e instanceof BrokerError && (e.status === 404 || e.status === 422)) return; // already gone / filled
      throw e;
    }
  }

  async getAsset(symbol: string): Promise<AssetInfo | null> {
    try {
      const a = await this.call<J>("trade", `/v2/assets/${encodeURIComponent(symbol)}`);
      return { symbol: String(a.symbol), name: String(a.name ?? symbol), exchange: String(a.exchange), tradable: Boolean(a.tradable), status: String(a.status), fractionable: Boolean(a.fractionable) };
    } catch (e) {
      if (e instanceof BrokerError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  async getLatestQuote(symbol: string): Promise<Quote | null> {
    try {
      const [q, t] = await Promise.all([
        this.call<J>("data", `/v2/stocks/${encodeURIComponent(symbol)}/quotes/latest?feed=${this.cfg.feed}`),
        this.call<J>("data", `/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=${this.cfg.feed}`),
      ]);
      const quote = (q.quote ?? {}) as J;
      const trade = (t.trade ?? {}) as J;
      return { symbol, bid: nn(quote.bp) || null, ask: nn(quote.ap) || null, last: nn(trade.p), timestamp: (trade.t as string) ?? (quote.t as string) ?? null };
    } catch (e) {
      if (e instanceof BrokerError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  async getAvgDailyVolume(symbol: string, days: number): Promise<number | null> {
    const start = new Date(Date.now() - (days * 7 * 86_400_000) / 5 - 5 * 86_400_000).toISOString().slice(0, 10);
    const r = await this.call<J>("data", `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${start}&limit=${days + 5}&feed=${this.cfg.feed}&adjustment=raw`);
    const bars = ((r.bars as J[]) ?? []).slice(-days);
    if (!bars.length) return null;
    const scale = this.cfg.volumeScale ?? (this.cfg.feed === "iex" ? 40 : 1);
    return Math.round((bars.reduce((s, b) => s + n(b.v), 0) / bars.length) * scale);
  }

  async getDailyCloses(symbol: string, start: string, end: string): Promise<{ date: string; close: number }[]> {
    const r = await this.call<J>("data", `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${start}&end=${end}&feed=${this.cfg.feed}&adjustment=raw`);
    return ((r.bars as J[]) ?? []).map((b) => ({ date: String(b.t).slice(0, 10), close: n(b.c) }));
  }
}
