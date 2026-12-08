import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateId } from "./id.js";

export const EMBEDDING_DIMENSIONS = 256;
export const MEMORY_PROMOTION_THRESHOLD = 40;
export const DEFAULT_MEMORY_DB_PATH = "C:\\ai-stack\\data\\knowledge.db";

export interface FactInput {
  scope: string;
  subject: string;
  predicate: string;
  objectValue: string;
  confidence?: number;
  validFrom?: string;
  recordedAt?: string;
  supersedesExisting?: boolean;
}
export interface BiTemporalFact extends Required<Omit<FactInput, "supersedesExisting">> {
  id: string;
  validUntil: string | null;
  supersedesId: string | null;
}
export interface FactQueryOptions {
  scope?: string | string[];
  asOf?: string;
  text?: string;
  limit?: number;
}
export interface EpisodicEvent {
  id: string;
  sessionId: string;
  scope: string;
  role: string;
  content: string;
  createdAt: string;
  consolidatedAt: string | null;
  consolidationScore: number | null;
}
export interface AppendEpisodicInput {
  sessionId: string;
  scope: string;
  role: string;
  content: string;
  createdAt?: string;
}
export interface MemoryEmbedder {
  embed(text: string): Promise<number[]>;
}
export interface UnifiedMemoryOptions {
  dbPath?: string;
  /** Supply a connected node:sqlite DatabaseSync for deterministic tests or shared transactions. */
  db?: DatabaseSync;
  embedder?: MemoryEmbedder;
  /** Optional sqlite-vec extension file. Without it, vectors are stored as float32 BLOBs and ranked locally. */
  sqliteVecExtensionPath?: string;
}
export interface RecallOptions extends FactQueryOptions {
  vectorWeight?: number;
  textWeight?: number;
}
export interface MemorySnippet {
  fact: BiTemporalFact;
  score: number;
  source: "hybrid" | "fts" | "vector";
  text: string;
}

interface FactRow extends Record<string, unknown> {
  id: string; scope: string; subject: string; predicate: string; object_value: string;
  confidence: number; valid_from: string; valid_until: string | null; recorded_at: string;
  supersedes_id: string | null;
}
const asFact = (r: FactRow): BiTemporalFact => ({
  id: r.id, scope: r.scope, subject: r.subject, predicate: r.predicate, objectValue: r.object_value,
  confidence: Number(r.confidence), validFrom: r.valid_from, validUntil: r.valid_until,
  recordedAt: r.recorded_at, supersedesId: r.supersedes_id,
});

