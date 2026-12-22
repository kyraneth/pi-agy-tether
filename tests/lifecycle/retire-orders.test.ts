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


async function attempt(kind:string){
 const stage=kind.startsWith('stage'),warm=kind.startsWith('warm')
 const g=gate(stage?(kind.endsWith('-reply')?'stage-retire':'stage-hold'):warm?(kind.endsWith('-reply')?'warm-retire':kind.endsWith('-bad')?'warm-bad':kind.endsWith('-fault')?'warm-fault':'warm-hold'):kind.startsWith('attached')?'external':'marker-hold-no-reply')
 const f=await registered()
 let cli:any,settled=false,stop:any,fatals=0,stagedFails=0,kill:any,notice:any,ret:any
 vi.spyOn(guard,'watchAgyMemory').mockImplementation((p,cb)=>{stop=cb;return {describeKill:s=>String(s)}})
 const orig=CliProcess.open
 vi.spyOn(CliProcess,'open').mockImplementation(async input=>{
  cli=await orig.call(CliProcess,input)
  ret=vi.spyOn(cli,'retire')
  if(typeof cli.noticeRetired==='function')notice=vi.spyOn(cli,'noticeRetired')
  kill=vi.spyOn(cli.proc,'kill')
  const attach=cli.attach.bind(cli)
  vi.spyOn(cli,'attach').mockImplementation((s:any)=>{const fatal=s.onFatal;s.onFatal=(m:any)=>{fatals++;fatal(m)};attach(s)})
  return cli
 })
 if(stage)vi.spyOn(CliProcess.prototype,'planTurns').mockReturnValue({stagedTurns:[[{type:'text',text:'More context follows before the final request'}]],finalTurn:[{type:'text',text:'final'}]} as any)
 const msgs=[first]
 if(warm){
  const m=await f.run(msgs,g.c.signal);expect(m.stopReason,m.errorMessage).toBe('stop')
  msgs.push(m,{role:'user',content:'next'})
 }
 const p=f.run(msgs,g.c.signal).then((m:any)=>{settled=true;return m})
 if(!kind.endsWith('-bad')&&!kind.endsWith('-fault')){
  expect(await Promise.race([g.ready,p])).toBe('gate')
  if(stage){
    const fail=cli.stagedCapture.fail;cli.stagedCapture.fail=(m:string)=>{stagedFails++;fail(m)}
  }
  if(kind.includes('crash')){
   const exit=once(g.proc,'exit')
   g.proc.kill('SIGKILL');await exit;await tick()
   await f.fire('model_select',{source:'cycle'})
   await tick()
  } else {
   if(kind.includes('guard'))stop('fixture pressure')
   else if(kind.includes('abort'))g.c.abort()
   else await f.fire('model_select',{source:'cycle'})
   await tick();await cli.retire(['again']);await tick()
  }
 }else await p
 const pre={settled,retired:cli?.retirementReasons(),attached:cli?.attached,eof:g.proc.stdout.readableEnded,signal:g.proc.signalCode,exit:g.proc.exitCode,requests:g.log(),listeners:getEventListeners(g.c.signal,'abort').length}
 writeFileSync(g.root+'/release','ok');await g.closed;const m=await p;await tick()
 const terms=f.entries.filter((e:any)=>e.type.endsWith(':prompt-terminal')).map((e:any)=>e.data.acpTerminalUsage?.totalTokens)
 expect(pre.settled).toBe(true)
 expect(pre.listeners).toBe(0)
 if(kind.includes('crash'))return
 expect(pre.attached).toBe(false)
 expect(pre.retired).toEqual([kind.includes('abort')?(stage?'staged_turn_failed':'abort'):kind.includes('guard')?'memory_guard':kind.endsWith('-bad')||kind.endsWith('-fault')?'config_readback':'model_select'])
 expect(m.stopReason).toBe(kind.includes('abort')?'aborted':'error')
 expect(m.errorMessage).toContain(kind.includes('abort')?'Request aborted':kind.includes('guard')?'fixture pressure':kind.endsWith('-bad')?'readback model=wrong':kind.endsWith('-fault')?'config fault':'model_select')
 expect(terms).toEqual((kind==='stage-abort'&&g.raw.join('').includes('"totalTokens":18'))||kind.startsWith('attached')?[7,18]:stage&&kind.endsWith('-reply')?[7,8]:[7])
 expect(kill.mock.calls).toEqual([['SIGTERM']])
 expect(fatals).toBe(kind.startsWith('attached')?1:0)
 expect(pre.requests.filter((n:string)=>n==='session/prompt')).toHaveLength(2)
 if(notice)expect(notice).toHaveBeenCalledTimes(1)
}
it.each(['warm-model','warm-guard','warm-abort','warm-model-reply','warm-guard-reply','warm-bad','warm-fault','stage-model','stage-guard','stage-abort','stage-model-reply','stage-guard-reply','attached-model','attached-guard'])('Q3 retirement details %s',attempt)
// Q4 (agy exits before any retirement while a descendant holds its output) is not
// asserted: the exit can be reported before output agy wrote is read.
