#!/usr/bin/env node
const fs=require('node:fs'), {createInterface}=require('node:readline')
const sessionId=require('node:crypto').randomUUID(), model='gemini-4-hydrogen'
const root=process.env.M3_ROOT, mode=process.env.M3_MODE
const configOptions=[{id:'model',currentValue:model,options:[{value:model,name:model}]},{id:'thought_level',currentValue:'high',options:[{value:'high'}]}]
const send=frame=>fs.writeSync(1,JSON.stringify({jsonrpc:'2.0',...frame})+'\n')
if(mode==='model')configOptions[0].currentValue='other'
if(mode==='effort')configOptions[1].currentValue='low'
if(mode.startsWith('restore')){configOptions[1].currentValue='low';configOptions[1].options.push({value:'low'})}
fs.writeFileSync(root+'/id',sessionId)
function hold(){
 const child=require('node:child_process').spawn(process.execPath,['-e',`
      const fs=require('node:fs'),root=process.env.M3_ROOT
      const w=fs.watch(root,()=>{if(fs.existsSync(root+'/release'))w.close()})
      fs.writeSync(2,'holding stdout\\n')
      if(fs.existsSync(root+'/release'))w.close()
   `],{stdio:['ignore',1,2]})
 child.unref()
}
let active
function finish(reason){
 if(!active)process.exit(0)
 const id=active; active=undefined
 send({id,result:{stopReason:'cancelled',usage:{inputTokens:17,outputTokens:1,totalTokens:18}}})
 fs.writeFileSync(root+'/sent',reason)
 process.exit(0)
}
process.on('SIGTERM',()=>{
 if(mode==='marker-silent')process.exit(0)
 if(mode==='marker-active'&&active){send({id:active,result:{stopReason:'cancelled',usage:{inputTokens:17,outputTokens:1,totalTokens:18}}});active=undefined;return}
 if(mode==='early-eof'){fs.closeSync(1);fs.writeSync(2,'now stopping');return}
 if(mode==='held-marker')return
 if(mode==='warm-hold'||mode==='stage-hold'||mode==='marker-hold-no-reply')process.exit(0)
 if(mode==='warm-retire'&&active){send({id:active,result:{configOptions}});process.exit(0)}
 if(mode==='stage-retire'&&active){send({id:active,result:{stopReason:'end_turn',usage:{inputTokens:7,outputTokens:1,totalTokens:8}}});process.exit(0)}
 if(mode==='slow'){fs.writeSync(2,'stopping');return}
 if(mode==='probe-ignore'||mode==='probe-cleanup'){fs.writeSync(2,'ignored');return}
 finish('SIGTERM')
})
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 fs.appendFileSync(root+'/requests',method+'\n')
 if(mode.startsWith('eof-')&&(mode==='eof-init'||mode==='eof-new'&&method==='session/new'||mode==='eof-active'&&method==='session/prompt'&&!params.prompt.some(b=>b.text==='Reply with the tether session marker only.')||mode==='eof-marker'&&method==='session/prompt')){process.removeAllListeners('SIGTERM');fs.writeSync(2,'gate');fs.closeSync(1);return}
 const gate=()=>fs.writeSync(2,'gate')
 if(mode==='warm-bad'&&method==='session/set_config_option'){configOptions[0].currentValue='wrong';send({id,result:{configOptions}});return}
 if(mode==='warm-fault'&&method==='session/set_config_option'){send({id,error:{code:-1,message:"config fault"}});return}
 if(mode==='restore-hold'&&method==='session/set_config_option'){hold();return}
 if(mode==='warm-hold'&&method==='session/set_config_option'){active=id;hold();return}
 if(mode==='warm-retire'&&method==='session/set_config_option'){active=id;gate();return}
 if(mode==='close-live'||(mode==='close-marker'&&method==='session/prompt')){fs.closeSync(1);gate();return}
 if(mode==='held-marker'&&method==='session/prompt'){
   const child=require('node:child_process').spawn(process.execPath,['-e',`
      const fs=require('node:fs'),root=process.env.M3_ROOT
      const w=fs.watch(root,()=>{if(fs.existsSync(root+'/release'))w.close()})
      fs.writeSync(2,'holding stdout\\n')
      if(fs.existsSync(root+'/release'))w.close()
   `],{stdio:['ignore',1,2]})
   child.unref()
   return
 }
 if(mode===method||mode==='probe-ignore'||(method==='session/set_config_option'&&['model','effort','restore','warm-same','warm-new'].includes(mode))){gate();return}
 if(mode==='probe-cleanup'){send({id,result:{agentCapabilities:{promptCapabilities:{image:true}}}});return}
 if(mode==='inherit'||mode==='inherit-answer'||mode==='stdout'){
   const child=require('node:child_process').spawn(process.execPath,['-e',`
      const fs=require('node:fs'),root=process.env.M3_ROOT
      const w=fs.watch(root,()=>{if(fs.existsSync(root+'/release'))w.close()})
      fs.writeSync(2,'holding stderr\\n')
      if(fs.existsSync(root+'/release'))w.close()
   `],{stdio:['ignore',mode==='stdout'?1:'ignore',2]})
   child.unref()
   if(mode==='inherit-answer')send({id,result:{agentCapabilities:{promptCapabilities:{image:true}}}})
   process.exit(1)
 }
 if(method==='initialize')send({id,result:{agentInfo:{version:'1.5.30'}}})
 if(method==='session/new')send({id,result:{sessionId,configOptions}})
 if(method==='session/set_config_option')send({id,result:{configOptions}})
 if(method==='session/prompt'){
  const marker=params.prompt.some(b=>b.text==='Reply with the tether session marker only.')
  if(marker&&mode.startsWith('marker-hold')||!marker&&mode==='stage-hold'){active=id;hold();return}
  if(marker&&(mode==='early-eof'||mode==='marker-active')){active=id;gate();return}
  if(marker&&(mode==='marker'||mode==='marker-silent')){active=id;gate();return}
  if(!marker&&mode==='close-active'){fs.closeSync(1);gate();return}
   if(!marker&&mode==='stage-retire'){active=id;gate();return}
   if(!marker&&mode.startsWith('warm')){
   send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'first done'}}}})
   send({id,result:{stopReason:'end_turn',usage:{inputTokens:17,outputTokens:1,totalTokens:18}}});return
  }
  if(marker){
   const recipe=fs.readFileSync('.agents/agents/'+process.argv[process.argv.indexOf('--agent')+1]+'/agent.md','utf8')
   send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:recipe.match(/Tether session marker: (\w+)/)[1]}}}})
   send({id,result:{stopReason:'end_turn',usage:{inputTokens:6,outputTokens:1,totalTokens:7}}})
  }else{
   active=id;if(mode==='external'||mode==='slow')gate();send({method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:18}}})
  }
 }
 if(method==='session/cancel'&&mode!=='slow')finish('cancel')
})
