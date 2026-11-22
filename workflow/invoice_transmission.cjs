'use strict';
const fs=require('node:fs'),path=require('node:path');
const {atomic}=require('./adapters.cjs');
const {localTime}=require('./automatic.cjs');
const {blockedChildItem}=require('./engine.cjs');

// Uses the order executor's lock; sending an existing invoice never edits an order or creates a new invoice.
async function transmitDailyInvoices({api,repository,config,directory,clock=()=>Date.now()}){
 const policy=config.invoice_transmission,local=localTime(clock());
 if(!policy?.enabled||local.date<policy.start_date||local.minute<Number(policy.daily_time.slice(0,2))*60+Number(policy.daily_time.slice(3)))return {status:'not_due',invoices:[]};
 const file=path.join(directory,'state','invoice_transmission.json');
 await repository.acquire(config.account_id);
 try{
  const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{account_id:config.account_id,invoices:{}};
  if(state.account_id!==config.account_id)throw Error('historico_de_notas_de_outra_conta');
  const last=state.last_result;
  if(state.last_attempt_date===local.date&&last?.date===local.date&&last.status==='completed'&&!last.backlog_remaining)return {status:'already_checked',invoices:[]};
  state.last_attempt_date=local.date;atomic(file,state);
  const result={status:'completed',date:local.date,invoices:[],backlog_remaining:0};
  try{
   await api.assertWriteAccount(config);
   const rows=await api.listPendingInvoices(config);
   const ignored=new Set(policy.ignored_ids.map(String));
   const candidates=new Map(rows.filter(r=>!ignored.has(String(r.id))).map(r=>[String(r.id),r]));
   // A previous timeout is reconciled by reading, never by sending again on the next day.
   for(const [id,r] of Object.entries(state.invoices))if(r.attempted_at&&['send_uncertain','awaiting_authorization'].includes(r.status)&&!ignored.has(id))candidates.set(id,{id:Number(id),numero:r.number});
   const remaining=[...candidates.values()].filter(row=>state.invoices[row.id]?.checked_on!==local.date);
   // Let fresh notes advance if a detail read keeps failing on this date.
   remaining.sort((a,b)=>Number(state.invoices[a.id]?.read_failed_on===local.date)-Number(state.invoices[b.id]?.read_failed_on===local.date));
   const selected=remaining.slice(0,policy.max_invoices_per_run);
   result.backlog_remaining=remaining.length-selected.length;
   for(const row of selected){
    const id=String(row.id),previous=state.invoices[id];
    let record={number:row.numero,status:'read_failed'};
    let reading=false;
    const readInvoice=async()=>{
     reading=true;
     const invoice=await api.getInvoice(row.id,config);
     reading=false;
     return invoice;
    };
    try{
     const current=await readInvoice();
     if(current.id!==row.id||String(current.numero)!==String(row.numero)||current.tipo!==1)throw Error('identidade_nota_divergente');
     if(current.situacao===5)record={...previous,number:row.numero,status:'authorized'};
     else if(previous?.attempted_at||previous?.status==='authorized')record={...previous,status:[3,8,10].includes(current.situacao)?'awaiting_authorization':'send_uncertain'};
     else if(current.situacao!==1)record={number:row.numero,status:'not_pending',situation:current.situacao};
     else if(!/^\d{4}-\d{2}-\d{2}/.test(current.dataEmissao||'')||current.dataEmissao.slice(0,10)<policy.start_date)throw Error('nota_fora_do_periodo');
     else if(!Array.isArray(current.itens)||!current.itens.length)throw Error('itens_nota_ausentes');
     else if(current.itens.some(blockedChildItem))record={number:row.numero,status:'blocked',reason:'rn_infantil_nao_autorizado'};
     else{
      record={number:row.numero,status:'send_uncertain',attempted_at:new Date(clock()).toISOString()};
      state.invoices[id]=record;atomic(file,state);
      let sendError;
      try{await api.sendInvoice(row.id,config);}catch(e){sendError=e.message;}
      const after=await readInvoice();
      if(after.id!==row.id||String(after.numero)!==String(row.numero)||after.tipo!==1)throw Error('identidade_nota_divergente');
      record={...record,status:after.situacao===5?'authorized':[3,8,10].includes(after.situacao)?'awaiting_authorization':'send_uncertain',situation:after.situacao};
      if(sendError)record.send_error=sendError;
     }
    }catch(e){record={...(state.invoices[id]||previous||record),reason:e.message};}
    if(reading){
     record.read_failed_on=local.date;
     result.backlog_remaining++;
    }else{
     record.checked_on=local.date;
     delete record.read_failed_on;
    }
    state.invoices[id]=record;atomic(file,state);
    result.invoices.push({id:row.id,...record});
   }
   if(result.backlog_remaining)result.status='partial';
  }catch(e){result.status='failed';result.error=e.message;}
  state.last_result=result;atomic(file,state);return result;
 }finally{await repository.release();}
}
module.exports={transmitDailyInvoices};
