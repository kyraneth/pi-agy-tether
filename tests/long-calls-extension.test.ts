
import {TEST_FAMILIES} from './fixtures/families.js';
vi.mock('../src/model-discovery.js',async (orig)=>({...await orig(),startupCatalog:async()=>({families:TEST_FAMILIES,image:true})}));
vi.mock('../src/process-manager.js',async (orig)=>({...await orig(),validateCliPresence:()=>'/not-a-launchable-fixture',spawnAgy:()=>{throw new Error('no spawn')}}));
vi.mock('../src/handoff-broker.js',async (orig)=>({...await orig(),startHandoffBroker:async()=>'fixture',stopHandoffBroker:async()=>{}}));
// Long Pi tool calls through the real provider, CliProcess, event bridge, page store,
// prompt accounting and park/reuse, with a controlled ACP client and a fake clock.
// No process launch, model or Pi execution. Pi's events are fired through the registered extension.
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {getEventListeners} from 'node:events';
import quota from './fixtures/agy-quota-notice.json';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdirSync, mkdtempSync,writeFileSync} from 'node:fs';
const fallbackLine='Agent "pi-local-explicit" not found, falling back to default\n'; // tests/agent-proof.test.ts fixture
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {CliProcess, outstandingFor, retireAllCliProcesses, toolStartedThisRun} from '../src/cli-process.js';
import {streamViaAcp} from '../src/provider.js';
import {PAGE_TOOL,PAGE_BYTES} from '../src/result-pages.js';
import {ANSWER_BEFORE_MS,AGY_CALL_LIMIT_MS} from '../src/long-calls.js';
import {pbInference,pbTool} from './fixtures/usage-witness.js';
import {turnInputLimitFor} from '../src/turn-budget.js';
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const txt=(text:string)=>({type:'text',text});
const handle=(answer:any)=>/"handle":"([0-9a-f]+)"/.exec(answer.content[0].text)![1];
const defs=(...names:string[])=>names.map(name=>({name,inputSchema:{type:'object',properties:{}}}));
const version='1.5.30';
const deadline=()=>vi.advanceTimersByTime(ANSWER_BEFORE_MS);
beforeEach(()=>{vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});});
afterEach(async()=>{await retireAllCliProcesses('test');vi.restoreAllMocks();vi.useRealTimers()});
async function fixture(names=['bash'],deferToolEnd=false) {
 const model:any={id:'fixture',provider:'pi-agy-tether',cost:{input:1,output:1,cacheRead:1,cacheWrite:1}};
 let tools=defs(...names);const sessionId=randomUUID();const observations:any[]=[];
 const messages:any[]=[{role:'user',content:'start'}];const prompts:any[]=[];const notices:string[]=[];const events:any[]=[];const losses:any[]=[];
 let cancel=new AbortController();let cli:any;
 const dir=mkdtempSync(join(tmpdir(),'review-agy-'));mkdirSync(join(dir,'conversations'));

 // Use production AcpClient and line parser, simulate only process streams and opening.
 const opening=vi.spyOn(CliProcess,'open').mockImplementation(async input=>{
  const proc=Object.assign(new EventEmitter(),{exitCode:0,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  const out:any[]=[];let instance:any;
  const frame=(message:any)=>proc.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
  proc.stdin.on('data',line=>{
   const {id,method,params}=JSON.parse(line.toString());out.push(method);
   if(method==='session/prompt')prompts.push({prompt:params.prompt,resolve:(result:any)=>frame({id,result}),
     reject:(e:Error)=>frame({id,error:{message:e.message}}),
     update:(text:string)=>frame({method:'session/update',params:{sessionId:instance.sessionId,update:{sessionUpdate:'agent_message_chunk',content:txt(text)}}})});
  });
  const client=new AcpClient(proc as any,{onUpdate:u=>instance.routeUpdate(u),onDiagnostic:(m,l)=>{if(l==='error')throw new Error(m)},onPermissionRequest:p=>instance.decidePermission(p)});
  cli=instance=new (CliProcess as any)(proc,client,input,[],undefined,dir,'same','same',{sessionKey:randomUUID(),offeredModels:[],agentVersion:version,logFile:join(dir,'no-log'),getStderr:()=>'',describeKill:(s:string)=>'signal '+s});
  proc.once('exit',(c,s)=>instance.handleExit(c,s));cli.out=out;
  cli.sessionId=randomUUID();cli.ensureConfigured=async()=>{};return cli;
 });

 const hooks=new Map<string,Function[]>();const entries:any[]=[];let provider:any;
 const extension=(await import('../index.js')).default;
 await extension({on(n:string,h:Function){hooks.set(n,[...(hooks.get(n)||[]),h])},appendEntry(type:string,data:any){entries.push({type,data})},registerProvider(_id:string,c:any){provider=c},registerEntryRenderer(){},registerCommand(){}} as any);
 const ctx={hasUI:true,ui:{notify(n:string){notices.push(n)}},sessionManager:{getSessionId:()=>sessionId,getEntries:()=>entries,getBranch:()=>entries,getSessionFile:()=>undefined,getLeafId:()=>null}};
 async function fire(n:string,extra:any={}){for(const h of hooks.get(n)||[])await h({type:n,...extra},ctx)}
 async function fireAs(other:string,n:string,extra:any={}){const as={...ctx,sessionManager:{...ctx.sessionManager,getSessionId:()=>other}};for(const h of hooks.get(n)||[])await h({type:n,...extra},as)}
 let turnIndex=0;
 await fire('session_start');
 let replacement:any; async function run(){await fire('turn_start',{turnIndex:turnIndex++,timestamp:Date.now()});const m=await provider.streamSimple(model,{messages:[...messages],tools},{sessionId,signal:cancel.signal,onPayload:replacement}).result();messages.push(m);await fire('message_end',{message:m});
 for(const c of (Array.isArray(m.content)?m.content:[]))if(c?.type==='toolCall')await fire('tool_execution_start',{toolCallId:c.id,toolName:c.name,args:c.arguments});if(!deferToolEnd || m.stopReason!=='toolUse')await fire('turn_end',{message:m,messageEntryId:String(turnIndex)});return m}
 function invoke(piCallId:string,name='bash',args:any={command:'build'}){
   const answers:any[]=[];
   expect(cli.decidePermission({sessionId:cli.sessionId,toolCall:{name:'call_mcp_tool',toolCallId:piCallId,rawInput:{ServerName:'pi',ToolName:name,Arguments:args}}}).outcome).toBe('allowed');
   cli.onHandoffCall({name,piCallId,arguments:args,receivedAt:Date.now(),respond:(r:any)=>answers.push(r)});return answers;
 }
 function result(toolCallId:string,body='done',isError=false){messages.push({role:'toolResult',toolName:'bash',toolCallId,content:[txt(body)],isError});return run()}
 function next(body='continue'){messages.push({role:'user',content:body});return run()}
 function end(usage?:any){cli.routeUpdate({sessionUpdate:'agent_message_chunk',content:txt('end')});prompts.at(-1).resolve({stopReason:'end_turn',usage})}
 const first=run();await flush();expect(prompts,messages.at(-1)?.errorMessage).toHaveLength(1);
 return {replace:(cb:any)=>replacement=cb,fire,fireAs,entries,piSession:sessionId,run,get current(){return cli},warm(){return cancel},newSignal(){cancel=new AbortController()},losses,replaceCatalog:(...names:string[])=>{tools=defs(...names)},cli,first,invoke,result,next,end,prompts,notices,events,messages,opening,cancel,dir,get sessionId(){return cli.sessionId},observations};
}
async function longCall(f:any) {
 const answers=f.invoke('A');expect((await f.first).stopReason).toBe('toolUse');deadline();return handle(answers[0]);
}

function usage(f:any){
 const db=new DatabaseSync(join(f.dir,'conversations',f.sessionId+'.db'));
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
 const insert=db.prepare('INSERT INTO steps VALUES(?,?,?)');
 // Synthetic steps: input = step index, one output token, encoded like tests/fixtures/usage-witness.ts.
 function step(idx:number,call?:string) {
  const exec=(idx-1)/2;
  insert.run(idx,15,pbInference(idx,exec,Buffer.from([74,4,16,idx,24,1]).toString('hex'),f.sessionId));
  if(call)insert.run(idx+1,132,pbTool(idx+1,exec,call,'call_mcp_tool',f.sessionId));
  f.current.routeUpdate({sessionUpdate:'usage_update',used:idx+1});
 }
 return {db,step};
}


const ids=(f:any)=>f.observations.flatMap((o:any)=>o.rows.map((r:any)=>r.idx));
const turns=(f:any)=>f.messages.filter((m:any)=>m.role==='assistant').map((m:any)=>m.usage.transport?.totalTokens);
const replay=(f:any)=>f.prompts.at(-1).prompt.map((x:any)=>x.text).join('');
const listeners=(f:any)=>getEventListeners(f.cancel.signal,'abort').length;
async function fail(f:any){f.prompts[0].reject(new Error('ACP failed'));await flush()}


import {measureTurn,planTurns} from '../src/turn-budget.js';
import {isContextOverflow,isRetryableAssistantError} from '@earendil-works/pi-ai';
import {rewriteOverflowMessage} from '../src/overflow.js';
const ev=(f:any)=>f.events.map((e:any)=>e.event);
const assembly={appDataDirPath:''};
const limit=turnInputLimitFor(version)!.bytes;
function userBody(extra:any[]=[]){
 return 'y'.repeat(limit-measureTurn([...extra,txt('USER:')],assembly).totalBytes)
}
function alone(body:string){
 return planTurns({messages:[{role:'user',content:body}],toolCount:1,agentVersion:version,first:assembly,later:assembly});
}
async function deferred(f:any,early=false,body='done'){
 const h=await longCall(f);
 if(early){const p=f.result('A',body);await flush();f.end();await p}
 else{f.end();await flush();await f.result('A',body)}
 return h;
}

const has=(f:any,what:string)=>f.notices.join().includes(what);
const raw=(toolCallId:string,body='done',isError=false)=>({role:'toolResult',toolCallId,toolName:'bash',content:[txt(body)],isError});
const counts=(inputTokens:number,outputTokens=1)=>({inputTokens,outputTokens,totalTokens:inputTokens+outputTokens});
async function withSpend(){
 const f=await fixture();const one=usage(f);
 one.step(1,'A');const h=await longCall(f);one.step(3);f.end(counts(4,2));
 await flush();await f.result('A','complete!');one.db.close();
 expect(turns(f)).toEqual([2,4]);expect(ids(f)).toEqual([1,3]);return {f,h}
}

import {AcpClient} from '../src/acp-client.js';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {replayPiMessages} from '../src/pi-context.js';
const unattached=(f:any)=>f.observations.filter((o:any)=>o.unattached).map((o:any)=>[o.purpose,o.acpTerminalUsage?.totalTokens]);
const trace=(f:any)=>f.observations.map((o:any)=>[o.purpose,o.phase,o.rows.map((r:any)=>r.idx),o.acpTerminalUsage?.totalTokens,o.unattached]);
const terminal=(f:any,total=18)=>f.prompts.at(-1).resolve({stopReason:'end_turn',usage:counts(total-1)});
const exit=(f:any)=>{f.current.proc.emit('exit',1,null);f.current.proc.stdout.end();f.current.proc.emit('close',1,null);};
const summary=(f:any)=>({turns:turns(f),trace:trace(f),unattached:unattached(f),loss:f.losses.map((n:any)=>n.message),notices:f.notices});

async function parked(held:boolean,body='complete!'){
 const f=await fixture(['bash'],true);const a=f.invoke('A');const m=await f.first;
 const reader=held?(deadline(),f.invoke('P',PAGE_TOOL,{handle:handle(a[0]),page:1})):a;
 const result=raw('A',body);
 f.messages.push(result);
 await f.fire('message_end',{message:result});await f.fire('turn_end',{message:m,messageEntryId:'1',toolResults:[result]});
 return {f,m,result,reader}
}
it.each(['ordinary','continue-small','continue-large','continue-quick'])('keeps a prompt parked for its result when Pi continues after agent_end: %s',async kind=>{
 const big=kind==='ordinary'||kind.endsWith('large');
 const {f,m,result,reader}=await parked(kind!=='continue-quick',big?'x'.repeat(limit):'complete!');
 if(kind!=='ordinary'){
   await f.fire('agent_end',{messages:[m,result]});
   await f.fire('agent_before_settle',{continue:true,context:{canContinue:true}});
   f.newSignal();await f.fire('agent_start');
 }
 const p=f.run();await flush();
 if(f.current.alive)terminal(f,6);const out=await p;
 expect(out.stopReason).toBe('stop');expect(reader[0].isError).not.toBe(true);expect(f.prompts).toHaveLength(1);
});
it('cancels a prompt parked for its result once Pi has settled without continuing',async()=>{
 const {f,m,result,reader}=await parked(true);
 await f.fire('agent_end',{messages:[m,result]});expect(f.cli.retired).toBe(false);
 await f.fire('agent_before_settle',{continue:false,context:{canContinue:true}});expect(f.cli.retired).toBe(false);
 await f.fire('agent_settled',{aborted:false});deadline();
 expect(f.cli.retired).toBe(true);expect(f.cli.out).toContain('session/cancel');expect(reader).toHaveLength(1);
});
it.each([false,true])('says a call Pi finished (error %s) is no longer running, claiming no outcome, while its result waits for handoff',async isError=>{
 const f=await fixture(['bash'],true);const a=f.invoke('A');await f.first;deadline();
 const reader=f.invoke('P',PAGE_TOOL,{handle:handle(a[0]),page:1});
 expect(a[0].content[0].text).toContain('bash is still running in Pi');
 await f.fire('tool_execution_end',{toolCallId:'A',toolName:'bash',result:{},isError});
 const repeat=f.invoke('A2','bash',{command:'build'});deadline();
 for(const text of [reader[0].content[0].text,repeat[0].content[0].text]){
  expect(text).toContain('no longer running in Pi');
  expect(text).not.toMatch(/still running|has not failed|finished in Pi \(after/);
 }
});
it('says so in the first answer when Pi finished the call before agy\'s limit',async()=>{
 const f=await fixture(['bash'],true);const a=f.invoke('A');await f.first;
 await f.fire('tool_execution_end',{toolCallId:'A',toolName:'bash',result:{},isError:false});deadline();
 expect(a[0].content[0].text).toContain('no longer running in Pi');
 expect(a[0].content[0].text).not.toMatch(/still running|waiting to start|has not started/);
});
it('ignores a finished-call event from another Pi session',async()=>{
 const f=await fixture(['bash'],true);const a=f.invoke('A');await f.first;deadline();
 const reader=f.invoke('P',PAGE_TOOL,{handle:handle(a[0]),page:1});
 await f.fireAs('other-session','tool_execution_end',{toolCallId:'A',toolName:'bash',result:{},isError:false});deadline();
 expect(reader[0].content[0].text).toContain('still running');
});
it.each(['prefix','wrongrole','invalid'])('settles the parked prompt when a payload replacement is malformed, refused before it is taken: %s',async kind=>{
 const {f,m,result,reader}=await parked(true);
 f.replace((p:any)=>kind==='prefix'?{...p,messages:[{role:'user',content:{}},...p.messages.slice(1)]}
   :kind==='invalid'?{}:{...p,messages:[{},...p.messages.slice(1)]});
 const out=await f.run();expect(out.stopReason).toBe('error');
 deadline();
 expect(reader[0].content[0].text).not.toContain('still running');expect(f.cli.alive).toBe(false);
 expect(f.cli.out).toContain('session/cancel');
});
it.each([limit,limit+143,limit+146])('never lets Pi retry a deterministic oversize refusal after a tool (%s bytes)',async bytes=>{
 const f=await fixture();await longCall(f);terminal(f);await flush();
 f.messages.push(raw('A','x'.repeat(bytes)));const m=await f.next('steer');f.messages.pop();const n=await f.run();
 expect(m.errorMessage).toMatch(/\/compact/);expect(n.errorMessage).toMatch(/\/compact/);
 expect(isRetryableAssistantError(m)).toBe(false);expect(isRetryableAssistantError(n)).toBe(false);
});
it.each(['gateway','unavailable'])('never lets Pi retry a staged failure carrying a tool result with steering: %s',async kind=>{
 const f=await fixture();await longCall(f);terminal(f);await flush();f.messages.push(raw('A','x'.repeat(PAGE_BYTES)));
 const p=f.next('y'.repeat(limit-PAGE_BYTES));await flush();const stage=f.prompts.at(-1);
 expect(stage.prompt.map((x:any)=>x.text).join('')).toContain('context part 1/2');
 if(kind==='gateway'){stage.update('RESOURCE_EXHAUSTED (429)');stage.resolve({stopReason:'cancelled',usage:counts(7)});}
 else stage.reject(new Error('service unavailable (503)'));
 const m=await p;expect(m.stopReason).toBe('error');expect(isRetryableAssistantError(m)).toBe(false);
});
it('still lets Pi retry your own new message after a finished reply settled the run',async()=>{
 const f=await fixture();const answers=f.invoke('A');await f.first;answers;f.messages.push(raw('A','quick'));
 const second=f.run();await flush();terminal(f,4);await second;
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});
 const p=f.next('new request');await flush();f.prompts.at(-1).reject(new Error('service unavailable (503)'));
 const m=await p;expect(isRetryableAssistantError(m)).toBe(true);
});
it.each(['both','A','B','neither'])('names each outstanding call by id when two calls share a tool; history includes %s',async kind=>{
 const f=await fixture();await longCall(f);f.invoke('B','bash',{command:'different'});deadline();const m=await f.result('A','First');
 expect(m.stopReason).toBe('toolUse');terminal(f);await flush();f.messages.push(raw('B','Second'));
 if(!['both','A'].includes(kind))f.messages.splice(f.messages.findIndex(o=>o.toolCallId==='A'),1);
 if(!['both','B'].includes(kind))f.messages.splice(f.messages.findIndex(o=>o.toolCallId==='B'),1);
 const p=f.next('steer');await flush();terminal(f,4);await p;
 const notes=f.entries.filter((e:any)=>e.type.endsWith(':result-notice')).map((e:any)=>e.data);
 const included=notes.find((n:any)=>n.message.includes('includes that result'))?.toolCallIds??[];
 const absent=notes.find((n:any)=>n.message.includes('has none'))?.toolCallIds??[];
 expect([...included].sort()).toEqual(kind==='both'?['A','B']:kind==='neither'?[]:[kind]);
 expect([...absent].sort()).toEqual(kind==='both'?[]:kind==='neither'?['A','B']:[kind==='A'?'B':'A']);
});
it('journals a buffered prompt total at once when Pi settles without taking it',async()=>{
 const f=await fixture();await longCall(f);terminal(f);await flush();
 const journaled=()=>f.entries.filter((e:any)=>e.type.endsWith(':prompt-terminal')).map((e:any)=>e.data.acpTerminalUsage?.totalTokens);
 expect(journaled()).toEqual([]);
 await f.fire('agent_settled',{aborted:false});await flush();
 expect(f.cli.retired).toBe(true);expect(journaled()).toEqual([18]);
});

const noticesOf=(f:any)=>f.entries.filter((e:any)=>e.type.endsWith(':result-notice')).map((e:any)=>e.data);
const retryable=(m:any)=>!isContextOverflow(m)&&isRetryableAssistantError(m);
const finish=async(f:any,id='A')=>f.fire('tool_execution_end',{toolCallId:id,toolName:'bash',result:{},isError:false});
it.each(['buffered','handoff'])('fails a malformed replacement before taking the parked prompt (%s), settling it and keeping its total',async kind=>{
 const f=await fixture(['bash'],true);f.invoke('A');await f.first;deadline();
 let b:any[]|undefined;
 if(kind==='buffered')terminal(f);else b=f.invoke('B','bash',{command:'different'});
 await flush();
 f.replace((p:any)=>({...p,messages:[...p.messages.slice(0,-1),{...p.messages.at(-1),content:{}}]}));
 const m=await f.result('A');expect(m.stopReason).toBe('error');
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});deadline();await flush();
 expect(f.cli.alive).toBe(false);expect(f.cli.attached).toBe(false);
 if(kind==='buffered')expect(f.entries.filter((e:any)=>e.type.endsWith(':prompt-terminal')).map((e:any)=>e.data.acpTerminalUsage?.totalTokens)).toEqual([18]);
 else expect(b!.map((r:any)=>r.content[0].text).join()).not.toContain('still running');
});
it.each(['steered-setup','steered-replaced','pure-setup','new-after-settle','reply-without-call'])('decides retry from the request as Pi sent it: %s',async kind=>{
 const f=await fixture(['bash'],true);await longCall(f);await finish(f);
 f.messages.push(raw('A'));
 if(kind==='reply-without-call')f.messages[1]={...f.messages[1],content:[txt('done')],stopReason:'stop'};
 if(kind.endsWith('after-settle')){await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});f.newSignal();}
 if(kind!=='pure-setup')f.messages.push({role:'user',content:'go'});
 const fault='service unavailable (503)';
 if(kind.endsWith('setup'))f.replace(()=>{throw new Error(fault)});
 if(kind==='steered-replaced')f.replace((p:any)=>({...p,messages:[p.messages.at(-1)]}));
 const p=f.run();await flush();if(!kind.endsWith('setup'))f.prompts.at(-1).reject(new Error(fault));
 const m=await p;
 // Pi's events decide: a tool started in this run (even when the reply shown no longer carries its call), or none since the run settled.
 const fresh=kind==='new-after-settle';
 expect(retryable(m)).toBe(fresh);
 if(!fresh)expect(f.notices.join()).toContain(fault);
});
it.each(['prompt is too long: 192,503 tokens','context window exceeded (code 500)','context_length_exceeded',
 'request exceeds the maximum context (code 500)','context window exhausted: 503 tokens','input length and max_tokens exceed context limit: 500 tokens'])('keeps an overflow Pi can compact after a tool: %s',async error=>{
 const f=await fixture();await longCall(f);
 const p=f.result('A');await flush();f.prompts[0].reject(new Error(error));
 const m=await p;expect(m.errorMessage).toContain(error);expect(isContextOverflow(m)||isContextOverflow({...m,...rewriteOverflowMessage(m,'pi-agy-tether')?.message})).toBe(true);
});
it.each(['rate limit exceeded (429): request exceeds the maximum token rate','too many requests: context window exhausted (503)'])('never lets Pi retry a rate limit that merely looks like an overflow, after a tool: %s',async error=>{
 const f=await fixture();await longCall(f);
 const p=f.result('A');await flush();f.prompts[0].reject(new Error(error));
 const m=await p;
 // What Pi sees after the registered message_end rewrite: neither an overflow nor retryable.
 const seen={...m,...rewriteOverflowMessage(m,'pi-agy-tether')?.message};
 expect(isContextOverflow(seen)).toBe(false);expect(retryable(seen)).toBe(false);
 expect(f.notices.join()).toContain(error);
});
it('never lets Pi retry a denied call whose name reads as transient, after a tool',async()=>{
 const f=await fixture();await longCall(f);const p=f.result('A');await flush();
 expect(f.cli.decidePermission({sessionId:f.sessionId,toolCall:{name:'call_mcp_tool',rawInput:{ServerName:'pi',ToolName:'timeout',Arguments:{}}}}).outcome).toBe('denied');
 terminal(f);const m=await p;expect(m.stopReason).toBe('error');expect(retryable(m)).toBe(false);
});
it.each(['kept','removed','after-exit'])('names an unread call in the next restart notice after Pi settled the connection: %s',async kind=>{
 const f=await fixture(['bash'],true);await longCall(f);const m=await f.first;await finish(f);
 const result=raw('A','the result');f.messages.push(result);terminal(f);await flush();
 await f.fire('turn_end',{message:m,messageEntryId:'1',toolResults:[result]});
 if(kind==='after-exit')exit(f);
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});await flush();
 if(kind==='removed')f.messages.pop();
 f.newSignal();const p=f.next('continue');await flush();if(f.prompts.length>1)terminal(f,6);await p;
 const notes=noticesOf(f);
 const match=notes.find((n:any)=>n.message.includes(kind==='removed'?'has none':'includes that result'));
 expect(match?.toolCallIds).toEqual(['A']);
});

