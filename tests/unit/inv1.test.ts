/** INV-1: paper only. The one environment problem that is fatal rather than degraded. */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AlpacaBroker } from "@/lib/broker/alpaca";
import { assertPaperHost, isPaperHost, loadEnv, PaperHostViolation, resetEnvCache } from "@/lib/env";

const LIVE = "https://api.alpaca.markets";
const saved = process.env.ALPACA_BASE_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.ALPACA_BASE_URL;
  else process.env.ALPACA_BASE_URL = saved;
  resetEnvCache();
});

describe("INV-1 paper host", () => {
  it.each([
    [LIVE, false],
    ["http://paper-api.alpaca.markets", false],
    ["https://paper-api.alpaca.markets.evil.example", false],
    ["https://paper-api.alpaca.markets:8443", false],
    ["https://user@api.alpaca.markets", false],
    ["", false],
    ["https://paper-api.alpaca.markets", true],
    ["https://paper-api.alpaca.markets/", true],
  ])("isPaperHost(%s) = %s", (url, ok) => {
    expect(isPaperHost(url)).toBe(ok);
  });

  it("loadEnv refuses a live base URL", () => {
    process.env.ALPACA_BASE_URL = LIVE;
    resetEnvCache();
    expect(() => loadEnv()).toThrow(PaperHostViolation);
    expect(() => assertPaperHost(LIVE)).toThrow(/INV-1/);
  });

  it("the order adapter re-checks on construction and on every call", async () => {
    expect(() => new AlpacaBroker({ baseUrl: LIVE, dataUrl: "https://data.alpaca.markets", keyId: "x", secretKey: "y", feed: "iex" } as never)).toThrow(PaperHostViolation);
    const b = new AlpacaBroker({ baseUrl: "https://paper-api.alpaca.markets", dataUrl: "https://data.alpaca.markets", keyId: "x", secretKey: "y", feed: "iex" } as never);
    (b as unknown as { cfg: { baseUrl: string } }).cfg.baseUrl = LIVE; // mutated after boot
    await expect(b.getAccount()).rejects.toThrow(PaperHostViolation);
  });

  it("the boot assertion makes the process exit non-zero", () => {
    const tsx = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const r = spawnSync(process.execPath, [tsx, "-e", "import('./lib/boot').then(m => m.bootAssertions())"], {
      cwd: process.cwd(),
      env: { ...process.env, ALPACA_BASE_URL: LIVE },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toMatch(/boot\.refused/);
  });
});
