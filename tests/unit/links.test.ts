import { describe, expect, it } from "vitest";
import { BLOCKED_STATUSES, isListingUrl, readableLink } from "@/lib/sources/links";

describe("isListingUrl", () => {
  it("flags Business Wire section pages", () => {
    expect(isListingUrl("https://www.businesswire.com/newsroom/industry/energy")).toBe(true);
    expect(isListingUrl("https://www.businesswire.com/newsroom/industry/health/pharmaceutical")).toBe(true);
    expect(isListingUrl("https://www.businesswire.com/newsroom")).toBe(true);
  });
  it("flags home and search pages", () => {
    expect(isListingUrl("https://www.example.com/")).toBe(true);
    expect(isListingUrl("https://www.benzinga.com/search?q=Acme%20beats")).toBe(true);
  });
  it("keeps real article links", () => {
    expect(isListingUrl("https://www.businesswire.com/news/home/20261216012345/en/APi-Group-Updates-Outlook")).toBe(false);
    expect(isListingUrl("https://www.globenewswire.com/news-release/2026/12/16/3422694/14450/en/micron-and-apple.html")).toBe(false);
    expect(isListingUrl("https://www.marketscreener.com/news/alibaba-wins-eu-approval-ce7850dfd08df422")).toBe(false);
    expect(isListingUrl("https://www.sec.gov/Archives/edgar/data/1/000000000026000001/0000000000-26-000001-index.htm")).toBe(false);
  });
  it("never flags local or malformed links", () => {
    expect(isListingUrl("/evidence/ext/abc")).toBe(false);
    expect(isListingUrl("not a url")).toBe(false);
    expect(isListingUrl("")).toBe(false);
    expect(isListingUrl(null)).toBe(false);
  });
});

describe("readableLink", () => {
  it("swaps a listing page for the evidence page", () => {
    expect(readableLink("https://www.businesswire.com/newsroom/industry/energy", "alpaca-123")).toBe("/evidence/ext/alpaca-123");
  });
  it("leaves articles, and listings with no stored id, alone", () => {
    expect(readableLink("https://www.globenewswire.com/news-release/2026/a.html", "alpaca-1")).toBe("https://www.globenewswire.com/news-release/2026/a.html");
    expect(readableLink("https://www.businesswire.com/newsroom/industry/energy", null)).toBe("https://www.businesswire.com/newsroom/industry/energy");
  });
});

describe("blocked statuses", () => {
  it("treats bot blocks as unverifiable, not broken", () => {
    expect([401, 403, 429].every((s) => BLOCKED_STATUSES.has(s))).toBe(true);
    expect(BLOCKED_STATUSES.has(404)).toBe(false);
    expect(BLOCKED_STATUSES.has(500)).toBe(false);
  });
});

import { afterEach, vi } from "vitest";
import { runLinkCheck } from "@/lib/services/ops";
import type { Db } from "@/lib/db/client";

describe("runLinkCheck classification", () => {
  afterEach(() => vi.unstubAllGlobals());

  const rows = [
    { id: "t-ok", news_url: "https://ok.example.com/news/a", symbol: "A" },
    { id: "t-blocked", news_url: "https://blocked.example.com/news/b", symbol: "B" },
    { id: "t-gone", news_url: "https://gone.example.com/news/c", symbol: "C" },
    { id: "t-down", news_url: "https://down.example.com/news/d", symbol: "D" },
    { id: "t-listing", news_url: "https://www.businesswire.com/newsroom/industry/energy", symbol: "E" },
    { id: "t-local", news_url: "/evidence/ext/x", symbol: "F" },
  ];
  const db = { query: async () => rows } as unknown as Db;

  it("separates broken, blocked and section-page links, and only broken is a failure", async () => {
    const probed: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      probed.push(url);
      if (url.includes("blocked")) return { status: 403 };
      if (url.includes("gone")) return { status: 404 };
      if (url.includes("down")) throw Object.assign(new Error("boom"), { name: "TimeoutError" });
      return { status: 200 };
    });
    const r = await runLinkCheck(db);
    expect(r.checked).toBe(6);
    expect(r.broken.map((b) => b.trade).sort()).toEqual(["t-down", "t-gone"]);
    expect(r.blocked.map((b) => b.trade)).toEqual(["t-blocked"]);
    expect(r.listing.map((b) => b.trade)).toEqual(["t-listing"]);
    expect(probed.some((u) => u.includes("businesswire"))).toBe(false); // section pages and local links are never probed
  });
});
