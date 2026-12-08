// Model abstraction: swappable adapters behind one interface, mirroring
// the pattern every harness in the study converged on (Hermes' provider
// registry, DeepSeek Harness's ctx.llm, Pi's pi-ai package). The scaffold
// ships one adapter — a deterministic stub — so the whole system is
// runnable with zero API keys; real adapters (Anthropic, OpenAI, etc.)
// implement the exact same three-method interface.

/** An image sent with one user message (a screenshot from the HUD), base64 without the data: prefix. */
export interface ModelImage {
  mediaType: "image/png" | "image/jpeg";
  data: string;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Only on user messages, and only for the turn they were sent with: images are never stored (see runTurn). */
  images?: ModelImage[];
}

export const MAX_TURN_IMAGES = 2;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Validates a turn's `images` (absent → none): at most MAX_TURN_IMAGES, png/jpeg only, each MAX_IMAGE_BYTES decoded
 *  at most, and the bytes must start like the type they claim. Returns the images, or why they were refused. */
export function parseTurnImages(raw: unknown): ModelImage[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "images must be an array of {mediaType, data}";
  if (raw.length > MAX_TURN_IMAGES) return `at most ${MAX_TURN_IMAGES} images per turn`;
  const out: ModelImage[] = [];
  for (const [i, item] of raw.entries()) {
    const r = (item ?? {}) as Record<string, unknown>;
    if (r.mediaType !== "image/png" && r.mediaType !== "image/jpeg") return `images[${i}]: mediaType must be image/png or image/jpeg`;
    if (typeof r.data !== "string" || !r.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.data)) return `images[${i}]: data must be base64 (no data: prefix)`;
    // Checked on the length before decoding, so an oversized image is never decoded at all.
    if (Math.floor((r.data.length * 3) / 4) - (r.data.match(/=+$/)?.[0].length ?? 0) > MAX_IMAGE_BYTES) return `images[${i}]: over ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
    const head = Buffer.from(r.data.slice(0, 16), "base64");
    const isPng = head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const isJpeg = head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    if (r.mediaType === "image/png" ? !isPng : !isJpeg) return `images[${i}]: the data is not a ${r.mediaType === "image/png" ? "PNG" : "JPEG"}`;
    out.push({ mediaType: r.mediaType, data: r.data });
  }
  return out;
}

/** What a model that can't see images gets instead, so it knows something was there and can say so. */
export const NO_VISION_NOTE = "(a screenshot was attached, but this model can't see images)";

/** The message text plus NO_VISION_NOTE when it carried images — for adapters that only take text. */
export function textWithImageNote(m: ModelMessage): string {
  return m.images?.length ? `${m.content}\n\n${NO_VISION_NOTE}` : m.content;
}

export interface ModelResponse {
  content: string;
  toolCall?: { name: string; args: Record<string, unknown> };
  /** All the calls the reply carried, in order, when the adapter can parse several (`toolCall` is the first of them). The loop runs them one after another; an adapter that returns one call at a time just leaves this out. */
  toolCalls?: { name: string; args: Record<string, unknown> }[];
  /** Token counts for this one call, when the provider reports them —
   *  ROADMAP.md's "cost/token usage tracking" item. Best-effort and
   *  provider-shaped (Anthropic/OpenAI/Ollama all report this slightly
   *  differently, see each adapter in models/real.ts), never fabricated:
   *  omitted entirely rather than guessed when a provider's response
   *  doesn't carry it. Deliberately raw counts, not a dollar estimate —
   *  per-model pricing changes and varies by provider/tier in ways this
   *  scaffold has no reliable source of truth for; inventing a cost
   *  figure would be worse than not showing one. */
  /** inputTokens includes the cached part; cachedInputTokens is how much of it was read from the provider's prompt cache. */
  usage?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}

/** A tool as the provider APIs take it: name, description, JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments. */
  parameters: Record<string, unknown>;
}

/** Per-call options. `tools` is the list this one call may use — runTurn
 *  passes only the tools the agent can actually use this turn (see
 *  agent-loop.ts's offeredTools), so a model isn't billed on every call for
 *  describing tools it would only be refused. Omitted → the adapter's own
 *  default (every registered tool). An empty list offers none. */
/** How many tool calls one model reply may carry (the loop runs them in order; the prompt tells the model this number). */
export const MAX_CALLS_PER_REPLY = 4;

export interface ModelCallOptions {
  tools?: ToolSpec[];
  /** The live HUD and user turns own slot 0; unattended work uses slot 1. */
  inferenceLane?: "interactive" | "background";
  /** Fast mode suppresses reasoning; high mode enables the model's reasoning template. */
  reasoningMode?: "fast" | "high";
  /** Per-call output bound. */
  maxTokens?: number;
  /** Optional transient reasoning deltas for a client that presents a collapsible trace. */
  onThinkingToken?: (deltaText: string) => void;
  /** Aborted when the session is cancelled: adapters stop the in-flight request (fetch, child process) instead of letting it finish. */
  signal?: AbortSignal;
}

export interface ModelAdapter {
  id: string;
  complete(messages: ModelMessage[], callOpts?: ModelCallOptions): Promise<ModelResponse>;
  /** OPTIONAL: true incremental streaming. Returns the exact same final
   *  ModelResponse complete() would, but ALSO invokes `onDelta` with each
   *  chunk of assistant text as it arrives from the provider, before the
   *  full response resolves — this is what lets a caller (agent-loop.ts's
   *  runTurn()) publish live token-by-token progress instead of only
   *  ever having the complete text once the whole call finishes. Not
   *  every adapter implements this (the OpenAI adapter here doesn't yet
   *  — documented future work, see models/real.ts; Anthropic and Ollama
   *  both do); callers MUST check for its presence and fall back to
   *  complete() otherwise, which
   *  is exactly what runTurn() does — a model without this behaves
   *  byte-for-byte as before this field existed. `onDelta` is
   *  deliberately synchronous (no return value) — an adapter's read loop
   *  should never have to await a caller's side effect (like publishing
   *  an event) between chunks. */
  completeStream?(messages: ModelMessage[], onDelta: (deltaText: string) => void, callOpts?: ModelCallOptions): Promise<ModelResponse>;
}

/** Deterministic stub adapter: no network calls, no API key, fully
 *  reproducible — good enough to prove the agent loop, task lifecycle,
 *  and memory pipeline actually run end to end. Swap for a real adapter
 *  (see docs/architecture.md §1 Agent vs Worker) once you're ready. */
function computeStubResponse(messages: ModelMessage[]): ModelResponse {
  // If the most recent message is a tool result, we've already run the
  // tool this turn — summarize instead of calling it again. Without
  // this check the loop would keep re-matching the original "run
  // shell:" user message and hammer maxToolHops every time.
  const last = messages[messages.length - 1];
  if (last?.role === "tool") {
    return { content: `Tool finished. Result: ${last.content.trim()}` };
  }

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = lastUser?.content ?? "";

  // Order matters here: check the MOST SPECIFIC/prefixed patterns
  // first, since these are unanchored substring tests (text.test()),
  // not "starts with" checks. "delegate to subagent: run shell: ..."
  // contains BOTH "run shell:" and "delegate to subagent:" as
  // substrings — checking "run shell:" first would wrongly match a
  // delegation message and call the shell tool directly instead of
  // delegating. This exact bug was caught by the "1c. Subagent" demo
  // section showing an unexpected shell tool call instead of a
  // subagent call — fixed by moving the more specific pattern first.
  if (/delegate\s+to\s+subagent:/i.test(text)) {
    const goal = text.replace(/.*delegate\s+to\s+subagent:/i, "").trim();
    return { content: `Delegating to a subagent: ${goal}`, toolCall: { name: "subagent", args: { goal } } };
  }
  if (/nominate\s+memory:/i.test(text)) {
    const content = text.replace(/.*nominate\s+memory:/i, "").trim();
    return { content: `Nominating for memory: ${content}`, toolCall: { name: "nominate-memory", args: { content, kind: "fact" } } };
  }
  if (/run\s+shell:/i.test(text)) {
    const command = text.replace(/.*run\s+shell:/i, "").trim();
    return { content: `Running: ${command}`, toolCall: { name: "shell", args: { command } } };
  }
  if (/load\s+skill:/i.test(text)) {
    const name = text.replace(/.*load\s+skill:/i, "").trim();
    return { content: `Loading skill: ${name}`, toolCall: { name: "skill", args: { name } } };
  }
  if (/use\s+forbidden-tool/i.test(text)) {
    return { content: "Attempting forbidden-tool", toolCall: { name: "forbidden-tool", args: {} } };
  }
  return { content: `[stub-model] acknowledged: ${text.slice(0, 120)}` };
}

export function createStubModel(id = "stub-model"): ModelAdapter {
  return {
    id,
    async complete(messages: ModelMessage[]): Promise<ModelResponse> {
      return computeStubResponse(messages);
    },
    // Deterministic "streaming": computes the exact same response
    // complete() would, then delivers its `content` to onDelta word by
    // word, yielding the event loop between each word (a real setTimeout,
    // not just a microtask) so a caller genuinely observes multiple
    // separate chunks over time rather than one synchronous burst — good
    // enough to prove the streaming mechanism end to end with zero
    // network calls, same "runnable with zero API keys" spirit as
    // complete() itself.
    async completeStream(messages: ModelMessage[], onDelta: (deltaText: string) => void): Promise<ModelResponse> {
      const response = computeStubResponse(messages);
      const words = response.content.split(/(?<=\s)/); // keep trailing whitespace attached to each word
      for (const word of words) {
        if (!word) continue;
        onDelta(word);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return response;
    },
  };
}

/** Wraps any ModelAdapter to record the exact messages array passed to
 *  every complete() call — used to PROVE what actually reached the
 *  model (e.g. that curated memory was really injected as a system
 *  message), not just trust that the code intends to inject it.
 *  lastMessages() returns the most recent call's messages, or undefined
 *  if complete() was never called. */
export function createRecordingModel(inner: ModelAdapter): ModelAdapter & { lastMessages: () => ModelMessage[] | undefined } {
  let last: ModelMessage[] | undefined;
  return {
    id: inner.id,
    async complete(messages: ModelMessage[], callOpts?: ModelCallOptions): Promise<ModelResponse> {
      last = messages;
      return inner.complete(messages, callOpts);
    },
    // Only defined when the wrapped adapter itself supports streaming —
    // an `undefined` completeStream on this wrapper (when inner lacks
    // one) is what lets runTurn()'s `model.completeStream ? ... : ...`
    // check correctly fall back to complete() even through this wrapper.
    ...(inner.completeStream
      ? {
          completeStream: async (messages: ModelMessage[], onDelta: (deltaText: string) => void, callOpts?: ModelCallOptions): Promise<ModelResponse> => {
            last = messages;
            return inner.completeStream!(messages, onDelta, callOpts);
          },
        }
      : {}),
    lastMessages: () => last,
  };
}
