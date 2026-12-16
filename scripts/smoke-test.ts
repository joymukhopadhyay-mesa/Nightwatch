/**
 * Smoke test against a running deployment (default http://localhost:3000):
 *   npm run smoke -- https://your-app.vercel.app
 * Checks every route answers, the disclaimer is on every page, health responds, and cron rejects a missing token
 * once CRON_SECRET is configured. Never calls the broker or the model directly.
 */
const base = (process.argv[2] ?? process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const DISCLAIMER = "Paper trading simulation. No real money. Not investment advice.";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

async function get(path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, { redirect: "manual", ...init, signal: AbortSignal.timeout(90_000) });
  return { status: res.status, text: await res.text() };
}

async function main() {
  const checks: Check[] = [];
  const family = process.env.SMOKE_FAMILY_TOKEN ?? "e50e73e5d852f86822264cee"; // demo family 1 (fake mode)
  const opsToken = process.env.OPS_TOKEN ? `?token=${encodeURIComponent(process.env.OPS_TOKEN)}` : "";
  for (const [name, path] of [["home", "/"], ["summary", "/summary"], ["health", "/health"], ["ops", `/ops${opsToken}`], ["family", `/family/${family}`]] as const) {
    try {
      const r = await get(path);
      checks.push({ name: `${name} 200`, ok: r.status === 200, detail: `HTTP ${r.status}` });
      checks.push({ name: `${name} disclaimer`, ok: r.text.includes(DISCLAIMER), detail: r.text.includes(DISCLAIMER) ? "present" : "missing" });
    } catch (e) {
      checks.push({ name: `${name} 200`, ok: false, detail: String(e) });
    }
  }
  const bad = await get("/family/not-a-valid-family-token-000");
  checks.push({ name: "unknown family token 404", ok: bad.status === 404, detail: `HTTP ${bad.status}` });
  const h = await get("/api/health");
  checks.push({ name: "health responds", ok: h.status === 200, detail: h.text.slice(0, 120) });
  const cron = await get("/api/cron/health");
  checks.push({ name: "cron auth", ok: process.env.CRON_SECRET ? cron.status === 401 : cron.status === 200 || cron.status === 401, detail: `HTTP ${cron.status} without a token` });

  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(28)} ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `\n${failed} check(s) failed against ${base}` : `\nAll ${checks.length} checks passed against ${base}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
