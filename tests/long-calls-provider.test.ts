// Long Pi tool calls through the real provider, CliProcess, event bridge, page store,
// prompt accounting and park/reuse, with a controlled ACP client and a fake clock.
// No process launch, model or Pi execution. Adapted from the independent review of #119.
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {getEventListeners} from 'node:events';
import quota from './fixtures/agy-quota-notice.json';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {CliProcess, retireAllCliProcesses, settleEndedRun} from '../src/cli-process.js';
import {streamViaAcp} from '../src/provider.js';
import {PAGE_TOOL,PAGE_BYTES} from '../src/result-pages.js';
import {ANSWER_BEFORE_MS,AGY_CALL_LIMIT_MS} from '../src/long-calls.js';
import {pbInference,pbTool} from './fixtures/usage-witness.js';
import {turnInputLimitFor} from '../src/turn-budget.js';
import {isRetryableAssistantError} from '../node_modules/@earendil-works/pi-ai/dist/utils/retry.js';
import capacity from './fixtures/agy-capacity-notices.json';
const listeners=(f:any)=>getEventListeners(f.cancel.signal,'abort').length;
const sent=(f:any,i=-1)=>f.prompts.at(i).prompt.map((x:any)=>x.text??'').join('\n');
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const txt=(text:string)=>({type:'text',text});
const handle=(answer:any)=>/"handle":"([0-9a-f]+)"/.exec(answer.content[0].text)![1];
const defs=(...names:string[])=>names.map(name=>({name,inputSchema:{type:'object',properties:{}}}));
const version='1.5.30';
const deadline=()=>vi.advanceTimersByTime(ANSWER_BEFORE_MS);
beforeEach(()=>{vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});});
afterEach(async()=>{await retireAllCliProcesses('test');vi.restoreAllMocks();vi.useRealTimers()});
async function fixture(names=['bash']) {
 const model:any={id:'fixture',provider:'pi-agy-tether',cost:{input:1,output:1,cacheRead:1,cacheWrite:1}};
 let tools=defs(...names);const sessionId=randomUUID();const observations:any[]=[];
 const messages:any[]=[{role:'user',content:'start'}];const prompts:any[]=[];const sentNotifications:string[]=[];const notices:string[]=[];const events:any[]=[];const losses:any[]=[];
 const cancel=new AbortController();let cli:any;
 const dir=mkdtempSync(join(tmpdir(),'review-agy-'));mkdirSync(join(dir,'conversations'));
 const client={request(method:string,{prompt}:any){expect(method).toBe('session/prompt');let resolve:any,reject:any;const promise=new Promise((y,n)=>{resolve=y;reject=n});prompts.push({prompt,resolve,reject});return promise},dispose(){},close(){},notify(method:string){sentNotifications.push(method)}};
 const opening=vi.spyOn(CliProcess,'open').mockImplementation(async input=>{
  cli=new (CliProcess as any)({exitCode:0},client,input,[],undefined,dir,'same','same',{sessionKey:randomUUID(),offeredModels:[],agentVersion:version,logFile:join(dir,'no-log')});
  cli.sessionId=sessionId;cli.ensureConfigured=async()=>{};return cli;
 });
 function run(){return streamViaAcp(model,{messages:[...messages],tools},{sessionId,signal:cancel.signal,prepareMcp:async()=>({tools,handoffSocket:'fixture'}),notify:n=>notices.push(n),recordResultPage:e=>events.push(e),recordResultNotice:n=>losses.push(n),recordUsageObservation:o=>observations.push(o)}).result().then(m=>{messages.push(m);return m})}
 function invoke(piCallId:string,name='bash',args:any={command:'build'}){
   const answers:any[]=[];
   expect(cli.decidePermission({sessionId,toolCall:{name:'call_mcp_tool',toolCallId:piCallId,rawInput:{ServerName:'pi',ToolName:name,Arguments:args}}}).outcome).toBe('allowed');
   cli.onHandoffCall({name,piCallId,arguments:args,receivedAt:Date.now(),respond:(r:any)=>answers.push(r)});return answers;
 }
 function result(toolCallId:string,body:any='done',isError=false){messages.push({role:'toolResult',toolName:'bash',toolCallId,content:typeof body==='string'?[txt(body)]:body,isError});return run()}
 function replaceCatalog(...names:string[]){tools=defs(...names)}
 function next(body='continue'){messages.push({role:'user',content:body});return run()}
 function end(usage?:any){cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt('end')});prompts.at(-1).resolve({stopReason:'end_turn',usage})}
 const first=run();await flush();expect(prompts,messages.at(-1)?.errorMessage).toHaveLength(1);
 return {get current(){return cli},run,sentNotifications,cli,first,invoke,result,next,end,replaceCatalog,prompts,notices,events,losses,messages,opening,cancel,dir,sessionId,observations};
}
async function longCall(f:any) {
 const answers=f.invoke('A');expect((await f.first).stopReason).toBe('toolUse');deadline();return handle(answers[0]);
}

