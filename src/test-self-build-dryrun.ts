import assert from "node:assert/strict";
import { VramArbiter } from "./core/vram-arbiter.js";
import { buildPrefixCachedMessages } from "./core/prompt-builder.js";
import { runSelfBuildCycle } from "./harness/self-builder.js";

async function main() {
  // 1. Verify VramArbiter lease profiles
  const arbiter = new VramArbiter();
  const liveArgs = arbiter.buildArgs("live_orchestrator");
  assert.ok(liveArgs.includes("--parallel") && liveArgs.includes("2"), "live_orchestrator must use --parallel 2");
  assert.ok(liveArgs.includes("-t") && liveArgs.includes("4"), "live_orchestrator must pin -t 4");

  const escArgs = arbiter.buildArgs("self_build_escalation", "sensenova");
  assert.ok(escArgs.includes("--spec-type") && escArgs.includes("draft-mtp"), "sensenova must use draft-mtp");
  assert.ok(escArgs.includes("-np") && escArgs.includes("1"), "escalation must use -np 1");

  // 2. Verify PromptBuilder Block 1 -> Block 2 -> Block 3 -> Block 4 ordering
  const msgs = buildPrefixCachedMessages({
    systemIdentity: "You are agent-os.",
    toolSchemas: [{ name: "read_file" }],
    activeSkills: [{ name: "vram-safety", content: "Stay under 7.1 GB VRAM." }],
    history: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    ephemeralTail: { timestamp: "2026-12-04T00:40:00Z", vramTelemetry: "3100 MiB / 8192 MiB" },
    userMessage: "status?",
  });
  assert.equal(msgs.length, 5);
  assert.ok(msgs[0]!.content.includes("You are agent-os."));
  assert.ok(msgs[1]!.content.includes("vram-safety"));
  assert.equal(msgs[2]!.content, "hi");
  assert.equal(msgs[4]!.content.includes("<ephemeral_context>"), true);
  assert.equal(msgs[4]!.content.startsWith("status?"), true);

  // 3. Run dry-run Supervised Self-Build Cycle (Probe -> Cloud Audit -> Human Gate)
  const record = await runSelfBuildCycle(
    "Audit vram-arbiter.ts and prompt-builder.ts for edge cases and propose unit tests",
    {
      repoDir: "d:\\agent-os",
      dryRunProposal: {
        title: "Audit vram-arbiter.ts and prompt-builder.ts for edge cases",
        targetFiles: ["src/core/vram-arbiter.ts", "src/core/prompt-builder.ts"],
        unifiedDiff: "",
        verificationCommand: "npm run typecheck",
        riskLevel: "low",
        rationale: "Dry-run verification of Probe -> Cloud Audit -> Human Gate pipeline.",
      },
    }
  );

  assert.equal(record.status, "PENDING");
  assert.equal(record.probePassed, true);
  console.log("Dry-run self-build cycle verified successfully.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
