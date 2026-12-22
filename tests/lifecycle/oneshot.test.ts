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
  spawnAgy: vi.fn(),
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
let imageArgsSeen: any[];let omitImage=false;let imageExit=false;let onImage:Function|undefined;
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
        onImage?.(); if(imageExit)setImmediate(()=>proc.emit('exit',0,null));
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
        frame({ id, result: { stopReason: "end_turn",usage:omitImage?undefined:{inputTokens:17,outputTokens:1,totalTokens:18} } });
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
it.each(['success','missing','model_select','guard','exit-during-verify','with-db','gap','gap-no-acp','gap-locked','abort-after-response'])('N2 registered one-shot: %s',async k=>{
 version='1.5.30';vi.stubEnv('PI_AGY_TETHER_VERIFY','always');
 let tool:any;const entries:any[]=[];const {db,step}=database();
 vi.stubEnv('PI_AGY_TETHER_IMAGE_TOOL','1');
 const hooks=new Map<string,Function[]>();const extension=(await import('../../index.js')).default;
 await extension({on(n:string,h:Function){hooks.set(n,[...(hooks.get(n)||[]),h])},registerProvider(){},registerEntryRenderer(){},registerCommand(){},registerTool:(t:any)=>tool=t,appendEntry:(type:string,data:any)=>entries.push([type,data])} as any);
 const ctx={model:{provider:'pi-agy-tether',id:hydrogen},sessionManager:{getSessionId:()=>'pi-image',getEntries:()=>[],getBranch:()=>[],getSessionFile:()=>undefined,getLeafId:()=>null}};
 for(const type of ['session_start','turn_start']) for(const h of hooks.get(type)||[])await h({type,turnIndex:0,timestamp:Date.now()},ctx);
 const c=new AbortController();
 const begin=PromptUsage.begin;
 const spy=vi.spyOn(PromptUsage,'begin').mockImplementation(function(...args:any[]){
  if(spy.mock.calls.length===2){
   if(k==='gap-locked')db.exec('COMMIT');else if(k.startsWith('gap'))step(1,7)
  }
  return begin.apply(PromptUsage,args as any);
 });
 const open=CliProcess.open;let cli:any,interference:any;
 const opening=vi.spyOn(CliProcess,'open').mockImplementation(async input=>{cli=await open.call(CliProcess,input);return cli});
 if(k==='gap-locked')db.exec('BEGIN EXCLUSIVE');
 imageExit=k==='exit-during-verify';omitImage=k==='gap-no-acp';
 onImage=()=>{
   if(k.startsWith('gap')||k==='with-db')step(2,18);
   if(k==='model_select')setImmediate(()=>interference=Promise.all(hooks.get(k)!.map(h=>h({type:k},ctx))));
   if(k==='guard')setImmediate(()=>cli.guardMemory('memory guard'));
   if(k==='abort-after-response')setImmediate(()=>c.abort());
 };
 try{
  hiddenReply=(phase,normal)=>(update,done)=>{
    if(!k.startsWith('gap')||k==='gap-locked')step(1,7);update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:k==='marker-mismatch'?'wrong marker':normal}});
    done({stopReason:'end_turn',usage:stats(7)});
  };
  if(k==='missing')imageFault='missing';

  const result=await tool.execute('call',{prompt:'A white image',aspectRatio:'1:1'},c.signal,undefined,ctx);await interference;
  const ok=!['missing','marker-mismatch','abort-after-response'].includes(k);
  expect(!!result.isError).toBe(!ok); if(ok)expect(result.usage.totalTokens).toBe(18);
  expect(entries.filter(([t,d])=>d.scope==='step').map(([t,d])=>d.idx)).toEqual(k==='with-db'||k.startsWith('gap')?[1,2]:[1]);
  expect(entries.filter(([t,d])=>t.endsWith(':prompt-terminal')).map(([t,d])=>d.acpTerminalUsage?.totalTokens)).toEqual(k==='missing'||k==='abort-after-response'?[7,18]:[7]);
 }finally{db.close();spy.mockRestore();opening.mockRestore()}
});
it.each(['known','locked','no-final-counts','no-stage-counts'])('N3 staged-to-final gap %s',async k=>{
 version='1.5.30';vi.stubEnv('PI_AGY_TETHER_VERIFY','always');
 const {db,step}=database(),seen:any[]=[];
 const record=(o:any)=>seen.push(o);
 const begin=PromptUsage.begin;
 const spy=vi.spyOn(PromptUsage,'begin').mockImplementation(function(...args:any[]){
  if(spy.mock.calls.length===2&&k==='locked')db.exec('BEGIN EXCLUSIVE');
  if(spy.mock.calls.length===3){if(k==='locked')db.exec('COMMIT');else step(2,8)}
  return begin.apply(PromptUsage,args as any);
 });
 try{
  hiddenReply=(phase,normal)=>(update,done)=>{
   if(phase==='marker')step(1,7);
   else if(k==='locked')step(2,8);
   update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:normal}});
   done({stopReason:'end_turn',usage:phase==='marker'?stats(7):k==='no-stage-counts'?undefined:stats(8)});
  };
  promptReply=(update,done)=>{
   step(3,18);
   update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'final'}});update({sessionUpdate:'usage_update',used:18});
   done({stopReason:'end_turn',usage:k==='no-final-counts'?undefined:stats(18)});
  };
  const cli=await open(hydrogen,{recordUsageObservation:record});
  await cli.sendStagedPrompt([{type:'text',text:'More context follows before the final request'}],undefined,record);
  let charge:any;
  await new Promise<void>((res,rej)=>{
    cli.attach({onUpdate(){},onPromptResult:r=>{charge=cli.terminalUsage(r.usage,18);res()},onFatal:rej,onClose:rej,onHandoffCall:rej});
    cli.sendPrompt(realPrompt,record)
  });
  await cli.retire();
  const ids=seen.flatMap(o=>o.rows.map((r:any)=>r.idx));
  expect(ids).toEqual([1,2,3]);expect(charge?.totalTokens).toBe(18)
 }finally{db.close();spy.mockRestore()}
});