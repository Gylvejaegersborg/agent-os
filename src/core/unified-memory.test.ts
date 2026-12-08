import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedMemory, type MemoryEmbedder } from "./unified-memory.js";

const roots: string[] = [];
const stores: UnifiedMemory[] = [];
function makeMemory(embedder?: MemoryEmbedder): UnifiedMemory {
  const root = mkdtempSync(join(tmpdir(), "agent-os-memory-")); roots.push(root);
  const memory = new UnifiedMemory({ dbPath: join(root, "knowledge.db"), embedder }); stores.push(memory);
  return memory;
}
afterEach(() => {
  for (const memory of stores.splice(0)) memory.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const fixed = (text: string): number[] => {
  const vector = Array(256).fill(0) as number[];
  vector[text.toLowerCase().includes("coffee") ? 0 : text.toLowerCase().includes("tea") ? 1 : 2] = 1;
  return vector;
};

describe("UnifiedMemory", () => {
  it("initializes WAL schema, FTS5, and episodic tables", () => {
    const memory = makeMemory();
    expect(memory.db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
    const tables = memory.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => (r as {name:string}).name);
    expect(tables).toContain("episodic_events");
    expect(tables).toContain("bi_temporal_facts");
    expect(tables).toContain("facts_fts");
    expect(tables).toContain("fact_vectors");
  });

  it("closes a conflicting current fact and links the superseding fact", async () => {
    const memory = makeMemory();
    const old = await memory.assertFact({ scope:"personal", subject:"user", predicate:"favorite drink", objectValue:"coffee", recordedAt:"2025-01-01T00:00:00.000Z" });
    const next = await memory.assertFact({ scope:"personal", subject:"user", predicate:"favorite drink", objectValue:"tea", recordedAt:"2025-02-01T00:00:00.000Z", supersedesExisting:true });
    expect(next.supersedesId).toBe(old.id);
    expect(memory.queryFactsAt({asOf:"2025-01-15T00:00:00.000Z"}).map((f)=>f.objectValue)).toEqual(["coffee"]);
    expect(memory.queryFactsAt({asOf:"2025-03-01T00:00:00.000Z"}).map((f)=>f.objectValue)).toEqual(["tea"]);
    expect(memory.queryFactsAt({asOf:"2025-03-01T00:00:00.000Z",scope:"project:alpha"})).toEqual([]);
  });

  it("keeps invalidated facts available before their valid-until time", async () => {
    const memory = makeMemory();
    const fact = await memory.assertFact({scope:"agent:a",subject:"build",predicate:"command",objectValue:"npm run build",validFrom:"2025-01-01T00:00:00Z"});
    expect(memory.invalidateFact(fact.id,"2025-04-01T00:00:00Z")).toBe(true);
    expect(memory.queryFactsAt({scope:"agent:a",asOf:"2025-03-01T00:00:00Z"})).toHaveLength(1);
    expect(memory.queryFactsAt({scope:"agent:a",asOf:"2025-05-01T00:00:00Z"})).toHaveLength(0);
  });

  it("hybrid-ranks scoped active facts using FTS5 and injected 256d vectors", async () => {
    const embedder: MemoryEmbedder = { embed: async (text) => fixed(text) };
    const memory = makeMemory(embedder);
    const coffee = await memory.assertFact({scope:"personal",subject:"user",predicate:"likes",objectValue:"coffee beans"});
    await memory.assertFact({scope:"project:alpha",subject:"coffee",predicate:"uses",objectValue:"SQLite"});
    await memory.assertFact({scope:"personal",subject:"user",predicate:"likes",objectValue:"herbal tea"});
    const results = await memory.recallContext("coffee", {scope:"personal"});
    expect(results[0]?.fact.id).toBe(coffee.id);
    expect(results[0]?.source).toBe("hybrid");
    expect(results[0]?.text).toContain("coffee beans");
  });

  it("batches episodic capture and consolidation, surfacing score 40+ for promotion", async () => {
    const memory = makeMemory();
    const a = await memory.appendEpisodicEvent({sessionId:"s1",scope:"personal",role:"user",content:"Prefers concise answers"});
    const b = await memory.appendEpisodicEvent({sessionId:"s1",scope:"agent:a",role:"assistant",content:"Build passed"});
    expect(memory.getUnconsolidatedEvents(1).map((e)=>e.id)).toEqual([a.id]);
    expect(memory.markEventsConsolidated([a.id,b.id],[55,20])).toBe(2);
    expect(memory.getUnconsolidatedEvents()).toEqual([]);
    expect(memory.getPromotionCandidates()).toMatchObject([{id:a.id,consolidationScore:55}]);
  });
});
