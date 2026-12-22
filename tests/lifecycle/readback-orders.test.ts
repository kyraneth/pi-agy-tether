// Lifecycle orders from the independent review of long Pi tool calls (round 10):
// aborts, external retirement, usage transitions and one-shot image outcomes.
// The pipe tests use a local Node stand-in (gates.cjs), not agy.
import {expect,vi,it,afterEach} from 'vitest';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once,EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {AcpClient} from '../../src/acp-client.js';
import {CliProcess,retireAllCliProcesses,settleEndedRun} from '../../src/cli-process.js';
import {streamViaAcp} from '../../src/provider.js';
import {startHandoffBroker,stopHandoffBroker} from '../../src/handoff-broker.js';
import {ANSWER_BEFORE_MS} from '../../src/long-calls.js';
import {probeStartup} from '../../src/model-discovery.js';
import * as manager from '../../src/process-manager.js';
import {setAgyCatalog} from '../../src/cli-catalog.js';
import {TEST_FAMILIES} from '../fixtures/families.js';
const tick=()=>new Promise(r=>setImmediate(r))
function setup(mode:string){
 const root=mkdtempSync(join(tmpdir(),'pipes-'))
 vi.stubEnv('M3_ROOT',root);vi.stubEnv('M3_MODE',mode);
 vi.stubEnv('PI_AGY_TETHER_CLI',fileURLToPath(new URL('./gates.cjs',import.meta.url)));
 vi.stubEnv('PI_AGY_TETHER_VERIFY','always');
 setAgyCatalog(TEST_FAMILIES);return root;
}
afterEach(async()=>{await retireAllCliProcesses('test');await stopHandoffBroker();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs()})

import {getEventListeners} from 'node:events'
const model={id:'gemini-4-hydrogen',provider:'pi-agy-tether'} as any;
function gate(mode:string,probe=false){
 const root=setup(mode);const c=new AbortController(),raw:string[]=[],obs:any[]=[];
 const key=probe?'spawnAcpProbe':'spawnAgy';const spawn=manager[key] as any;
 let proc:any,closed:any,wake:any;
 const ready=new Promise(r=>wake=r)
 vi.spyOn(manager,key).mockImplementation((input:any)=>{
  proc=spawn(input);closed=new Promise(r=>proc.once('close',r));
  proc.stdout.on('data',(b:any)=>raw.push(b.toString()));
  proc.stderr.once('data',()=>wake('gate'))
  return proc
 })
 const sessionId='gates-'+mode;
 const run=(messages:any[],controller=c)=>streamViaAcp(model,{messages,tools:[]} as any,
  {prepareMcp:async()=>({tools:[],handoffSocket:''}),sessionId,signal:controller.signal,reasoning:'high',cacheRetention:mode==='restore'?'none':undefined,recordUsageObservation:(o:any)=>obs.push(o)} as any).result()
 return {root,c,raw,obs,ready,run,get closed(){return closed},get proc(){return proc},log:()=>readFileSync(root+'/requests','utf8').trim().split('\n')}
}
const first={role:'user',content:'first'};

vi.mock('../../src/model-discovery.js',async orig=>({...await orig(),startupCatalog:async()=>({families:TEST_FAMILIES,image:true})}));
import {randomUUID} from 'node:crypto'
import {outstandingFor} from '../../src/cli-process.js'
async function registered(){
 vi.stubEnv('PI_AGY_TETHER_IMAGE_TOOL','1')
 const hooks=new Map<string,Function[]>();const entries:any[]=[];let provider:any,tool:any;
 const extension=(await import('../../index.js')).default;
 await extension({on(n:string,h:Function){hooks.set(n,[...(hooks.get(n)||[]),h])},appendEntry(type:string,data:any){entries.push({type,data})},registerProvider(_id:string,c:any){provider=c},registerTool(t:any){tool=t},registerEntryRenderer(){},registerCommand(){}} as any);
 const sessionId=randomUUID();const ctx={model,hasUI:true,ui:{notify(n:string){}},sessionManager:{getSessionId:()=>sessionId,getEntries:()=>entries,getBranch:()=>entries,getSessionFile:()=>undefined,getLeafId:()=>null}};
 async function fire(n:string,extra:any={}){for(const h of hooks.get(n)||[])await h({type:n,...extra},ctx)}
 await fire('session_start');await fire('turn_start',{turnIndex:0,timestamp:Date.now()})
 const tools=[{name:'bash',description:'fixture',parameters:{type:'object',properties:{}}}]
 const run=(messages:any[],signal:AbortSignal)=>provider.streamSimple(model,{messages,tools},{sessionId,signal,reasoning:'high'}).result()
 return {tool,run,fire,sessionId,entries,ctx}
}


it.each(['warm-model','warm-guard','warm-abort','warm-error','stage-model','stage-guard','stage-abort'])('O5 retire while opening an episode: %s',async kind=>{
 const stage=kind.startsWith('stage')
 const g=gate(stage?'stage-retire':kind==='warm-error'?'warm-same':'warm-retire'),f=await registered();let cli:any,settled=false
 const orig=CliProcess.open
 vi.spyOn(CliProcess,'open').mockImplementation(async input=>cli=await orig.call(CliProcess,input))
 if(stage)vi.spyOn(CliProcess.prototype,'planTurns').mockReturnValue({stagedTurns:[[{type:'text',text:'More context follows before the final request'}]],finalTurn:[{type:'text',text:'final'}]} as any)
 const msgs=[first]
 if(!stage){
  const m=await f.run(msgs,g.c.signal);expect(m.stopReason,m.errorMessage).toBe('stop')
  msgs.push(m,{role:'user',content:'next'})
 }
 const p=f.run(msgs,g.c.signal).then((m:any)=>{settled=true;return m})
 expect(await Promise.race([g.ready,p])).toBe('gate')
 if(kind.endsWith('guard'))cli.guardMemory('memory guard test')
 else if(kind.endsWith('abort')){
  g.c.abort();await tick()
  const killed=g.proc.killed
  if(!killed)g.proc.kill('SIGTERM')
  await g.closed;expect(killed).toBe(true)
 }
 else await f.fire('model_select',{source:'cycle'})
 await g.closed;await tick()
 const pre={settled,retired:cli.retirementReasons(),attached:cli.attached,eof:g.proc.stdout.readableEnded,exit:g.proc.exitCode,requests:g.log(),listeners:getEventListeners(g.c.signal,'abort').length}
 g.c.abort();const result=await p;
 expect(pre.settled).toBe(true)
})