/** OpenAI-compatible local EmbeddingGemma client; callers can inject a deterministic embedder in tests. */
export function createLocalMemoryEmbedder(baseUrl = "http://127.0.0.1:8090/v1", model = "embeddinggemma-2"): MemoryEmbedder {
  return {
    async embed(text) {
      const response = await fetch(`${baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: text, dimensions: EMBEDDING_DIMENSIONS }),
      });
      if (!response.ok) throw new Error(`Local embedding request failed (${response.status}): ${await response.text()}`);
      const data = await response.json() as { data?: Array<{ embedding?: number[] }> };
      const rawVector = data.data?.[0]?.embedding;
      if (!Array.isArray(rawVector) || rawVector.length < EMBEDDING_DIMENSIONS || rawVector.some((v) => !Number.isFinite(v))) {
        throw new Error(`Embedding response must contain at least ${EMBEDDING_DIMENSIONS} finite numbers`);
      }
      // llama-server currently returns EmbeddingGemma's full 768d vector even
      // when `dimensions: 256` is requested. Matryoshka dimensions are a
      // prefix, so truncate to the sqlite-vec schema and renormalize the slice.
      const vector = rawVector.slice(0, EMBEDDING_DIMENSIONS);
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      if (!Number.isFinite(norm) || norm === 0) throw new Error("Embedding prefix has zero or invalid L2 norm");
      const normalized = vector.map((value) => value / norm);
      validateVector(normalized);
      return normalized;
    },
  };
}

function validateVector(vector: unknown): asserts vector is number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || vector.some((v) => !Number.isFinite(v))) {
    throw new Error(`Embedding must contain exactly ${EMBEDDING_DIMENSIONS} finite numbers`);
  }
}
function vectorBlob(vector: number[]): Uint8Array {
  validateVector(vector);
  const copy = new Float32Array(vector);
  return new Uint8Array(copy.buffer.slice(0));
}
function decodeVector(blob: Uint8Array): number[] {
  const copy = new Uint8Array(blob);
  return Array.from(new Float32Array(copy.buffer));
}
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) { dot += a[i]! * b[i]!; aa += a[i]! ** 2; bb += b[i]! ** 2; }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}
function assertTimestamp(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be a valid ISO timestamp`);
}

export class UnifiedMemory {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly embedder?: MemoryEmbedder;
  private hasVec0 = false;

  constructor(options: UnifiedMemoryOptions = {}) {
    this.ownsDb = !options.db;
    this.embedder = options.embedder;
    if (options.db) this.db = options.db;
    else {
      const dbPath = options.dbPath ?? process.env.LOCAL_MEMORY_DB_PATH ?? DEFAULT_MEMORY_DB_PATH;
      mkdirSync(dirname(dbPath), { recursive: true });
      this.db = new DatabaseSync(dbPath);
    }
    if (options.sqliteVecExtensionPath) {
      this.db.enableLoadExtension(true);
      this.db.loadExtension(options.sqliteVecExtensionPath);
      this.db.enableLoadExtension(false);
    }
    this.initMemoryDb();
  }

  initMemoryDb(): void {
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodic_events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, scope TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, created_at TEXT NOT NULL, consolidated_at TEXT,
        consolidation_score REAL
      );
      CREATE INDEX IF NOT EXISTS episodic_unconsolidated_idx ON episodic_events(consolidated_at, created_at);
      CREATE TABLE IF NOT EXISTS bi_temporal_facts (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, predicate TEXT NOT NULL,
        object_value TEXT NOT NULL, confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
        valid_from TEXT NOT NULL, valid_until TEXT, recorded_at TEXT NOT NULL, supersedes_id TEXT,
        FOREIGN KEY(supersedes_id) REFERENCES bi_temporal_facts(id)
      );
      CREATE INDEX IF NOT EXISTS facts_scope_valid_idx ON bi_temporal_facts(scope, valid_from, valid_until);
      CREATE INDEX IF NOT EXISTS facts_identity_idx ON bi_temporal_facts(scope, subject, predicate);
      CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(subject, predicate, object_value, scope, content='bi_temporal_facts', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS facts_fts_insert AFTER INSERT ON bi_temporal_facts BEGIN
        INSERT INTO facts_fts(rowid, subject, predicate, object_value, scope) VALUES (new.rowid, new.subject, new.predicate, new.object_value, new.scope);
      END;
      CREATE TRIGGER IF NOT EXISTS facts_fts_delete AFTER DELETE ON bi_temporal_facts BEGIN
        INSERT INTO facts_fts(facts_fts, rowid, subject, predicate, object_value, scope) VALUES ('delete', old.rowid, old.subject, old.predicate, old.object_value, old.scope);
      END;
      CREATE TRIGGER IF NOT EXISTS facts_fts_update AFTER UPDATE OF subject, predicate, object_value, scope ON bi_temporal_facts BEGIN
        INSERT INTO facts_fts(facts_fts, rowid, subject, predicate, object_value, scope) VALUES ('delete', old.rowid, old.subject, old.predicate, old.object_value, old.scope);
        INSERT INTO facts_fts(rowid, subject, predicate, object_value, scope) VALUES (new.rowid, new.subject, new.predicate, new.object_value, new.scope);
      END;
    `);
    try {
      this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS fact_vectors USING vec0(embedding FLOAT[256] distance_metric=cosine)");
      this.hasVec0 = true;
    } catch {
      // sqlite-vec is an optional in-process extension. The portable SQLite
      // fallback stores the same 256d float32 vectors and ranks them locally.
      this.hasVec0 = false;
      this.db.exec(`CREATE TABLE IF NOT EXISTS fact_vectors (
        fact_id TEXT PRIMARY KEY REFERENCES bi_temporal_facts(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL CHECK(length(embedding) = 1024)
      )`);
    }
  }

  async assertFact(input: FactInput): Promise<BiTemporalFact> {
    const now = input.recordedAt ?? new Date().toISOString();
    const validFrom = input.validFrom ?? now;
    assertTimestamp(now, "recordedAt"); assertTimestamp(validFrom, "validFrom");
    const confidence = input.confidence ?? 1;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error("confidence must be between 0 and 1");
    const id = generateId();
    const existing = this.db.prepare(`SELECT * FROM bi_temporal_facts WHERE scope=? AND subject=? AND predicate=? AND valid_until IS NULL ORDER BY recorded_at DESC LIMIT 1`).get(input.scope, input.subject, input.predicate) as FactRow | undefined;
    const supersedes = Boolean(existing && input.supersedesExisting && existing.object_value !== input.objectValue);
    const supersedesId = supersedes ? existing!.id : null;
    const insert = this.db.prepare(`INSERT INTO bi_temporal_facts(id,scope,subject,predicate,object_value,confidence,valid_from,valid_until,recorded_at,supersedes_id) VALUES(?,?,?,?,?,?,?,NULL,?,?)`);
    const transaction = this.db.prepare("SELECT 1"); void transaction;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (supersedes) this.db.prepare("UPDATE bi_temporal_facts SET valid_until=? WHERE id=? AND valid_until IS NULL").run(now, existing!.id);
      insert.run(id, input.scope, input.subject, input.predicate, input.objectValue, confidence, validFrom, now, supersedesId);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (this.embedder) await this.storeEmbedding(id, `${input.subject} ${input.predicate} ${input.objectValue} ${input.scope}`);
    return asFact(this.db.prepare("SELECT * FROM bi_temporal_facts WHERE id=?").get(id) as FactRow);
  }

  invalidateFact(factId: string, validUntilIso: string): boolean {
    assertTimestamp(validUntilIso, "validUntilIso");
    return this.db.prepare("UPDATE bi_temporal_facts SET valid_until=? WHERE id=? AND valid_until IS NULL").run(validUntilIso, factId).changes > 0;
  }

  queryFactsAt(options: FactQueryOptions = {}): BiTemporalFact[] {
    const at = options.asOf ?? new Date().toISOString(); assertTimestamp(at, "asOf");
    const clauses = ["valid_from <= ?", "(valid_until IS NULL OR valid_until > ?)"];
    const args: (string | number)[] = [at, at];
    if (typeof options.scope === "string") { clauses.push("scope = ?"); args.push(options.scope); }
    else if (options.scope?.length) { clauses.push(`scope IN (${options.scope.map(() => "?").join(",")})`); args.push(...options.scope); }
    if (options.text?.trim()) {
      const terms = options.text.trim().split(/\s+/).map((s) => `"${s.replaceAll('"', '""')}"`).join(" AND ");
      clauses.push("id IN (SELECT f.id FROM bi_temporal_facts f JOIN facts_fts ON f.rowid=facts_fts.rowid WHERE facts_fts MATCH ?)"); args.push(terms);
    }
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const rows = this.db.prepare(`SELECT * FROM bi_temporal_facts WHERE ${clauses.join(" AND ")} ORDER BY valid_from DESC, recorded_at DESC LIMIT ?`).all(...args, limit) as FactRow[];
    return rows.map(asFact);
  }

  async recallContext(query: string, options: RecallOptions = {}): Promise<MemorySnippet[]> {
    const limit = Math.min(Math.max(options.limit ?? 8, 1), 50);
    const facts = this.queryFactsAt({ ...options, limit: 1000 });
    if (!facts.length) return [];
    const ftsScores = new Map<string, number>();
    try {
      const ftsRows = this.db.prepare(`SELECT f.id, bm25(facts_fts) AS rank FROM facts_fts JOIN bi_temporal_facts f ON f.rowid=facts_fts.rowid WHERE facts_fts MATCH ?`).all(query.trim().split(/\s+/).map((s) => `"${s.replaceAll('"', '""')}"`).join(" OR ")) as Array<{id:string;rank:number}>;
      ftsRows.forEach((r) => ftsScores.set(r.id, 1 / (1 + Math.max(0, Number(r.rank)))));
    } catch { /* Empty/invalid FTS query: semantic path can still return results. */ }
    const vectorScores = new Map<string, number>();
    if (this.embedder) {
      const qv = await this.embedder.embed(query); validateVector(qv);
      if (this.hasVec0) {
        try {
          const totalFacts = Number((this.db.prepare("SELECT COUNT(*) AS n FROM bi_temporal_facts").get() as {n:number}).n);
          const rows = this.db.prepare("SELECT f.id AS fact_id, v.distance FROM fact_vectors v JOIN bi_temporal_facts f ON f.rowid=v.rowid WHERE v.embedding MATCH ? AND k = ?").all(JSON.stringify(qv), Math.max(totalFacts, 1)) as Array<{fact_id:string;distance:number}>;
          rows.forEach((r) => vectorScores.set(r.fact_id, Math.max(0, 1 - Number(r.distance))));
        } catch { /* Older sqlite-vec builds may not support text primary keys; use portable BLOB ranking. */ }
      }
      if (!this.hasVec0) {
        const rows = this.db.prepare("SELECT fact_id, embedding FROM fact_vectors").all() as Array<{fact_id:string;embedding:Uint8Array}>;
        for (const row of rows) vectorScores.set(row.fact_id, (cosineSimilarity(qv, decodeVector(row.embedding)) + 1) / 2);
      }
    }
    const wt = options.textWeight ?? 0.5, wv = options.vectorWeight ?? 0.5;
    return facts.map((fact) => {
      const fs = ftsScores.get(fact.id) ?? 0, vs = vectorScores.get(fact.id) ?? 0;
      const source: MemorySnippet["source"] = fs && vs ? "hybrid" : fs ? "fts" : "vector";
      return { fact, score: wt * fs + wv * vs, source, text: `${fact.subject} ${fact.predicate} ${fact.objectValue}` };
    }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async appendEpisodicEvent(input: AppendEpisodicInput): Promise<EpisodicEvent> {
    const event: EpisodicEvent = { id: generateId(), sessionId: input.sessionId, scope: input.scope, role: input.role, content: input.content, createdAt: input.createdAt ?? new Date().toISOString(), consolidatedAt: null, consolidationScore: null };
    assertTimestamp(event.createdAt, "createdAt");
    this.db.prepare("INSERT INTO episodic_events(id,session_id,scope,role,content,created_at) VALUES(?,?,?,?,?,?)").run(event.id,event.sessionId,event.scope,event.role,event.content,event.createdAt);
    return event;
  }

  getUnconsolidatedEvents(limit = 100): EpisodicEvent[] {
    const rows = this.db.prepare("SELECT * FROM episodic_events WHERE consolidated_at IS NULL ORDER BY created_at,id LIMIT ?").all(Math.min(Math.max(Math.trunc(limit),1),1000)) as Array<Record<string,unknown>>;
    return rows.map((r) => ({ id:String(r.id),sessionId:String(r.session_id),scope:String(r.scope),role:String(r.role),content:String(r.content),createdAt:String(r.created_at),consolidatedAt:null,consolidationScore:null }));
  }

  markEventsConsolidated(ids: string[], scores: number[] | Record<string, number>, consolidatedAt = new Date().toISOString()): number {
    assertTimestamp(consolidatedAt,"consolidatedAt");
    if (Array.isArray(scores) && scores.length !== ids.length) throw new Error("scores must have one entry per event id");
    const update = this.db.prepare("UPDATE episodic_events SET consolidated_at=?, consolidation_score=? WHERE id=? AND consolidated_at IS NULL");
    let count = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      ids.forEach((id,i) => { const score = Array.isArray(scores) ? scores[i]! : scores[id] ?? 0; if (!Number.isFinite(score) || score < 0 || score > 100) throw new Error("consolidation score must be between 0 and 100"); count += Number(update.run(consolidatedAt,score,id).changes); });
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    return count;
  }

  /** Qualifying promotion candidates for the IdleConsolidator's MEMORY.md / USER.md pipeline. */
  getPromotionCandidates(minimumScore = MEMORY_PROMOTION_THRESHOLD): EpisodicEvent[] {
    return (this.db.prepare("SELECT * FROM episodic_events WHERE consolidated_at IS NOT NULL AND consolidation_score >= ? ORDER BY consolidated_at,created_at").all(minimumScore) as Array<Record<string,unknown>>).map((r) => ({id:String(r.id),sessionId:String(r.session_id),scope:String(r.scope),role:String(r.role),content:String(r.content),createdAt:String(r.created_at),consolidatedAt:String(r.consolidated_at),consolidationScore:Number(r.consolidation_score)}));
  }

  close(): void { if (this.ownsDb) this.db.close(); }

  private async storeEmbedding(id: string, text: string): Promise<void> {
    const vector = await this.embedder!.embed(text); validateVector(vector);
    if (this.hasVec0) {
      const row = this.db.prepare("SELECT rowid FROM bi_temporal_facts WHERE id=?").get(id) as {rowid:number};
      this.db.prepare("INSERT INTO fact_vectors(rowid,embedding) VALUES(?,?)").run(row.rowid,JSON.stringify(vector));
    } else this.db.prepare("INSERT OR REPLACE INTO fact_vectors(fact_id,embedding) VALUES(?,?)").run(id,vectorBlob(vector));
  }
}

export function initMemoryDb(options: UnifiedMemoryOptions = {}): UnifiedMemory { return new UnifiedMemory(options); }
