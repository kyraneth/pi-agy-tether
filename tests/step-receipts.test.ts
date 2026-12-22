// Core's step receipts through the registered adapter, Pi's real ExtensionRunner
// and file-backed SessionManager (adapted from the #138 review reproduction).
// A rejected step is retried at the next observation; an uncertain one is never
// written again and is logged; the persisted session file is the evidence.
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createExtensionRuntime, ExtensionRunner, SessionManager } from '@earendil-works/pi-coding-agent';
import { PromptUsage } from '../src/prompt-usage.js';
import { TEST_FAMILIES } from './fixtures/families.js';
import { pbInference } from './fixtures/usage-witness.js';
import recording from './fixtures/agy-parallel-usage.json';
let options:any, receipts:any[], failRetire:boolean, shutdownCount:number;
vi.mock('../src/provider.js', () => ({streamViaAcp: (_m:any, _c:any, o:any) => {options=o; return {};}}));
vi.mock('../src/model-discovery.js', () => ({startupCatalog: async () => ({families:TEST_FAMILIES,image:true})}));
vi.mock('../src/cli-process.js', async orig => ({...await orig<any>(),retireAllCliProcesses:async(reason:string)=>{if(reason==='session_shutdown'){shutdownCount++; if(failRetire)throw Error('fixture shutdown failure')}}}));
// Transparent tap of core's actual return values; do not synthesize receipts.
vi.mock('pi-tether-core/usage',async orig=>{const core=await orig<any>();return {...core,registerTetherUsage(...args:any[]){const result=core.registerTetherUsage(...args);return {...result,captureStepRecorder(){const rec=result.captureStepRecorder();return (step:any)=>{const r=rec(step);receipts.push([step.idx,r?.acceptance,r?.coverage.journal]);return r}}}}}});
it.each(['control','branch-read','append-before','append-after','shutdown-throw'])('%s',async mode=>{
  const {default:extension}=await import('../index.js');
  receipts=[];shutdownCount=0;failRetire=mode==='shutdown-throw';
  const dir=mkdtempSync(join(tmpdir(),'ack-'));
  const manager=SessionManager.create(dir,dir);
  manager.appendMessage({role:'user',content:'fixture',timestamp:Date.now()});
  const handlers=new Map(), errors:any[]=[];let provider:any,attempts=0;
  await extension({on(n:string,h:Function){handlers.set(n,[...(handlers.get(n)??[]),h])}, registerCommand(){},registerEntryRenderer(){},registerProvider(_n:string,c:any){provider=c},appendEntry(type:string,data:any){
    attempts++;
    if(attempts===1 && mode==='append-before')throw Error('fixture before append');
    manager.appendCustomEntry(type,data);
    if(attempts===1 && mode==='append-after')throw Error('fixture after append');
  }} as any);
  const runner=new ExtensionRunner([{handlers,path:'fixture'}] as any,createExtensionRuntime(),dir,manager,{} as any);
  runner.onError(e=>errors.push(e.error));
  await runner.emit({type:'session_start',reason:'startup'} as any);
  await runner.emit({type:'turn_start',turnIndex:0,timestamp:Date.now()});
  provider.streamSimple({id:'gemini-4-neon'},{messages:[]},{});
  const id='54321000-0000-4000-a000-000000000001';
  mkdirSync(join(dir,'conversations'));
  const db=new DatabaseSync(join(dir,'conversations',id+'.db'));
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
  const {baselineIndex,steps:[a,b]}=recording.cases['1.5.23_parallel3'];
  const insert=db.prepare('INSERT INTO steps VALUES(?,15,?)');
  insert.run(baselineIndex,Buffer.from([]));
  const p=PromptUsage.begin(dir,id,'1.5.25',options.recordUsageObservation);
  insert.run(a.idx,pbInference(a.idx,1,a.metadataHex,id));
  if(mode==='branch-read')vi.spyOn(manager,'getBranch').mockImplementationOnce(()=>{throw Error('one failed branch read')});
  p.handoff();
  if(mode==='shutdown-throw')await runner.emit({type:'session_shutdown',reason:'quit'} as any);
  insert.run(b.idx,pbInference(b.idx,2,b.metadataHex,id));
  p.retired();db.close();
  if(mode!=='shutdown-throw')await runner.emit({type:'session_shutdown',reason:'quit'} as any);
  const steps=readFileSync(manager.getSessionFile()!,'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.customType==='pi-tether-core:usage/v1').map(e=>e.data.idx);
  console.log(JSON.stringify({mode,attempts,receipts,steps,errors,shutdownCount}));
  const log=()=>{const f=join(process.env.PI_AGY_TETHER_HOME!,'transport.log');return existsSync(f)?readFileSync(f,'utf8'):''};
  expect(shutdownCount).toBe(1);
  if(mode==='shutdown-throw'){
    // The tether's shutdown failed before journaling; core then closed recording, so the late step is refused and stays unrecorded.
    expect(errors).toEqual(['fixture shutdown failure']);expect(receipts.at(-1)[1]).toBe('rejected');expect(steps).toEqual([a.idx]);
    expect(log()).toContain('error code STEP_REJECTED');return;
  }
  expect(errors).toEqual([]);
  if(mode==='branch-read'){
    // Core refused step a (ownership unreadable) without appending; the retirement observation records it.
    expect(receipts.map(r=>r.slice(0,2))).toEqual([[a.idx,'rejected'],[a.idx,'accepted'],[b.idx,'accepted']]);
    expect(log()).toContain('error code STEP_REJECTED');
  }
  if(mode==='append-before'||mode==='append-after'){
    // Either way core cannot tell; the step is never written again, so it is never duplicated, and the doubt is logged.
    expect(receipts.filter(r=>r[0]===a.idx).map(r=>r[1])).toEqual(['unknown']);
    expect(log()).toContain(`may or may not have recorded agy usage step ${a.idx}`);
    expect(steps).toEqual(mode==='append-before'?[b.idx]:[a.idx,b.idx]);
    return;
  }
  expect(steps).toEqual([a.idx,b.idx]);
});
