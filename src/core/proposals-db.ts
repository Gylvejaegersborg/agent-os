import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { generateId } from "./id.js";

export type ProposalStatus = "PENDING" | "APPROVED" | "REJECTED";
export type CloudVerdict = "PASS" | "WARN" | "BLOCK" | "UNREVIEWED";

export interface BuildProposalRecord {
  id: string;
  title: string;
  targetFiles: string[];
  unifiedDiff: string;
  skillUpdate?: string;
  verificationCommand: string;
  riskLevel: "low" | "medium" | "high";
  rationale: string;
  probeOutput: string;
  probePassed: boolean;
  cloudVerdict: CloudVerdict;
  cloudNotes: string;
  status: ProposalStatus;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}

export interface CreateProposalInput {
  title: string;
  targetFiles: string[];
  unifiedDiff: string;
  skillUpdate?: string;
  verificationCommand: string;
  riskLevel: "low" | "medium" | "high";
  rationale: string;
  probeOutput: string;
  probePassed: boolean;
  cloudVerdict: CloudVerdict;
  cloudNotes: string;
}

const DEFAULT_DB_PATH = "C:\\ai-stack\\data\\approvals.db";

export class ProposalsDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_files TEXT NOT NULL,
        unified_diff TEXT NOT NULL,
        skill_update TEXT,
        verification_command TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        rationale TEXT NOT NULL,
        probe_output TEXT NOT NULL,
        probe_passed INTEGER NOT NULL,
        cloud_verdict TEXT NOT NULL,
        cloud_notes TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT
      );
    `);
  }

  create(input: CreateProposalInput): BuildProposalRecord {
    const id = generateId();
    const createdAt = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO proposals (
        id, title, target_files, unified_diff, skill_update,
        verification_command, risk_level, rationale, probe_output,
        probe_passed, cloud_verdict, cloud_notes, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
    `);
    stmt.run(
      id,
      input.title,
      JSON.stringify(input.targetFiles),
      input.unifiedDiff,
      input.skillUpdate ?? null,
      input.verificationCommand,
      input.riskLevel,
      input.rationale,
      input.probeOutput,
      input.probePassed ? 1 : 0,
      input.cloudVerdict,
      input.cloudNotes,
      createdAt
    );
    return this.get(id)!;
  }

  get(id: string): BuildProposalRecord | undefined {
    const row = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  list(status?: ProposalStatus): BuildProposalRecord[] {
    const rows = status
      ? (this.db
          .prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Record<string, unknown>[])
      : (this.db.prepare("SELECT * FROM proposals ORDER BY created_at DESC").all() as Record<
          string,
          unknown
        >[]);
    return rows.map((r) => this.mapRow(r));
  }

  resolve(
    id: string,
    status: "APPROVED" | "REJECTED",
    resolvedBy = "human"
  ): BuildProposalRecord {
    const existing = this.get(id);
    if (!existing) throw new Error(`Proposal ${id} not found`);
    if (existing.status !== "PENDING") {
      throw new Error(`Proposal ${id} is already ${existing.status}`);
    }
    const resolvedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE proposals SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?")
      .run(status, resolvedAt, resolvedBy, id);
    return this.get(id)!;
  }

  close(): void {
    this.db.close();
  }

  private mapRow(row: Record<string, unknown>): BuildProposalRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      targetFiles: JSON.parse(String(row.target_files)) as string[],
      unifiedDiff: String(row.unified_diff),
      skillUpdate: row.skill_update ? String(row.skill_update) : undefined,
      verificationCommand: String(row.verification_command),
      riskLevel: String(row.risk_level) as "low" | "medium" | "high",
      rationale: String(row.rationale),
      probeOutput: String(row.probe_output),
      probePassed: Number(row.probe_passed) === 1,
      cloudVerdict: String(row.cloud_verdict) as CloudVerdict,
      cloudNotes: String(row.cloud_notes),
      status: String(row.status) as ProposalStatus,
      createdAt: String(row.created_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : undefined,
      resolvedBy: row.resolved_by ? String(row.resolved_by) : undefined,
    };
  }
}
