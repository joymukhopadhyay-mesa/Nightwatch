/**
 * Environment loader.
 *
 * Rules (from the build brief):
 *  - Never crash on a missing env var. A missing key degrades that one feature; everything else keeps working.
 *  - The single exception is INV-1: if ALPACA_BASE_URL is anything but the paper host, refuse to start.
 *  - USE_FAKES=true (the default) selects the in-memory fake for every external port.
 */

export const PAPER_HOST = "paper-api.alpaca.markets";
export const PAPER_BASE_URL = `https://${PAPER_HOST}`;

export class PaperHostViolation extends Error {
  constructor(url: string) {
    super(
      `INV-1 VIOLATION: ALPACA_BASE_URL is "${url}". Nightwatch only ever talks to ${PAPER_BASE_URL}. ` +
        `Refusing to start. Paper trading only -- no live brokerage host is reachable from this codebase.`,
    );
    this.name = "PaperHostViolation";
  }
}

/** Pure check, used at boot AND inside the order adapter on every call (INV-1, §21.3). */
export function isPaperHost(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === PAPER_HOST && (u.port === "" || u.port === "443");
  } catch {
    return false;
  }
}

export function assertPaperHost(url: string | undefined | null): void {
  if (!isPaperHost(url)) throw new PaperHostViolation(String(url));
}

export type PortMode = "fake" | "real" | "unavailable";

function str(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name]?.trim() !== "" ? v : fallback;
}
function list(name: string, fallback: string[]): string[] {
  const v = str(name);
  if (!v) return fallback;
  return v
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export interface Env {
  useFakes: boolean;
  dryRun: boolean;
  alpaca: { baseUrl: string; dataUrl: string; keyId: string; secretKey: string; feed: string };
  gemini: { apiKey: string; modelFast: string; modelStrong: string };
  resend: { apiKey: string; webhookSecret: string; systemAddress: string };
  reportRecipient: string;
  directiveAllowlist: string[];
  databaseUrl: string;
  cronSecret: string;
  adminToken: string;
  opsToken: string;
  pilot: { startDate: string; endDate: string; initialCapital: number; familyCount: number };
  publicBaseUrl: string;
  edgarUserAgent: string;
  fakeNow: string;
  fakeMarket: "auto" | "open" | "closed";
  modes: { broker: PortMode; llm: PortMode; mailer: PortMode; news: PortMode; db: "neon" | "pglite" };
}

let cached: Env | null = null;

export function loadEnv(): Env {
  const useFakes = bool("USE_FAKES", true);
  const alpaca = {
    baseUrl: str("ALPACA_BASE_URL", PAPER_BASE_URL),
    dataUrl: str("ALPACA_DATA_URL", "https://data.alpaca.markets"),
    keyId: str("ALPACA_KEY_ID"),
    secretKey: str("ALPACA_SECRET_KEY"),
    feed: str("ALPACA_DATA_FEED", "iex"),
  };
  // INV-1 -- the one env problem that is fatal. Checked even in fake mode: a misconfigured
  // deployment must never be one flag-flip away from a live host.
  assertPaperHost(alpaca.baseUrl);

  const gemini = {
    apiKey: str("GEMINI_API_KEY"),
    modelFast: str("GEMINI_MODEL_FAST", "gemini-3.8-flash"),
    modelStrong: str("GEMINI_MODEL_STRONG", "gemini-3.8-flash"),
  };
  const resend = {
    apiKey: str("RESEND_API_KEY"),
    webhookSecret: str("RESEND_WEBHOOK_SECRET"),
    systemAddress: str("SYSTEM_EMAIL_ADDRESS", "nightwatch@example.resend.app"),
  };
  const databaseUrl = str("DATABASE_URL");

  const mode = (configured: boolean): PortMode => (useFakes ? "fake" : configured ? "real" : "unavailable");

  const fm = str("FAKE_MARKET", "auto").toLowerCase();
  return {
    useFakes,
    dryRun: bool("DRY_RUN", false),
    alpaca,
    gemini,
    resend,
    reportRecipient: str("REPORT_RECIPIENT", "squad_1@pg27.mesaschool.co"),
    directiveAllowlist: list("DIRECTIVE_SENDER_ALLOWLIST", ["squad_1@pg27.mesaschool.co"]),
    databaseUrl,
    cronSecret: str("CRON_SECRET"),
    adminToken: str("ADMIN_TOKEN"),
    opsToken: str("OPS_TOKEN"),
    pilot: {
      startDate: str("PILOT_START_DATE", "2026-12-14"),
      endDate: str("PILOT_END_DATE", "2026-12-18"),
      initialCapital: num("INITIAL_CAPITAL", 100_000),
      familyCount: num("FAMILY_COUNT", 14),
    },
    publicBaseUrl: str("PUBLIC_BASE_URL", ""),
    edgarUserAgent: str("EDGAR_USER_AGENT", "Nightwatch paper-trading research bot (contact: set EDGAR_USER_AGENT)"),
    fakeNow: str("FAKE_NOW", "2026-12-18T16:40:00Z"),
    fakeMarket: fm === "closed" ? "closed" : fm === "open" ? "open" : "auto",
    modes: {
      broker: mode(Boolean(alpaca.keyId && alpaca.secretKey)),
      llm: mode(Boolean(gemini.apiKey)),
      mailer: mode(Boolean(resend.apiKey)),
      // EDGAR and RSS need no key, so real news is always at least partially available.
      news: useFakes ? "fake" : "real",
      db: databaseUrl ? "neon" : "pglite",
    },
  };
}

export function env(): Env {
  if (!cached) cached = loadEnv();
  return cached;
}

/** Test hook: re-read process.env. */
export function resetEnvCache(): void {
  cached = null;
}

export interface Degradation {
  feature: string;
  message: string;
  key: string;
}

/** What is running on fakes / unavailable, for the banner on every page and for /api/health. */
export function degradations(e: Env = env()): Degradation[] {
  const out: Degradation[] = [];
  if (e.useFakes) {
    out.push({
      feature: "simulation",
      key: "USE_FAKES",
      message: "Demo mode: broker, news, model and email are deterministic simulations seeded with a sample pilot week.",
    });
  } else {
    if (e.modes.broker === "unavailable")
      out.push({ feature: "broker", key: "ALPACA_KEY_ID", message: "Broker keys missing: no orders are placed; dashboards show the last snapshot." });
    if (e.modes.llm === "unavailable")
      out.push({ feature: "llm", key: "GEMINI_API_KEY", message: "Model key missing: news is collected but not classified; no new trades." });
    if (e.modes.broker === "real" && e.modes.db === "pglite")
      out.push({ feature: "broker", key: "DATABASE_URL", message: "Broker keys present but no DATABASE_URL: orders are disabled until a durable database is configured (ADR-007)." });
    if (e.modes.mailer === "unavailable")
      out.push({ feature: "mailer", key: "RESEND_API_KEY", message: "Email key missing: reports are composed and stored but not sent." });
  }
  if (e.modes.db === "pglite")
    out.push({ feature: "db", key: "DATABASE_URL", message: "No DATABASE_URL: running on an in-memory Postgres seeded at boot. Data resets on restart." });
  if (e.dryRun) out.push({ feature: "dry-run", key: "DRY_RUN", message: "DRY_RUN: the full pipeline runs but order submission is simulated." });
  return out;
}
