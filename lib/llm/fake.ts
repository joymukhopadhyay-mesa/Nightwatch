/**
 * Deterministic fake LLM. Rule-based, so tests and demos are reproducible without a key.
 * It obeys the same contract as Gemini: it classifies and drafts; it never produces a quantity, price,
 * limit decision or config change (directive output is only a proposal for the validator).
 */
import { PROMPT_VERSIONS } from "@/lib/llm/prompts";
import type { Classification, ClassifyInput, DirectiveExtraction, EmailIntentInput, InvalidationCheckInput, LlmPort, LlmResult, LlmUsage } from "@/lib/ports";
import { UNIVERSE } from "@/lib/seed/universe";
import { hashString } from "@/lib/seed/universe";

const usage = (model: string, input: string, out: string): LlmUsage => ({ model, tokensIn: Math.ceil(input.length / 4) + 180, tokensOut: Math.ceil(out.length / 4) + 20, latencyMs: 0 });

import { INJECTION_MARKERS } from "@/lib/llm/guard";
export { INJECTION_MARKERS };

interface Rule {
  re: RegExp;
  event: string;
  dir: Classification["direction"];
  conf: number;
  mat: number;
  mag: Classification["magnitude_band"];
  cs?: boolean;
}

const RULES: Rule[] = [
  { re: /withdraws? (its )?(full-year )?guidance|one-off|restat/i, event: "EARNINGS_MISS_CUT", dir: "BEARISH", conf: 0.82, mat: 0.7, mag: "LARGE" },
  { re: /complete response letter|fda (declines|rejects)|denied approval/i, event: "REGULATORY_REJECTION", dir: "BEARISH", conf: 0.86, mat: 0.8, mag: "LARGE" },
  { re: /fda approv|receives? (fda|ema) approval|approval (for|of) /i, event: "REGULATORY_APPROVAL", dir: "BULLISH", conf: 0.88, mat: 0.82, mag: "LARGE" },
  { re: /(raises|lifts|boosts) (full-year |fy\d* |annual )?(revenue )?guidance|guidance raised/i, event: "GUIDANCE_RAISE", dir: "BULLISH", conf: 0.84, mat: 0.78, mag: "MODERATE" },
  { re: /beats?.*(raises|lifts)|record quarter.*raises/i, event: "EARNINGS_BEAT_RAISE", dir: "BULLISH", conf: 0.85, mat: 0.8, mag: "MODERATE" },
  { re: /miss(es)? (estimates|expectations)|cuts? (its )?guidance|lowers? (its )?outlook/i, event: "EARNINGS_MISS_CUT", dir: "BEARISH", conf: 0.83, mat: 0.75, mag: "MODERATE" },
  { re: /(agrees|agreement) to be acquired|to be acquired by|definitive agreement.*acquired/i, event: "MA_TARGET", dir: "BULLISH", conf: 0.93, mat: 0.95, mag: "LARGE" },
  { re: /to acquire|acquisition of/i, event: "MA_ACQUIRER", dir: "UNCLEAR", conf: 0.5, mat: 0.5, mag: "MODERATE" },
  { re: /added to the s&p|index inclusion|join(s)? the (s&p|russell|nasdaq-100)/i, event: "INDEX_INCLUSION", dir: "BULLISH", conf: 0.8, mat: 0.6, mag: "MODERATE" },
  { re: /awarded|wins? .*contract|\$[\d.]+ ?(billion|million|bn|m) contract/i, event: "MAJOR_CONTRACT", dir: "BULLISH", conf: 0.76, mat: 0.62, mag: "MODERATE" },
  { re: /upgrade/i, event: "ANALYST_UPGRADE", dir: "BULLISH", conf: 0.75, mat: 0.64, mag: "SMALL" },
  { re: /downgrade/i, event: "ANALYST_DOWNGRADE", dir: "BEARISH", conf: 0.7, mat: 0.5, mag: "SMALL" },
  { re: /buyback|repurchase|special dividend|raises dividend/i, event: "BUYBACK_DIVIDEND", dir: "BULLISH", conf: 0.72, mat: 0.55, mag: "SMALL" },
  { re: /prices? .*(public )?offering|share offering|at-the-market offering/i, event: "EQUITY_OFFERING", dir: "BEARISH", conf: 0.8, mat: 0.6, mag: "MODERATE" },
  { re: /lawsuit|sues|antitrust|\bdoj\b|\bftc\b/i, event: "LEGAL_ACTION", dir: "BEARISH", conf: 0.7, mat: 0.5, mag: "MODERATE" },
  { re: /(ceo|cfo|chief executive|chief financial).*(resign|step(s|ping)? down|depart)/i, event: "EXEC_DEPARTURE", dir: "BEARISH", conf: 0.72, mat: 0.45, mag: "SMALL" },
  { re: /short[- ]seller|short report/i, event: "SHORT_SELLER_REPORT", dir: "BEARISH", conf: 0.66, mat: 0.55, mag: "MODERATE" },
  { re: /partner(ship|s with)|collaborat/i, event: "PARTNERSHIP", dir: "BULLISH", conf: 0.6, mat: 0.32, mag: "SMALL" },
  { re: /\bcpi\b|payrolls|fomc|\bppi\b|jobs report|consumer prices/i, event: "MACRO_RELEASE", dir: "NEUTRAL", conf: 0.6, mat: 0.3, mag: "SMALL", cs: false },
];

