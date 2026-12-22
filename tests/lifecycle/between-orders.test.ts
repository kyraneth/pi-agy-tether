// Lifecycle orders from the independent review of long Pi tool calls (round 10):
// aborts, external retirement, usage transitions and one-shot image outcomes.
// The pipe tests use a local Node stand-in (gates.cjs), not agy.
import { TEST_FAMILIES } from "../fixtures/families.js";
import { EventEmitter, getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofKey, recipePath } from "../../src/agent-recipe.js";
import { CliProcess, retireAllCliProcesses, takeParkedCliProcess } from "../../src/cli-process.js";
import { familyRow, setAgyCatalog } from "../../src/cli-catalog.js";
import { agentProofPath, appDataDir } from "../../src/data-dir.js";
import { encode } from "jpeg-js";
import { generateImage, imageArtifactRoot, registerImageTool } from "../../src/image-tool.js";
import { historyHash } from "../../src/pi-context.js";
import { streamViaAcp } from "../../src/provider.js";
import { startHandoffBroker, stopHandoffBroker } from "../../src/handoff-broker.js";
import { spawnAgy } from "../../src/process-manager.js";
import { connect } from "node:net";
import { PAGE_BYTES, PAGE_TOOL, widestNoteBytes } from "../../src/result-pages.js";
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {pbInference,pbTool} from '../fixtures/usage-witness.js';
import {PromptUsage} from '../../src/prompt-usage.js';
import { cliStatus } from "../../src/cli-status.js";
import { watchAgyMemory } from "../../src/agy-memory.js";
import type { PromptBlock } from "../../src/pi-context.js";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { assertTetherPrompt } from "pi-tether-core/description";
import { guardResultImages, RESULT_FRAMING_FACT, TOOL_CATALOG_FACT } from "../../src/degradations.js";
import capacity from "../fixtures/agy-capacity-notices.json";
import quota from "../fixtures/agy-quota-notice.json";

vi.mock("../../src/agy-memory.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/agy-memory.js")>(),
  watchAgyMemory: vi.fn(),
}));
vi.mock("../../src/process-manager.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/process-manager.js")>(),
  spawnAgy: vi.fn(),validateCliPresence:()=>"/not-a-launchable-fixture",
}));

vi.mock('../../src/handoff-broker.js',async orig=>({...await orig(),handoffSecretFile:()=>join(tmpdir(),'unread-fixture-path')}));
const hydrogen = "gemini-4-hydrogen";
const sonnet = "claude-sonnet-5-5";
const oss = "gpt-oss-120b-medium";
const markerPrompt = [{ type: "text", text: "Reply with the tether session marker only." }];
const preface = "You are an assistant running inside Pi.\n  Read these docs verbatim.  ";
const realPrompt: PromptBlock[] = [{ type: "text", text: "USER:" }, { type: "text", text: "Hello" }];
const fallbackLine = 'Agent "pi-local-explicit" not found, falling back to default\n';
let cwd: string;
let version: string;
let outcome: "ok" | "mismatch" | "fallback-on-open" | "fallback-on-prompt";
let prompts: PromptBlock[][];
let sessionNewParams: object[];
let recipe: string;
let live: CliProcess[];
let onStage: (() => void) | undefined;
let blockRealPrompt: boolean;
let stageFault: "refusal" | "cancelled" | "rpc" | undefined;
type PromptReply = (update: (update: object) => void, end: (result?: object) => void) => void;
let promptReply: PromptReply | undefined;
/** Send a frame from the fake agy, e.g. a permission request as agy 1.5.30 makes before a Pi tool call. */
let agyFrame: ((message: object) => void) | undefined;
let hiddenReply: ((kind: "marker" | "staged", normalText: string) => PromptReply | undefined) | undefined;
let permissions: object[];
let cancels: number;
let killOnPrompt: boolean;
let imageFault: "missing" | "bad_jpeg" | "foreign_path" | "rewritten_prompt" | "auth_or_consent" | "quota" | "refusal" | "ambiguous" | undefined;
let imageArgsSeen: any[];
let searchQueries: boolean;
const tinyJpeg = encode({ data: Buffer.alloc(2 * 3 * 4), width: 2, height: 3 }).data;