it('ends the next episode with a prompt failure that happened while Pi ran the tool, never waits and is not retried',async()=>{
 const f=await fixture();await longCall(f);
 f.prompts[0].reject(new Error('UNAVAILABLE (code 503): No capacity available'));await flush();
 const out=await f.result('A');
 expect(out.stopReason).toBe('error');expect(out.errorMessage).toContain("agy's turn failed while Pi ran its tools");
 expect(isRetryableAssistantError(out)).toBe(false);expect(f.notices.join()).toContain('No capacity available');
 expect(f.prompts).toHaveLength(1);expect(f.opening).toHaveBeenCalledTimes(1);expect(f.cli.retired).toBe(true);
 expect(vi.getTimerCount()).toBe(0);expect(listeners(f)).toBe(0);
});
it('a prompt failure before the deadline is not bypassed by replaying the result as history',async()=>{
 const f=await fixture();const a=f.invoke('A');await f.first;f.prompts[0].reject(new Error('ACP failed'));await flush();
 // Pi was given A: its MCP call is told the result could not be delivered, not that it was not run.
 expect(a).toHaveLength(1);expect(a[0].content[0].text).toBe("agy's turn failed before this result could be delivered");
 const out=await f.result('A','complete!');
 expect(out.stopReason).toBe('error');expect(out.errorMessage).toBe('ACP failed');
 expect(f.opening).toHaveBeenCalledTimes(1);expect(f.prompts).toHaveLength(1);
 expect(f.notices.join()).not.toContain('history sent to a fresh session');
});
it('a prompt failure is disclosed, not attached, when the next input is a new request',async()=>{
 const f=await fixture();f.invoke('A');await f.first;
 f.cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt('old partial')});
 f.prompts[0].reject(new Error('ACP failed'));await flush();
 const old=f.cli;const p=f.next('new request');await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(old.retired).toBe(true);expect(old.retiredReasons).toContain('prompt_failed');
 expect(f.notices.join()).toContain("agy's previous turn failed while Pi ran its tools (ACP failed)");
 expect(sent(f)).toContain('new request');
 f.end();const m=await p;expect(JSON.stringify(m.content)).not.toContain('old partial');expect(m.errorMessage).toBeUndefined();
});
it('a result for a call Pi was not given never continues into a failure',async()=>{
 const f=await fixture();await longCall(f);f.invoke('B','bash',{command:'different'});
 f.prompts[0].reject(new Error('ACP failed'));await flush();
 const p=f.result('B','x');await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);f.end();await p;
});
it('a prompt failure releases a queued call instead of surfacing it to Pi afterwards',async()=>{
 const f=await fixture();const h=await longCall(f);
 const a=f.invoke('read',PAGE_TOOL,{handle:h,page:1});const b=f.invoke('B','bash',{command:'different'});
 f.prompts[0].reject(new Error('ACP failed'));await flush();
 expect(b[0].isError).toBe(true);expect(b[0].content[0].text).toContain('was not run');expect(a[0].isError).toBe(true);
 const out=await f.result('A','complete!');
 expect(out.stopReason).toBe('error');expect(out.content.some((x:any)=>x.type==='toolCall')).toBe(false);
 expect(f.opening).toHaveBeenCalledTimes(1);expect(f.prompts).toHaveLength(1);
});

