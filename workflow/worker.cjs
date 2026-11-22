'use strict';
// File RPC keeps authenticated tool access in the Codex host, and business logic in this local process.
const fs=require('node:fs'),path=require('node:path');const {atomic}=require('./adapters.cjs');const {executeConnected}=require('./runner.cjs');
const [runId,mode,...input]=process.argv.slice(2);
if(!/^[a-z0-9-]+$/.test(runId||'')||!['plan','apply','apply-supervised','recover-uncertain','reconcile','auto-plan','auto-apply','scheduled-apply','invoice-check'].includes(mode)||(!['reconcile','auto-plan','auto-apply','scheduled-apply','invoice-check'].includes(mode)&&!input.length)||input.some(n=>!/^\d+$/.test(n))||mode==='invoice-check'&&input.length||mode==='recover-uncertain')throw Error('argumentos_invalidos');
const dir=path.join(__dirname,'state','bridge',runId);fs.mkdirSync(dir,{recursive:true});
let seq=0;
const responses=new Map();let incoming='',stdinClosed=false;
if(process.stdin.isTTY)process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{
  incoming+=chunk;
  for(let end;(end=incoming.search(/[\r\n]/))>=0;){
    const line=incoming.slice(0,end);incoming=incoming.slice(end+1);
    if(!line)continue;
    try{const packet=JSON.parse(line);
      if(packet.run_id===runId&&Number.isSafeInteger(packet.id)&&packet.id>0&&!responses.has(packet.id))responses.set(packet.id,packet.response);
    }catch{ /* Invalid bridge data cannot authorize an operation. */ }
  }
});
process.stdin.on('end',()=>{stdinClosed=true;});
const tools=new Proxy({}, {get:(_,name)=>async args=>{
  const id=++seq,request=path.join(dir,`request-${id}.json`);atomic(request,{id,tool:name,args});
  const deadline=Date.now()+600000;
  let response;
  for(;;){
    if(Date.now()>deadline)throw Error('tool_response_timeout');
    if(responses.has(id)){response=responses.get(id);responses.delete(id);break;}
    if(stdinClosed)throw Error('bridge_disconnected');
    await new Promise(r=>setTimeout(r,50));
  }
  fs.unlinkSync(request);
  if(response.bridgeError)throw Error(response.bridgeError);return response;
}});
executeConnected({scheduled:mode==='scheduled-apply',invoiceOnly:mode==='invoice-check',numbers:input.map(Number),tools,automatic:mode==='auto-plan'||mode==='auto-apply',apply:['apply','apply-supervised','recover-uncertain','auto-apply'].includes(mode),supervised:['apply-supervised','recover-uncertain'].includes(mode),recoverUncertain:mode==='recover-uncertain',reconcile:mode==='reconcile',force:process.env.BLING_FORCE_RECHECK==='1'})
  .then(result=>atomic(path.join(dir,'done.json'),{ok:true,result}))
  .catch(error=>{atomic(path.join(dir,'done.json'),{ok:false,error:error.message});process.exitCode=1;});