const FAKE_SESSION = "0fa4e5e5-0000-4000-8000-00000000fa4e";
function fakeAgy(input: Parameters<typeof spawnAgy>[0]): ReturnType<typeof spawnAgy> {
  const loadedRecipe = readFileSync(recipePath(input.cwd, input.agentName), "utf8");
  recipe = loadedRecipe;
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, killed: false,
    kill() { proc.killed = true; proc.emit("exit", 0); return true; },
  });
  let model = hydrogen;
  const configOptions = () => [
    { id: "model", currentValue: model, options: [hydrogen, sonnet, oss].map(value => ({ value, name: value })) },
    ...(model === oss ? [] : [{ id: "thought_level", currentValue: "high", options: [{ value: "high" }] }]),
  ];
  const frame = (message: object) => proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  agyFrame = frame;
  proc.stdin.on("data", (data) => {
    const { method, id, params, result } = JSON.parse(data.toString());
    if (id === "permission") { permissions.push(result); return; }
    if (method === "initialize") frame({ id, result: { agentInfo: { version } } });
    else if (method === "session/new") {
      sessionNewParams.push(params);
      if (outcome === "fallback-on-open") writeFileSync(input.logFile, fallbackLine);
      frame({ id, result: { sessionId: FAKE_SESSION, configOptions: configOptions() } });
    } else if (method === "session/prompt") {
      prompts.push(params.prompt);
      const isMarker = params.prompt.some((b: PromptBlock) => b.type === "text" && b.text === markerPrompt[0].text);
      if (!isMarker && killOnPrompt) {
        queueMicrotask(() => proc.emit("exit", null, "SIGKILL"));
        return;
      }
      if (!isMarker && searchQueries) {
        const update = (update: object) => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } });
        for (const id of ["search-1", "search-2"]) {
          update({sessionUpdate: "tool_call", name: "search_web", toolCallId: id, status: "in_progress", rawInput: {query: "official release", domain: "example.com"}});
          if (blockRealPrompt) return;
          update({sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: "not for Pi"});
        }
      }
      const staged = params.prompt.some((b: PromptBlock) => b.type === "text" && b.text.includes("More context follows before the final request"));
      const reply = isMarker
        ? hiddenReply?.("marker", loadedRecipe.match(/Tether session marker: (\w+)/)![1]!)
        : staged ? hiddenReply?.("staged", "STAGED ACK") : promptReply;
      if (reply) {
        reply(
          update => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } }),
          (result = { stopReason: "end_turn" }) => frame({ id, result }),
        );
        return;
      }
      if (!isMarker && blockRealPrompt) return;
      if (!isMarker && outcome === "fallback-on-prompt") writeFileSync(input.logFile, fallbackLine);
      const imagePrompt = params.prompt.find((b: PromptBlock) => b.type === "text" && b.text.startsWith("Call generate_image with these arguments: "))?.text;
      if (imagePrompt) {
        const args = JSON.parse(imagePrompt.slice("Call generate_image with these arguments: ".length));
        imageArgsSeen.push({ args, references: args.ImagePaths?.map((path: string) => readFileSync(path)) });
        const update = (update: object) => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } });
        if (imageFault === "ambiguous") { frame({ id, error: { message: "connection lost" } }); return; }
        if (imageFault === "auth_or_consent" || imageFault === "quota" || imageFault === "refusal") {
          const text = {auth_or_consent: "Please sign in first", quota: "Image quota exceeded", refusal: "Image blocked by safety policy"}[imageFault];
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        } else {
          if (imageFault === "foreign_path") args.ImagePaths = ["/private/reference.jpg"];
          if (imageFault === "rewritten_prompt") args.Prompt = `${args.Prompt}, but in red`;
          update({ sessionUpdate: "tool_call", toolCallId: "image-1", name: "generate_image", rawInput: args, status: "in_progress" });
          const brain = join(appDataDir(), "brain", FAKE_SESSION);
          mkdirSync(brain, { recursive: true });
          if (imageFault !== "missing") writeFileSync(join(brain, `${args.ImageName}_123.jpg`), imageFault === "bad_jpeg" ? Buffer.from([0xff, 0xd8, 0xff, 0xd9]) : tinyJpeg);
          update({ sessionUpdate: "tool_call_update", toolCallId: "image-1", name: "generate_image", rawInput: args, status: "completed" });
        }
        frame({ id, result: { stopReason: "end_turn",usage:{inputTokens:17,outputTokens:1,totalTokens:18} } });
        return;
      }
      if (staged) {
        frame({ id: "permission", method: "session/request_permission", params: { sessionId: FAKE_SESSION, toolCall: { title: "MCP Tool" } } });
        onStage?.();
        if (stageFault === "rpc") { frame({ id, error: { message: "stage rejected" } }); return; }
      }
      const text = isMarker && outcome !== "mismatch"
        ? loadedRecipe.match(/Tether session marker: (\w+)/)?.[1]
        : staged ? (stageFault === "refusal" ? "RESOURCE_EXHAUSTED (429)" : "STAGED ACK") : "OK";
      frame({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      frame({ method: "session/update", params: { update: { sessionUpdate: "usage_update", used: staged ? 500 : 1000 } } });
      if (!staged || stageFault !== "refusal") frame({ id, result: { stopReason: staged && stageFault === "cancelled" ? "cancelled" : "end_turn" } });
    } else if (method === "session/set_config_option") {
      if (params.configId === "model") model = params.value;
      frame({ id, result: { configOptions: configOptions() } });
    } else if (method === "session/cancel") cancels++;
    else throw new Error(`Unexpected fake ACP method ${method}`);
  });
  return proc as unknown as ReturnType<typeof spawnAgy>;
}

