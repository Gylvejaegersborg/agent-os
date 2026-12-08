import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

const execFileAsync = promisify(execFile);
export const VRAM_BUDGET_MIB = 7150;
export type LeaseRole = "live_orchestrator" | "idle_consolidator" | "local_critic" | "vision_burst";
/** Legacy alias accepted by buildArgs/acquireLease for existing self-build callers. */
export type LeaseProfile = "live_orchestrator" | "self_build_escalation" | LeaseRole;
export type EscalationModelKind = "sensenova" | "webbrain" | "qwen35" | "ornith" | "bonsai" | "qwen35_4b" | "molmo_web_2_4b";
export interface VramArbiterConfig {
  llamaServerPath?: string;
  sparkModelPath?: string;
  sensenovaModelPath?: string;
  ornithModelPath?: string;
  webbrainModelPath?: string;
  bonsaiModelPath?: string;
  qwen35CriticModelPath?: string;
  qwen35VisionModelPath?: string;
  molmoVisionModelPath?: string;
  slotSavePath?: string;
  host?: string;
  primaryPort?: number;
  burstPort?: number;
  vramBudgetMiB?: number;
  healthTimeoutMs?: number;
  terminationTimeoutMs?: number;
  processRunner?: ProcessRunner;
  healthChecker?: HealthChecker;
}
export interface LeaseState {
  role: LeaseRole | null;
  modelPath: string | null;
  pid: number | null;
  port: number | null;
  estimatedVramMb: number;
  acquiredAt: string | null;
  /** Compatibility with the prior arbiter state shape. */
  profile: LeaseProfile | null;
  escalationModel: EscalationModelKind | null;
  startedAt: string | null;
  preemptCount: number;
}
export interface ProcessHandle {
  pid: number | null;
  platformIsWindows?: boolean;
  isRunning(): boolean;
  waitForExit(timeoutMs: number): Promise<boolean>;
}
export interface ProcessRunner {
  spawn(executable: string, args: string[]): Promise<ProcessHandle>;
  terminate(process: ProcessHandle, timeoutMs: number): Promise<void>;
}
export interface HealthChecker {
  waitUntilHealthy(url: string, timeoutMs: number, signal: AbortSignal): Promise<void>;
}
export interface AcquireLeaseOptions {
  model?: EscalationModelKind;
  estimatedVramMiB?: number;
  modelPath?: string;
  port?: number;
  signal?: AbortSignal;
}
interface LeaseRecord { state: LeaseState; process: ProcessHandle; controller: AbortController; stopping?: Promise<void>; }

const DEFAULT_CONFIG: Required<Pick<VramArbiterConfig,
  "llamaServerPath" | "sparkModelPath" | "sensenovaModelPath" | "ornithModelPath" | "webbrainModelPath" |
  "bonsaiModelPath" | "qwen35CriticModelPath" | "qwen35VisionModelPath" | "molmoVisionModelPath" | "slotSavePath" | "host" |
  "primaryPort" | "burstPort" | "vramBudgetMiB" | "healthTimeoutMs" | "terminationTimeoutMs">> = {
  llamaServerPath: "C:\\ai-stack\\bin\\llama-server.exe",
  sparkModelPath: "C:\\ai-stack\\models\\Spark-X2.6-4B-Q5_K_M.gguf",
  sensenovaModelPath: "C:\\ai-stack\\models\\SenseNova-Loop-9B-8GB-v3.gguf",
  ornithModelPath: "C:\\ai-stack\\models\\Ornith-1.5-9B-Q4_K_M.gguf",
  webbrainModelPath: "C:\\ai-stack\\models\\WebBrain-LingLoop-8B-A1.3B.gguf",
  bonsaiModelPath: "C:\\ai-stack\\models\\Ternary-Bonsai-2.5-27B-PTQ1_0.gguf",
  qwen35CriticModelPath: "C:\\ai-stack\\models\\Qwen3.5-9B-Q4_K_M.gguf",
  qwen35VisionModelPath: "C:\\ai-stack\\models\\Qwen3.5-4B.gguf",
  molmoVisionModelPath: "C:\\ai-stack\\models\\MolmoWeb-2-4B.gguf",
  slotSavePath: "C:\\ai-stack\\cache\\slots",
  host: "127.0.0.1", primaryPort: 8080, burstPort: 8081, vramBudgetMiB: VRAM_BUDGET_MIB,
  healthTimeoutMs: 60000, terminationTimeoutMs: 1200,
};