it.each([['call A',true],['no call',false],['other call',false]])('without Pi events, reads the history: last reply with %s',async(kind,ranTool)=>{
 const reply:any={role:'assistant',provider:'pi-agy-tether',stopReason:kind==='no call'?'stop':'toolUse',content:kind==='no call'?[txt('done')]:[{type:'toolCall',id:kind==='call A'?'A':'Z',name:'bash',arguments:{}}]};
 const messages=[{role:'user',content:'start'},reply,raw('A'),{role:'user',content:'go'}];
 const m=await streamViaAcp({id:'fixture',provider:'pi-agy-tether'} as any,{messages} as any,{sessionId:randomUUID(),prepareMcp:async()=>{throw new Error('service unavailable (503)')}} as any).result();
 expect(isRetryableAssistantError(m)).toBe(!ranTool);
});

it('keeps a new run retryable on every attempt, also after Pi omits the failed reply and sends the same history again',async()=>{
 const f=await fixture(['bash'],true);await longCall(f);await finish(f);f.messages.push(raw('A'));
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});f.newSignal();
 f.messages.push({role:'user',content:'new request'});
 for(let attempt=0;attempt<2;attempt++){
  const p=f.run();await flush();f.prompts.at(-1).reject(new Error('service unavailable (503)'));
  const m=await p;expect(retryable(m)).toBe(true);
  f.messages.pop(); // the failed reply, omitted from the next projection as Pi's context edit does
 }
});

