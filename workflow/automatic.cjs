'use strict';
const {runBatch}=require('./engine.cjs');
const {reviewOrder}=require('./marketplace_review.cjs');
function localTime(ms){
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(ms)).map(x=>[x.type,x.value]));
 return {date:`${p.year}-${p.month}-${p.day}`,minute:Number(p.hour)*60+Number(p.minute)};
}
function observe(queue,rows,now){
 for(const row of rows){
  const old=queue.orders[String(row.id)];
  if(old&&old.number!==row.numero)throw Error('identidade_fila_divergente');
  const firstSeen=old?.first_seen_at??new Date(now).toISOString();
  const local=localTime(Date.parse(firstSeen));
  const dueDate=local.minute<=13*60+30?local.date:
   new Date(Date.parse(local.date+'T00:00:00Z')+86400000).toISOString().slice(0,10);
  queue.orders[String(row.id)]={...old,number:row.numero,first_seen_at:firstSeen,due_date:dueDate};
 }
}
async function runAutomatic({api,repository,catalog,config,tools,loadQueue,saveQueue,apply=false,clock=()=>Date.now(),ledger}){
 await repository.acquire(config.account_id);
 try{
  const saved=await repository.load();
  const queue=await loadQueue();
  if(queue.account_id!==config.account_id)throw Error('fila_de_outra_conta');
  const knownBefore=new Set(Object.keys(queue.orders));
  const rows=await api.listOpenOrders(config,async page=>{observe(queue,page,clock());await saveQueue(queue);});
  const ordered=rows.sort((a,b)=>queue.orders[String(a.id)].first_seen_at.localeCompare(queue.orders[String(b.id)].first_seen_at)||a.numero-b.numero);
  const parked=[],ready=[];
  for(const row of ordered){
   const record=saved.orders?.[String(row.id)];
   const status=record?.number===row.numero?record.status:null;
   if(['sent','uncertain','invoice_sending','invoice_uncertain'].includes(status))parked.push({number:row.numero,status:'unchanged',reason:'gravacao_pendente'});
   else if(status==='manual_hold')parked.push({number:row.numero,status:'unchanged',reason:'manual_hold'});
   else if(status==='external_invoiced')parked.push({number:row.numero,status:'unchanged',reason:'faturado_fora_do_plano'});
   else if(status==='invoiced')parked.push({number:row.numero,status:'already_invoiced'});
   else if(status==='deferred'&&record.rules_version===config.version&&clock()<record.retry_after)
    parked.push({number:row.numero,status:'deferred',reason:record.reason,retry_after:new Date(record.retry_after).toISOString()});
   else ready.push(row);
  }
  // Give new orders a chance before rechecking older deferred orders.
  ready.sort((a,b)=>Number(saved.orders?.[String(a.id)]?.status==='deferred')-Number(saved.orders?.[String(b.id)]?.status==='deferred')||
   queue.orders[String(a.id)].first_seen_at.localeCompare(queue.orders[String(b.id)].first_seen_at)||a.numero-b.numero);
  const maxOrders=Math.max(1,Number(config.automatic?.max_orders_per_run)||60);
  const maxWrites=Math.max(2,Number(config.automatic?.max_remote_writes_per_run)||120);
  const selected=ready.slice(0,Math.min(maxOrders,Math.floor(maxWrites/2)));
  const shippingDate=localTime(clock()).date;
  const shippingNextDay=ordered.map(row=>queue.orders[String(row.id)]).filter(order=>order.due_date>shippingDate)
   .map(({number,due_date})=>({number,due_date}));
  const result={mode:apply?'auto-apply':'auto-plan',orders:[],discovered:rows.length,
   deferred_until_next_day:[],shipping_next_day:shippingNextDay,started_at:new Date(clock()).toISOString(),
   metrics:{newly_discovered:rows.filter(r=>!knownBefore.has(String(r.id))).length,ready_at_start:ready.length,parked_at_start:parked.length,
    due_by_cutoff:ready.filter(row=>queue.orders[String(row.id)].due_date<=shippingDate).length,selected_this_run:selected.length,
    backlog_remaining:Math.max(0,ready.length-selected.length)},
   circuit_breaker:{triggered:selected.length<ready.length,reason:selected.length<ready.length?'run_limit_reached':null,
    max_orders_per_run:maxOrders,max_remote_writes_per_run:maxWrites}};
  ledger?.event('discovery_completed',{discovered:rows.length,...result.metrics});
  // Keep the real repository lock for discovery and the entire sequential run.
  const locked=new Proxy(repository,{get:(target,key)=>key==='acquire'||key==='release'?async()=>{}:typeof target[key]==='function'?target[key].bind(target):target[key]});
  let invoiceAttempted=false;
  if(selected.length){
   const orderStarted=clock();
   for(const row of selected)ledger?.event('order_started',{number:row.numero});
   const part=await runBatch({numbers:selected.map(row=>row.numero),discoveredRows:selected,api,repository:locked,catalog,config,apply,supervised:true,allowPendingOtherOrders:true,clock});
   result.orders.push(...part.orders);
   invoiceAttempted=part.calls.some(call=>call.op==='emit_invoice');
   ledger?.event('read_preparation_batch',{numbers:selected.map(row=>row.numero),calls:part.calls});
   for(const order of part.orders)ledger?.order(order,[],Math.max(0,clock()-orderStarted));
  }
  // Review identification gaps after the normal batch; connector failures never stop ready orders.
  if(apply&&tools&&!invoiceAttempted){
   queue.marketplace_review||={};
   for(let i=0;i<result.orders.length;i++){
    const outcome=result.orders[i];
    if(!['modelo_nao_identificado','cor_tamanho_ausentes'].includes(outcome.reason))continue;
    const row=selected[i],record=(await repository.load()).orders?.[String(row.id)],original=record?.original;
    if(!original||record.status!=='deferred')continue;
    const key=JSON.stringify([original.id,original.numeroLoja,original.loja?.id,original.itens?.map(x=>[x.codigo,x.descricao,x.produto?.id])]);
    const cached=queue.marketplace_review[String(row.id)];
    if(cached?.key===key&&!cached.identification&&clock()<cached.retry_after)continue;
    let found=cached?.key===key?cached.identification:null;
    if(!found){
     const measured=new Proxy(tools,{get:(target,name)=>async args=>{
      const started=clock();let ok=false,response;
      try{response=await target[name](args);ok=!response?.isError;return response;}
      finally{api.metrics?.push({operation:String(name).replace(/^mcp__codex_apps__/,''),write:false,attempt:1,ms:clock()-started,ok,bytes:response?JSON.stringify(response.structuredContent??response).length:0});}
     }});
     try{found=await reviewOrder(original,{tools:measured,catalog,config});}
     catch(e){ledger?.event('marketplace_review_failed',{number:row.numero,error:e.message});}
     queue.marketplace_review[String(row.id)]={key,identification:found,retry_after:clock()+3600000};
     await saveQueue(queue);
    }
    if(!found)continue;
    const reviewConfig={...config,order_item_identifications:{...config.order_item_identifications,...found}};
    try{
     const started=clock();
     const part=await runBatch({numbers:[row.numero],discoveredRows:[row],api,repository:locked,catalog,config:reviewConfig,
      apply,supervised:true,allowPendingOtherOrders:true,force:true,clock});
     if(part.orders[0]){result.orders[i]=part.orders[0];ledger?.order(part.orders[0],part.calls,Math.max(0,clock()-started));}
     if(part.calls.some(call=>call.op==='emit_invoice'))break;
    }catch(e){ledger?.event('marketplace_review_failed',{number:row.numero,error:e.message});}
   }
  }
  result.orders.push(...parked);
  const orderPosition=new Map(ordered.map((row,index)=>[row.numero,index]));
  result.orders.sort((a,b)=>(orderPosition.get(a.number)??Infinity)-(orderPosition.get(b.number)??Infinity));
  result.finished_at=new Date(clock()).toISOString();return result;
 }finally{await repository.release();}
}
module.exports={runAutomatic,localTime,observe};