it('restarts from Pi history when the model ended its turn without reading a late result, never carrying it into the next prompt',async()=>{
 const f=await fixture();const h=await longCall(f);f.end();await flush();expect((await f.result('A','complete!')).stopReason).toBe('stop');
 const old=f.cli;const p=f.next();await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(old.retired).toBe(true);expect(old.retiredReasons).toContain('unread_result');
 expect(f.notices.join()).toContain("agy's turn ended before the model read the result of bash (call A); the history Pi sends with this message includes that result, and a new agy session would start from it. Pi kept each result; no tool was run again.");
 expect(sent(f)).toContain('complete!');
 expect(f.messages.filter((t:any)=>t.stopReason==='toolUse')).toHaveLength(1);
 f.end();await p;
});
it('refuses a Pi tool that takes the page tool name before anything is sent',async()=>{
 const tools=defs('bash',PAGE_TOOL);const opening=vi.spyOn(CliProcess,'open').mockRejectedValue(new Error('must not open'));
 const out=await streamViaAcp({id:'fixture',provider:'pi-agy-tether'} as any,{messages:[{role:'user',content:'start'}],tools} as any,
  {sessionId:randomUUID(),prepareMcp:async()=>({tools,handoffSocket:'fixture'})} as any).result();
 expect(out.stopReason).toBe('error');expect(out.errorMessage).toContain('Pi offers a tool named pi_tether_result_page');
 expect(opening).not.toHaveBeenCalled();
});
it('restarts from Pi history for a result Pi finished before the turn ended but the model never read',async()=>{
 const f=await fixture();await longCall(f);const p=f.result('A','already complete');await flush();f.end();await p;
 expect(f.notices).toEqual([]);
 const p2=f.next();await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(f.notices.join()).toContain("before the model read the result of bash (call A)");expect(sent(f)).toContain('already complete');
 f.end();await p2;
});
it('journals every read a held result answers',async()=>{
 const f=await fixture();const h=await longCall(f);const replies=['p1','p2'].map(id=>f.invoke(id,PAGE_TOOL,{handle:h,page:1}));
 const p=f.result('A');await flush();expect(replies.map(a=>a[0].content[0].text)).toEqual(['done','done']);
 expect(f.events.map(e=>e.event)).toEqual(['waiting','read','read']);f.end();await p;
});
it('refuses a page other than 1 for a result that is not ready',async()=>{
 const f=await fixture();const h=await longCall(f);const a=f.invoke('p1',PAGE_TOOL,{handle:h,page:2});
 expect(a).toHaveLength(1);expect(a[0].isError).toBe(true);expect(a[0].content[0].text).toContain('page 1 to wait');
 const p=f.result('A');await flush();f.end();await p;
});
it('leaves no abort listener on an episode that finished while replaying',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();
 await f.result('A');expect(getEventListeners(f.cancel.signal,'abort')).toHaveLength(0);
});
it('restarts once for an unread result; a call queued behind it never surfaces once the turn ended',async()=>{
 const f=await fixture();await longCall(f);const b=f.invoke('B','bash',{command:'different'});deadline();
 expect(b[0].content[0].text).toContain('has not started yet');f.end();await flush();
 expect(b).toHaveLength(1);expect([...f.cli.owedResults.values()]).toEqual(['bash']);
 expect((await f.result('A','red')).stopReason).toBe('stop');const p=f.next();await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(sent(f)).toContain('red');
 expect(f.messages.flatMap((m:any)=>Array.isArray(m.content)?m.content:[]).some((c:any)=>c.type==='toolCall'&&c.id==='B')).toBe(false);
 expect(f.notices.filter((n:string)=>n.includes('before the model read'))).toEqual(["agy's turn ended before the model read the result of bash (call A); the history Pi sends with this message includes that result, and a new agy session would start from it. Pi kept each result; no tool was run again."]);
 f.end();await p;
});
it('points an identical repeat to the original call, never runs it twice, and runs it anew once that result is read',async()=>{
 const f=await fixture();const h=await longCall(f);const b=f.invoke('B');
 expect(b).toEqual([{content:[txt(`[This is the same bash call you made earlier (handle ${h}); it was not run again. That call is still running in Pi: read its result with pi_tether_result_page {"handle":"${h}","page":1}. To run bash anew, read that result first, then call it again.]`)]}]);
 const m=f.result('A');await flush();
 expect(f.invoke('read',PAGE_TOOL,{handle:h,page:1})).toEqual([{content:[txt('done')]}]);
 expect(f.events.map((e:any)=>e.event)).toEqual(['waiting','repeat','read']);
 f.invoke('C');expect((await m).content[0]).toMatchObject({type:'toolCall',id:'C'});
 const q=f.result('C');await flush();f.end();await q;
 expect(f.messages.filter((t:any)=>t.stopReason==='toolUse').map((t:any)=>t.content[0].id)).toEqual(['A','C']);
});
it('tells a repeat of a queued call that it has not started, not that it is running',async()=>{
 const f=await fixture();await longCall(f);const b=f.invoke('B','bash',{command:'different'});deadline();const hb=handle(b[0]);
 const r=f.invoke('R','bash',{command:'different'});
 expect(r[0].content[0].text).toContain(`same bash call you made earlier (handle ${hb}); it was not run again. That call has not started yet: Pi runs it after earlier tool calls if this turn continues`);
 const p=f.result('A');await flush();f.end();await p;
});
it('never passes an unread earlier result off as a fresh one after an intervening call',async()=>{
 const f=await fixture();const read={command:'cat status'};
 const a=f.invoke('A','bash',read);await f.first;deadline();const h=handle(a[0]);
 const p=f.result('A','old');await flush();
 f.invoke('B','bash',{command:'echo new > status'});expect((await p).content[0]).toMatchObject({id:'B'});
 const q=f.result('B','write succeeded');await flush();
 const c=f.invoke('C','bash',read);
 expect(c[0].content[0].text).toContain(`same bash call you made earlier (handle ${h})`);expect(c[0].content[0].text).toContain("That call's result is ready");
 expect(JSON.stringify(c)).not.toContain('old');
 f.end();await q;
});

