// Lifecycle orders from the independent review of long Pi tool calls (round 13).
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
 const warnings:string[]=[];let sessionId=randomUUID();const ctx={model,hasUI:true,ui:{notify(n:string){warnings.push(n)}},sessionManager:{getSessionId:()=>sessionId,getEntries:()=>entries,getBranch:()=>entries,getSessionFile:()=>undefined,getLeafId:()=>null}};
 async function fire(n:string,extra:any={}){for(const h of hooks.get(n)||[])await h({type:n,...extra},ctx)}
 await fire('session_start');await fire('turn_start',{turnIndex:0,timestamp:Date.now()})
 const tools=[{name:'bash',description:'fixture',parameters:{type:'object',properties:{}}}]
 const run=(messages:any[],signal:AbortSignal)=>provider.streamSimple(model,{messages,tools},{sessionId,signal,reasoning:'high'}).result()
 return {tool,run,fire,sessionId,entries,ctx,warnings,switchId:()=>{sessionId=randomUUID()}}
}


import * as guard from '../../src/agy-memory.js'

import {appDataDir} from '../../src/data-dir.js'
import {mkdirSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {pbInference} from '../fixtures/usage-witness.js'
import {checkpointLiveUsage} from '../../src/cli-process.js'
import {PromptUsage} from '../../src/prompt-usage.js'
function step(g:any){
 const id=readFileSync(g.root+'/id','utf8')
 const dir=join(appDataDir(),'conversations');mkdirSync(dir,{recursive:true})
 const db=new DatabaseSync(join(dir,id+'.db'))
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)')
 db.prepare('INSERT INTO steps VALUES(?,?,?)').run(1,15,pbInference(1,0,'4a0410111801',id))
 const n=db.prepare('SELECT count(*) as n FROM steps').get()!.n;db.close();return n
}


function snap(f:any){
 return {steps:f.entries.filter((e:any)=>e.data.scope==='step').map((e:any)=>[e.data.idx,e.data.totalTokens]),terms:f.entries.filter((e:any)=>e.type.endsWith(':prompt-terminal')).map((e:any)=>e.data.acpTerminalUsage?.totalTokens)}
}
it.each(['marker','marker-hold-no-reply','marker-hold','marker-silent','early-eof'])('Q1 Pi quit during marker: %s',async mode=>{
 const g=gate(mode),f=await registered()
 let settled=false
 const p=f.run([first],g.c.signal).then((m:any)=>{settled=true;return m})
 expect(await Promise.race([g.ready,p])).toBe('gate')
 const n=step(g)
 const before=await f.fire('session_shutdown',{reason:'quit'})
 const end={...snap(f),n,settled,exit:g.proc.exitCode,signal:g.proc.signalCode,eof:g.proc.stdout.readableEnded}
 // AgentSessionRuntime.dispose: abort and invalidate after session_shutdown, not before.
 g.c.abort();await tick();checkpointLiveUsage()
 const atExit=snap(f)
 writeFileSync(g.root+'/release','ok');await g.closed;const m=await p
 expect(end.steps).toEqual([[1,18]])
})
it.each(['abort','guard','emergency','sync-abort'])('Q2 exit checkpoint %s',async kind=>{
 const g=gate('marker-active'),f=await registered()
 let stop:any
 vi.spyOn(guard,'watchAgyMemory').mockImplementation((p,cb)=>{stop=cb;return {describeKill:s=>String(s)}})
 const received=new Promise<void>(r=>{
  const original=PromptUsage.prototype.received
  vi.spyOn(PromptUsage.prototype,'received').mockImplementation(function(this:PromptUsage,usage:any){
    original.call(this,usage);r()
  })
 })
 const ret=vi.spyOn(PromptUsage.prototype,'retired')
 const p=f.run([first],g.c.signal)
 expect(await Promise.race([g.ready,p])).toBe('gate')
 const n=step(g)
 if(kind==='guard')stop('fixture pressure')
 else if(kind!=='emergency')g.c.abort()
 if(['abort','guard'].includes(kind))await received
 checkpointLiveUsage();checkpointLiveUsage()
 const atExit=snap(f)
 if(kind==='emergency')g.c.abort()
 await received;g.proc.kill('SIGKILL');await g.closed;await p;await tick();checkpointLiveUsage()
 expect(atExit.steps).toEqual([[1,18]])
 expect(ret.mock.calls).toHaveLength(1)
 expect(snap(f)).toEqual({steps:[[1,18]],terms:[18]})
})
