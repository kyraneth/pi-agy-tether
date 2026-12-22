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
const first={role:'user',content:'first'} as any;
it.each(['initialize','session/new','model','effort','marker','restore'])('N4 opening abort: %s',async mode=>{
 const g=gate(mode);const result=g.run([first])
 expect(await Promise.race([g.ready,result])).toBe('gate')
 g.c.abort();const m=await result;await g.closed;await tick()
 const got=g.obs.filter(o=>o.unattached).map(o=>[o.purpose,o.acpTerminalUsage?.totalTokens])
 expect(m.stopReason).toBe('aborted');expect(getEventListeners(g.c.signal,'abort')).toHaveLength(0)
 if(mode==='marker'){expect(g.raw.join('')).toContain('"totalTokens":18');expect(got).toEqual([['verify',18]])}
 if(mode==='restore')expect(got).toEqual([['verify',7]])
});
it.each(['before','pre-spawn'])('N4 abort %s',async mode=>{
 const g=gate(mode)
 if(mode==='before')g.c.abort()
 const p=CliProcess.open({modelId:model.id,systemPrompt:'test',thinkingLevel:'high',tools:[],handoffSocket:'',signature:'s',signal:g.c.signal})
 if(mode==='pre-spawn')g.c.abort()
 await expect(p).rejects.toThrow();expect(g.proc).toBeUndefined()
})
it.each(['warm-new','warm-same'])('N5 abort during reconfiguration: %s',async mode=>{
 const g=gate(mode);const m=await g.run([first]);expect(m.stopReason,m.errorMessage).toBe('stop')
 const c=mode==='warm-new'?new AbortController():g.c;let settled=false
 const p=g.run([first,m,{role:'user',content:'next'}],c).then(m=>{settled=true;return m})
 expect(await Promise.race([p,g.ready])).toBe('gate')
 const listeners=getEventListeners(c.signal,'abort').length
 c.abort();await tick()
 const pre={listeners,killed:g.proc.killed,settled,alive:g.proc.exitCode===null&&g.proc.signalCode===null}
 if(!g.proc.killed)g.proc.kill('SIGTERM')
 await g.closed;const next=await p;
 expect(next.stopReason).toBe('aborted');expect(pre.killed||pre.settled).toBe(true)
})
it.each(['probe-ignore','probe-cleanup','stdout'])('N6 probe %s',async mode=>{
 const g=gate(mode,true);let settled=false
 const p=probeStartup(false,g.c.signal).then(a=>{settled=true;return a})
 await g.ready;await tick()
 const before={settled,exit:g.proc.exitCode,ended:g.proc.stdout.readableEnded}
 g.c.abort();await tick();const after={settled,exit:g.proc.exitCode,ended:g.proc.stdout.readableEnded}
 if(mode==='stdout')writeFileSync(g.root+'/release','ok');else if(g.proc.exitCode===null)g.proc.kill('SIGKILL')
 await g.closed;const answer=await p
 expect(after.settled).toBe(true)
})
import {runAgentLoop} from '../../node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js'
it('N5 pinned Agent loop with queued follow-up',async()=>{
 const g=gate('warm-same'),events:any[]=[]
 let more=true,settled=false;
 const p=runAgentLoop([first],{messages:[],tools:[],systemPrompt:''} as any,{model,reasoning:'high',sessionId:'gates-loop',
  convertToLlm:(m:any)=>m,getFollowUpMessages:async()=>{if(!more)return [];more=false;return [{role:'user',content:'next'} as any]}
 } as any,async e=>{if(e.type==='turn_end')events.push((e.message as any).stopReason)},g.c.signal,
 (m,c,o)=>streamViaAcp(m,c,{...o,prepareMcp:async()=>({tools:[],handoffSocket:''})})).then(()=>{settled=true})
 expect(await Promise.race([p,g.ready])).toBe('gate')
 const listeners=getEventListeners(g.c.signal,'abort').length
 g.c.abort();await tick()
 const pre={listeners,killed:g.proc.killed,settled,alive:g.proc.exitCode===null&&g.proc.signalCode===null}
 if(!g.proc.killed)g.proc.kill('SIGTERM')
 await g.closed;await p;
 expect(events).toEqual(['stop','aborted']);expect(pre.killed||pre.settled).toBe(true)
})
