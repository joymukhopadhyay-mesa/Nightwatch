import { describe, expect, it } from "vitest";
import { parseFeed, splitGoogleNewsTitle } from "@/lib/sources/real";
import { backoffMinutes, MIN_POLL_MINUTES } from "@/lib/services/ingest";

describe("feed parsing", () => {
  it("splits the publisher off a Google News title", () => {
    expect(splitGoogleNewsTitle("Nvidia stock halves from October's record high - Financial Times")).toEqual({
      headline: "Nvidia stock halves from October's record high",
      publisher: "Financial Times",
    });
  });

  it("splits on the last separator only, keeping hyphens inside the headline", () => {
    expect(splitGoogleNewsTitle("Acme - Beta merger approved - Reuters")).toEqual({ headline: "Acme - Beta merger approved", publisher: "Reuters" });
  });

  it("leaves a title alone when there is no plausible publisher suffix", () => {
    expect(splitGoogleNewsTitle("Acme raises guidance")).toEqual({ headline: "Acme raises guidance", publisher: null });
    const long = `Acme raises guidance - ${"and then a very long continuation that is clearly part of the headline itself".repeat(1)}`;
    expect(splitGoogleNewsTitle(long).publisher).toBeNull();
  });

  it("reads Atom <updated> dates (SEC EDGAR carries no <published>)", () => {
    const xml = `<feed><entry><title>8-K - ACME CORP (0001234567) (Filer)</title><link href="https://www.sec.gov/x"/><updated>2026-12-15T17:28:41-05:00</updated><id>urn:x</id></entry></feed>`;
    const [e] = parseFeed(xml);
    expect(e?.published?.toISOString()).toBe("2026-12-15T22:28:41.000Z");
  });
});

describe("source pacing (A-PACING)", () => {
  const http = (status: number, retryAfterSec?: number) => Object.assign(new Error(`HTTP ${status} from news.google.com`), { status, retryAfterSec });

  it("waits 30 minutes after a first refusal, doubling on repeats, capped at 4 hours", () => {
    expect(backoffMinutes(http(429), 0)).toBe(30);
    expect(backoffMinutes(http(429), 1)).toBe(60);
    expect(backoffMinutes(http(503), 2)).toBe(120);
    expect(backoffMinutes(http(429), 9)).toBe(240);
  });

  it("honours a longer Retry-After, still capped", () => {
    expect(backoffMinutes(http(429, 90 * 60), 0)).toBe(90);
    expect(backoffMinutes(http(429, 24 * 3600), 0)).toBe(240);
  });

  it("does not back off on errors that are not rate limits", () => {
    expect(backoffMinutes(http(404), 0)).toBeNull();
    expect(backoffMinutes(new Error("network down"), 3)).toBeNull();
    expect(backoffMinutes(new Error("HTTP 429 from example.com"), 0)).toBe(30);
  });

  it("polls Google News at most every 30 minutes", () => {
    expect(MIN_POLL_MINUTES["news.google.com"]).toBe(30);
  });
});
