import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildPrefixCachedMessages } from "./core/prompt-builder.js";
import { createLocalLlamaModel } from "./core/models/real.js";

async function main(): Promise<void> {
  const shared = {
    systemIdentity: "Static agent identity",
    toolSchemas: [{ name: "read_file", parameters: { type: "object" } }],
    activeSkills: [{ name: "session-skill", content: "Pinned for this session." }],
    history: [{ role: "user" as const, content: "Earlier question" }, { role: "assistant" as const, content: "Earlier answer" }],
  };
  const first = buildPrefixCachedMessages({
    ...shared,
    ephemeralTail: { timestamp: "2026-12-05T10:00:00Z", retrievedContext: "fact A" },
    userMessage: "Current turn",
  });
  const second = buildPrefixCachedMessages({
    ...shared,
    ephemeralTail: { timestamp: "2026-12-05T10:01:00Z", retrievedContext: "fact B" },
    userMessage: "Current turn",
  });
  assert.equal(JSON.stringify(first.slice(0, -1)), JSON.stringify(second.slice(0, -1)), "Blocks 1–3 serialize byte-for-byte identically when Block 4 changes");
  assert.notEqual(first.at(-1)?.content, second.at(-1)?.content, "ephemeral data is isolated to the newest user wrapper");
  assert.ok(first.at(-1)?.content.includes("<ephemeral_context>"), "Block 4 is wrapped in the newest user message");

  const received: Record<string, any>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(body);
      res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
      if (body.stream) {
        res.write('data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"nk>hidden</think>visible"}}]}\n\n');
        res.end('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2},"timings":{"cache_n":4}}\n\n');
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 1 }, timings: { cache_n: 3 } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const model = createLocalLlamaModel({ baseUrl: `http://127.0.0.1:${addr.port}/v1`, model: "spark-x2.6-4b", liveSlot: 0, backgroundSlot: 1 });
    const messages = [{ role: "user" as const, content: "hello" }];
    await model.complete(messages, { tools: [], inferenceLane: "interactive", reasoningMode: "fast", maxTokens: 1024 });
    await model.complete(messages, { tools: [], inferenceLane: "background", reasoningMode: "high", maxTokens: 4096 });
    const deltas: string[] = [];
    const streamed = await model.completeStream!(messages, (delta) => deltas.push(delta), { tools: [], inferenceLane: "interactive", reasoningMode: "fast" });

    assert.equal(received[0]!.id_slot, 0, "live chat pins to slot 0");
    assert.equal(received[1]!.id_slot, 1, "background work pins to slot 1");
    assert.ok(received.every((body) => body.cache_prompt === true), "every request enables prompt caching");
    assert.equal(received[0]!.temperature, 1.0);
    assert.equal(received[0]!.top_p, 0.95);
    assert.equal(received[0]!.max_tokens, 1024);
    assert.deepEqual(received[0]!.chat_template_kwargs, { enable_thinking: false });
    assert.equal(received[1]!.max_tokens, 4096);
    assert.deepEqual(received[1]!.chat_template_kwargs, { thinking: "high" });
    assert.equal(streamed.content, "visible");
    assert.equal(deltas.join(""), "visible");
    assert.equal(streamed.usage?.cachedInputTokens, 4);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
  console.log("Local llama adapter and prefix-cache tests passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
