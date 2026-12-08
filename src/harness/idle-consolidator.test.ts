import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {approvalStore}=vi.hoisted(()=>({approvalStore:[] as Array<{agentId:string;sessionId:string;toolName:string;args:Record<string,unknown>;reason:string}>}));
vi.mock("../core/approvals.js", () => ({
  requestApproval: vi.fn(async (input) => { approvalStore.push(input); return {id:`approval-${approvalStore.length}`,...input,status:"pending",requestedAt:new Date().toISOString()}; }),
  listApprovals: vi.fn(async ({status,agentId,sessionId}: {status?:string;agentId?:string;sessionId?:string} = {}) => approvalStore.filter((item) => (!status || status === "pending") && (!agentId || item.agentId === agentId) && (!sessionId || item.sessionId === sessionId)).map((item,index) => ({id:`approval-${index+1}`,...item,status:"pending",requestedAt:"now"}))),
}));
import { DatabaseSync } from "node:sqlite";
import { UnifiedMemory, type EpisodicEvent } from "../core/unified-memory.js";
import { VramArbiter, type HealthChecker, type ProcessHandle, type ProcessRunner } from "../core/vram-arbiter.js";
import { IdleConsolidator } from "./idle-consolidator.js";

class Handle implements ProcessHandle { running=true; constructor(readonly pid:number){} isRunning(){return this.running;} async waitForExit(){return !this.running;} }
class Runner implements ProcessRunner {
  events:string[]=[]; private pid=1;
  async spawn(_exe:string,args:string[]):Promise<ProcessHandle>{this.events.push(`spawn:${args[args.indexOf("--port")+1]}`);return new Handle(this.pid++);}
  async terminate(process:ProcessHandle):Promise<void>{this.events.push(`stop:${process.pid}`);(process as Handle).running=false;}
}
const health:HealthChecker={waitUntilHealthy:async(_url,_timeout,signal)=>{if(signal.aborted)throw signal.reason;}};
const allMemories:UnifiedMemory[]=[]; const allArbiters:VramArbiter[]=[];
function makeHarness(output:unknown, overrides:Partial<ConstructorParameters<typeof IdleConsolidator>[0]>={}) {
  const memory=new UnifiedMemory({db:new DatabaseSync(":memory:")}); allMemories.push(memory);
  const runner=new Runner(); const arbiter=new VramArbiter({processRunner:runner,healthChecker:health}); allArbiters.push(arbiter);
  const events:EpisodicEvent[]=[];
  const consolidator=new IdleConsolidator({memory,arbiter,getIdleDurationMs:()=>600_000,agentId:"hemera",sessionId:"session-1",callModel:async()=>JSON.stringify(output),...overrides});
  return {memory,runner,arbiter,events,consolidator};
}
const emptyOutput={facts:[],memory_scores:[],harness_proposal:null};
beforeEach(()=>{approvalStore.length=0;});
afterEach(async()=>{for(const arbiter of allArbiters.splice(0))await arbiter.release();for(const memory of allMemories.splice(0))memory.close();});

describe("IdleConsolidator",()=>{
  it("skips unless the gateway's idle threshold is reached",async()=>{
    const {memory,arbiter,runner}=makeHarness(emptyOutput,{getIdleDurationMs:()=>1_000});
    await memory.appendEpisodicEvent({sessionId:"s",scope:"personal",role:"user",content:"hello"});
    const result=await new IdleConsolidator({memory,arbiter,getIdleDurationMs:()=>1_000,idleThresholdMs:300_000,callModel:async()=>"{}"}).runConsolidationPass(new AbortController().signal);
    expect(result).toMatchObject({status:"skipped",reason:"not_idle"});
    expect(runner.events).toEqual([]);
  });

  it("extracts a superseding fact and stores its temporal boundary",async()=>{
    const {memory,consolidator}=makeHarness(emptyOutput,{callModel:async(events)=>JSON.stringify({facts:[{scope:"personal",subject:"user",predicate:"favorite drink",object_value:"tea",confidence:.92,valid_from:"2026-01-01T00:00:00.000Z",supersedes_existing:true}],memory_scores:[{event_id:events[0]!.id,score:0}],harness_proposal:null})});
    const old=await memory.assertFact({scope:"personal",subject:"user",predicate:"favorite drink",objectValue:"coffee",recordedAt:"2025-01-01T00:00:00.000Z"});
    await memory.appendEpisodicEvent({sessionId:"s",scope:"personal",role:"user",content:"I now prefer tea"});
    const result=await consolidator.runConsolidationPass(new AbortController().signal);
    expect(result.factsWritten).toBe(1);
    const current=memory.queryFactsAt({scope:"personal",asOf:new Date(Date.now()+1000).toISOString()});
    expect(current.map((fact)=>fact.objectValue)).toEqual(["tea"]);
    expect(memory.queryFactsAt({scope:"personal",asOf:"2025-06-01T00:00:00.000Z"})[0]?.id).toBe(old.id);
  });

  it("queues only >=40 memory promotions plus skill proposals for human review",async()=>{
    const {memory,arbiter}=makeHarness(emptyOutput);
    const low=await memory.appendEpisodicEvent({sessionId:"s",scope:"personal",role:"user",content:"low score"});
    const high=await memory.appendEpisodicEvent({sessionId:"s",scope:"personal",role:"user",content:"prefers concise replies"});
    // Model output must refer to this pass's actual ids.
    const callModel=async(events:EpisodicEvent[])=>JSON.stringify({facts:[],memory_scores:[
      {event_id:events[0]!.id,score:39},
      {event_id:events[1]!.id,score:40,target:"USER.md",draft:"prefers concise replies"},
    ],harness_proposal:{kind:"skill",title:"Repeat workflow",rationale:"A multi-step workflow recurred.",skill_name:"repeat-workflow",skill_content:"# Repeat workflow\nUse the repeated steps."}});
    const result=await new IdleConsolidator({memory,arbiter,getIdleDurationMs:()=>600_000,agentId:"hemera",sessionId:"session-1",callModel}).runConsolidationPass(new AbortController().signal);
    expect(result.approvalsQueued).toBe(2);
    expect(approvalStore.map((item)=>item.toolName)).toEqual(["memory.promote","harness.skill-proposal"]);
    expect((approvalStore[0]!.args.updates as Array<{score:number}>).map((entry)=>entry.score)).toEqual([40]);
    expect(memory.getPromotionCandidates().map((event)=>event.id)).toEqual([high.id]);
    expect(memory.getUnconsolidatedEvents().map((event)=>event.id)).toEqual([]);
    expect(memory.getPromotionCandidates().some((event)=>event.id===low.id)).toBe(false);
  });

  it("leaves events unprocessed when approval persistence fails",async()=>{
    const output={facts:[],memory_scores:[{event_id:"placeholder",score:90,target:"MEMORY.md",draft:"candidate"}],harness_proposal:null};
    const {memory,arbiter}=makeHarness(output);
    await memory.appendEpisodicEvent({sessionId:"s",scope:"personal",role:"user",content:"retain me"});
    const failQueue=async()=>{throw new Error("approval store offline");};
    const result=new IdleConsolidator({memory,arbiter,getIdleDurationMs:()=>600_000,callModel:async(events)=>JSON.stringify({...output,memory_scores:[{...output.memory_scores[0],event_id:events[0]!.id}]}),queueApproval:failQueue as never}).runConsolidationPass(new AbortController().signal);
    await expect(result).rejects.toThrow(/approval store offline/);
    expect(memory.getUnconsolidatedEvents()).toHaveLength(1);
  });
});
