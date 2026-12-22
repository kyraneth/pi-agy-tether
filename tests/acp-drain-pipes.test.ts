// Real spawn and pipes with a local agy stand-in (tests/fixtures/agy-standin.cjs); no agy or model.
// Adapted from the independent review of the long-calls change.
import {expect,vi,it,afterEach} from 'vitest';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once,EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {AcpClient} from '../src/acp-client.js';
import {CliProcess,retireAllCliProcesses,settleEndedRun} from '../src/cli-process.js';
import {streamViaAcp} from '../src/provider.js';
import {startHandoffBroker,stopHandoffBroker} from '../src/handoff-broker.js';
import {ANSWER_BEFORE_MS} from '../src/long-calls.js';
import {probeStartup} from '../src/model-discovery.js';
import * as manager from '../src/process-manager.js';
import {setAgyCatalog} from '../src/cli-catalog.js';
import {TEST_FAMILIES} from './fixtures/families.js';
const tick=()=>new Promise(r=>setImmediate(r))
function setup(mode:string){
 const root=mkdtempSync(join(tmpdir(),'pipes-'))
 vi.stubEnv('M3_ROOT',root);vi.stubEnv('M3_MODE',mode);
 vi.stubEnv('PI_AGY_TETHER_CLI',fileURLToPath(new URL('./fixtures/agy-standin.cjs',import.meta.url)));
 vi.stubEnv('PI_AGY_TETHER_VERIFY','always');
 setAgyCatalog(TEST_FAMILIES);return root;
}
afterEach(async()=>{await retireAllCliProcesses('test');await stopHandoffBroker();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs()})
it.each(['retire','abort','parked-settle','parked-abort'])('journals the terminal agy writes on its way out, through the real spawn: %s',async mode=>{
 const root=setup(mode);const c=new AbortController();let cli:any,closed:any;
 const raw:string[]=[],errors:any[]=[],obs:any[]=[];
 const open=CliProcess.open;
 let wake:any;const ready=new Promise(r=>wake=r);
 vi.spyOn(CliProcess,'open').mockImplementation(async input=>{
  cli=await open.call(CliProcess,input)
  closed=new Promise(r=>cli.proc.once('close',r));
  cli.proc.on('error',(e:any)=>errors.push(e.name))
  cli.proc.stdout.on('data',(b:any)=>{raw.push(b.toString());if(raw.join('').includes('usage_update'))wake('ready')})
  return cli
 })
 const tools=[{name:'bash',inputSchema:{type:'object',properties:{}}}]; const handoffSocket=await startHandoffBroker();
 const result=streamViaAcp({id:'gemini-4-hydrogen',provider:'pi-agy-tether'} as any,{messages:[{role:'user',content:'check'}],tools} as any,{prepareMcp:async()=>({tools,handoffSocket}),sessionId:'m3',signal:c.signal,reasoning:'high',recordUsageObservation:(o:any)=>obs.push(o)} as any).result()
 expect(await Promise.race([ready,result])).toEqual('ready')
 if(mode.startsWith('parked')){
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']})
  const answers:any[]=[]
  expect(cli.decidePermission({sessionId:cli.sessionId,toolCall:{name:'call_mcp_tool',toolCallId:'A',rawInput:{ServerName:'pi',ToolName:'bash',Arguments:{}}}}).outcome).toBe('allowed')
  cli.onHandoffCall({name:'bash',piCallId:'A',arguments:{},receivedAt:Date.now(),respond:(r:any)=>answers.push(r)})
  expect((await result).stopReason).toBe('toolUse')
  vi.advanceTimersByTime(ANSWER_BEFORE_MS);vi.useRealTimers()
  expect(answers[0].content[0].text).toContain('still running')
 }
 if(mode.endsWith('abort'))c.abort();else if(mode==='parked-settle')settleEndedRun('m3');else {cli.cancel();await cli.retire(['test'])}
 await closed;await tick()
 const m=mode!=='retire'?await result:null
 const got=obs.filter(o=>o.unattached).map(o=>[o.purpose,o.acpTerminalUsage?.totalTokens])
 expect(raw.join('')).toContain('"totalTokens":18');expect(got).toEqual([['verify',7],['prompt',18]])
 if(mode==='abort')expect(m!.stopReason).toBe('aborted')
 expect(errors).toEqual([])
})
it.each(['inherit','inherit-answer'])('model discovery settles once agy exits and its stdout drains, though a descendant keeps stderr: %s',async mode=>{
 const root=setup(mode);const c=new AbortController()
 const spawn=manager.spawnAcpProbe;let proc:any,drained:any,closed:any
 vi.spyOn(manager,'spawnAcpProbe').mockImplementation(cwd=>{
  proc=spawn(cwd);drained=Promise.all([once(proc,'exit'),once(proc.stdout,'close'),once(proc.stderr,'data')]);closed=once(proc,'close');return proc
 })
 let settled=false;const answer=probeStartup(mode==='inherit',c.signal).then(a=>{settled=true;return a})
 let status
 try{
  await drained;await tick();c.abort();await manager.killAllProcesses();await tick()
  status={exit:proc.exitCode,stdoutEOF:proc.stdout.readableEnded,stderrEOF:proc.stderr.readableEnded,settled};
 }finally{writeFileSync(root+'/release','ok');await closed}
 await answer
 expect(status.settled).toBe(true)
})

it('model discovery settles at once when aborted, while agy neither answers nor stops on SIGTERM',async()=>{
 setup('silent');const c=new AbortController();
 const spawn=manager.spawnAcpProbe;let proc:any;
 vi.spyOn(manager,'spawnAcpProbe').mockImplementation(cwd=>{proc=spawn(cwd);return proc});
 let settled=false;const answer=probeStartup(true,c.signal).then(a=>{settled=true;return a});
 await new Promise(r=>setTimeout(r,200));expect(settled).toBe(false);
 c.abort();await tick();await tick();
 expect(settled).toBe(true);expect(proc.exitCode).toBeNull();
 expect((await answer).families).toEqual([]);
 await manager.killAllProcesses();
});
