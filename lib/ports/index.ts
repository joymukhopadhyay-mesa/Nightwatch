/**
 * Ports: one interface per external dependency. Each has a real adapter and a deterministic in-memory fake.
 * Business logic depends only on these interfaces (selected in lib/container.ts by USE_FAKES).
 */
import type { Session } from "@/lib/broker/calendar";

// ---------------------------------------------------------------- Broker (Alpaca PAPER)

export interface BrokerAccount {
  equity: number;
  cash: number;
  buyingPower: number;
  lastEquity: number; // equity at the previous close (Alpaca last_equity) -> session P&L base
  longMarketValue: number;
  status: string;
}

export interface BrokerPosition {
  symbol: string;
  qty: number;
  avgEntryPrice: number;
  marketValue: number;
  currentPrice: number;
  unrealizedPl: number;
}

export type BrokerOrderStatus = "new" | "accepted" | "pending_new" | "partially_filled" | "filled" | "canceled" | "expired" | "rejected" | "replaced" | "pending_cancel" | "held" | "done_for_day";

export interface BrokerOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: string;
  qty: number;
  filledQty: number;
  filledAvgPrice: number | null;
  limitPrice: number | null;
  stopPrice: number | null;
  status: BrokerOrderStatus;
  orderClass: string | null;
  submittedAt: string | null;
  filledAt: string | null;
  legs: BrokerOrder[];
  raw: unknown;
}

export interface BracketOrderRequest {
  symbol: string;
  qty: number;
  limitPrice: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  clientOrderId: string;
}

export interface MarketSellRequest {
  symbol: string;
  qty: number;
  clientOrderId: string;
}

export interface Quote {
  symbol: string;
  bid: number | null;
  ask: number | null;
  last: number | null;
  timestamp: string | null;
}

export interface AssetInfo {
  symbol: string;
  name: string;
  exchange: string;
  tradable: boolean;
  status: string;
  fractionable: boolean;
}

export interface BrokerClock {
  timestamp: Date;
  isOpen: boolean;
  nextOpen: Date;
  nextClose: Date;
}

export class BrokerError extends Error {
  constructor(message: string, readonly status: number | null, readonly code: "DUPLICATE_CLIENT_ID" | "INSUFFICIENT_BUYING_POWER" | "REJECTED" | "TIMEOUT" | "UNAVAILABLE" | "NOT_FOUND" | "OTHER", readonly body?: unknown) {
    super(message);
    this.name = "BrokerError";
  }
}

export interface BrokerPort {
  readonly mode: "real" | "fake";
  getClock(): Promise<BrokerClock>;
  getCalendar(start: string, end: string): Promise<Session[]>;
  getAccount(): Promise<BrokerAccount>;
  getPositions(): Promise<BrokerPosition[]>;
  getOrders(opts: { status: "open" | "closed" | "all"; after?: Date; symbols?: string[]; nested?: boolean }): Promise<BrokerOrder[]>;
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  submitBracketBuy(req: BracketOrderRequest): Promise<BrokerOrder>;
  submitMarketSell(req: MarketSellRequest): Promise<BrokerOrder>;
  cancelOrder(brokerOrderId: string): Promise<void>;
  getAsset(symbol: string): Promise<AssetInfo | null>;
  getLatestQuote(symbol: string): Promise<Quote | null>;
  getAvgDailyVolume(symbol: string, days: number): Promise<number | null>;
  /** Close price series for the benchmark (SPY). */
  getDailyCloses(symbol: string, start: string, end: string): Promise<{ date: string; close: number }[]>;
}

// ---------------------------------------------------------------- News

export interface SourceDescriptor {
  id: number;
  name: string;
  kind: string;
  tier: string;
  endpoint: string | null;
  publisherKey: string | null;
}

export interface RawNewsItem {
  externalId: string | null;
  headline: string;
  summary: string | null;
  url: string;
  publisher: string | null;
  publishedAt: Date;
  symbols: string[]; // provider-supplied, may be empty
  cik?: string | null;
  raw: unknown;
}

export interface NewsPort {
  readonly mode: "real" | "fake";
  /** Fetch items from one source published after `since`. Throws on source failure (caller isolates it). */
  fetch(source: SourceDescriptor, since: Date, now: Date): Promise<RawNewsItem[]>;
}

// ---------------------------------------------------------------- LLM (Gemini)

export interface ClassifyInput {
  id: string;
  symbol: string;
  company: string;
  sector: string;
  headline: string;
  body: string;
  publishedAt: string;
  ageMinutes: number;
  sourceName: string;
  sourceTier: string;
  macroDay: boolean;
}

export interface Classification {
  id: string;
  event_type: string;
  direction: string;
  confidence: number;
  magnitude_band: string;
  materiality: number;
  primary_symbol: string;
  secondary_symbols?: string[];
  is_company_specific: boolean;
  rationale: string;
  thesis_risk: string;
  invalidation_condition: string;
  already_priced_in: boolean;
}

export interface LlmUsage {
  model: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

export interface LlmResult<T> {
  value: T;
  usage: LlmUsage;
  promptVersion: string;
}

export interface InvalidationCheckInput {
  symbol: string;
  thesis: string;
  invalidationCondition: string;
  newHeadline: string;
  newBody: string;
}

export interface EmailIntentInput {
  from: string;
  subject: string;
  body: string; // top-level plain text only, sanitised, quoted history stripped
}

export interface DirectiveExtraction {
  changes: Record<string, unknown>;
  forbidden: string[];
  interpretation: string;
  needs_clarification: boolean;
  clarifying_question: string | null;
  confirmation_token: string | null;
}

export interface LlmPort {
  readonly mode: "real" | "fake";
  classifyBatch(items: ClassifyInput[]): Promise<LlmResult<Classification[]>>;
  resolveTickers(headline: string, body: string): Promise<LlmResult<string[]>>;
  checkInvalidation(input: InvalidationCheckInput): Promise<LlmResult<{ contradicts: boolean; confidence: number; reason: string }>>;
  classifyIntent(input: EmailIntentInput): Promise<LlmResult<{ intent: "DIRECTIVE" | "QUESTION" | "INFORMATIONAL" | "UNKNOWN"; confidence: number }>>;
  extractDirective(input: EmailIntentInput, schemaDescription: string): Promise<LlmResult<DirectiveExtraction>>;
  /** Phrase prose from supplied facts. The model never supplies a number. */
  phrase(kind: "VERDICT" | "ANSWER" | "SUMMARY", facts: Record<string, unknown>, question?: string): Promise<LlmResult<string>>;
}

// ---------------------------------------------------------------- Mailer (Resend, both directions)

export interface OutboundMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  idempotencyKey?: string;
}

export interface ReceivedEmail {
  id: string;
  from: string;
  to: string[];
  subject: string;
  text: string | null;
  html: string | null;
  messageId: string | null;
  createdAt: string;
  headers: Record<string, string>;
  attachments: { filename: string; contentType: string; size: number }[];
  raw: unknown;
}

export interface MailerPort {
  readonly mode: "real" | "fake";
  send(msg: OutboundMessage): Promise<{ providerId: string }>;
  /** Resend's email.received webhook carries METADATA ONLY: the body must be fetched by email_id. */
  getReceived(emailId: string): Promise<ReceivedEmail | null>;
  listReceived(since: Date): Promise<{ id: string; createdAt: string; to?: string[] }[]>;
}
