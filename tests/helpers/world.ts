/** A fresh, isolated world for integration tests: in-memory Postgres, reference data, fake adapters, pinned clock. */
import { FakeBroker } from "@/lib/broker/fake";
import { setClock } from "@/lib/clock";
import { setPorts } from "@/lib/container";
import { createTestDb, setDbForProcess, type Db } from "@/lib/db/client";
import { FakeMailer } from "@/lib/email/fake";
import { env } from "@/lib/env";
import { FakeLlm } from "@/lib/llm/fake";
import { DEFAULT_POLICY } from "@/lib/policy/schema";
import type { NewsPort, RawNewsItem, SourceDescriptor } from "@/lib/ports";
import { seedReference } from "@/lib/seed/reference";
import { activatePolicy } from "@/lib/services/state";

/** News port that publishes exactly the items a test scripts, per source name. */
export class ScriptedNews implements NewsPort {
  readonly mode = "fake" as const;
  items: (RawNewsItem & { source: string })[] = [];
  failing = new Set<string>();
  async fetch(source: SourceDescriptor, since: Date, now: Date): Promise<RawNewsItem[]> {
    if (this.failing.has(source.name)) throw new Error(`simulated outage for ${source.name}`);
    return this.items.filter((i) => i.source === source.name && i.publishedAt > since && i.publishedAt <= now);
  }
  add(source: string, item: Partial<RawNewsItem> & { headline: string; publishedAt: Date }): void {
    const ext = item.externalId ?? `t-${this.items.length + 1}`;
    this.items.push({ source, externalId: ext, summary: item.summary ?? item.headline, url: item.url ?? `/evidence/ext/${ext}`, publisher: source, symbols: [], cik: null, raw: null, ...item });
  }
}

export interface World {
  db: Db;
  broker: FakeBroker;
  news: ScriptedNews;
  llm: FakeLlm;
  mailer: FakeMailer;
}

/** ET wall time -> Date (December: ET = UTC-5). */
export const et = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00-05:00`);

export async function makeWorld(at: Date): Promise<World> {
  setClock(at);
  const db = await createTestDb();
  const e = env();
  await seedReference(db, { demo: true, pilotStart: e.pilot.startDate, pilotEnd: e.pilot.endDate, initialCapital: e.pilot.initialCapital, familyCount: 2 });
  await activatePolicy(db, { params: { ...DEFAULT_POLICY }, derivedFrom: null, summary: "Baseline policy v1", actor: "SYSTEM", at: new Date("2026-12-11T00:00:00Z") });
  // Make the circuit-breaker baseline and snapshots sane from the start.
  setDbForProcess(db);
  const world: World = { db, broker: new FakeBroker(e.pilot.initialCapital), news: new ScriptedNews(), llm: new FakeLlm(), mailer: new FakeMailer() };
  setPorts({ broker: world.broker, news: world.news, llm: world.llm, mailer: world.mailer });
  return world;
}