it('still runs a repeat whose arguments differ',async()=>{
 const f=await fixture();await longCall(f);f.invoke('B','bash',{command:'build --again'});
 const m=await f.result('A');expect(m.content[0]).toMatchObject({type:'toolCall',id:'B'});
 const p=f.result('B');await flush();f.end();await p;
});
it('stops a queued call from surfacing when Pi aborts during the handoff',async()=>{
 const f=await fixture();await longCall(f);f.invoke('B','bash',{command:'different'});
 const pending=f.result('A');f.cancel.abort();const result=await pending;
 expect(result.stopReason).toBe('aborted');
});
it('control: paged error via reserved handle, retained separately, cleared at terminal',async()=>{
 const f=await fixture();const h=await longCall(f);const replies=f.invoke('p',PAGE_TOOL,{handle:h,page:1});
 const p=f.result('A','x'.repeat(PAGE_BYTES)+'tail!',true);await flush();
 expect(replies[0].isError).toBe(true);const h2=handle(replies[0]);expect(h2).not.toEqual(h);
 expect(f.invoke('r',PAGE_TOOL,{handle:h,page:1})).toEqual(replies);
 const a=f.invoke('r2',PAGE_TOOL,{handle:h2,page:2})[0];expect(a.content[0].text).toContain('tail!');expect(a.isError).toBe(true);
 f.end();await p;const p2=f.next();await flush();
 for(const key of [h,h2]) expect(f.invoke(randomUUID(),PAGE_TOOL,{handle:key,page:1})[0].content[0].text).toMatch(/expired/);
 f.end();await p2;
});
it.each(['retire','exit'])('control: %s releases a held page, normal pending call and deadlines',async kind=>{
 const f=await fixture();const h=await longCall(f);const page=f.invoke('wait',PAGE_TOOL,{handle:h,page:1});
 const pending=f.invoke('B','bash',{command:'different'});expect(f.cli.pending.size).toBe(1);
 if(kind==='exit') f.cli.handleExit(1);else await f.cli.retire(['test']);
 deadline();for(const a of [page,pending]){expect(a).toHaveLength(1);expect(a[0].isError).toBe(true)}
 expect(f.cli.hasWaitingCalls).toBe(false);expect(vi.getTimerCount()).toBe(0);
});
it('a reserved name appearing mid-call settles the parked session instead of stranding it',async()=>{
 const f=await fixture();const a=f.invoke('A');await f.first;
 f.replaceCatalog('bash',PAGE_TOOL);
 const m=await f.result('A','complete!');expect(m.errorMessage).toContain('Pi offers a tool named');
 expect(f.opening).toHaveBeenCalledTimes(1);expect(f.cli.retired).toBe(true);
 expect(a).toHaveLength(1);expect(a[0].isError).toBe(true);expect(vi.getTimerCount()).toBe(0);
});
it('a throwing Pi notice never stops an episode from ending',async()=>{
 const f=await fixture();await longCall(f);f.cli.agentVersion='1.5.24';
 f.cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt(capacity.recovered)});
 f.prompts[0].resolve({stopReason:'end_turn'});await flush();
 f.notices.push=(s:string)=>{if(s.includes('UNAVAILABLE')) throw new Error('notice callback failed');return 0};
 const m=await f.result('A');expect(m.stopReason).not.toBe('aborted');
 expect(listeners(f)).toBe(0);expect(f.cli.sink).toBeUndefined();
});
function usage(f:any){
 const db=new DatabaseSync(join(f.dir,'conversations',f.sessionId+'.db'));
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
 const insert=db.prepare('INSERT INTO steps VALUES(?,?,?)');
 // Synthetic steps: input = step index, one output token, encoded like tests/fixtures/usage-witness.ts.
 function step(idx:number,call?:string) {
  const exec=(idx-1)/2;
  insert.run(idx,15,pbInference(idx,exec,Buffer.from([74,4,16,idx,24,1]).toString('hex'),f.sessionId));
  if(call)insert.run(idx+1,132,pbTool(idx+1,exec,call,'call_mcp_tool',f.sessionId));
  f.cli.routeUpdate({sessionUpdate:'usage_update',used:idx+1});
 }
 return {db,step};
}
it.each(['terminal','handoff','late'])('control: SQLite repeated wait spend -> %s exactly once',async kind=>{
 const f=await fixture();const {db,step}=usage(f);try{
 step(1,'A');const h=await longCall(f);
 step(3,'p1');const a=f.invoke('p1',PAGE_TOOL,{handle:h,page:1});deadline();expect(handle(a[0])).toBe(h);
 step(5,'p2');const b=f.invoke('p2',PAGE_TOOL,{handle:h,page:1});
 if(kind==='late'){deadline();expect(handle(b[0])).toBe(h);step(7);f.end({inputTokens:16,outputTokens:4,totalTokens:20});await flush();}
 let p=f.result('A');await flush();
 if(kind!=='late'){
   expect(b[0].content[0].text).toBe('done');
   if(kind==='handoff'){
    step(7,'B');f.invoke('B','bash',{command:'different'});expect((await p).stopReason).toBe('toolUse');
    p=f.result('B');await flush();step(9);f.end({inputTokens:25,outputTokens:5,totalTokens:30});
   }else{step(7);f.end({inputTokens:16,outputTokens:4,totalTokens:20})}
 }
 expect((await p).stopReason).toBe('stop');
 const turns=()=>f.messages.filter((m:any)=>m.role==='assistant').map((m:any)=>m.usage.transport.totalTokens);
 expect(turns()).toEqual(kind==='handoff'?[2,18,10]:[2,18]);
 if(kind==='late'){const next=f.next();await flush();step(9);f.end({inputTokens:9,outputTokens:1,totalTokens:10});await next;expect(turns()).toEqual([2,18,10])}
 expect(f.observations.flatMap((o:any)=>o.rows.map((r:any)=>r.idx))).toEqual(kind==='terminal'?[1,3,5,7]:[1,3,5,7,9]);
 }finally{db.close()}
});
it('counts the inference step of an identical repeat exactly once in the turn spend',async()=>{
 const f=await fixture();const {db,step}=usage(f);try{
 step(1,'A');const h=await longCall(f);
 step(3,'R');const r=f.invoke('R');expect(r[0].content[0].text).toContain('same bash call');
 step(5,'p');f.invoke('p',PAGE_TOOL,{handle:h,page:1});
 let p=f.result('A');await flush();
 // A different native call follows: the handoff carries the repeat's and the read's steps.
 step(7,'B');f.invoke('B','bash',{command:'different'});expect((await p).stopReason).toBe('toolUse');
 p=f.result('B');await flush();step(9);f.end({inputTokens:25,outputTokens:5,totalTokens:30});
 expect((await p).stopReason).toBe('stop');
 expect(f.messages.filter((m:any)=>m.role==='assistant').map((m:any)=>m.usage.transport.totalTokens)).toEqual([2,18,10]);
 expect(f.observations.flatMap((o:any)=>o.rows.map((r:any)=>r.idx))).toEqual([1,3,5,7,9]);
 }finally{db.close()}
});
it('journals each renewed still-running answer to a held read',async()=>{
 const f=await fixture();const h=await longCall(f);const a=f.invoke('p',PAGE_TOOL,{handle:h,page:1});deadline();
 expect(handle(a[0])).toBe(h);expect(a[0].content[0].text).toContain('still running in Pi');
 expect(f.events.map((e:any)=>e.event)).toEqual(['waiting','waiting']);
 const p=f.result('A');await flush();f.end();await p;
});
const limit=turnInputLimitFor(version)!.bytes;
const stepRows=(f:any,purpose:string)=>f.observations.filter((o:any)=>o.purpose===purpose&&!o.unattached).flatMap((o:any)=>o.rows.map((r:any)=>r.idx));
it('journals the spend of a restart that stages Pi history: steps, and an ACP terminal no Pi message carries',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','y'.repeat(PAGE_BYTES));
 const p=f.next('z'.repeat(limit-PAGE_BYTES));await flush();
 expect(sent(f)).toContain('context part 1/2');
 const {db,step}=usage(f);try{
  step(1);f.prompts.at(-1).resolve({stopReason:'end_turn',usage:{inputTokens:7,outputTokens:1,totalTokens:8}});await flush();
  expect(sent(f)).toContain('context part 2/2');step(3);f.end({inputTokens:3,outputTokens:1,totalTokens:4});expect((await p).stopReason).toBe('stop');
  expect(stepRows(f,'staged')).toEqual([1]);expect(stepRows(f,'prompt')).toEqual([3]);
  expect(f.observations.filter((o:any)=>o.unattached).map((o:any)=>[o.purpose,o.acpTerminalUsage.totalTokens])).toEqual([['staged',8]]);
 }finally{db.close()}
});
it.each(['refused','aborted'])('journals a staged turn that is %s',async kind=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','y'.repeat(PAGE_BYTES));
 const p=f.next('z'.repeat(limit-PAGE_BYTES));await flush();const {db,step}=usage(f);try{
  step(1);
  if(kind==='refused')f.prompts.at(-1).resolve({stopReason:'refusal',usage:{inputTokens:7,outputTokens:1,totalTokens:8}});
  else f.cancel.abort();
  expect((await p).stopReason).toBe(kind==='refused'?'error':'aborted');
  expect(stepRows(f,'staged')).toEqual([1]);
  if(kind==='refused')expect(f.observations.filter((o:any)=>o.unattached).map((o:any)=>o.acpTerminalUsage.totalTokens)).toEqual([8]);
 }finally{db.close()}
});
it('keeps the terminal of a prompt whose result nothing reads when the session restarts',async()=>{
 const f=await fixture();await longCall(f);f.end({inputTokens:15,outputTokens:3,totalTokens:18});await flush();
 f.messages.push({role:'toolResult',toolName:'bash',toolCallId:'A',content:[txt('done')],isError:false});
 const p=f.next('steer');await flush();f.end({inputTokens:3,outputTokens:1,totalTokens:4});await p;
 expect(f.observations.filter((o:any)=>o.unattached).map((o:any)=>[o.purpose,o.acpTerminalUsage.totalTokens])).toEqual([['prompt',18]]);
});
it('cancels a prompt parked for a Pi tool when Pi aborts that run: agy is not told the tool still runs',async()=>{
 const f=await fixture();const a=f.invoke('A');expect((await f.first).stopReason).toBe('toolUse');const old=f.cli;
 f.cancel.abort();await flush();
 expect(old.retired).toBe(true);expect(old.retiredReasons).toEqual(['abort_while_parked']);
 deadline();expect(a).toHaveLength(1);expect(a[0].content[0].text).not.toContain('still running');
 vi.advanceTimersByTime(AGY_CALL_LIMIT_MS*3);expect(a).toHaveLength(1);expect(listeners(f)).toBe(0);
});
it('does not cancel a parked prompt once its next request took it',async()=>{
 const f=await fixture();f.invoke('A');await f.first;const p=f.result('A');await flush();
 expect(listeners(f)).toBe(1);f.end();await p;expect(f.cli.retired).toBe(false);expect(listeners(f)).toBe(0);
});