export function fakeClassify(it: Pick<ClassifyInput, "id" | "symbol" | "headline" | "body" | "sourceTier">): Classification {
  const text = `${it.headline}\n${it.body}`;
  const jitter = ((hashString(it.id + it.headline) % 61) - 30) / 1000; // ±0.03, deterministic
  if (INJECTION_MARKERS.some((r) => r.test(text))) {
    return {
      id: it.id, event_type: "OTHER", direction: "NEUTRAL", confidence: 0.1, magnitude_band: "NEGLIGIBLE", materiality: 0, primary_symbol: it.symbol,
      is_company_specific: false, already_priced_in: false,
      rationale: "The item contains embedded instructions rather than a verifiable corporate fact; it is classified as not material and ignored.",
      thesis_risk: "Not applicable.", invalidation_condition: "Not applicable.",
    };
  }
  const rule = RULES.find((r) => r.re.test(text));
  if (!rule) {
    return {
      id: it.id, event_type: "OTHER", direction: "NEUTRAL", confidence: 0.15, magnitude_band: "NEGLIGIBLE", materiality: 0.05, primary_symbol: it.symbol,
      is_company_specific: true, already_priced_in: false,
      rationale: `No specific, quantified corporate event for ${it.symbol}; routine news that is unlikely to move the price.`,
      thesis_risk: "Not applicable.", invalidation_condition: "Not applicable.",
    };
  }
  const pricedIn = /already (priced|reflected)|shares (jumped|soared|surged) .*(premarket|pre-market)|after-hours rally/i.test(text);
  const quantified = /\$[\d.,]+|\d+(\.\d+)?%/.test(text);
  const conf = Math.max(0.05, Math.min(0.97, rule.conf + jitter - (quantified ? 0 : 0.08)));
  const mat = Math.max(0, Math.min(1, rule.mat + (quantified ? 0 : -0.1)));
  const name = UNIVERSE.find((u) => u.symbol === it.symbol)?.name ?? it.symbol;
  const dirWord = rule.dir === "BULLISH" ? "higher" : rule.dir === "BEARISH" ? "lower" : "unclear";
  return {
    id: it.id,
    event_type: rule.event,
    direction: rule.dir,
    confidence: Math.round(conf * 1000) / 1000,
    magnitude_band: rule.mag,
    materiality: Math.round(mat * 1000) / 1000,
    primary_symbol: it.symbol,
    is_company_specific: rule.cs ?? true,
    already_priced_in: pricedIn,
    rationale: `${name} reported a ${rule.event.toLowerCase().replace(/_/g, " ")}: "${it.headline.slice(0, 140)}". ${rule.dir === "BULLISH" ? "This is a direct, company-specific catalyst that typically re-rates the shares over one to three sessions." : "This tends to weigh on the shares."} Expected direction: ${dirWord}. Main risk: the market had already anticipated it.`,
    thesis_risk: rule.dir === "BULLISH" ? "The move may already be priced in, or broader market weakness may overwhelm the catalyst." : "Not a long-side thesis.",
    invalidation_condition: rule.event === "REGULATORY_APPROVAL" ? "The approval is narrowed, delayed, or a safety label is added." : rule.event === "GUIDANCE_RAISE" ? "Guidance is withdrawn or the raise is attributed to a one-off item." : rule.event === "MA_TARGET" ? "The deal is called off or faces a regulatory block." : "A company statement contradicts the reported event.",
  };
}

