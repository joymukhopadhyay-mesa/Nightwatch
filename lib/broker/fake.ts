/**
 * In-memory fake of the Alpaca PAPER API. Deterministic prices (lib/seed/universe.ts), bracket orders with
 * take-profit / stop-loss legs that trigger when the simulated price crosses them, duplicate client_order_id
 * rejection (INV-7), and margin that is AVAILABLE but must never be used (buying_power = 2 × cash).
 */
import { buildNyseCalendar, marketState, type Session } from "@/lib/broker/calendar";
import { now } from "@/lib/clock";
import { env } from "@/lib/env";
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
import { UNIVERSE, UNIVERSE_BY_SYMBOL, simulatedPrice } from "@/lib/seed/universe";

interface Pos {
  symbol: string;
  qty: number;
  avgEntry: number;
}

export interface FakeBrokerHydration {
  cash: number;
  lastEquity: number;
  positions: { symbol: string; qty: number; avgEntry: number; takeProfit: number | null; stopLoss: number | null; parentClientId: string }[];
}

let seq = 0;
const id = (p: string) => `${p}-${(++seq).toString(36).padStart(6, "0")}`;

export class FakeBroker implements BrokerPort {
  readonly mode = "fake" as const;
  cash: number;
  lastEquity: number;
  positions = new Map<string, Pos>();
  orders: BrokerOrder[] = [];
  /** Test hook: force a price for a symbol. */
  priceOverride = new Map<string, number>();
  /** Test hook: make the next N submissions time out after being accepted (chaos: lost response). */
  failNextSubmitWithTimeout = 0;
  private calendar: Session[];
  private hydrated = false;

  constructor(
    initialCash = 100_000,
    private hydrate?: () => Promise<FakeBrokerHydration | null>,
  ) {
    this.cash = initialCash;
    this.lastEquity = initialCash;
    this.calendar = buildNyseCalendar("2026-11-01", "2027-03-31");
  }

  private async ensure(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    const h = this.hydrate ? await this.hydrate() : null;
    if (!h) return;
    this.cash = h.cash;
    this.lastEquity = h.lastEquity;
    for (const p of h.positions) {
      this.positions.set(p.symbol, { symbol: p.symbol, qty: p.qty, avgEntry: p.avgEntry });
      const parent: BrokerOrder = this.mkOrder({ clientOrderId: p.parentClientId, symbol: p.symbol, side: "buy", type: "limit", qty: p.qty, limitPrice: p.avgEntry, status: "filled", orderClass: "bracket", filledQty: p.qty, filledAvgPrice: p.avgEntry });
      if (p.takeProfit) parent.legs.push(this.mkOrder({ clientOrderId: `${p.parentClientId}-tp`, symbol: p.symbol, side: "sell", type: "limit", qty: p.qty, limitPrice: p.takeProfit, status: "new", orderClass: "bracket" }));
      if (p.stopLoss) parent.legs.push(this.mkOrder({ clientOrderId: `${p.parentClientId}-sl`, symbol: p.symbol, side: "sell", type: "stop", qty: p.qty, stopPrice: p.stopLoss, status: "new", orderClass: "bracket" }));
      this.orders.push(parent);
    }
  }

  price(symbol: string): number {
    return this.priceOverride.get(symbol) ?? simulatedPrice(symbol, now());
  }

  private mkOrder(o: Partial<BrokerOrder> & Pick<BrokerOrder, "clientOrderId" | "symbol" | "side" | "type" | "qty" | "status">): BrokerOrder {
    const t = now().toISOString();
    return {
      id: id("ord"),
      filledQty: 0,
      filledAvgPrice: null,
      limitPrice: null,
      stopPrice: null,
      orderClass: null,
      submittedAt: t,
      filledAt: o.status === "filled" ? t : null,
      legs: [],
      raw: null,
      ...o,
    };
  }

