import { localInferenceConfig } from "../config.js";
import { requestApproval, listApprovals } from "../core/approvals.js";
import { UnifiedMemory, type BiTemporalFact, type EpisodicEvent } from "../core/unified-memory.js";
import { VramArbiter } from "../core/vram-arbiter.js";

export interface ExtractedFact {
  scope: string;
  subject: string;
  predicate: string;
  object_value: string;
  confidence: number;
  valid_from: string;
  supersedes_existing: boolean;
}
export interface ScoredMemoryCandidate {
  event_id: string;
  score: number;
  target?: "MEMORY.md" | "USER.md";
  draft?: string;
}
export interface SkillOrCodeProposal {
  kind: "skill" | "code_diff";
  title: string;
  rationale: string;
  skill_name?: string;
  skill_content?: string;
  target_files?: string[];
  unified_diff?: string;
  verification_command?: string;
}
export interface ConsolidationOutput {
  facts: ExtractedFact[];
  memory_scores: ScoredMemoryCandidate[];
  memory_candidates: ScoredMemoryCandidate[];
  harness_proposal: SkillOrCodeProposal | null;
}
export interface IdleConsolidatorOptions {
  memory: UnifiedMemory;
  arbiter: VramArbiter;
  /** Idle time reported by the BaseSpace HUD or gateway, in milliseconds. */
  getIdleDurationMs: () => number;
  idleThresholdMs?: number;
  batchSize?: number;
  agentId?: string;
  sessionId?: string;
  modelUrl?: string;
  modelName?: string;
  /** Injectable inference call for deterministic unit tests. */
  callModel?: (events: EpisodicEvent[], signal: AbortSignal) => Promise<string>;
  /** Injectable persistence hook; defaults to the durable local approvals stream. */
  queueApproval?: typeof requestApproval;
}
export interface ConsolidationPassResult {
  status: "skipped" | "completed";
  reason?: "not_idle" | "no_events";
  eventsProcessed: number;
  factsWritten: number;
  approvalsQueued: number;
}

