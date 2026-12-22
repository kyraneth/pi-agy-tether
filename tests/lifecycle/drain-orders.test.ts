// Lifecycle orders from the independent review of long Pi tool calls (round 12).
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
 const warnings:string[]=[];const sessionId=randomUUID();const ctx={model,hasUI:true,ui:{notify(n:string){warnings.push(n)}},sessionManager:{getSessionId:()=>sessionId,getEntries:()=>entries,getBranch:()=>entries,getSessionFile:()=>undefined,getLeafId:()=>null}};
 async function fire(n:string,extra:any={}){for(const h of hooks.get(n)||[])await h({type:n,...extra},ctx)}
 await fire('session_start');await fire('turn_start',{turnIndex:0,timestamp:Date.now()})
 const tools=[{name:'bash',description:'fixture',parameters:{type:'object',properties:{}}}]
 const run=(messages:any[],signal:AbortSignal)=>provider.streamSimple(model,{messages,tools},{sessionId,signal,reasoning:'high'}).result()
 return {tool,run,fire,sessionId,entries,ctx,warnings}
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
it.each(['marker-hold','marker-hold-no-reply','early-eof','marker'])('P1 abort %s',async mode=>{
 const g=gate(mode),f=await registered();let settled=false
 const recv=vi.spyOn(PromptUsage.prototype,'received'),ret=vi.spyOn(PromptUsage.prototype,'retired')
 const p=f.run([first],g.c.signal).then((m:any)=>{settled=true;return m})
 expect(await Promise.race([g.ready,p])).toBe('gate')
 const exit=once(g.proc,'exit')
 if(mode==='early-eof'){
   const eof=once(g.proc.stdout,'end');g.c.abort();await eof;await tick()
 }
 const n=step(g)
 if(mode==='early-eof')g.proc.kill('SIGKILL')
 else g.c.abort()
 await exit;await tick()
 checkpointLiveUsage()
 const snap=()=>({settled,retired:ret.mock.calls.length,recv:recv.mock.calls,exit:g.proc.exitCode,signal:g.proc.signalCode,eof:g.proc.stdout.readableEnded,n,steps:f.entries.filter(e=>e.data.scope==='step').map(e=>[e.data.idx,e.data.totalTokens]),terms:f.entries.filter(e=>e.type.endsWith(':prompt-terminal')).map(e=>e.data.acpTerminalUsage?.totalTokens)})
 const pre=snap()
 writeFileSync(g.root+'/release','ok');await g.closed;const m=await p;await tick()
 expect(pre.steps).toEqual([[1,18]])
 expect(pre.terms).toEqual(mode==='marker'||mode==='marker-hold'?[18]:[])
})
it.each(['warm-model','warm-guard','stage-model','stage-guard'])('P2 retired w/o answer or EOF %s',async kind=>{
 const stage=kind.startsWith('stage')
 const g=gate(stage?'stage-hold':'warm-hold'),f=await registered();let cli:any,settled=false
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
 else await f.fire('model_select',{source:'cycle'})
 await cli.retire();await tick()
 const pre={settled,retired:cli.retirementReasons(),attached:cli.attached,eof:g.proc.stdout.readableEnded,exit:g.proc.exitCode,requests:g.log(),listeners:getEventListeners(g.c.signal,'abort').length}
 writeFileSync(g.root+'/release','ok');await g.closed;await tick()
 if(!settled)g.c.abort();const m=await p
 expect(pre.settled).toBe(true)
})
