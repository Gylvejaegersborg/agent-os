import { VramArbiter } from "./core/vram-arbiter.js";
import { runSelfBuildCycle } from "./harness/self-builder.js";

async function main() {
  const arbiter = new VramArbiter();
  console.log("Acquiring live_orchestrator lease (Spark-X2.6-4B-Q4_K_M)...");
  await arbiter.acquireLease("live_orchestrator");
  try {
    const record = await runSelfBuildCycle(
      "In BaseSpace (d:/BaseSpace) and agent-os (d:/agent-os), diagnose why BaseSpace reports 'No live Agent-OS gateway (error) — creating or editing an agent here will fail until one is configured (VITE_AGENT_OS_GATEWAY_URL)' even when agent-os is running on http://127.0.0.1:8787, and propose a fix.",
      {
        repoDir: "d:\\BaseSpace",
        localModelUrl: "http://127.0.0.1:8080/v1/chat/completions",
      }
    );
    console.log("Spark handoff proposal queued:", record.id, record.status);
  } finally {
    await arbiter.release();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