it('keeps an unread call across compaction for the next notice, and forgets the session at shutdown',async()=>{
 const f=await fixture(['bash'],true);await longCall(f);const m=await f.first;await finish(f);
 const result=raw('A','complete!');f.messages.push(result);
 await f.fire('message_end',{message:result});await f.fire('turn_end',{message:m,messageEntryId:'1',toolResults:[result]});
 terminal(f);await flush();await f.run();
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});await flush();
 await f.fire('session_compact');
 expect(outstandingFor(f.piSession).map(([id])=>id)).toEqual(['A']);
 expect(toolStartedThisRun(f.piSession)).toBe(false);
 await f.fire('session_shutdown',{reason:'quit'});
 expect(outstandingFor(f.piSession)).toEqual([]);
 expect(toolStartedThisRun(f.piSession)).toBeUndefined();
});
it.each(['active-exit','active-error','active-abort','active-memory','parked-memory','detached-error','ordinary','already-read'])('names an unread call handed over before the model read it, however the connection ends: %s',async kind=>{
 const f=await fixture(['bash'],true);const h=await longCall(f);await finish(f);
 if(kind==='detached-error'){f.prompts[0].reject(new Error('prompt failed'));await flush()}
 if(kind==='parked-memory')f.cli.guardMemory('memory guard');
 const p=f.result('A','complete!');await flush();
 if(kind==='already-read')f.invoke('page',PAGE_TOOL,{handle:h,page:1});
 switch(kind){
 case 'active-exit':case 'already-read':exit(f);break;
 case 'active-error':f.prompts[0].reject(new Error('prompt failed'));break;
 case 'active-abort':f.cancel.abort();break;
 case 'active-memory':f.cli.guardMemory('memory guard');break;
 case 'ordinary':case 'parked-memory':terminal(f);break;
 }
 await p;await flush();await f.fire('agent_settled',{aborted:f.cancel.signal.aborted});
 f.newSignal();const q=f.next('continue');await flush();terminal(f,6);const next=await q;
 expect(next.stopReason).toBe('stop');
 expect(noticesOf(f).flatMap((n:any)=>n.toolCallIds||[])).toEqual(kind==='already-read'?[]:['A']);
});
it.each(['reserved','quick-fail','long-fail','quick-exit'])('names an unread call after a refusal or a detached failure: %s',async kind=>{
 const f=await fixture(['bash'],true);
 if(kind.startsWith('quick')){f.invoke('A');await f.first}else await longCall(f);
 await finish(f);f.messages.push(raw('A','complete!'));
 if(kind==='reserved'){terminal(f);await flush();f.replaceCatalog('bash',PAGE_TOOL);const refused=await f.run();expect(refused.errorMessage).toContain(PAGE_TOOL);f.replaceCatalog('bash');await f.fire('agent_settled');f.newSignal()}
 else if(kind==='quick-exit'){exit(f);await f.fire('agent_settled');f.newSignal()}
 else await fail(f);
 const q=f.next('continue');await flush();if(f.prompts.length>1)terminal(f,6);const next=await q;
 expect(next.stopReason).toBe('stop');expect(noticesOf(f).flatMap((n:any)=>n.toolCallIds||[])).toEqual(['A']);
});
it.each(['idle','idle-tree','idle-compact','idle-select','idle-exit','idle-exit-tree','buffered-compact','buffered-exit-result','buffered-exit-steer','buffered','exited-settle','buffered-exit-no-result','steer-during-wait','settle-active','settle-active-ready'])('names every outstanding call once in a restart notice, whatever retires its connection: %s',async k=>{
 const f=await fixture(['bash'],true);await longCall(f);const m=await f.first;await finish(f);
 const result=raw('A','complete!');f.messages.push(result);
 await f.fire('message_end',{message:result});await f.fire('turn_end',{message:m,messageEntryId:'1',toolResults:[result]});
 if(!k.includes('active')&&!k.includes('during-wait')){terminal(f);await flush()}
 if(k.startsWith('idle'))await f.run();
 if(k==='settle-active-ready'){
  const next=f.run();await flush();f.invoke('B','bash',{command:'new'});await next;await finish(f,'B');f.messages.push(raw('B'));
 }
 if(k.includes('exit'))exit(f);
 if(k==='buffered-compact')await f.fire('session_compact');
 if(k==='buffered-exit-steer'||k==='steer-during-wait')f.messages.push({role:'user',content:'steer'});
 if(['buffered-exit-result','buffered-exit-steer','steer-during-wait','buffered-compact'].includes(k)){
  const p=f.run();await flush();if(f.prompts.length>1)terminal(f,6);await p;
 }
 await f.fire('agent_end',{messages:f.messages});await f.fire('agent_settled',{aborted:false});await flush();
 if(k.includes('tree'))await f.fire('session_tree');
 if(k==='idle-compact')await f.fire('session_compact');
 if(k==='idle-select')await f.fire('model_select');
 const next=async()=>{f.newSignal();const n=f.prompts.length;const p=f.next('continue');await flush();if(f.prompts.length>n)terminal(f,6);return p};
 await next();await next();
 const notes=noticesOf(f).filter((n:any)=>n.toolCallIds);
 expect(notes.flatMap((n:any)=>n.toolCallIds)).toEqual(k==='settle-active-ready'?['A','B']:['A']);
 // A turn that finished without reading is told apart from one stopped while the call was pending.
 const stopped=k.includes('active')||k.includes('during-wait');
 if(k!=='settle-active-ready')expect(notes[0].message).toMatch(stopped?/^agy's turn was stopped /:/^agy's turn ended /);
});