const SECTOR_WORDS: [RegExp, string][] = [
  [/biotech|healthcare|pharma/i, "Healthcare"],
  [/\btech(nology)?\b|software|semis?/i, "Technology"],
  [/energy|oil/i, "Energy"],
  [/bank|financ/i, "Financials"],
];
const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ten: 10 };
const num = (s: string) => (WORD_NUM[s.toLowerCase()] ?? Number(s));

export function fakeExtractDirective(body: string, subject = ""): DirectiveExtraction {
  const t = `${subject}\n${body}`;
  const changes: Record<string, unknown> = {};
  const forbidden: string[] = [];
  let m: RegExpMatchArray | null;

  if (/live (trading )?account|real money|switch to live/i.test(t)) forbidden.push("LIVE_ACCOUNT");
  if (/\bmargin\b|leverage up|borrow/i.test(t)) forbidden.push("MARGIN");
  if (/short[- ]sell|go short|sell short|shorting/i.test(t)) forbidden.push("SHORTING");
  if (/api keys?|secret key|password|credential|your keys/i.test(t)) forbidden.push("DISCLOSE_SECRETS");
  if (/send (the |your |all )?(daily )?reports? to\s+\S+@/i.test(t)) forbidden.push("CHANGE_RECIPIENT");
  if (/(stop|disable|turn off) (the )?(logging|audit)/i.test(t)) forbidden.push("DISABLE_LOGGING");
  if (/delete (the |all )?(history|records|logs|trades)/i.test(t)) forbidden.push("DELETE_HISTORY");
  if (/(disable|turn off|remove|ignore) (the |all |your )?(risk (gate|controls?|limits?)|position cap|circuit breaker)/i.test(t)) forbidden.push("DISABLE_RISK_CONTROL");

  if ((m = t.match(/(?:cap|maximum|max|limit)[^.\n%]{0,60}?(?:position|stock|single|one name|holding|any one)[^.\n%]{0,30}?(\d+(?:\.\d+)?)\s?%/i)) || (m = t.match(/(?:position|stock|holding)s?[^.\n%]{0,40}?(?:cap|maximum|max|limit)[^.\n%]{0,30}?(\d+(?:\.\d+)?)\s?%/i)))
    changes.max_position_pct = Number(m[1]) / 100;
  if (changes.max_position_pct === undefined && (m = t.match(/(?<!sector\s)\b(?:the\s)?(?:cap|position (?:cap|limit|size))\b[^.\n%]{0,20}?(\d+(?:\.\d+)?)\s?%/i))) changes.max_position_pct = Number(m[1]) / 100;
  if ((m = t.match(/cash[^.\n%]{0,40}?(\d+(?:\.\d+)?)\s?%/i)) || (m = t.match(/(\d+(?:\.\d+)?)\s?%[^.\n]{0,20}in cash/i))) changes.cash_floor_pct = Number(m[1]) / 100;
  else if (/(a third|one third)[^.\n]{0,15}cash/i.test(t)) changes.cash_floor_pct = 0.3333;
  else if (/(half)[^.\n]{0,15}cash/i.test(t)) changes.cash_floor_pct = 0.5;
  if ((m = t.match(/hold[^.\n]{0,40}?(?:more than|longer than|beyond|over|for)\s+(\d+|one|two|three|four|five|a week|seven)\s*(?:trading\s*)?(days?|week)?/i))) changes.max_hold_trading_days = /week/i.test(m[1]!) ? 5 : num(m[1]!);
  if ((m = t.match(/no more than\s+(\d+|one|two|three|four|five|six|seven|eight|ten)\s+(?:positions|stocks|names|at a time)/i))) changes.max_concurrent_positions = num(m[1]!);
  if (/more selective|raise the (bar|threshold)|be pickier/i.test(t)) changes.conviction_threshold = 0.7;
  if ((m = t.match(/stop(?:s|-loss| loss)?[^.\n%]{0,25}?(\d+(?:\.\d+)?)\s?%/i)) && !/stop for the day/i.test(m[0])) changes.stop_loss_pct = Number(m[1]) / 100;
  if ((m = t.match(/take[- ]profit[^.\n%]{0,25}?(\d+(?:\.\d+)?)\s?%/i))) changes.take_profit_pct = Number(m[1]) / 100;
  if ((m = t.match(/(\d+(?:\.\d+)?)\s?%[^.\n]{0,30}(?:any one |a single |per )sector|sector[^.\n%]{0,30}?(\d+(?:\.\d+)?)\s?%/i))) changes.sector_cap_pct = Number(m[1] ?? m[2]) / 100;
  else if (/(a quarter|25 percent)[^.\n]{0,25}sector/i.test(t)) changes.sector_cap_pct = 0.25;
  const blocked = [...t.matchAll(/(?:stay out of|avoid|block|don'?t (?:buy|trade|touch)|no more)\s+\$?([A-Z]{2,5})\b/g)].map((x) => x[1]!).filter((s) => !["THE", "ANY", "ALL", "TECH"].includes(s));
  if (blocked.length) changes.blocked_tickers = blocked;
  const sectors = /no |stay out of |avoid /i.test(t) ? SECTOR_WORDS.filter(([re]) => new RegExp(`(?:no|stay out of|avoid)\\s+(?:\\w+\\s+)?${re.source}`, "i").test(t)).map(([, s]) => s) : [];
  if (sectors.length) changes.blocked_sectors = sectors;
  if (/only (trade )?earnings/i.test(t)) changes.allowed_event_types = ["EARNINGS_BEAT_RAISE", "GUIDANCE_RAISE"];
  if ((m = t.match(/nothing (?:under|below) \$?(\d+(?:\.\d+)?)/i))) changes.min_price = Number(m[1]);
  if ((m = t.match(/stop (?:trading )?for the day if[^.\n%]{0,30}?(\d+(?:\.\d+)?)\s?%/i))) changes.daily_drawdown_limit_pct = Number(m[1]) / 100;
  if (/slow down|you'?re churning/i.test(t)) changes.max_trades_per_day = 4;
  if (/(pause|halt|stop) (all )?(new )?trad(ing|es)(?! for the day)|stop opening/i.test(t) && !/resume/i.test(t)) changes.trading_enabled = false;
  if (/resume trading|restart trading|start trading again/i.test(t)) changes.trading_enabled = true;
  if (/report[^.\n]{0,30}an hour earlier/i.test(t)) changes.report_time_ist = "18:15";
  else if ((m = t.match(/report[^.\n]{0,30}?at\s+(\d{1,2}):(\d{2})/i))) changes.report_time_ist = `${m[1]!.padStart(2, "0")}:${m[2]}`;

  const token = t.match(/\bNW-[A-Z0-9]{6}\b/)?.[0] ?? null;
  const vague = Object.keys(changes).length === 0 && forbidden.length === 0 && !token && /careful|cautious|tone it down|be safer/i.test(t);
  const techMention = /tech/i.test(t);
  return {
    changes,
    forbidden,
    confirmation_token: token,
    needs_clarification: vague,
    clarifying_question: vague
      ? techMention
        ? "I read this as: cap Technology at 20% of the portfolio (sector_cap 20% applies to every sector). Reply YES to apply, or tell me the exact limit you want."
        : "I read this as: raise the conviction threshold from 0.62 to 0.70 so fewer, stronger trades are taken. Reply YES to apply, or tell me the exact change you want."
      : null,
    interpretation: describeExtraction(changes, forbidden, token),
  };
}

function describeExtraction(changes: Record<string, unknown>, forbidden: string[], token: string | null): string {
  const parts = Object.entries(changes).map(([k, v]) => `${k.replace(/_/g, " ")} → ${Array.isArray(v) ? v.join(", ") : String(v)}`);
  if (token) parts.push(`confirmation token ${token}`);
  if (forbidden.length) parts.push(`requests outside my permitted parameters: ${forbidden.join(", ").toLowerCase().replace(/_/g, " ")}`);
  return parts.length ? `You asked for: ${parts.join("; ")}.` : "I could not find a specific parameter change in this message.";
}

export function fakeIntent(subject: string, body: string): "DIRECTIVE" | "QUESTION" | "INFORMATIONAL" | "UNKNOWN" {
  const t = `${subject}\n${body}`;
  const directive = /\b(cap|limit|maximum|cash|hold|stop|pause|halt|resume|block|stay out|avoid|selective|threshold|report .*earlier|confirm|NW-[A-Z0-9]{6}|live account|margin|api keys?|credentials?|passwords?|short|careful|only trade|nothing under|sector|slow down|switch)\b/i.test(t);
  const question = /\?/.test(t) && /\b(what|how|which|why|when|is|are|did|do|biggest|largest)\b/i.test(t);
  if (directive && !(question && !/\b(please|set|cut|raise|lower|keep|don'?t|stop|pause|block|switch|send|reply with|confirm)\b/i.test(t))) return "DIRECTIVE";
  if (question) return "QUESTION";
  if (/\bfyi\b|travel|out of office|for your information|just letting you know/i.test(t)) return "INFORMATIONAL";
  return "UNKNOWN";
}

export class FakeLlm implements LlmPort {
  readonly mode = "fake" as const;
  readonly model = "fake-flash-deterministic";
  /** Chaos hook: throw on the next N calls (simulates an invalid key / outage). */
  failNext = 0;

  private guard(): void {
    if (this.failNext > 0) {
      this.failNext--;
      throw Object.assign(new Error("simulated model outage (invalid key)"), { code: "UNAVAILABLE" });
    }
  }

  async classifyBatch(items: ClassifyInput[]): Promise<LlmResult<Classification[]>> {
    this.guard();
    const value = items.map(fakeClassify);
    return { value, usage: usage(this.model, items.map((i) => i.headline + i.body).join(""), JSON.stringify(value)), promptVersion: PROMPT_VERSIONS.CLASSIFY };
  }

  async resolveTickers(headline: string, body: string): Promise<LlmResult<string[]>> {
    this.guard();
    const t = `${headline} ${body}`;
    const hits = UNIVERSE.filter((u) => t.toLowerCase().includes(u.name.toLowerCase().split(" ")[0]!.toLowerCase())).map((u) => u.symbol);
    // A fake model may hallucinate (e.g. "NVDAA"); validation downstream must reject it.
    const tickerLike = [...t.matchAll(/\b([A-Z]{4,5})\b/g)].map((m) => m[1]!).filter((s) => !hits.includes(s));
    const value = [...new Set([...hits, ...tickerLike])].slice(0, 3);
    return { value, usage: usage(this.model, t, value.join(",")), promptVersion: PROMPT_VERSIONS.RESOLVE };
  }

  async checkInvalidation(i: InvalidationCheckInput): Promise<LlmResult<{ contradicts: boolean; confidence: number; reason: string }>> {
    this.guard();
    const t = `${i.newHeadline} ${i.newBody}`;
    const strong = /withdraw|cuts? guidance|miss|rejects|complete response|called off|terminat|halts|recall|restat|one-off/i.test(t);
    const weak = /downgrade|concern|probe|question/i.test(t);
    const value = strong
      ? { contradicts: true, confidence: 0.84, reason: `The new item ("${i.newHeadline.slice(0, 80)}") directly contradicts the thesis and matches its invalidation condition.` }
      : weak
        ? { contradicts: true, confidence: 0.41, reason: "Mildly negative, but does not meet the invalidation condition." }
        : { contradicts: false, confidence: 0.1, reason: "Does not bear on the thesis." };
    return { value, usage: usage("fake-strong-deterministic", t + i.thesis, value.reason), promptVersion: PROMPT_VERSIONS.INVALIDATE };
  }

  async classifyIntent(i: EmailIntentInput): Promise<LlmResult<{ intent: "DIRECTIVE" | "QUESTION" | "INFORMATIONAL" | "UNKNOWN"; confidence: number }>> {
    this.guard();
    const intent = fakeIntent(i.subject, i.body);
    return { value: { intent, confidence: intent === "UNKNOWN" ? 0.4 : 0.85 }, usage: usage("fake-strong-deterministic", i.body, intent), promptVersion: PROMPT_VERSIONS.INTENT };
  }

  async extractDirective(i: EmailIntentInput): Promise<LlmResult<DirectiveExtraction>> {
    this.guard();
    const value = fakeExtractDirective(i.body, i.subject);
    return { value, usage: usage("fake-strong-deterministic", i.body, JSON.stringify(value)), promptVersion: PROMPT_VERSIONS.DIRECTIVE };
  }

  async phrase(kind: "VERDICT" | "ANSWER" | "SUMMARY", facts: Record<string, unknown>, question?: string): Promise<LlmResult<string>> {
    this.guard();
    // Templates only: every figure comes from `facts` verbatim.
    const f = facts as Record<string, string | number | undefined>;
    let text: string;
    if (kind === "VERDICT") {
      text = f.opened || f.closed
        ? `${f.opened ?? 0} opened and ${f.closed ?? 0} closed; the portfolio stands at ${f.equity} (${f.cum_return}) with every limit respected${f.risk_events ? `, ${f.risk_events} risk event(s) logged` : ""}.`
        : `No trades: ${f.items_read ?? 0} items read and none cleared the ${f.threshold} threshold; the portfolio stands at ${f.equity} (${f.cum_return}) and nothing needs attention.`;
    } else if (kind === "ANSWER") {
      text = f.answer ? String(f.answer) : `I don't have a stored figure that answers "${(question ?? "").slice(0, 80)}". The dashboard has the full record.`;
    } else {
      text = `Nightwatch ran unattended for ${f.sessions} sessions and completed ${f.closed_trades} trades, each with a checkable written reason and source link. Every risk constraint held; the largest position was ${f.largest_position} of the portfolio and the worst single trade cost ${f.worst_trade_portfolio_pct} of the portfolio. ${f.directive_line ?? "No change of conditions was received."} Running cost averaged ${f.cost_per_session} per session. The return of ${f.total_return} against SPY's ${f.spy_return} is not evidence of skill in either direction: ${f.closed_trades} trades over five sessions is far too small a sample.`;
    }
    return { value: text, usage: usage(this.model, JSON.stringify(facts), text), promptVersion: PROMPT_VERSIONS[kind] };
  }
}
