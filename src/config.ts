function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be 0 or 1 for the two-slot llama-server`);
  }
  return value;
}

/** Local inference settings. The local-only switch intentionally takes
 *  precedence over saved per-agent/provider preferences. */
export const localInferenceConfig = Object.freeze({
  only: /^(1|true|yes)$/i.test(process.env.AGENT_OS_LOCAL_ONLY?.trim() ?? "false"),
  baseUrl: (process.env.LOCAL_LLM_BASE_URL?.trim() || "http://127.0.0.1:8080/v1").replace(/\/$/, ""),
  model: process.env.LOCAL_LLM_MODEL?.trim() || "spark-x2.6-4b",
  liveSlot: intEnv("LIVE_KV_SLOT", 0),
  backgroundSlot: intEnv("BG_KV_SLOT", 1),
});
