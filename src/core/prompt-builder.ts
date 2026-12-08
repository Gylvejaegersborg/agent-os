export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
}

export interface PromptBlocksInput {
  /** Block 1 (Immutable): System identity + JSON tool schemas. */
  systemIdentity: string;
  toolSchemas?: unknown[];
  /** Block 2 (Session-Pinned): Active SKILL.md instructions. */
  activeSkills?: Array<{ name: string; content: string }>;
  /** Block 3 (Append-Only History): Prior turns and tool outputs. */
  history: ChatMessage[];
  /** Block 4 (Ephemeral Tail): Dynamic timestamps, nvidia-smi telemetry, retrieved context. */
  ephemeralTail?: {
    timestamp?: string;
    vramTelemetry?: string;
    activeWindowTitle?: string;
    fusedContextState?: string;
    ocrText?: string;
    retrievedContext?: string;
  };
  /** Current user turn appended at the very end. */
  userMessage?: string;
}

/**
 * Append-Only Prefix Cache Layout for llama-server KV cache reuse.
 * Strictly orders messages:
 *   Block 1 (Immutable) -> Block 2 (Session-Pinned) -> Block 3 (Append-Only History) -> Block 4 (Ephemeral Tail)
 * Dynamic telemetry/timestamps are NEVER injected above Block 3.
 */
export function buildPrefixCachedMessages(input: PromptBlocksInput): ChatMessage[] {
  const messages: ChatMessage[] = [];

  // Block 1: Immutable system identity + JSON tool schemas
  let block1 = input.systemIdentity.trim();
  if (input.toolSchemas && input.toolSchemas.length > 0) {
    block1 += `\n\n<tool_schemas>\n${JSON.stringify(input.toolSchemas)}\n</tool_schemas>`;
  }
  messages.push({ role: "system", content: block1 });

  // Block 2: Session-Pinned active SKILL.md instructions
  if (input.activeSkills && input.activeSkills.length > 0) {
    const skillsText = input.activeSkills
      .map((s) => `<skill name="${s.name}">\n${s.content.trim()}\n</skill>`)
      .join("\n\n");
    messages.push({ role: "system", content: skillsText });
  }

  // Block 3: Append-Only History (never mutated, only appended)
  for (const msg of input.history) {
    messages.push({ ...msg });
  }

  // Block 4: Ephemeral Tail is attached to the newest user message so
  // changing turn context does not rewrite the earlier cached prefix.
  if (input.ephemeralTail) {
    const tailParts: string[] = [];
    if (input.ephemeralTail.timestamp) {
      tailParts.push(`timestamp: ${input.ephemeralTail.timestamp}`);
    }
    if (input.ephemeralTail.vramTelemetry) {
      tailParts.push(`vram_telemetry: ${input.ephemeralTail.vramTelemetry}`);
    }
    if (input.ephemeralTail.activeWindowTitle) {
      tailParts.push(`active_window_title: ${input.ephemeralTail.activeWindowTitle}`);
    }
    if (input.ephemeralTail.fusedContextState) {
      tailParts.push(`fused_context_state:\n${input.ephemeralTail.fusedContextState}`);
    }
    if (input.ephemeralTail.ocrText) {
      tailParts.push(`OCRia-nano-1:\n${input.ephemeralTail.ocrText}`);
    }
    if (input.ephemeralTail.retrievedContext) {
      tailParts.push(`retrieved_context:\n${input.ephemeralTail.retrievedContext}`);
    }
    if (tailParts.length > 0) {
      const tail = `\n\n<ephemeral_context>\n${tailParts.join("\n")}\n</ephemeral_context>`;
      if (input.userMessage !== undefined) {
        input.userMessage += tail;
      } else {
        let lastUser = -1;
        for (let index = messages.length - 1; index >= 0; index--) {
          if (messages[index]!.role === "user") { lastUser = index; break; }
        }
        if (lastUser >= 0) messages[lastUser] = { ...messages[lastUser]!, content: `${messages[lastUser]!.content}${tail}` };
      }
    }
  }

  if (input.userMessage !== undefined) {
    messages.push({ role: "user", content: input.userMessage });
  }

  return messages;
}