class NodeProcessRunner implements ProcessRunner {
  async spawn(executable: string, args: string[]): Promise<ProcessHandle> {
    const child = spawn(executable, args, { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    return new ChildProcessHandle(child);
  }
  async terminate(process: ProcessHandle, timeoutMs: number): Promise<void> {
    if (!process.isRunning()) return;
    const child = (process as ChildProcessHandle).child;
    const deadline = Date.now() + timeoutMs;
    try { child.kill("SIGINT"); } catch { /* the child may have exited */ }
    if (await process.waitForExit(Math.max(1, Math.floor(timeoutMs * 0.6)))) return;
    if (process.pid !== null && process.platformIsWindows) {
      try { await execFileAsync("taskkill", ["/PID", String(process.pid), "/T", "/F"], { timeout: Math.max(1, deadline - Date.now()) }); } catch { /* verify below */ }
    } else {
      try { child.kill("SIGKILL"); } catch { /* the child may have exited */ }
    }
    if (!(await process.waitForExit(Math.max(1, deadline - Date.now())))) throw new Error(`Could not terminate llama-server pid ${process.pid ?? "?"}`);
  }
}
class ChildProcessHandle implements ProcessHandle {
  constructor(readonly child: ChildProcess) {}
  get pid(): number | null { return this.child.pid ?? null; }
  get platformIsWindows(): boolean { return process.platform === "win32"; }
  isRunning(): boolean { return this.child.exitCode === null && this.child.signalCode === null; }
  waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.isRunning()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.child.off("exit", onExit); resolve(false); }, timeoutMs);
      const onExit = () => { clearTimeout(timer); resolve(true); };
      this.child.once("exit", onExit);
    });
  }
}
class FetchHealthChecker implements HealthChecker {
  async waitUntilHealthy(url: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]) });
        if (response.ok && (await response.json() as { status?: string }).status === "ok") return;
      } catch (error) { if (signal.aborted) throw error; }
      await abortableDelay(250, signal);
    }
    throw new Error(`llama-server health check timed out after ${timeoutMs}ms: ${url}`);
  }
}
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException("Aborted", "AbortError")); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function roleOf(profile: LeaseProfile): LeaseRole { return profile === "self_build_escalation" ? "idle_consolidator" : profile; }

/** Enforces exclusive primary-port leases and a conservative 7,150 MiB GPU budget. */
export class VramArbiter {
  private readonly cfg: typeof DEFAULT_CONFIG;
  private readonly runner: ProcessRunner;
  private readonly injectedRunner: boolean;
  private readonly health: HealthChecker;
  private readonly leases = new Map<number, LeaseRecord>();
  private transitionLock: Promise<void> = Promise.resolve();
  private primary: LeaseRecord | null = null;
  private vision: LeaseRecord | null = null;
  private pendingBackground: AbortController | null = null;
  private preemptCount = 0;

  constructor(config: VramArbiterConfig = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    this.injectedRunner = !!config.processRunner;
    this.runner = config.processRunner ?? new NodeProcessRunner();
    this.health = config.healthChecker ?? new FetchHealthChecker();
  }
  getState(): LeaseState { return this.primary?.state ?? emptyState(this.preemptCount); }
  getActiveLeases(): LeaseState[] { return [...this.leases.values()].map((r) => ({ ...r.state })); }
  /** Signal for the active idle/critic operation; aborted immediately on user return. */
  getBackgroundSignal(): AbortSignal | undefined { return this.primary && isBackgroundRole(this.primary.state.role) ? this.primary.controller.signal : undefined; }

