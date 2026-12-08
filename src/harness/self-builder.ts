import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProposalsDb, type BuildProposalRecord, type CloudVerdict } from "../core/proposals-db.js";

const execFileAsync = promisify(execFile);

export interface BuildProposal {
  title: string;
  targetFiles: string[];
  unifiedDiff: string;
  skillUpdate?: string;
  verificationCommand: string;
  riskLevel: "low" | "medium" | "high";
  rationale: string;
}

export interface SelfBuildOptions {
  repoDir?: string;
  probeWorktreeDir?: string;
  localModelUrl?: string;
  dbPath?: string;
  /** Optional pre-supplied proposal for deterministic dry-run / testing. */
  dryRunProposal?: BuildProposal;
}

const DEFAULT_PROBE_DIR = "C:\\ai-stack\\cache\\probe-worktree";

/**
 * Stage 1: Propose — Ask the local escalation model to produce a structured BuildProposal.
 */
export async function proposeBuild(
  prompt: string,
  localModelUrl = "http://127.0.0.1:8080/v1/chat/completions"
): Promise<BuildProposal> {
  const res = await fetch(localModelUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "local",
      messages: [
        {
          role: "system",
          content:
            "You are the agent-os self-builder. Output ONLY valid JSON matching { title, targetFiles, unifiedDiff, skillUpdate, verificationCommand, riskLevel, rationale }.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.1,
      max_tokens: 2048,
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    throw new Error(`Local model propose failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = data.choices?.[0]?.message?.content ?? "";
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Local model did not return JSON: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(jsonMatch[0]) as BuildProposal;
}

/**
 * Stage 2: Probe — Apply the proposed diff to an isolated git worktree and run verification.
 * Never touches the live repo.
 */
export async function probeProposal(
  proposal: BuildProposal,
  repoDir: string,
  probeDir: string = DEFAULT_PROBE_DIR
): Promise<{ passed: boolean; output: string }> {
  if (existsSync(probeDir)) {
    try {
      await execFileAsync("git", ["-C", repoDir, "worktree", "remove", "--force", probeDir]);
    } catch {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
  mkdirSync(probeDir, { recursive: true });

  try {
    await execFileAsync("git", ["-C", repoDir, "worktree", "add", "--detach", probeDir, "HEAD"]);

    const repoModules = join(repoDir, "node_modules");
    const probeModules = join(probeDir, "node_modules");
    if (existsSync(repoModules) && !existsSync(probeModules)) {
      symlinkSync(repoModules, probeModules, "junction");
    }

    if (proposal.unifiedDiff.trim().length > 0) {
      const patchFile = join(probeDir, ".probe.patch");
      writeFileSync(patchFile, proposal.unifiedDiff, "utf8");
      await execFileAsync("git", ["-C", probeDir, "apply", "--whitespace=nowarn", patchFile]);
      rmSync(patchFile, { force: true });
    }

    const cmd = proposal.verificationCommand || "npm run typecheck";
    const { stdout, stderr } = await execFileAsync("powershell", ["-NoProfile", "-Command", cmd], {
      cwd: probeDir,
      timeout: 120000,
    });
    return { passed: true, output: `${stdout}\n${stderr}`.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      passed: false,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`.trim(),
    };
  } finally {
    try {
      await execFileAsync("git", ["-C", repoDir, "worktree", "remove", "--force", probeDir]);
    } catch {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
}

/**
 * Stage 3: Cloud Oversight Critic — Audit diff & probe output for VRAM/RAM regressions,
 * prompt-cache prefix invalidation, security bypasses, and TypeScript contract mismatches.
 */
export async function runCloudOversightCritic(input: {
  originalPrompt: string;
  unifiedDiff: string;
  probeTestOutput: string;
}): Promise<{ verdict: CloudVerdict; notes: string }> {
  const apiKey = process.env.CLOUD_OVERSIGHT_API_KEY;
  const baseUrl = process.env.CLOUD_OVERSIGHT_BASE_URL || "https://api.openai.com/v1";
  const model = process.env.CLOUD_OVERSIGHT_MODEL || "gpt-4o-mini";

  if (!apiKey) {
    return {
      verdict: "UNREVIEWED",
      notes: "CLOUD_OVERSIGHT_API_KEY is unset; flagged for manual human inspection.",
    };
  }

  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            'You are the Cloud Oversight Critic for an 8GB VRAM / 16GB RAM local agent runtime. Check for: (a) VRAM/RAM regression risks, (b) prompt-cache prefix invalidation bugs, (c) security/permission bypasses, (d) TypeScript contract mismatches. Reply ONLY with JSON: {"verdict":"PASS"|"WARN"|"BLOCK","notes":"..."}',
        },
        { role: "user", content: JSON.stringify(input) },
      ],
      temperature: 0,
      max_tokens: 512,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    return {
      verdict: "WARN",
      notes: `Cloud Oversight endpoint returned HTTP ${res.status}; manual review required.`,
    };
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = data.choices?.[0]?.message?.content ?? "";
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    return { verdict: "WARN", notes: `Unparseable critic response: ${raw.slice(0, 200)}` };
  }
  const parsed = JSON.parse(match[0]) as { verdict?: CloudVerdict; notes?: string };
  return {
    verdict: parsed.verdict ?? "WARN",
    notes: parsed.notes ?? "",
  };
}

/**
 * Stage 4: Human Gate — Persist proposal to approvals.db, print summary, and halt for human approval.
 */
export async function runSelfBuildCycle(
  prompt: string,
  options: SelfBuildOptions = {}
): Promise<BuildProposalRecord> {
  const repoDir = options.repoDir ?? process.cwd();
  const proposal = options.dryRunProposal ?? (await proposeBuild(prompt, options.localModelUrl));
  const probe = await probeProposal(proposal, repoDir, options.probeWorktreeDir);
  const critic = await runCloudOversightCritic({
    originalPrompt: prompt,
    unifiedDiff: proposal.unifiedDiff,
    probeTestOutput: probe.output,
  });

  const db = new ProposalsDb(options.dbPath);
  try {
    const record = db.create({
      title: proposal.title,
      targetFiles: proposal.targetFiles,
      unifiedDiff: proposal.unifiedDiff,
      skillUpdate: proposal.skillUpdate,
      verificationCommand: proposal.verificationCommand,
      riskLevel: proposal.riskLevel,
      rationale: proposal.rationale,
      probeOutput: probe.output,
      probePassed: probe.passed,
      cloudVerdict: critic.verdict,
      cloudNotes: critic.notes,
    });

    console.log("\n=== SELF-BUILD PROPOSAL (PAUSED AT HUMAN GATE) ===");
    console.log(`ID:           ${record.id}`);
    console.log(`Title:        ${record.title}`);
    console.log(`Target Files: ${record.targetFiles.join(", ")}`);
    console.log(`Probe Passed: ${record.probePassed}`);
    console.log(`Cloud Critic: ${record.cloudVerdict} — ${record.cloudNotes}`);
    console.log(`Status:       ${record.status}`);
    console.log(`Approve via:  POST http://127.0.0.1:3000/api/proposals/${record.id}/approve`);
    console.log("===================================================\n");

    return record;
  } finally {
    db.close();
  }
}

/**
 * Apply an APPROVED proposal to the live working tree and create a local git commit.
 */
export async function applyApprovedProposal(
  proposalId: string,
  repoDir: string = process.cwd(),
  dbPath?: string
): Promise<void> {
  const db = new ProposalsDb(dbPath);
  try {
    const record = db.get(proposalId);
    if (!record) throw new Error(`Proposal ${proposalId} not found`);
    if (record.status !== "APPROVED") {
      throw new Error(`Proposal ${proposalId} is ${record.status}, not APPROVED`);
    }

    if (record.unifiedDiff.trim().length > 0) {
      const patchFile = join(repoDir, `.apply-${record.id}.patch`);
      writeFileSync(patchFile, record.unifiedDiff, "utf8");
      try {
        await execFileAsync("git", ["-C", repoDir, "apply", "--whitespace=nowarn", patchFile]);
      } finally {
        rmSync(patchFile, { force: true });
      }
    }

    await execFileAsync("git", ["-C", repoDir, "add", "-A"]);
    await execFileAsync("git", [
      "-C",
      repoDir,
      "commit",
      "-m",
      `chore(self-build): ${record.title}`,
    ]);
  } finally {
    db.close();
  }
}