const MAX_BATCH_SIZE = 20;
const DEFAULT_IDLE_THRESHOLD_MS = 5 * 60_000;
const SYSTEM_PROMPT = `You are the local idle memory consolidator. Use only the supplied event batch. Return one JSON object and no prose with this exact shape:
{"facts":[{"scope":"personal|agent:<id>|project:<name>","subject":"...","predicate":"...","object_value":"...","confidence":0.0,"valid_from":"ISO-8601","supersedes_existing":false}],"memory_scores":[{"event_id":"every supplied event exactly once","score":0,"target":"MEMORY.md or USER.md (required at score >=40)","draft":"proposed concise update (required at score >=40)"}],"harness_proposal":null}
Score EVERY supplied event from 0 through 100. Scores below 40 need no target or draft. For scores of 40 or above, only propose durable useful memory and supply a target and concise draft. For recurring workflow friction or repeated multi-step tool patterns, harness_proposal may be {"kind":"skill"|"code_diff","title":"...","rationale":"...","skill_name":"...","skill_content":"...","target_files":[...],"unified_diff":"...","verification_command":"..."}. Do not claim anything was applied. Proposals require human approval.`;

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}
function parseJsonObject(raw: string): unknown {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  if (start < 0) throw new Error("Local consolidator did not return a JSON object");
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const c = cleaned[i]!;
    if (inString) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(cleaned.slice(start, i + 1)) as unknown;
  }
  throw new Error("Local consolidator returned incomplete JSON");
}
function validateOutput(value: unknown, eventIds: Set<string>): ConsolidationOutput {
  if (!value || typeof value !== "object") throw new Error("Consolidation output must be an object");
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.facts) || !Array.isArray(raw.memory_scores)) throw new Error("Consolidation output must include facts and memory_scores arrays");
  const facts = raw.facts.map((item): ExtractedFact => {
    if (!item || typeof item !== "object") throw new Error("Each extracted fact must be an object");
    const fact = item as Record<string, unknown>;
    for (const key of ["scope", "subject", "predicate", "object_value", "valid_from"] as const) if (typeof fact[key] !== "string" || !fact[key].trim()) throw new Error(`Extracted fact requires ${key}`);
    if (typeof fact.confidence !== "number" || fact.confidence < 0 || fact.confidence > 1) throw new Error("Fact confidence must be in [0,1]");
    if (!Number.isFinite(Date.parse(fact.valid_from as string))) throw new Error("Fact valid_from must be an ISO timestamp");
    if (typeof fact.supersedes_existing !== "boolean") throw new Error("Fact supersedes_existing must be boolean");
    return fact as unknown as ExtractedFact;
  });
  const memory_scores = raw.memory_scores.map((item): ScoredMemoryCandidate => {
    if (!item || typeof item !== "object") throw new Error("Each memory candidate must be an object");
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.event_id !== "string" || !eventIds.has(candidate.event_id)) throw new Error("Memory candidate references an event outside the current batch");
    if (typeof candidate.score !== "number" || !Number.isFinite(candidate.score) || candidate.score < 0 || candidate.score > 100) throw new Error("Memory candidate score must be in [0,100]");
    if (candidate.score >= 40 && candidate.target !== "MEMORY.md" && candidate.target !== "USER.md") throw new Error("Scores >= 40 require target MEMORY.md or USER.md");
    if (candidate.score >= 40 && (typeof candidate.draft !== "string" || !candidate.draft.trim())) throw new Error("Scores >= 40 require a memory draft");
    return candidate as unknown as ScoredMemoryCandidate;
  });
  if (memory_scores.length !== eventIds.size || new Set(memory_scores.map((entry)=>entry.event_id)).size !== eventIds.size) throw new Error("Return exactly one memory score for every event in the batch");
  let harness_proposal = raw.harness_proposal as SkillOrCodeProposal | null | undefined;
  if (harness_proposal !== undefined && harness_proposal !== null) {
    if (typeof harness_proposal !== "object" || !["skill", "code_diff"].includes(harness_proposal.kind) || !harness_proposal.title?.trim() || !harness_proposal.rationale?.trim()) throw new Error("Harness proposal must include a valid kind, title, and rationale");
    if (harness_proposal.kind === "skill" && (!harness_proposal.skill_name?.trim() || !harness_proposal.skill_content?.trim())) throw new Error("Skill proposals need skill_name and skill_content");
    if (harness_proposal.kind === "code_diff" && (!harness_proposal.target_files?.length || typeof harness_proposal.unified_diff !== "string")) throw new Error("Code proposals need target_files and unified_diff");
  } else harness_proposal = null;
  const memory_candidates=memory_scores.filter((entry)=>entry.score>=40);
  return { facts, memory_scores, memory_candidates, harness_proposal };
}

