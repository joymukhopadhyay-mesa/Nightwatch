/**
 * A trade, read as prose and in order: the news -> what the model concluded (and what would prove it wrong)
 * -> the six weighted factors against the bar -> the 17 checks with the binding one marked -> the sizing arithmetic
 * -> the outcome. Everything shown was recorded at decision time.
 */
import type { TradeStory as Story } from "@/lib/queries";
import { day, eventLabel, et, exitLabel, ist, pct, pctSigned, price, signOf, usd, usdSigned } from "@/lib/format";
import { shortDate } from "@/lib/time";

const CHECK_LABEL: Record<string, string> = {
  THESIS_REQUIRED: "Written thesis",
  POSITION_CAP: "Position cap",
  CASH_FLOOR: "Cash floor",
  NO_MARGIN: "No borrowing",
  MAX_CONCURRENT: "Open positions",
  SECTOR_CAP: "Sector cap",
  NO_PYRAMIDING: "Not already held",
  ASSET_TRADABLE: "US-listed, tradable",
  MIN_PRICE: "Price ≥ $5",
  MIN_LIQUIDITY: "Liquidity",
  INSTRUMENT_TYPE: "No leveraged ETFs",
  DRAWDOWN_BREAKER: "Loss limits",
  KILL_SWITCH: "Trading enabled",
  ENTRY_WINDOW: "Entry window",
  MIN_QTY: "At least one share",
  FINAL_DAY: "Not the last day",
  NOT_HALTED: "Quote available",
};

function checkValue(name: string, c: Record<string, unknown>): string {
  const n = (k: string) => Number(c[k] ?? 0);
  switch (name) {
    case "POSITION_CAP": return `${pct(n("post_trade_pct"))} vs ${pct(n("evaluated_at_pct"))}`;
    case "CASH_FLOOR": return `${usd(n("cash_after"), 0)} left, floor ${usd(n("floor_usd"), 0)}`;
    case "NO_MARGIN": return `paid from cash`;
    case "MAX_CONCURRENT": return `${n("open_positions")} of ${n("max_positions")}`;
    case "SECTOR_CAP": return `${pct(n("post_trade_pct"))} ${String(c.sector ?? "")}`;
    case "MIN_PRICE": return price(n("last_price"));
    case "MIN_LIQUIDITY": return `${(n("avg_volume_20d") / 1e6).toFixed(1)}M shares/day`;
    case "MIN_QTY": return `${n("qty")} shares`;
    case "ENTRY_WINDOW": return `${Math.round(n("minutes_since_open"))} min after open`;
    case "DRAWDOWN_BREAKER": return `${pctSigned(n("session_pl_pct"))} today`;
    case "ASSET_TRADABLE": return String(c.exchange ?? "");
    default: return "";
  }
}