  /** Trigger bracket legs whose price has been crossed (what the real broker does on its own). */
  private tick(): void {
    for (const parent of this.orders) {
      if (parent.orderClass !== "bracket" || parent.status !== "filled") continue;
      const live = parent.legs.filter((l) => l.status === "new");
      if (live.length === 0) continue;
      const px = this.price(parent.symbol);
      const tp = live.find((l) => l.type === "limit");
      const sl = live.find((l) => l.type === "stop");
      let hit: BrokerOrder | undefined;
      let fill = 0;
      if (tp && tp.limitPrice !== null && px >= tp.limitPrice) [hit, fill] = [tp, tp.limitPrice];
      else if (sl && sl.stopPrice !== null && px <= sl.stopPrice) [hit, fill] = [sl, sl.stopPrice];
      if (!hit) continue;
      const pos = this.positions.get(parent.symbol);
      if (!pos) {
        for (const l of live) l.status = "canceled";
        continue;
      }
      hit.status = "filled";
      hit.filledQty = pos.qty;
      hit.filledAvgPrice = fill;
      hit.filledAt = now().toISOString();
      for (const l of live) if (l !== hit) l.status = "canceled"; // OCO
      this.cash += pos.qty * fill;
      this.positions.delete(parent.symbol);
    }
  }

  async getClock(): Promise<BrokerClock> {
    const t = now();
    const ms = marketState(this.calendar, t);
    const forced = env().fakeMarket;
    const isOpen = forced === "open" ? true : forced === "closed" ? false : ms.isOpen;
    const next = this.calendar.find((s) => s.openAt > t);
    return { timestamp: t, isOpen, nextOpen: next?.openAt ?? t, nextClose: ms.session?.closeAt ?? next?.closeAt ?? t };
  }

  async getCalendar(start: string, end: string): Promise<Session[]> {
    return this.calendar.filter((s) => s.date >= start && s.date <= end);
  }

  async getAccount(): Promise<BrokerAccount> {
    await this.ensure();
    this.tick();
    const lmv = [...this.positions.values()].reduce((s, p) => s + p.qty * this.price(p.symbol), 0);
    const equity = Math.round((this.cash + lmv) * 100) / 100;
    return { equity, cash: Math.round(this.cash * 100) / 100, buyingPower: Math.round(this.cash * 2 * 100) / 100, lastEquity: this.lastEquity, longMarketValue: Math.round(lmv * 100) / 100, status: "ACTIVE" };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    await this.ensure();
    this.tick();
    return [...this.positions.values()].map((p) => {
      const px = this.price(p.symbol);
      return { symbol: p.symbol, qty: p.qty, avgEntryPrice: p.avgEntry, currentPrice: px, marketValue: Math.round(p.qty * px * 100) / 100, unrealizedPl: Math.round(p.qty * (px - p.avgEntry) * 100) / 100 };
    });
  }

  async getOrders(opts: { status: "open" | "closed" | "all"; after?: Date; symbols?: string[] }): Promise<BrokerOrder[]> {
    await this.ensure();
    this.tick();
    const isOpen = (o: BrokerOrder) => ["new", "accepted", "pending_new", "partially_filled", "held"].includes(o.status) || o.legs.some((l) => l.status === "new");
    return this.orders.filter((o) => {
      if (opts.symbols && !opts.symbols.includes(o.symbol)) return false;
      if (opts.after && o.submittedAt && new Date(o.submittedAt) < opts.after) return false;
      if (opts.status === "open") return isOpen(o);
      if (opts.status === "closed") return !isOpen(o);
      return true;
    });
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    await this.ensure();
    this.tick();
    for (const o of this.orders) {
      if (o.clientOrderId === clientOrderId) return o;
      const leg = o.legs.find((l) => l.clientOrderId === clientOrderId);
      if (leg) return leg;
    }
    return null;
  }

