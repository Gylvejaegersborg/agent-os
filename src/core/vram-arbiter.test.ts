import { afterEach, describe, expect, it } from "vitest";
import { VramArbiter, type HealthChecker, type ProcessHandle, type ProcessRunner } from "./vram-arbiter.js";

class FakeHandle implements ProcessHandle {
  running = true;
  constructor(readonly pid: number) {}
  isRunning(): boolean { return this.running; }
  async waitForExit(): Promise<boolean> { return !this.running; }
}
class FakeRunner implements ProcessRunner {
  events: string[] = [];
  nextPid = 100;
  processes: FakeHandle[] = [];
  async spawn(_exe: string, args: string[]): Promise<ProcessHandle> {
    const port = args[args.indexOf("--port") + 1];
    this.events.push(`spawn:${port}`);
    const handle = new FakeHandle(this.nextPid++);
    this.processes.push(handle);
    return handle;
  }
  async terminate(handle: ProcessHandle): Promise<void> {
    this.events.push(`stop:${handle.pid}`);
    (handle as FakeHandle).running = false;
  }
}
const healthy: HealthChecker = { waitUntilHealthy: async (_url, _timeout, signal) => { if (signal.aborted) throw signal.reason; } };
const instances: VramArbiter[] = [];
function makeArbiter(runner = new FakeRunner()): { arbiter: VramArbiter; runner: FakeRunner } {
  const arbiter = new VramArbiter({ processRunner:runner,healthChecker:healthy }); instances.push(arbiter);
  return { arbiter,runner };
}
afterEach(async () => { for (const arbiter of instances.splice(0)) await arbiter.release(); });

describe("VramArbiter", () => {
  it("rejects a requested lease that would exceed the 7,150 MiB budget", async () => {
    const {arbiter,runner}=makeArbiter();
    await arbiter.acquireLease("live_orchestrator");
    await expect(arbiter.acquireLease("vision_burst",{estimatedVramMiB:2600})).rejects.toThrow(/exceeds 7150 MiB/);
    expect(runner.events).toEqual(["spawn:8080"]);
  });

  it("keeps the healthy live lease when a replacement estimate exceeds the budget", async () => {
    const {arbiter,runner}=makeArbiter();
    await arbiter.acquireLease("live_orchestrator");
    await expect(arbiter.acquireLease("idle_consolidator",{estimatedVramMiB:7200})).rejects.toThrow(/exceeds 7150 MiB/);
    expect(arbiter.getState().role).toBe("live_orchestrator");
    expect(runner.events).toEqual(["spawn:8080"]);
  });

  it("allows the 4.6 GB live plus 2.3 GB vision burst combination", async () => {
    const {arbiter}=makeArbiter();
    await arbiter.acquireLease("live_orchestrator");
    const vision=await arbiter.acquireLease("vision_burst");
    expect(vision.port).toBe(8081);
    expect(arbiter.getActiveLeases().reduce((n,l)=>n+l.estimatedVramMb,0)).toBe(6900);
  });

  it("terminates the existing 8080 process before spawning the replacement", async () => {
    const {arbiter,runner}=makeArbiter();
    await arbiter.acquireLease("live_orchestrator");
    const idle=await arbiter.acquireLease("idle_consolidator");
    expect(idle.role).toBe("idle_consolidator");
    expect(runner.events).toEqual(["spawn:8080","stop:100","spawn:8080"]);
  });

  it("aborts background work and restores Spark on user return", async () => {
    const {arbiter,runner}=makeArbiter();
    await arbiter.acquireLease("idle_consolidator");
    const backgroundSignal=arbiter.getBackgroundSignal()!;
    const live=await arbiter.preemptToLive();
    expect(backgroundSignal.aborted).toBe(true);
    expect(live.role).toBe("live_orchestrator");
    expect(live.modelPath).toContain("Spark-X2.6-4B-Q5_K_M.gguf");
    expect(runner.events).toEqual(["spawn:8080","stop:100","spawn:8080"]);
  });

  it("preempts a background model that is still loading health", async () => {
    const runner=new FakeRunner();
    let healthCalls=0;
    const slowHealth:HealthChecker={waitUntilHealthy:async(_url,_timeout,signal)=>{
      healthCalls++;
      if(healthCalls===1) await new Promise<void>((_resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
    }};
    const arbiter=new VramArbiter({processRunner:runner,healthChecker:slowHealth}); instances.push(arbiter);
    const loading=arbiter.acquireLease("idle_consolidator");
    await new Promise((resolve)=>setTimeout(resolve,0));
    const restored=await arbiter.preemptToLive();
    await expect(loading).rejects.toBeDefined();
    expect(restored.role).toBe("live_orchestrator");
    expect(runner.events).toEqual(["spawn:8080","stop:100","spawn:8080"]);
  });
});
