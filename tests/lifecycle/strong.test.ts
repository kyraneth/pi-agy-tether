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

import {checkpointLiveUsage} from '../../src/cli-process.js'
it('N10 lateRelease: cold discovery needs no abort',async()=>{
 const g=gate('inherit',true)
 // gate() already instruments the child. Both events are armed synchronously.
 let settled=false;const p=probeStartup(true).then(()=>{settled=true})
 const drained=Promise.all([once(g.proc,'exit'),once(g.proc.stdout,'close'),g.ready])
 await drained;await tick();const before=settled
 writeFileSync(g.root+'/release','ok');await g.closed;await p
 expect(before).toBe(true)
})
it('N10 noOpenAbort: abort pending initialize actually stops child',async()=>{
 const g=gate('initialize');const p=g.run([first])
 expect(await Promise.race([g.ready,p])).toBe('gate')
 g.c.abort();await tick()
 const killed=g.proc.killed
 if(!killed)g.proc.kill('SIGTERM')
 await g.closed;expect((await p).stopReason).toBe('aborted');expect(killed).toBe(true)
})
it('N10 lostHeld: process exit checkpoint covers a held owner even if the caller never retires',async()=>{
 const g=gate('warm-same')
 const cli=await CliProcess.open({modelId:model.id,systemPrompt:'test',thinkingLevel:'high',tools:[],handoffSocket:'',signature:'s',signal:g.c.signal,recordUsageObservation:o=>g.obs.push(o)})
 cli.holdUsageUntilRetired()
 await new Promise((resolve,reject)=>{
  cli.attach({onPromptResult:resolve,onUpdate(){},onClose:reject,onHandoffCall:reject,onFatal:reject})
  cli.sendPrompt([{type:'text',text:'final'}],o=>g.obs.push(o))
 })
 g.proc.kill('SIGTERM');await g.closed;await tick()
 const totals=()=>g.obs.filter(o=>o.unattached).map(o=>o.acpTerminalUsage?.totalTokens)
 expect(totals()).toEqual([7]);checkpointLiveUsage();expect(totals()).toEqual([7,18])
 await cli.retire();expect(totals()).toEqual([7,18])
})
it('N11 SIGKILL on live prompt',async()=>{
 const g=gate('external');const p=g.run([first]);expect(await Promise.race([p,g.ready])).toBe('gate')
 const order:any[]=[];g.proc.stdout.on('end',()=>order.push('stdout-end'));g.proc.on('exit',()=>order.push('exit'))
 g.proc.kill('SIGKILL');await g.closed;const m=await p
 expect(m.errorMessage).toContain('SIGKILL')
})
