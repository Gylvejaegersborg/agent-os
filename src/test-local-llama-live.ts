import assert from "node:assert/strict";

const base = (process.env.LOCAL_LLM_BASE_URL ?? "http://127.0.0.1:8080/v1").replace(/\/$/, "");
const model = process.env.LOCAL_LLM_MODEL ?? "spark-x2.6-4b";
const slot = Number(process.env.LIVE_KV_SLOT ?? 0);

async function complete(messages: { role: string; content: string }[]) {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      temperature: 1.0,
      top_p: 0.95,
      max_tokens: 64,
      id_slot: slot,
      cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  const json: any = await res.json();
  assert.ok(res.ok, `llama-server returned ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

const system = { role: "system", content: "You are a concise local assistant. Answer briefly." };
const user1 = { role: "user", content: "Remember the word copper for this short test." };
const first = await complete([system, user1]);
const answer1 = first.choices?.[0]?.message?.content ?? "";
assert.ok(answer1, "turn 1 returned an assistant answer");
const second = await complete([system, user1, { role: "assistant", content: answer1 }, { role: "user", content: "What word did I ask you to remember?" }]);
const cacheN = second.timings?.cache_n;
assert.ok(second.choices?.[0]?.message?.content, "turn 2 returned an assistant answer");
assert.ok(typeof cacheN === "number" && cacheN > 0, `turn 2 should report timings.cache_n > 0; got ${JSON.stringify(second.timings)}`);
console.log(JSON.stringify({ turn1: answer1.trim(), turn2: second.choices[0].message.content.trim(), cache_n: cacheN }));
