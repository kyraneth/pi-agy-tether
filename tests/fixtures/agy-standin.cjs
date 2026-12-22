#!/usr/bin/env node
// Local stand-in for agy acp (no model): answers setup, holds a prompt, answers cancel or SIGTERM with a
// correlated terminal, then exits. Modes inherit*: exit at once while a descendant keeps only stderr open.
// Adapted from the independent review of the long-calls change.
const fs=require('node:fs'), {createInterface}=require('node:readline')
const sessionId=require('node:crypto').randomUUID(), model='gemini-4-hydrogen'
const root=process.env.M3_ROOT, mode=process.env.M3_MODE
const configOptions=[{id:'model',currentValue:model,options:[{value:model,name:model}]},{id:'thought_level',currentValue:'high',options:[{value:'high'}]}]
const send=frame=>fs.writeSync(1,JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
let active
function finish(reason){
 if(!active)process.exit(0)
 const id=active; active=undefined
 send({id,result:{stopReason:'cancelled',usage:{inputTokens:17,outputTokens:1,totalTokens:18}}})
 fs.writeFileSync(root+'/sent',reason)
 process.exit(0)
}
// silent: never answers and ignores SIGTERM (only SIGKILL stops it).
if(mode==='silent')process.on('SIGTERM',()=>{});else process.on('SIGTERM',()=>finish('SIGTERM'))
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(mode==='silent')return
 fs.appendFileSync(root+'/requests',method+'\n')
 if(mode==='inherit'||mode==='inherit-answer'){
   const child=require('node:child_process').spawn(process.execPath,['-e',`
      const fs=require('node:fs'),root=process.env.M3_ROOT
      const w=fs.watch(root,()=>{if(fs.existsSync(root+'/release'))w.close()})
      fs.writeSync(2,'holding stderr\\n')
      if(fs.existsSync(root+'/release'))w.close()
   `],{stdio:['ignore','ignore',2]})
   child.unref()
   if(mode==='inherit-answer')send({id,result:{agentCapabilities:{promptCapabilities:{image:true}}}})
   process.exit(1)
 }
 if(method==='initialize')send({id,result:{agentInfo:{version:'1.5.30'}}})
 if(method==='session/new')send({id,result:{sessionId,configOptions}})
 if(method==='session/set_config_option')send({id,result:{configOptions}})
 if(method==='session/prompt'){
  const marker=params.prompt.some(b=>b.text==='Reply with the tether session marker only.')
  if(marker){
   const recipe=fs.readFileSync('.agents/agents/'+process.argv[process.argv.indexOf('--agent')+1]+'/agent.md','utf8')
   send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:recipe.match(/Tether session marker: (\w+)/)[1]}}}})
   send({id,result:{stopReason:'end_turn',usage:{inputTokens:6,outputTokens:1,totalTokens:7}}})
  }else{
   active=id;send({method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:18}}})
  }
 }
 if(method==='session/cancel')finish('cancel')
})
