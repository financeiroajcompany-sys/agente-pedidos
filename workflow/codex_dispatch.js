// Evaluate this function in the Codex tool host, supplying its tools object and verified bundled Node path.
async function dispatchBling(tools,{numbers=[],mode='plan',directory,nodePath,force=false}){
  if(!Array.isArray(numbers)||(!['reconcile','auto-plan','auto-apply','scheduled-apply','invoice-check'].includes(mode)&&!numbers.length)||numbers.some(n=>!Number.isSafeInteger(n)||n<=0)||mode==='invoice-check'&&numbers.length)throw Error('numeros_invalidos');
  if(!['plan','apply','apply-supervised','recover-uncertain','reconcile','auto-plan','auto-apply','scheduled-apply','invoice-check'].includes(mode)||mode==='recover-uncertain'&&numbers.some(n=>!new Map().has(n)))throw Error('modo_invalido');
  const quote=s=>"'"+s.replace(/'/g,"''")+"'";
  const sanitize=value=>typeof value==='string'
    ?(/[?&](?:X-Amz-(?:Algorithm|Credential|Signature)|AWSAccessKeyId|Signature)=/i.test(value)?'[signed_url_redacted]':value)
    :Array.isArray(value)?value.map(sanitize):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,sanitize(item)])):value;
  const runId='r'+Date.now()+'-'+Math.floor(Math.random()*1e9);
  const runDir=directory+'/state/bridge/'+runId;
  const start=await tools.exec_command({cmd:"$env:BLING_FORCE_RECHECK = "+quote(force?'1':'0')+"; & "+quote(nodePath)+' '+quote(directory+'/worker.cjs')+' '+runId+' '+mode+' '+numbers.join(' '),tty:true,yield_time_ms:1000,max_output_tokens:1000});
  if(start.exit_code!==undefined&&start.exit_code!==0)throw Error('worker_start_failed');
  if(!start.session_id)throw Error('worker_session_missing');
  const allowed=new Set(['mcp__marketplace_connect__list_accounts','mcp__marketplace_connect__bling_orders','mcp__marketplace_connect__bling_get_order','mcp__marketplace_connect__bling_stock','mcp__marketplace_connect__bling_get_product','mcp__marketplace_connect__raw_write','mcp__marketplace_connect__raw_read','mcp__marketplace_connect__bling_get_invoice','mcp__marketplace_connect__bling_send_invoice','mcp__codex_apps__sheinmac_shein_order_detail','mcp__codex_apps__tiktokmac_tiktok_get_order','mcp__codex_apps__tiktokmac_tiktok_get_product']);
  const handled=new Set(),activeReads=new Set();let delivery=Promise.resolve(),deadline=Date.now()+660000;
  async function handle(data){
    if(!allowed.has(data.tool))throw Error('tool_nao_permitida');
    if(data.tool.endsWith('__bling_send_invoice')&&(!['scheduled-apply','invoice-check'].includes(mode)||!/^[1-9]\d*$/.test(data.args.id)||data.args.bling_account_id!=='90000000001'))throw Error('transmissao_nfe_nao_permitida');
    if(data.tool.endsWith('__raw_read')){
      const path=String(data.args.path||''),separator=path.indexOf('?');
      const pathname=separator<0?path:path.slice(0,separator),queryText=separator<0?'':path.slice(separator+1),params=new Map();
      for(const pair of queryText.split('&'))if(pair){const equals=pair.indexOf('='),key=equals<0?pair:pair.slice(0,equals),value=equals<0?'':pair.slice(equals+1);if(!key||params.has(key)||key.includes('#')||value.includes('?')||value.includes('#'))throw Error('consulta_nfe_nao_permitida');params.set(key,value);}
      if(!['scheduled-apply','invoice-check'].includes(mode)||data.args.marketplace!=='bling'||data.args.method!=='GET'||pathname!=='/nfe'||params.get('tipo')!=='1'||params.get('situacao')!=='1')throw Error('consulta_nfe_nao_permitida');
    }
    if(data.tool.endsWith('__raw_write')&&(!['apply','apply-supervised','recover-uncertain','auto-apply','scheduled-apply'].includes(mode)||data.args.marketplace!=='bling'||!(data.args.method==='PUT'&&/^\/pedidos\/vendas\/\d+$/.test(data.args.path)||data.args.method==='POST'&&/^\/pedidos\/vendas\/\d+\/gerar-nfe$/.test(data.args.path))||mode==='recover-uncertain'&&!numbers.some(n=>new Map().get(n)===Number(data.args.path.match(/^\/pedidos\/vendas\/(\d+)/)?.[1]))))throw Error('escrita_nao_permitida');
    let response;try{const invoke=tools[data.tool]||tools[data.tool.replace('mcp__marketplace_connect__','mcp__codex_apps__blingmac_')];
      if(data.tool.endsWith('__raw_write')||data.tool.endsWith('__bling_send_invoice'))response=await invoke(data.args);
      else if(activeReads.size>=3)response={bridgeError:'limite_de_leituras_pendentes'};
      else{const read=Promise.resolve().then(()=>invoke(data.args));activeReads.add(read);read.then(()=>activeReads.delete(read),()=>activeReads.delete(read));let timer;try{response=await Promise.race([read,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('leitura_do_conector_expirada')),60000);})]);}finally{clearTimeout(timer);}}
      if(data.tool.endsWith('__list_accounts')){const accounts=response?.structuredContent?.accounts;
        response={structuredContent:{accounts:Array.isArray(accounts)?accounts.filter(a=>a?.marketplace==='bling').map(a=>({marketplace:a.marketplace,external_id:a.external_id,connected:a.connected})):[]},...(response?.isError?{isError:true}:{})};}
    }catch(e){response={bridgeError:String(e)};}
    if(response?.structuredContent){const structuredContent={...response.structuredContent};delete structuredContent.mac_usage;response={structuredContent,...(response.isError?{isError:true}:{})};}
    const payload=Array.from(JSON.stringify({run_id:runId,id:data.id,response:sanitize(response)})+'\n');
    delivery=delivery.then(async()=>{for(let index=0;index<payload.length;index+=768)
      await tools.write_stdin({session_id:start.session_id,chars:payload.slice(index,index+768).join(''),yield_time_ms:100,max_output_tokens:100});});
    await delivery;
    handled.add(data.id);
  }
  while(Date.now()<deadline){
    const r=await tools.exec_command({cmd:"$donePath = "+quote(runDir+'/done.json')+"; if (Test-Path -LiteralPath $donePath) { Get-Content -Raw -LiteralPath $donePath } else { @(Get-ChildItem -LiteralPath "+quote(runDir)+" -Filter 'request-*.json' -File | Sort-Object Name | ForEach-Object { Get-Content -Raw -LiteralPath $_.FullName }) | ConvertTo-Json -Compress }",max_output_tokens:16000});
    const output=r.output.trim();if(!output){await new Promise(resolve=>setTimeout(resolve,100));continue;}
    const parsed=JSON.parse(output),data=typeof parsed==='string'?JSON.parse(parsed):Array.isArray(parsed)?parsed.map(packet=>typeof packet==='string'?JSON.parse(packet):packet):parsed;if(!Array.isArray(data)&&Object.prototype.hasOwnProperty.call(data,'ok')){
      if(start.session_id)await tools.write_stdin({session_id:start.session_id,chars:'',yield_time_ms:1000,max_output_tokens:100});
      return data;
    }
    const pending=(Array.isArray(data)?data:[data]).filter(packet=>packet&&!handled.has(packet.id));if(!pending.length){await new Promise(resolve=>setTimeout(resolve,100));continue;}
    deadline=Date.now()+660000;
    const reads=pending.filter(packet=>!packet.tool.endsWith('__raw_write')&&!packet.tool.endsWith('__bling_send_invoice'));
    await Promise.all(reads.map(handle));
    for(const packet of pending)if(!reads.includes(packet))await handle(packet);
  }
  throw Error('coordenacao_expirada_reconciliar_estado');
}
if(typeof module!=='undefined')module.exports={dispatchBling};