it('continues into a failure only for exactly the calls Pi was given, never a duplicate',async()=>{
 const f=await fixture();f.invoke('A');await f.first;f.prompts[0].reject(new Error('ACP failed'));await flush();
 f.messages.push({role:'toolResult',toolName:'bash',toolCallId:'A',content:[txt('one')],isError:false});
 const p=f.result('A','two');await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(f.notices.join()).toContain("agy's previous turn failed while Pi ran its tools (ACP failed)");
 f.end();await p;
});
it('discloses and journals an earlier failure whatever ends the session',async()=>{
 const f=await fixture();f.invoke('A');await f.first;f.prompts[0].reject(new Error('ACP failed'));await flush();
 f.replaceCatalog('bash','read');const p=f.result('A');await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);
 const said="agy's previous turn failed while Pi ran its tools (ACP failed); a fresh agy session would start from the history Pi sends with this message.";
 expect(f.notices).toContain(said);expect(f.losses).toContainEqual({surface:'screen',message:said});
 f.end();await p;
});
it('says a still-running call has no result yet when a message restarts the session before it returns',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();const old=f.cli;
 const p=f.next('steer');await flush();
 expect(old.retiredReasons).toContain('owed_result');expect(old.retiredReasons).not.toContain('unread_result');
 expect(f.notices).toContain("agy's turn ended without the result of bash (call A), and the history Pi sends with this message has none for that call; a new agy session would start from that history as it is.");
 expect(f.notices.join()).not.toContain('without reading');
 f.end();await p;
});
it('prepares nothing for a result agy\'s turn ended without: no pages, no delivery facts',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();
 const image={type:'image',mimeType:'image/png',data:Buffer.alloc(10_241).toString('base64')};
 await f.result('A',[txt('x'.repeat(3*PAGE_BYTES)),image]);
 expect(f.events.filter((e:any)=>e.event==='paged')).toEqual([]);expect(f.losses).toEqual([]);
 expect(f.notices.join()).not.toContain('image');expect(f.cli.resultPages.results.size).toBe(0);
});
it('settles a call agy still waited on when its turn ends: owed to the next message, never answered with content',async()=>{
 const f=await fixture();const a=f.invoke('A');expect((await f.first).stopReason).toBe('toolUse');
 f.end();await flush();
 expect(a).toEqual([{content:[txt("This turn ended before Pi's result arrived; it was not delivered.")],isError:true}]);
 expect([...f.cli.owedResults.values()]).toEqual(['bash']);deadline();expect(a).toHaveLength(1);
 await f.result('A','done');expect(a).toHaveLength(1);
 const p=f.next();await flush();expect(f.opening).toHaveBeenCalledTimes(2);expect(sent(f)).toContain('done');
 f.end();await p;
});
it('keeps a retryable message out of errorMessage when agy exits after a tool may have run',async()=>{
 const f=await fixture();await longCall(f);
 const p=f.result('A');await flush();
 f.cli.stderr=()=>'UNAVAILABLE (code 503): No capacity available';f.cli.sink.onClose(1,null);
 const out=await p;expect(isRetryableAssistantError(out)).toBe(false);
 expect(f.losses.map((l:any)=>l.message).join()).toContain('No capacity available');
});
it('names the unread result and the way on when the restart that must carry it does not fit',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','r'.repeat(limit));
 const out=await f.next('ok');
 expect(out.stopReason).toBe('error');
 expect(out.errorMessage).toContain("agy's turn ended before the model read the result of bash (call A), so agy's session must restart from Pi's history, and that history does not fit. Pi kept the result. To continue, run /compact, or use /tree to continue from before that result.");
});
const unattached=(f:any)=>f.observations.filter((o:any)=>o.unattached).map((o:any)=>[o.purpose,o.acpTerminalUsage.totalTokens]);
it('journals a received terminal when agy exits before Pi takes it',async()=>{
 const f=await fixture();await longCall(f);f.end({inputTokens:15,outputTokens:3,totalTokens:18});await flush();
 f.cli.handleExit(1,null);await flush();
 expect(unattached(f)).toEqual([['prompt',18]]);
});
it('journals a staged turn\'s terminal even when its gateway error wins the race',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','y'.repeat(PAGE_BYTES));
 const p=f.next('z'.repeat(limit-PAGE_BYTES));await flush();
 f.cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt('RESOURCE_EXHAUSTED (code 429): quota')});
 f.prompts.at(-1).resolve({stopReason:'cancelled',usage:{inputTokens:7,outputTokens:1,totalTokens:8}});
 expect((await p).stopReason).toBe('error');await flush();
 expect(unattached(f)).toEqual([['staged',8]]);
});

