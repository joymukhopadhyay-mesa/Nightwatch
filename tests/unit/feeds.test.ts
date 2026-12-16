import { describe, expect, it } from "vitest";
import { parseFeed, splitGoogleNewsTitle } from "@/lib/sources/real";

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