async function open(modelId = hydrogen, extra: Partial<Parameters<typeof CliProcess.open>[0]> = {}) {
  const cli = await CliProcess.open({
    modelId, thinkingLevel: modelId === oss ? undefined : "high",
    systemPrompt: "You are an assistant running inside Pi.\nKeep this.\n<docs>\n  Read these docs verbatim.  \n</docs>",
    tools: [], signature: "fake", handoffSocket: "", ...extra,
  });
  live.push(cli);
  return cli;
}

function send(cli: CliProcess) {
  return new Promise<void>((resolve, reject) => {
    cli.attach({ onUpdate() {}, onHandoffCall() {}, onClose() {}, onPromptResult: () => resolve(), onFatal: (m) => reject(new Error(m)) });
    cli.sendPrompt(realPrompt);
  });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pat-proof-"));
  version = "1.5.12";
  outcome = "ok";
  prompts = [];
  sessionNewParams = [];
  live = [];
  onStage = undefined;
  blockRealPrompt = false;
  stageFault = undefined;
  promptReply = undefined;
  hiddenReply = undefined;
  permissions = [];
  cancels = 0;
  killOnPrompt = false;
  imageFault = undefined;
  imageArgsSeen = [];
  searchQueries = false;
  vi.mocked(spawnAgy).mockClear().mockImplementation(fakeAgy);
  vi.mocked(watchAgyMemory).mockClear().mockReturnValue({
    describeKill: signal => `agy was killed (signal ${signal}; last observed RSS unavailable)`,
  });
  setAgyCatalog([...TEST_FAMILIES, familyRow({ id: oss, name: oss, effortLevels: [] })]);
});

afterEach(async () => {
  await retireAllCliProcesses("test_finished");
  await Promise.all(live.map((cli) => cli.retire()));
  await stopHandoffBroker();
  vi.unstubAllEnvs();
  setAgyCatalog(TEST_FAMILIES);
  rmSync(cwd, { recursive: true, force: true });
});
import {ANSWER_BEFORE_MS} from '../../src/long-calls.js';
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));


const stats=(t:number)=>({inputTokens:t-1,outputTokens:1,totalTokens:t});
function database(){
 const dir=join(appDataDir(),'conversations');mkdirSync(dir,{recursive:true,mode:0o700});
 const db=new DatabaseSync(join(dir,FAKE_SESSION+'.db'));
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
 const step=(idx:number,n:number)=>db.prepare('INSERT INTO steps VALUES(?,?,?)').run(idx,15,pbInference(idx,idx-1,Buffer.from([74,4,16,n-1,24,1]).toString('hex'),FAKE_SESSION));
 return {db,step};
}

