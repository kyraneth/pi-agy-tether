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

it.each(['stdout','held-marker'])('O1 opening abort with descendant %s',async mode=>{
 const g=gate(mode);let settled=false
 const p=g.run([first]).then(m=>{settled=true;return m})
 await g.ready
 const exit=g.proc.exitCode!==null?Promise.resolve():once(g.proc,'exit')
 g.c.abort();await exit;await tick()
 const pre={settled,signal:g.proc.signalCode,exit:g.proc.exitCode,eof:g.proc.stdout.readableEnded,listeners:getEventListeners(g.c.signal,'abort').length}
 writeFileSync(g.root+'/release','ok');await g.closed;const m=await p;
 expect(m.stopReason).toBe('aborted');expect(pre.settled).toBe(true)
})
it.each(['close-live','close-marker','close-active'])('O2 stdout ends before exit: %s',async mode=>{
 const g=gate(mode,mode==='close-live');let settled=false
 const p=(mode==='close-live'?probeStartup(true):g.run([first])).then(m=>{settled=true;return m})
 await g.ready
 if(!g.proc.stdout.readableEnded)await once(g.proc.stdout,'end')
 await tick()
 const pre={settled,signal:g.proc.signalCode,exit:g.proc.exitCode,eof:g.proc.stdout.readableEnded,killed:g.proc.killed}
 if(!g.proc.killed)g.proc.kill('SIGTERM')
 await g.closed;const m=await p
 expect(pre.killed||pre.settled).toBe(true)
})