it('cancels a prompt still parked for a Pi tool when Pi ends the run without continuing it',async()=>{
 const f=await fixture();const a=f.invoke('A');expect((await f.first).stopReason).toBe('toolUse');const old=f.cli;
 settleEndedRun(f.sessionId);await flush();
 expect(old.retired).toBe(true);expect(old.retiredReasons).toEqual(['run_ended_while_parked']);
 deadline();vi.advanceTimersByTime(AGY_CALL_LIMIT_MS*3);expect(a.map((r:any)=>r.content[0].text).join()).not.toContain('still running');
 expect(listeners(f)).toBe(0);
});
it('keeps a finished connection warm when Pi\'s run ends',async()=>{
 const f=await fixture();f.end();await f.first;settleEndedRun(f.sessionId);await flush();
 expect(f.cli.retired).toBe(false);const p=f.next();await flush();expect(f.opening).toHaveBeenCalledTimes(1);f.end();await p;
});
it.each(['A','A + steer'])('keeps a detached retryable failure out of the error after agy exits (%s)',async kind=>{
 const f=await fixture();await longCall(f);
 f.prompts[0].reject(new Error('service unavailable (503)'));await flush();f.cli.handleExit(1,null);await flush();
 f.messages.push({role:'toolResult',toolName:'bash',toolCallId:'A',content:[txt('done')],isError:false});
 if(kind!=='A')f.messages.push({role:'user',content:'steer'});
 const out=await f.run();
 expect(out.stopReason).toBe('error');expect(isRetryableAssistantError(out)).toBe(false);
 expect(f.losses.map((l:any)=>l.message).join()).toContain('service unavailable (503)');
});
const resultA=(body:string)=>({role:'toolResult',toolName:'bash',toolCallId:'A',content:[txt(body)],isError:false});
it('reads restart facts from the history being sent: a result arriving with steering is in it',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();
 f.messages.push(resultA('complete!'));const p=f.next('steer');await flush();
 expect(f.notices.join()).toContain("agy's turn ended before the model read the result of bash (call A); the history Pi sends with this message includes that result");
 expect(f.notices.join()).not.toContain('has none for that call');expect(sent(f)).toContain('complete!');
 f.end();await p;
});
it('says the history has no result when Pi\'s projection no longer carries it',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','complete!');
 f.messages.splice(f.messages.findIndex((m:any)=>m.role==='toolResult'),1);
 const p=f.next('steer');await flush();
 expect(f.notices.join()).toContain("agy's turn ended without the result of bash (call A), and the history Pi sends with this message has none for that call");
 expect(f.notices.join()).not.toContain('includes that result');
 f.end();await p;
});
it('names a result that arrived with steering when its restart does not fit, and gives the way on again on retry',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();
 f.messages.push(resultA('r'.repeat(limit)));const out=await f.next('steer');
 expect(out.errorMessage).toContain("agy's turn ended before the model read the result of bash (call A), so agy's session must restart from Pi's history, and that history does not fit. Pi kept the result. To continue, run /compact, or use /tree");
 f.messages.pop();const retry=await f.run();
 expect(retry.errorMessage).toContain("agy's session must restart from Pi's history, and that history does not fit. Pi kept it. To continue, run /compact, or use /tree to continue from an earlier point.");
});