vi.mock('../../src/model-discovery.js',async orig=>({...await orig(),startupCatalog:async()=>({families:TEST_FAMILIES,image:true})}));
it.each(['known','locked','prehistory','locked-prehistory','later-locked','second-read-lock','update-only','update-and-new'])('O4 extension journal: %s',async k=>{
 const hooks=new Map<string,Function[]>();const entries:any[]=[];let provider:any;
 const extension=(await import('../../index.js')).default;
 await extension({on(n:string,h:Function){hooks.set(n,[...(hooks.get(n)||[]),h])},appendEntry(type:string,data:any){entries.push({type,data})},registerProvider(_id:string,c:any){provider=c},registerEntryRenderer(){},registerCommand(){}} as any);
 const sessionId='evidence';const ctx={hasUI:true,ui:{notify(n:string){}},sessionManager:{getSessionId:()=>sessionId,getEntries:()=>entries,getBranch:()=>entries,getSessionFile:()=>undefined,getLeafId:()=>null}};
 async function fire(n:string,extra:any={}){for(const h of hooks.get(n)||[]){const repl=await h({type:n,...extra},ctx);if(repl?.message&&extra.message)Object.assign(extra.message,repl.message)}}
 await fire('session_start');await fire('turn_start',{turnIndex:0,timestamp:Date.now()});
 version='1.5.30';vi.stubEnv('PI_AGY_TETHER_VERIFY','always');
 const {db,step}=database();const marker=()=>step(1,7);const controller=new AbortController();
 if(k.includes('prehistory')||k==='later-locked')step(0,40)
 let afterSample=false,latched=false
 const origClose=DatabaseSync.prototype.close
 const clos=vi.spyOn(DatabaseSync.prototype,'close').mockImplementation(function(this:any){
   origClose.call(this)
   if(afterSample){afterSample=false;db.exec('BEGIN EXCLUSIVE');latched=true}
 })
 if(k.startsWith('locked'))db.exec('BEGIN EXCLUSIVE');
 const begin=PromptUsage.begin;
 const spy=vi.spyOn(PromptUsage,'begin').mockImplementation(function(...args:any[]){
  if(spy.mock.calls.length===2){if(k.startsWith('locked'))db.exec('COMMIT');
   else if(k.startsWith('update')){
    db.prepare('UPDATE steps SET metadata=? WHERE idx=1').run(pbInference(1,0,'4a0410061801',FAKE_SESSION))
    if(k==='update-and-new')step(2,8)
   } else marker()
   if(k==='later-locked')db.exec('BEGIN EXCLUSIVE')
   if(k==='second-read-lock')afterSample=true
  }
  return begin.apply(PromptUsage,args as any);
 });
 const origOpen=CliProcess.open;
 const opening=vi.spyOn(CliProcess,'open').mockImplementation(async input=>{
  const cli=await origOpen.call(CliProcess,input);if(k==='abort-before-prompt')controller.abort();return cli;
 });
 const origSend=CliProcess.prototype.sendPrompt;
 const send=vi.spyOn(CliProcess.prototype,'sendPrompt').mockImplementation(function(this:CliProcess,...args){
  origSend.apply(this,args);
  if(k==='handoff')this.onHandoffCall({name:'read',piCallId:'fixture',arguments:{},receivedAt:Date.now(),respond:()=>{}});
 });
 try{
   hiddenReply=(phase,normal)=>(update,done)=>{
    if(k.startsWith('update'))db.prepare('INSERT INTO steps VALUES(1,15,NULL)').run()
     if(k.startsWith('locked'))marker(); if(k==='locked-released-before-open')db.exec('COMMIT');
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:normal}});
    done({stopReason:'end_turn',usage:undefined});
   };
   promptReply=(update,done)=>{
    if(k==='after')marker();
    if(k==='later-locked'||latched)db.exec('COMMIT')
     step(k==='update-and-new'?3:2,18);
    update({sessionUpdate:'usage_update',used:18});
    if(k==='handoff')return;
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'final'}});
    done({stopReason:'end_turn',usage:(k==='later-locked'?stats(18):undefined)});
   };
   const m=await provider.streamSimple({id:hydrogen,provider:'pi-agy-tether'},{messages:[{role:'user',content:'check'}]},{cwd,sessionId,reasoning:'high',signal:controller.signal}).result();
   await fire('message_end',{message:m});await fire('turn_end',{message:m,messageEntryId:'first'});await fire('agent_settled',{aborted:controller.signal.aborted});await flush();await retireAllCliProcesses('last-checkpoint');await flush();
   expect(m.stopReason).toBe('stop');
   const steps=entries.filter(e=>e.data.scope==='step').map(e=>e.data)
   expect(steps.filter(s=>s.reconciliation.purpose==='between').every(s=>s.turn===null&&s.reason)).toBe(true)
   // With the first baseline unreadable, the floor is unknown: an older row is kept, unbound and flagged.
   expect(steps.filter(s=>s.totalTokens!==null).map(e=>e.idx)).toEqual(k==='update-and-new'?[1,2,3]:k==='locked-prehistory'?[0,1,2]:[1,2]);
   if(k==='locked-prehistory')expect(steps.find(s=>s.idx===0)?.reason).toMatch(/may predate this process/);
   expect(m.usage.transport.totalTokens).toBe(18);
 }finally{clos.mockRestore();db.close();send.mockRestore();opening.mockRestore();spy.mockRestore()}
});