  async submitBracketBuy(req: BracketOrderRequest): Promise<BrokerOrder> {
    await this.ensure();
    if (this.orders.some((o) => o.clientOrderId === req.clientOrderId)) {
      throw new BrokerError("client_order_id must be unique", 422, "DUPLICATE_CLIENT_ID");
    }
    const notional = req.qty * req.limitPrice;
    if (notional > this.cash) throw new BrokerError("insufficient buying power", 403, "INSUFFICIENT_BUYING_POWER");
    const asset = UNIVERSE_BY_SYMBOL.get(req.symbol);
    if (!asset || asset.tradable === false || asset.otc) throw new BrokerError(`asset ${req.symbol} is not tradable`, 422, "REJECTED");
    const px = this.price(req.symbol);
    const fills = req.limitPrice >= px; // marketable limit fills at the better of limit and market
    const fillPx = Math.min(req.limitPrice, px);
    const parent = this.mkOrder({ clientOrderId: req.clientOrderId, symbol: req.symbol, side: "buy", type: "limit", qty: req.qty, limitPrice: req.limitPrice, status: fills ? "filled" : "new", orderClass: "bracket", filledQty: fills ? req.qty : 0, filledAvgPrice: fills ? fillPx : null });
    parent.legs.push(this.mkOrder({ clientOrderId: `${req.clientOrderId}-tp`, symbol: req.symbol, side: "sell", type: "limit", qty: req.qty, limitPrice: req.takeProfitPrice, status: "new", orderClass: "bracket" }));
    parent.legs.push(this.mkOrder({ clientOrderId: `${req.clientOrderId}-sl`, symbol: req.symbol, side: "sell", type: "stop", qty: req.qty, stopPrice: req.stopLossPrice, status: "new", orderClass: "bracket" }));
    parent.raw = { simulated: true, request: req };
    this.orders.push(parent);
    if (fills) {
      this.cash -= req.qty * fillPx;
      const existing = this.positions.get(req.symbol);
      if (existing) {
        const q = existing.qty + req.qty;
        existing.avgEntry = (existing.avgEntry * existing.qty + fillPx * req.qty) / q;
        existing.qty = q;
      } else this.positions.set(req.symbol, { symbol: req.symbol, qty: req.qty, avgEntry: fillPx });
    }
    if (this.failNextSubmitWithTimeout > 0) {
      this.failNextSubmitWithTimeout--;
      throw new BrokerError("simulated timeout after acceptance", null, "TIMEOUT");
    }
    return parent;
  }

  async submitMarketSell(req: MarketSellRequest): Promise<BrokerOrder> {
    await this.ensure();
    if (this.orders.some((o) => o.clientOrderId === req.clientOrderId)) throw new BrokerError("client_order_id must be unique", 422, "DUPLICATE_CLIENT_ID");
    const pos = this.positions.get(req.symbol);
    // Never sell more than held: there is no short-selling path (ADR-006).
    if (!pos || pos.qty < req.qty) throw new BrokerError(`insufficient qty to sell ${req.symbol}`, 422, "REJECTED");
    const live = this.orders.flatMap((o) => o.legs).filter((l) => l.symbol === req.symbol && l.status === "new");
    if (live.length) throw new BrokerError("shares held by open bracket legs; cancel them first", 422, "REJECTED");
    const px = this.price(req.symbol);
    const o = this.mkOrder({ clientOrderId: req.clientOrderId, symbol: req.symbol, side: "sell", type: "market", qty: req.qty, status: "filled", filledQty: req.qty, filledAvgPrice: px });
    this.orders.push(o);
    this.cash += req.qty * px;
    pos.qty -= req.qty;
    if (pos.qty === 0) this.positions.delete(req.symbol);
    return o;
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    await this.ensure();
    for (const o of this.orders) {
      for (const x of [o, ...o.legs]) if (x.id === brokerOrderId && ["new", "accepted", "held"].includes(x.status)) x.status = "canceled";
    }
  }

  async getAsset(symbol: string): Promise<AssetInfo | null> {
    const a = UNIVERSE_BY_SYMBOL.get(symbol);
    if (!a) return null;
    return { symbol: a.symbol, name: a.name, exchange: a.exchange, tradable: a.tradable !== false && !a.otc, status: "active", fractionable: true };
  }

  async getLatestQuote(symbol: string): Promise<Quote | null> {
    const a = UNIVERSE_BY_SYMBOL.get(symbol);
    if (!a) return null;
    const last = this.price(symbol);
    const half = (last * a.spreadBps) / 20_000;
    return { symbol, bid: Math.round((last - half) * 100) / 100, ask: Math.round((last + half) * 100) / 100, last, timestamp: now().toISOString() };
  }

  async getAvgDailyVolume(symbol: string): Promise<number | null> {
    return UNIVERSE_BY_SYMBOL.get(symbol)?.avgVolume ?? null;
  }

  async getDailyCloses(symbol: string, start: string, end: string): Promise<{ date: string; close: number }[]> {
    return this.calendar.filter((s) => s.date >= start && s.date <= end && s.closeAt <= now()).map((s) => ({ date: s.date, close: simulatedPrice(symbol, s.closeAt) }));
  }
}

export function knownFakeSymbols(): string[] {
  return UNIVERSE.map((a) => a.symbol);
}