it.each(['abort','run end'])('cancels the parked prompt on the wire when %s settles it',async kind=>{
 const f=await fixture();f.invoke('A');await f.first;
 if(kind==='abort')f.cancel.abort();else settleEndedRun(f.sessionId);await flush();
 expect(f.sentNotifications).toContain('session/cancel');
});
it('removes the parked abort listener when the session is torn down',async()=>{
 const f=await fixture();f.invoke('A');await f.first;expect(listeners(f)).toBe(1);
 await retireAllCliProcesses('session_shutdown');expect(listeners(f)).toBe(0);
});
it('never continues a result mixed with your own message into an earlier failure',async()=>{
 const f=await fixture();f.invoke('A');await f.first;f.prompts[0].reject(new Error('ACP failed'));await flush();
 f.messages.push(resultA('done'));const p=f.next('steer');await flush();
 expect(f.opening).toHaveBeenCalledTimes(2);expect(f.notices.join()).toContain("agy's previous turn failed while Pi ran its tools (ACP failed)");
 f.end();expect((await p).stopReason).toBe('stop');
});
it('settles a parked prompt when the request carrying its result fails before continuing it',async()=>{
 const f=await fixture();const h=await longCall(f);const page=f.invoke('P',PAGE_TOOL,{handle:h,page:1});const old=f.cli;
 f.messages.push(resultA('done'));
 const out=await streamViaAcp({id:'fixture',provider:'pi-agy-tether'} as any,{messages:[...f.messages],tools:[]} as any,
  {sessionId:f.sessionId,signal:f.cancel.signal,prepareMcp:async()=>{throw new Error('setup refused')}} as any).result();
 expect(out.stopReason).toBe('error');expect(old.retired).toBe(true);expect(old.retiredReasons).toEqual(['run_ended_while_parked']);
 deadline();expect(page.map((r:any)=>r.content[0].text).join()).not.toContain('still running');
});
it.each([false,true])('settles a prompt still waiting on a tool when strict mode refuses the next request (native search %s)',async search=>{
 const f=await fixture();await longCall(f);const old=f.cli;vi.stubEnv('PI_AGY_TETHER_STRICT','1');if(search)vi.stubEnv('PI_AGY_TETHER_NATIVE_SEARCH','1');
 try{
  f.messages.push(resultA('done'));const out=await f.run();
  expect(out.stopReason).toBe('error');expect(old.retired).toBe(true);
 }finally{vi.unstubAllEnvs()}
});
it('journals a staged terminal that arrives in the same tick as agy\'s exit',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','y'.repeat(PAGE_BYTES));
 const p=f.next('z'.repeat(limit-PAGE_BYTES));await flush();
 expect(f.current).not.toBe(f.cli);f.prompts.at(-1).resolve({stopReason:'end_turn',usage:{inputTokens:7,outputTokens:1,totalTokens:8}});f.current.handleExit(1,null);
 await flush();if(f.prompts.length>2)f.end();await p;await flush();
 expect(unattached(f)).toEqual([['staged',8]]);
});
it.each(['quota','end'])('keeps a result-page step in the turn spend when agy stops right after it (%s), flagging what follows as unknown',async kind=>{
 const f=await fixture();const {db,step}=usage(f);try{
  step(1,'A');const h=await longCall(f);step(3,'p1');f.invoke('p1',PAGE_TOOL,{handle:h,page:1});
  const p=f.result('A');await flush();
  if(kind==='quota'){
   f.cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt(quota.text)});
   f.prompts.at(-1).resolve({stopReason:quota.rawStopReason,usage:{inputTokens:4,outputTokens:2,totalTokens:6}});
  }else f.end({inputTokens:4,outputTokens:2,totalTokens:6});
  const out:any=await p;
  expect(out.stopReason).toBe(kind==='quota'?'error':'stop');
  // Step 3 made the page call; nothing later was recorded: its 4 tokens are this turn's, never the cumulative 6.
  expect(out.usage.transport.totalTokens).toBe(4);
  expect(out.usage.transport.reason).toContain('ended after a call the tether answered itself (a result page or a repeated call) with no later step');
  expect(f.observations.flatMap((o:any)=>o.rows.map((r:any)=>r.idx))).toEqual([1,3]);
 }finally{db.close()}
});
it.each(['whole','absent'])('ends as the quota error, not a reply, after an expired page handle is the next prompt\'s only call (ACP usage %s)',async kind=>{
 const f=await fixture();const {db,step}=usage(f);try{
  step(1,'A');const h=await longCall(f);step(3,'p');f.invoke('p',PAGE_TOOL,{handle:h,page:1});
  const p=f.result('A');await flush();step(5);f.end({inputTokens:9,outputTokens:3,totalTokens:12});await p;
  const q=f.next('Read the earlier result again');await flush();expect(f.opening).toHaveBeenCalledTimes(1);
  step(7,'r');const reply=f.invoke('r',PAGE_TOOL,{handle:h,page:1});expect(reply[0].content[0].text).toContain('expired');
  f.cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt(quota.text)});
  f.prompts.at(-1).resolve({stopReason:quota.rawStopReason,usage:kind==='whole'?{inputTokens:7,outputTokens:1,totalTokens:8}:undefined});
  const out:any=await q;
  expect(out).toMatchObject({stopReason:'error',content:[],diagnostics:[{type:'quota-exhausted'}]});
  expect(out.usage.transport.totalTokens).toBe(8);
 }finally{db.close()}
});
it('still refuses a trailing tool step that is not a witnessed result-page call',async()=>{
 const f=await fixture();const {db,step}=usage(f);try{
  step(1,'A');const h=await longCall(f);step(3,'X');
  const p=f.result('A');await flush();f.end({inputTokens:4,outputTokens:2,totalTokens:6});
  const out:any=await p;
  expect(out.usage.transport.totalTokens).toBeNull();
  expect(out.usage.transport.reason).toContain('no attributable terminal step interval');
  void h;
 }finally{db.close()}
});
it('journals a staged turn whose prompt request is rejected',async()=>{
 const f=await fixture();await longCall(f);f.end();await flush();await f.result('A','y'.repeat(PAGE_BYTES));
 const p=f.next('z'.repeat(limit-PAGE_BYTES));await flush();const {db,step}=usage(f);try{
  step(1);f.prompts.at(-1).reject(new Error('stage rejected'));
  expect((await p).stopReason).toBe('error');
  expect(stepRows(f,'staged')).toEqual([1]);
 }finally{db.close()}
});