async function callLocalModel(events: EpisodicEvent[], signal: AbortSignal, url: string, model: string): Promise<string> {
  const response = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    body: JSON.stringify({
      model, messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: JSON.stringify(events) }],
      temperature: 1, top_p: 0.95, max_tokens: 4096, stream: false, id_slot: 1, cache_prompt: true,
      chat_template_kwargs: { thinking: "high" }, response_format: { type: "json_object" },
    }),
  });
  if (!response.ok) throw new Error(`Local consolidation request failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Local consolidation response did not contain message content");
  return content;
}

/** Bounded, approval-gated idle pass. It never edits curated files or repository files directly. */
export class IdleConsolidator {
  private readonly options: Required<Pick<IdleConsolidatorOptions, "idleThresholdMs" | "batchSize" | "agentId" | "sessionId" | "modelUrl" | "modelName">> & IdleConsolidatorOptions;
  constructor(options: IdleConsolidatorOptions) {
    this.options = {
      ...options,
      idleThresholdMs: options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS,
      batchSize: Math.max(1, Math.min(Math.trunc(options.batchSize ?? MAX_BATCH_SIZE), MAX_BATCH_SIZE)),
      agentId: options.agentId ?? "hemera",
      sessionId: options.sessionId ?? "idle-consolidator",
      modelUrl: options.modelUrl ?? `${localInferenceConfig.baseUrl}/chat/completions`,
      modelName: options.modelName ?? localInferenceConfig.model,
    };
  }

  async runConsolidationPass(signal: AbortSignal): Promise<ConsolidationPassResult> {
    throwIfAborted(signal);
    if (this.options.getIdleDurationMs() < this.options.idleThresholdMs) return { status:"skipped",reason:"not_idle",eventsProcessed:0,factsWritten:0,approvalsQueued:0 };
    const events = this.options.memory.getUnconsolidatedEvents(this.options.batchSize);
    if (!events.length) return { status:"skipped",reason:"no_events",eventsProcessed:0,factsWritten:0,approvalsQueued:0 };
    const queue = this.options.queueApproval ?? requestApproval;
    try {
      await this.options.arbiter.acquireLease("idle_consolidator", { model:"ornith", signal });
      const leaseSignal = this.options.arbiter.getBackgroundSignal();
      const combinedSignal = leaseSignal ? AbortSignal.any([signal, leaseSignal]) : signal;
      throwIfAborted(combinedSignal);
      const raw = await (this.options.callModel ?? ((batch, s) => callLocalModel(batch, s, this.options.modelUrl, this.options.modelName)))(events, combinedSignal);
      throwIfAborted(combinedSignal);
      const output = validateOutput(parseJsonObject(raw), new Set(events.map((event) => event.id)));
      const recordedAt = new Date().toISOString();
      let factsWritten = 0;
      for (const fact of output.facts) {
        throwIfAborted(combinedSignal);
        const existing = this.options.memory.queryFactsAt({ scope:fact.scope, asOf:recordedAt }).find((current: BiTemporalFact) => current.subject === fact.subject && current.predicate === fact.predicate && current.objectValue === fact.object_value);
        if (existing) continue;
        await this.options.memory.assertFact({ scope:fact.scope,subject:fact.subject,predicate:fact.predicate,objectValue:fact.object_value,confidence:fact.confidence,validFrom:fact.valid_from,recordedAt,supersedesExisting:fact.supersedes_existing });
        factsWritten++;
      }
      let approvalsQueued = 0;
      const promotionCandidates = output.memory_candidates.filter((candidate) => candidate.score >= 40);
      if (promotionCandidates.length) {
        throwIfAborted(combinedSignal);
        const args = { kind:"memory_promotion", updates:promotionCandidates.map(({event_id,score,target,draft}) => ({eventId:event_id,score,target,draft})) };
        await this.queueOnce(queue, { agentId:this.options.agentId,sessionId:this.options.sessionId,toolName:"memory.promote",args,reason:`Idle consolidation drafted ${promotionCandidates.length} MEMORY.md/USER.md update(s). Review and approve before any file is changed.` });
        approvalsQueued++;
      }
      if (output.harness_proposal) {
        throwIfAborted(combinedSignal);
        const proposal = output.harness_proposal;
        const toolName = proposal.kind === "skill" ? "harness.skill-proposal" : "harness.code-proposal";
        await this.queueOnce(queue, { agentId:this.options.agentId,sessionId:this.options.sessionId,toolName,args:{kind:proposal.kind,proposal},reason:`Idle consolidation drafted a ${proposal.kind} proposal. Nothing is written until you review and approve it.` });
        approvalsQueued++;
      }
      // The memory database is updated only after all facts and approval items have been durably accepted.
      throwIfAborted(combinedSignal);
      const scoresById=new Map(output.memory_scores.map((entry)=>[entry.event_id,entry.score]));
      this.options.memory.markEventsConsolidated(events.map((event) => event.id), events.map((event) => scoresById.get(event.id) ?? 0), recordedAt);
      return { status:"completed",eventsProcessed:events.length,factsWritten,approvalsQueued };
    } finally {
      // Restore the Spark service after each finite idle pass. Repeated preemption safely reuses the live lease.
      await this.options.arbiter.preemptToLive();
    }
  }

  private async queueOnce(queue: typeof requestApproval, input: Parameters<typeof requestApproval>[0]): Promise<void> {
    const prior = await listApprovals({ agentId:input.agentId,sessionId:input.sessionId });
    const serialized = JSON.stringify(input.args);
    if (prior.some((approval) => approval.toolName === input.toolName && JSON.stringify(approval.args) === serialized)) return;
    await queue(input);
  }
}

export function runConsolidationPass(options: IdleConsolidatorOptions, signal: AbortSignal): Promise<ConsolidationPassResult> {
  return new IdleConsolidator(options).runConsolidationPass(signal);
}