export function TradeStoryBody({ t }: { t: Story }) {
  const sz = t.sizing;
  const open = t.status === "OPEN" || t.status === "CLOSING" || t.status === "PENDING";
  return (
    <div className="story">
      <div className="step">
        <p className="s-name">The news</p>
        <div>
          <p className="prose">
            <a href={t.news.url} target={t.news.url.startsWith("http") ? "_blank" : undefined} rel="noreferrer">
              {t.news.headline}
            </a>
          </p>
          <p className="meta">
            {t.news.publisher ?? t.news.source}, {day(t.news.publishedAt)} at {et(t.news.publishedAt)} ET ({ist(t.news.publishedAt)} IST). Source: {t.news.source}.
          </p>
        </div>
      </div>

      <div className="step">
        <p className="s-name">What the model concluded</p>
        <div>
          <p className="prose">{t.thesis}</p>
          {t.analysis && (
            <p className="meta">
              Read as {eventLabel(t.analysis.event)}, {t.analysis.direction.toLowerCase()}, {Math.round(t.analysis.confidence * 100)}% confident
              {t.analysis.materiality !== null ? `, materiality ${t.analysis.materiality.toFixed(2)}` : ""}. Model: {t.analysis.model}.
            </p>
          )}
          {t.analysis?.invalidation && (
            <p className="if">
              <b>Wrong if:</b> {t.analysis.invalidation}
            </p>
          )}
        </div>
      </div>

      <div className="step">
        <p className="s-name">Why it cleared the bar</p>
        <div>
          <div className="factors" role="table" aria-label="Six-factor conviction score">
            {t.factors.map((f) => (
              <div className="factor" role="row" key={f.key}>
                <span className="f-label" role="cell">{f.label}</span>
                <span className="f-bar" role="cell" aria-label={`${f.value.toFixed(2)}`}>
                  <i style={{ width: `${Math.max(1, f.value * 100)}%` }} />
                </span>
                <span role="cell" className="num">{f.value.toFixed(2)}</span>
                <span role="cell" className="f-w">× {f.weight.toFixed(2)}</span>
              </div>
            ))}
          </div>
          <div className="score-line">
            <div className="score-track" aria-label={`Score ${t.score.toFixed(3)} against a bar of ${t.tau?.toFixed(2)}`}>
              <i style={{ width: `${t.score * 100}%` }} />
              {t.tau !== null && <span className="tau" style={{ left: `${t.tau * 100}%` }} />}
            </div>
            <div className="score-cap">
              <span>
                Score <b className="num">{t.score.toFixed(3)}</b> (weighted geometric mean)
              </span>
              <span>Bar in force {t.tau?.toFixed(2) ?? "?"}</span>
            </div>
          </div>
          {Object.keys(t.sourceTrust).length > 0 && (
            <p className="meta">
              Source trust at the time: {Object.entries(t.sourceTrust).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", ")}.
            </p>
          )}
        </div>
      </div>

      <div className="step">
        <p className="s-name">17 risk checks</p>
        <div>
          <div className="checks">
            {t.checks.map((c) => {
              const binding = t.binding?.rule === c.rule;
              return (
                <div className="check" key={c.rule} data-binding={binding} data-passed={c.passed}>
                  <span className="c-id">{c.rule}</span>
                  <span>
                    {CHECK_LABEL[c.name] ?? c.name}
                    {binding ? " (closest)" : ""}
                    <small>{checkValue(c.name, c.computed) || (c.passed ? "passed" : "failed")}</small>
                  </span>
                </div>
              );
            })}
          </div>
          {t.binding && (
            <p className="meta">
              The closest limit was {CHECK_LABEL[t.binding.name]?.toLowerCase() ?? t.binding.name}, at {pct(t.binding.utilisation, 0)} of its allowance. All checks ran in plain code; none were judged by the model.
            </p>
          )}
        </div>
      </div>

      {sz && (
        <div className="step">
          <p className="s-name">How much to buy</p>
          <div>
            <div className="arith">
              <div className={sz.binding === "TARGET" ? "bind" : ""}>
                Target
                <b>{pct(sz.targetPct, 2)}</b>
                {usd(sz.targetNotional ?? sz.targetPct * sz.equity, 0)}
              </div>
              <div className={sz.binding !== "TARGET" ? "bind" : ""}>
                Headroom
                <b>{usd(Math.min(sz.capHeadroom ?? Infinity, sz.cashHeadroom ?? Infinity, sz.sectorHeadroom ?? Infinity), 0)}</b>
                smallest of cap, cash, sector
              </div>
              <div>
                Shares
                <b>{sz.qty}</b>
                at limit {price(sz.limitPrice)}
              </div>
              <div>
                Actual
                <b>{pct(sz.actualPct, 2)}</b>
                {usd(sz.actualNotional, 2)}
              </div>
            </div>
            <p className="arith-note">
              Target = 8% × (0.6 + 0.4 × {sz.norm?.toFixed(3)}) of {usd(sz.equity, 0)}. Sized from cash, never buying power; rounded down to whole shares, then
              re-checked against the 9.5% line before the order went out.
            </p>
          </div>
        </div>
      )}

      <div className="step">
        <p className="s-name">Outcome</p>
        <div>
          {open ? (
            <div className="outcome">
              <span className="o-big">Open</span>
              <span>
                Bought {t.qty} at {price(t.entryPrice)} on {t.entryAt ? `${day(t.entryAt)}, ${et(t.entryAt)} ET` : "—"}. Take-profit {price(t.tp)}, stop {price(t.sl)}. Sold by{" "}
                {shortDate(t.plannedExit)} at the latest.
              </span>
            </div>
          ) : (
            <div className="outcome">
              <span className="o-big num" data-sign={signOf(t.pnlUsd)}>{usdSigned(t.pnlUsd)}</span>
              <span>
                {pctSigned(t.pnlPct)} {t.holding === 0 ? "the same day" : `after ${t.holding ?? "?"} session${t.holding === 1 ? "" : "s"}`}. Bought at {price(t.entryPrice)}, sold at {price(t.exitPrice)}{" "}
                {t.exitAt ? `on ${day(t.exitAt)}, ${et(t.exitAt)} ET` : ""}: {exitLabel(t.exitReason)}.
              </span>
            </div>
          )}
          {t.exitNews && (
            <p className="meta">
              Triggered by: <a href={t.exitNews.url}>{t.exitNews.headline}</a>
            </p>
          )}
          <p className="meta">
            Policy v{t.policyVersion}. Order id {t.clientOrderId ?? "—"}.
          </p>
        </div>
      </div>
    </div>
  );
}

export function TradeStoryRow({ t, open = false }: { t: Story; open?: boolean }) {
  const closed = t.status === "CLOSED";
  return (
    <details className="story-row" open={open} id={`trade-${t.id}`}>
      <summary>
        <span className="c-when muted">{t.entryAt ? `${day(t.entryAt)} ${et(t.entryAt)}` : "pending"}</span>
        <span className="sym">{t.symbol}</span>
        <span className="c-head" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t.analysis ? `${eventLabel(t.analysis.event)}: ` : ""}
          {t.company}
        </span>
        <span className="r num c-exit">{closed ? <span className="chip">{exitLabel(t.exitReason)}</span> : <span className="chip" data-tone="state">open</span>}</span>
        <span className="r num pnl" data-sign={closed ? signOf(t.pnlUsd) : undefined}>{closed ? `${usdSigned(t.pnlUsd)} (${pctSigned(t.pnlPct)})` : `${t.qty} @ ${price(t.entryPrice)}`}</span>
        <span className="chev" aria-hidden>›</span>
      </summary>
      <TradeStoryBody t={t} />
    </details>
  );
}