  buildArgs(profile: LeaseProfile, escalationModel: EscalationModelKind = "sensenova"): string[] {
    const role = roleOf(profile);
    const port = role === "vision_burst" ? this.cfg.burstPort : this.cfg.primaryPort;
    if (role === "live_orchestrator") return ["-m", this.cfg.sparkModelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-ctk", "f8_e4m3", "-ctv", "f8_e4m3", "-c", "32768", "--parallel", "2", "--jinja", "--no-webui"];
    if (role === "vision_burst") return ["-m", escalationModel === "molmo_web_2_4b" ? this.cfg.molmoVisionModelPath : this.cfg.qwen35VisionModelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-c", "8192", "--parallel", "1", "--jinja", "--no-webui"];
    if (role === "local_critic") return ["-m", escalationModel === "qwen35" ? this.cfg.qwen35CriticModelPath : this.cfg.bonsaiModelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-ctk", "f8_e4m3", "-ctv", "f8_e4m3", "-c", "24576", "-np", "1", "--jinja", "--no-webui"];
    if (escalationModel === "bonsai") return ["-m", this.cfg.bonsaiModelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-ctk", "f8_e4m3", "-ctv", "f8_e4m3", "-c", "24576", "-np", "1", "--jinja", "--no-webui"];
    if (escalationModel === "ornith") return ["-m", this.cfg.ornithModelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-ctk", "f8_e4m3", "-ctv", "f8_e4m3", "-c", "16384", "--parallel", "1", "--jinja", "--no-webui"];
    const modelPath = escalationModel === "webbrain" ? this.cfg.webbrainModelPath : this.cfg.sensenovaModelPath;
    const args = ["-m", modelPath, "--host", this.cfg.host, "--port", String(port), "-ngl", "99", "-t", "4", "-fa", "on", "-ctk", "f8_e4m3", "-ctv", "f8_e4m3", "-c", "16384", "-np", "1", "--jinja", "--no-webui"];
    // Preserve the original self-build test and CLI profile contract.
    if (profile === "self_build_escalation" && escalationModel === "sensenova") args.splice(args.indexOf("--jinja"), 0, "--spec-type", "draft-mtp");
    return args;
  }

  async acquireLease(profile: LeaseProfile, legacyModelOrOptions: EscalationModelKind | AcquireLeaseOptions = "sensenova"): Promise<LeaseState> {
    const options: AcquireLeaseOptions = typeof legacyModelOrOptions === "string" ? { model: legacyModelOrOptions } : legacyModelOrOptions;
    const role = roleOf(profile);
    const model = options.model ?? (role === "local_critic" ? "bonsai" : role === "idle_consolidator" ? "ornith" : "sensenova");
    const port = options.port ?? (role === "vision_burst" ? this.cfg.burstPort : this.cfg.primaryPort);
    const modelPath = options.modelPath ?? modelPathFor(role, model, this.cfg);
    const estimate = options.estimatedVramMiB ?? estimateFor(role, model);
    if (!Number.isFinite(estimate) || estimate <= 0) throw new Error("estimatedVramMiB must be a positive finite number");
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) controller.abort(options.signal.reason);
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    if (isBackgroundRole(role)) this.pendingBackground = controller;
    return this.withLock(async () => {
      let record: LeaseRecord | undefined;
      try {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (role === "vision_burst" && (!this.primary || this.primary.state.role !== "live_orchestrator")) throw new Error("vision_burst requires live_orchestrator to be active");
        const current = role === "vision_burst" ? this.vision : this.primary;
        if (current && current.state.role === role && current.state.modelPath === modelPath && current.process.isRunning()) return { ...current.state };
        // Check against the set that will remain after this lease replaces its zone,
        // before tearing down the healthy current server.
        const retainedVram = role === "vision_burst"
          ? [...this.leases.entries()].filter(([activePort]) => activePort !== this.cfg.burstPort).reduce((sum, [, activeRecord]) => sum + activeRecord.state.estimatedVramMb, 0)
          : 0;
        if (retainedVram + estimate > this.cfg.vramBudgetMiB) throw new Error(`VRAM lease refused: ${retainedVram} + ${estimate} MiB exceeds ${this.cfg.vramBudgetMiB} MiB budget`);
        if (role !== "vision_burst" && this.vision) await this.stopRecord(this.vision);
        const previous = role === "vision_burst" ? this.vision : this.primary;
        if (previous) await this.stopRecord(previous);
        if (role !== "vision_burst" && this.primary) await this.stopRecord(this.primary);
        if (controller.signal.aborted) throw controller.signal.reason;
        if (!existsSync(this.cfg.llamaServerPath) && !this.isInjectedRunner()) throw new Error(`llama-server.exe not found at ${this.cfg.llamaServerPath}`);
        if (!existsSync(modelPath) && !this.isInjectedRunner()) throw new Error(`GGUF model not found at ${modelPath}`);
        const args = this.buildArgs(profile, model);
        args[args.indexOf("--port") + 1] = String(port);
        const process = await this.runner.spawn(this.cfg.llamaServerPath, args);
        const state: LeaseState = { role, modelPath, pid: process.pid, port, estimatedVramMb: estimate, acquiredAt: new Date().toISOString(), profile: profile === "self_build_escalation" ? profile : role, escalationModel: role === "live_orchestrator" || role === "vision_burst" ? null : model, startedAt: new Date().toISOString(), preemptCount: this.preemptCount };
        record = { state, process, controller };
        this.leases.set(port, record);
        if (role === "vision_burst") this.vision = record; else this.primary = record;
        await this.health.waitUntilHealthy(`http://${this.cfg.host}:${port}/health`, this.cfg.healthTimeoutMs, controller.signal);
        return { ...state };
      } catch (error) {
        if (record) await this.stopRecord(record);
        throw error;
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
        if (this.pendingBackground === controller) this.pendingBackground = null;
      }
    });
  }

  /** Preserve the earlier interactive API name. */
  preemptForInteractive(): Promise<LeaseState> { return this.preemptToLive(); }
  async withVisionBurst<T>(task: (signal: AbortSignal) => Promise<T>, model: "qwen35_4b" | "molmo_web_2_4b" = "qwen35_4b"): Promise<T> {
    await this.acquireLease("vision_burst", { model });
    const signal = this.vision?.controller.signal ?? new AbortController().signal;
    try { return await task(signal); }
    finally { await this.release("vision_burst"); }
  }
  /** Abort background work and terminate its process before queuing the Spark restore. */
  async preemptToLive(): Promise<LeaseState> {
    const active = this.primary;
    const startup = this.pendingBackground;
    if (startup || (active && isBackgroundRole(active.state.role))) {
      this.preemptCount++;
      const reason = new DOMException("Interactive user returned", "AbortError");
      startup?.abort(reason);
      active?.controller.abort(reason);
      // Terminate before waiting for the transition lock, so an in-flight health wait cannot delay preemption.
      if (active && isBackgroundRole(active.state.role)) await this.stopRecord(active);
    }
    return this.acquireLease("live_orchestrator");
  }
  async release(role?: LeaseRole): Promise<void> {
    await this.withLock(async () => {
      const records = role ? [this.recordFor(role)].filter((r): r is LeaseRecord => !!r) : [...this.leases.values()];
      for (const record of records) await this.stopRecord(record);
    });
  }
  private async stopRecord(record: LeaseRecord): Promise<void> {
    if (record.stopping) return record.stopping;
    record.stopping = (async () => {
      record.controller.abort(new DOMException("Lease replaced", "AbortError"));
      await this.runner.terminate(record.process, this.cfg.terminationTimeoutMs);
      this.leases.delete(record.state.port!);
      if (this.primary === record) this.primary = null;
      if (this.vision === record) this.vision = null;
    })();
    return record.stopping;
  }
  private recordFor(role: LeaseRole): LeaseRecord | null { return role === "vision_burst" ? this.vision : this.primary?.state.role === role ? this.primary : null; }
  private isInjectedRunner(): boolean { return this.injectedRunner; }
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.transitionLock.then(fn, fn);
    this.transitionLock = next.then(() => undefined, () => undefined);
    return next;
  }
}

function emptyState(preemptCount: number): LeaseState { return { role:null,modelPath:null,pid:null,port:null,estimatedVramMb:0,acquiredAt:null,profile:null,escalationModel:null,startedAt:null,preemptCount }; }
function isBackgroundRole(role: LeaseRole | null): boolean { return role === "idle_consolidator" || role === "local_critic"; }
function estimateFor(role: LeaseRole, model: EscalationModelKind): number {
  if (role === "live_orchestrator") return 4600;
  if (role === "vision_burst") return 2300;
  if (role === "local_critic") return model === "bonsai" ? 5930 : 5500;
  return model === "webbrain" ? 5300 : model === "ornith" ? 6800 : model === "bonsai" ? 5930 : 5500;
}
function modelPathFor(role: LeaseRole, model: EscalationModelKind, cfg: typeof DEFAULT_CONFIG): string {
  if (role === "live_orchestrator") return cfg.sparkModelPath;
  if (role === "vision_burst") return model === "molmo_web_2_4b" ? cfg.molmoVisionModelPath : cfg.qwen35VisionModelPath;
  if (role === "local_critic") return model === "qwen35" ? cfg.qwen35CriticModelPath : cfg.bonsaiModelPath;
  if (model === "bonsai") return cfg.bonsaiModelPath;
  return model === "webbrain" ? cfg.webbrainModelPath : model === "ornith" ? cfg.ornithModelPath : cfg.sensenovaModelPath;
}

export async function queryNvidiaSmiVramMiB(): Promise<{ usedMiB: number; totalMiB: number }> {
  const { stdout } = await execFileAsync("nvidia-smi", ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"]);
  const [used, total] = (stdout.trim().split(/\r?\n/)[0] ?? "").split(",").map((v) => Number.parseInt(v.trim(), 10));
  if (!Number.isFinite(used)) throw new Error(`Unexpected nvidia-smi output: ${stdout}`);
  return { usedMiB: used!, totalMiB: Number.isFinite(total) ? total! : 8192 };
}
