/**
 * Demo universe used by the fakes and the seed.
 * Companies are FICTIONAL so that simulated news never makes false claims about real firms.
 * SPY is real and used only as the benchmark series.
 */

export interface DemoAsset {
  symbol: string;
  name: string;
  exchange: string;
  sector: string;
  price: number;
  avgVolume: number;
  spreadBps: number;
  isEtf?: boolean;
  leveraged?: boolean;
  otc?: boolean;
  tradable?: boolean;
  cik?: string;
}

export const UNIVERSE: DemoAsset[] = [
  { symbol: "HLCN", name: "Halcyon Therapeutics", exchange: "NASDAQ", sector: "Healthcare", price: 48.2, avgVolume: 4_800_000, spreadBps: 6, cik: "0001900101" },
  { symbol: "VRDX", name: "Veridex Biosciences", exchange: "NASDAQ", sector: "Healthcare", price: 31.75, avgVolume: 3_100_000, spreadBps: 9, cik: "0001900102" },
  { symbol: "MRWV", name: "Marrowave Medical", exchange: "NYSE", sector: "Healthcare", price: 92.4, avgVolume: 1_900_000, spreadBps: 7, cik: "0001900103" },
  { symbol: "QNTL", name: "Quantel Systems", exchange: "NASDAQ", sector: "Technology", price: 62.4, avgVolume: 7_200_000, spreadBps: 4, cik: "0001900104" },
  { symbol: "ARCL", name: "Arclight Semiconductor", exchange: "NASDAQ", sector: "Technology", price: 118.6, avgVolume: 9_400_000, spreadBps: 3, cik: "0001900105" },
  { symbol: "NBLA", name: "Nebula Cloudworks", exchange: "NYSE", sector: "Technology", price: 74.1, avgVolume: 5_600_000, spreadBps: 5, cik: "0001900106" },
  { symbol: "CYPH", name: "Cypherline Security", exchange: "NASDAQ", sector: "Technology", price: 39.85, avgVolume: 6_300_000, spreadBps: 6, cik: "0001900107" },
  { symbol: "LUMN", name: "Lumenfield Software", exchange: "NYSE", sector: "Technology", price: 23.6, avgVolume: 2_400_000, spreadBps: 11, cik: "0001900108" },
  { symbol: "BRKS", name: "Brookstone Regional Bank", exchange: "NYSE", sector: "Financials", price: 54.3, avgVolume: 2_100_000, spreadBps: 8, cik: "0001900109" },
  { symbol: "PXWL", name: "Paxwell Payments", exchange: "NYSE", sector: "Financials", price: 81.2, avgVolume: 3_300_000, spreadBps: 5, cik: "0001900110" },
  { symbol: "KSTL", name: "Keystone Logistics", exchange: "NYSE", sector: "Industrials", price: 66.9, avgVolume: 1_700_000, spreadBps: 8, cik: "0001900111" },
  { symbol: "AERO", name: "Aerowing Dynamics", exchange: "NYSE", sector: "Industrials", price: 142.3, avgVolume: 2_600_000, spreadBps: 4, cik: "0001900112" },
  { symbol: "GRDN", name: "Gridline Power", exchange: "NYSE", sector: "Utilities", price: 44.1, avgVolume: 2_900_000, spreadBps: 6, cik: "0001900113" },
  { symbol: "PTRX", name: "Petrolux Energy", exchange: "NYSE", sector: "Energy", price: 37.4, avgVolume: 5_200_000, spreadBps: 5, cik: "0001900114" },
  { symbol: "SOLR", name: "Solarion Renewables", exchange: "NASDAQ", sector: "Energy", price: 19.8, avgVolume: 4_400_000, spreadBps: 10, cik: "0001900115" },
  { symbol: "TRVL", name: "Travelon Holdings", exchange: "NASDAQ", sector: "Consumer Discretionary", price: 58.7, avgVolume: 3_800_000, spreadBps: 6, cik: "0001900116" },
  { symbol: "FRSH", name: "Freshmark Foods", exchange: "NYSE", sector: "Consumer Staples", price: 27.3, avgVolume: 2_200_000, spreadBps: 9, cik: "0001900117" },
  { symbol: "VNTG", name: "Vantage Apparel", exchange: "NYSE", sector: "Consumer Discretionary", price: 33.9, avgVolume: 1_500_000, spreadBps: 12, cik: "0001900118" },
  { symbol: "ORBT", name: "Orbital Media", exchange: "NASDAQ", sector: "Communication Services", price: 46.5, avgVolume: 3_600_000, spreadBps: 7, cik: "0001900119" },
  { symbol: "MTLX", name: "Metalix Materials", exchange: "NYSE", sector: "Materials", price: 71.2, avgVolume: 1_800_000, spreadBps: 8, cik: "0001900120" },
  { symbol: "HVNS", name: "Havenstone REIT", exchange: "NYSE", sector: "Real Estate", price: 29.4, avgVolume: 1_300_000, spreadBps: 10, cik: "0001900121" },
  { symbol: "DLTA", name: "Deltaform Robotics", exchange: "NASDAQ", sector: "Industrials", price: 88.0, avgVolume: 2_700_000, spreadBps: 6, cik: "0001900122" },
  { symbol: "PIXL", name: "Pixelgate Interactive", exchange: "NASDAQ", sector: "Communication Services", price: 15.2, avgVolume: 6_900_000, spreadBps: 9, cik: "0001900123" },
  { symbol: "NOVA", name: "Novagene Labs", exchange: "NASDAQ", sector: "Healthcare", price: 4.1, avgVolume: 900_000, spreadBps: 40, cik: "0001900124" },
  { symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ARCA", sector: "Broad Market ETF", price: 612.4, avgVolume: 70_000_000, spreadBps: 1, isEtf: true },
  { symbol: "TRPL", name: "UltraPro 3x Index Bull ETF", exchange: "ARCA", sector: "Broad Market ETF", price: 88.3, avgVolume: 5_000_000, spreadBps: 3, isEtf: true, leveraged: true },
  { symbol: "GLDNQ", name: "Goldenquay Mining (OTC)", exchange: "OTC", sector: "Materials", price: 0.42, avgVolume: 200_000, spreadBps: 300, otc: true, tradable: false },
];

export const UNIVERSE_BY_SYMBOL = new Map(UNIVERSE.map((a) => [a.symbol, a]));

/** Deterministic PRNG (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Smooth, deterministic intraday price path for the fake broker. */
export function simulatedPrice(symbol: string, at: Date): number {
  const a = UNIVERSE_BY_SYMBOL.get(symbol);
  const base = a?.price ?? 50;
  const h = hashString(symbol);
  const t = at.getTime() / 60000; // minutes
  const p1 = (h % 1000) / 1000;
  const p2 = ((h >> 10) % 1000) / 1000;
  const drift = 0.018 * Math.sin(t / 360 + p1 * 6.28) + 0.008 * Math.sin(t / 47 + p2 * 6.28) + 0.003 * Math.sin(t / 7 + p1 * 3.1);
  return Math.round(base * (1 + drift) * 100) / 100;
}
