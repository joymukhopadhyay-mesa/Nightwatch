"use client";
/**
 * Portfolio vs SPY, both indexed to the pilot baseline (% change) on ONE axis.
 * x is the sequence of market-hours snapshots (nights and weekends are skipped, not drawn flat); day ticks mark sessions.
 * Hover / touch shows a crosshair with both values; with the chart focused, arrow keys (and Home/End) step through points.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";

export interface EqPoint {
  t: string; // ISO
  equity: number;
  spy: number | null;
}


const fmtPct = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(2)}%`;
const fmtUsd = (x: number) => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const etParts = (iso: string) => {
  const d = new Date(iso);
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const g = (k: string) => f.find((p) => p.type === k)?.value ?? "";
  return { day: `${g("weekday")} ${g("day")}`, time: `${g("hour")}:${g("minute")}`, key: `${g("month")}${g("day")}` };
};

export function EquityChart({ points, label, height }: { points: EqPoint[]; label: string; /** Drawn height on wide screens (default 300). */ height?: number }) {
  const ref = useRef<SVGSVGElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId().replace(/:/g, "");
  // Drawn at its real pixel width so type stays at its set size on every screen (no viewBox scaling).
  const [w, setW] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const W = w;
  const H = w < 520 ? 230 : height ?? 300;
  const M = { t: 28, r: w < 520 ? 80 : 96, b: 26, l: 44 };

  const model = useMemo(() => {
    if (points.length < 2) return null;
    const e0 = points[0]!.equity;
    const s0 = points.find((p) => p.spy !== null)?.spy ?? null;
    const port = points.map((p) => (p.equity - e0) / e0);
    const spy = points.map((p) => (s0 && p.spy !== null ? (p.spy - s0) / s0 : null));
    const all = [...port, ...spy.filter((x): x is number => x !== null), 0];
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    const pad = Math.max(0.002, (hi - lo) * 0.12);
    lo -= pad;
    hi += pad;
    const step = niceStep((hi - lo) / 4);
    const ticks: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-12; v += step) ticks.push(Math.round(v / step) * step);
    // Sessions are separated by a small gap and the line breaks there: an overnight move is a gap, not an intraday spike.
    const GAP = 3;
    const pos: number[] = [];
    const breaks = new Set<number>();
    let u = 0;
    let prevKey = "";
    points.forEach((p, i) => {
      const k = etParts(p.t).key;
      if (i > 0 && k !== prevKey) {
        u += GAP;
        breaks.add(i);
      }
      pos.push(u);
      u += 1;
      prevKey = k;
    });
    const span = Math.max(1, pos[pos.length - 1]!);
    const x = (i: number) => M.l + (pos[i]! / span) * (W - M.l - M.r);
    const y = (v: number) => M.t + (1 - (v - lo) / (hi - lo)) * (H - M.t - M.b);
    const path = (vals: (number | null)[]) => vals.map((v, i) => (v === null ? "" : `${i === 0 || vals[i - 1] === null || breaks.has(i) ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`)).join("");
    const segs: [number, number][] = [];
    let segStart = 0;
    for (let i = 1; i <= points.length; i++) if (i === points.length || breaks.has(i)) { segs.push([segStart, i - 1]); segStart = i; }
    const floor = H - M.b;
    const area = segs.map(([a, b]) => `M${x(a).toFixed(1)},${floor}${port.slice(a, b + 1).map((v, j) => `L${x(a + j).toFixed(1)},${y(v).toFixed(1)}`).join("")}L${x(b).toFixed(1)},${floor}Z`).join("");
    const days: { i: number; label: string }[] = [];
    let prev = "";
    points.forEach((p, i) => {
      const k = etParts(p.t);
      if (k.key !== prev) days.push({ i, label: k.day });
      prev = k.key;
    });
    // Drop a day label that would collide with the next one (e.g. a one-point baseline day).
    const labelled = days.filter((d, j) => j === days.length - 1 || x(days[j + 1]!.i) - x(d.i) > 44);
    return { port, spy, ticks, x, y, portPath: path(port), spyPath: path(spy), area, days: labelled };
  }, [points, W, H]);

  if (!model) return <p className="empty">The chart appears once at least two portfolio snapshots exist.</p>;
  const last = points.length - 1;
  const pEnd = model.port[last]!;
  const sEnd = model.spy[last];
  // keep the two end labels apart
  let yp = model.y(pEnd);
  let ys = sEnd !== null && sEnd !== undefined ? model.y(sEnd) : null;
  if (ys !== null && Math.abs(yp - ys) < 16) {
    if (yp < ys) { yp -= (16 - (ys - yp)) / 2; ys += (16 - (ys - yp)) / 2; } else { ys -= (16 - (yp - ys)) / 2; yp += (16 - (yp - ys)) / 2; }
  }

  const onMove = (ev: React.PointerEvent<SVGSVGElement>) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const px = ((ev.clientX - r.left) / r.width) * W;
    // nearest point by drawn x (sessions are spaced unevenly)
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i <= last; i++) {
      const d = Math.abs(model.x(i) - px);
      if (d < bd) { bd = d; best = i; }
    }
    setHover(best);
  };
  const onKey = (ev: React.KeyboardEvent<SVGSVGElement>) => {
    const cur = hover ?? last;
    const next = ev.key === "ArrowLeft" ? cur - 1 : ev.key === "ArrowRight" ? cur + 1 : ev.key === "Home" ? 0 : ev.key === "End" ? last : null;
    if (next === null) return;
    ev.preventDefault();
    setHover(Math.max(0, Math.min(last, next)));
  };
  const h = hover !== null ? { i: hover, p: points[hover]!, port: model.port[hover]!, spy: model.spy[hover] ?? null, when: etParts(points[hover]!.t) } : null;
  const hx = h ? model.x(h.i) : 0;
  const tipLeft = h ? Math.max(70, Math.min(W - 70, hx)) : 0;

  return (
    <div className="eq" ref={box}>
      <svg
        ref={ref}
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${label}. Focus and use the arrow keys to read values.`}
        tabIndex={0}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        onPointerDown={onMove}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
      >
        <defs>
          <linearGradient id={`${gid}-area`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.32} />
            <stop offset="60%" stopColor="var(--accent)" stopOpacity={0.07} />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity={0} />
          </linearGradient>
          <radialGradient id={`${gid}-halo`}>
            <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.45} />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity={0} />
          </radialGradient>
          <filter id={`${gid}-glow`} x="-10%" y="-30%" width="120%" height="160%">
            <feGaussianBlur stdDeviation="4" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <g className="grid">
          {model.ticks.map((t) => (
            <line key={t} x1={M.l} x2={W - M.r} y1={model.y(t)} y2={model.y(t)} />
          ))}
        </g>
        <g className="axis">
          {model.ticks.map((t) => (
            <text key={t} x={M.l - 8} y={model.y(t) + 4} textAnchor="end">
              {t === 0 ? "0%" : fmtPct(t).replace(".00", "")}
            </text>
          ))}
          {model.days.map((d) => (
            <text key={d.i} x={model.x(d.i)} y={H - 6} textAnchor="start">
              {d.label}
            </text>
          ))}
        </g>
        <line className="base" x1={M.l} x2={W - M.r} y1={model.y(0)} y2={model.y(0)} />
        <path d={model.area} fill={`url(#${gid}-area)`} />
        <path className="l-spy" d={model.spyPath} />
        <path className="l-port" d={model.portPath} filter={`url(#${gid}-glow)`} />
        {!h && (
          <>
            <circle cx={model.x(last)} cy={model.y(pEnd)} r={16} fill={`url(#${gid}-halo)`} />
            <circle className="end-dot" cx={model.x(last)} cy={model.y(pEnd)} r={5} fill="var(--accent)" />
          </>
        )}
        {ys !== null && sEnd !== null && sEnd !== undefined && <circle className="end-dot" cx={model.x(last)} cy={model.y(sEnd)} r={3.5} fill="var(--mark-2)" />}
        <text className="end-label" x={model.x(last) + 12} y={yp + 4}>
          Fund {fmtPct(pEnd)}
        </text>
        {ys !== null && sEnd !== null && sEnd !== undefined && (
          <text className="end-label" x={model.x(last) + 12} y={ys + 4} style={{ fill: "var(--text-3)" }}>
            SPY {fmtPct(sEnd)}
          </text>
        )}
        {h && (
          <g>
            <rect x={hx - 26} y={M.t} width={52} height={H - M.t - M.b} fill={`url(#${gid}-halo)`} opacity={0.35} />
            <line className="cross" x1={hx} x2={hx} y1={M.t} y2={H - M.b} />
            <line className="cross-h" x1={M.l} x2={W - M.r} y1={model.y(h.port)} y2={model.y(h.port)} />
            {h.spy !== null && <circle cx={hx} cy={model.y(h.spy)} r={4} fill="var(--mark-2)" stroke="var(--bg)" strokeWidth={2} />}
            <circle cx={hx} cy={model.y(h.port)} r={14} fill={`url(#${gid}-halo)`} />
            <circle cx={hx} cy={model.y(h.port)} r={5} fill="var(--bg)" stroke="var(--accent)" strokeWidth={2.5} />
          </g>
        )}
        <rect x={M.l} y={M.t} width={W - M.l - M.r} height={H - M.t - M.b} fill="transparent" />
      </svg>
      {h && (
        <div className="eq-tip" role="status" style={{ left: `${(tipLeft / W) * 100}%`, top: `${(Math.min(model.y(h.port), h.spy !== null ? model.y(h.spy) : 1e9) / H) * 100}%` }}>
          <b className="num">{fmtUsd(h.p.equity)}</b>
          <span>
            Fund {fmtPct(h.port)}
            {h.spy !== null ? ` · SPY ${fmtPct(h.spy)}` : ""}
          </span>
          <span className="faint">
            {h.when.day}, {h.when.time} ET
          </span>
        </div>
      )}
    </div>
  );
}

function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}
