'use strict';
const fs=require('node:fs');const path=require('node:path');
const {runBatch,reconcilePending}=require('./engine.cjs');const {FileRepository,mcpAdapter,atomic}=require('./adapters.cjs');
const {runAutomatic}=require('./automatic.cjs');
const {dueSlot,pendingSlots,scheduleDelayMinutes}=require('./schedule.cjs');
const {createLedger,executiveSummary}=require('./ledger.cjs');
const {transmitDailyInvoices}=require('./invoice_transmission.cjs');
// The host injects its authenticated MCP tools. Never copy account tokens into files or prompts.
async function executeConnected({numbers,tools,directory=__dirname,apply=false,reconcile=false,force=false,supervised=false,automatic=false,scheduled=false,invoiceOnly=false,recoverUncertain=false}){
  if(recoverUncertain&&(!Array.isArray(numbers)||numbers.some(n=>!new Map().has(n))||!apply||!supervised||automatic||scheduled))throw Error('recuperacao_nao_autorizada');
  if(invoiceOnly){
    const config=JSON.parse(fs.readFileSync(path.join(directory,'config.json'),'utf8'));
    const api=mcpAdapter(tools),repository=new FileRepository(path.join(directory,'state'));
    const invoice_transmission=await transmitDailyInvoices({api,repository,config,directory});
    return {mode:'invoice-check',invoice_transmission,api_calls:api.metrics};
  }
  const scheduleFile=path.join(directory,'state','schedule.json');
  const scheduleState=scheduled&&fs.existsSync(scheduleFile)?JSON.parse(fs.readFileSync(scheduleFile,'utf8')):{};
  const slot=scheduled?dueSlot(scheduleState):null;
  if(scheduled&&!slot)return {mode:'scheduled-apply',status:'not_due',orders:[],api_calls:[],reads:0,writes:0};
  if(scheduled){automatic=true;apply=true;}
  const config=JSON.parse(fs.readFileSync(path.join(directory,'config.json'),'utf8'));
  const catalog=JSON.parse(fs.readFileSync(path.join(directory,'catalog.json'),'utf8'));
  const api=mcpAdapter(tools),repository=new FileRepository(path.join(directory,'state'));
  let result;const ledger=createLedger(directory,{mode:scheduled?'scheduled-apply':automatic?'auto-apply':reconcile?'reconcile':apply?'apply':'plan',slot});
  const queueFile=path.join(directory,'state','automatic_queue.json');
  let invoiceTransmission;
  try{
    if(scheduled){
      try{invoiceTransmission=await transmitDailyInvoices({api,repository,config,directory});}
      catch(e){invoiceTransmission={status:'failed',error:e.message,invoices:[]};}
      ledger.event('daily_invoice_transmission',invoiceTransmission);
    }
    result=automatic?await runAutomatic({api,repository,catalog,config,tools,apply,
    loadQueue:async()=>fs.existsSync(queueFile)?JSON.parse(fs.readFileSync(queueFile,'utf8')):{account_id:config.account_id,orders:{}},saveQueue:async q=>atomic(queueFile,q),ledger})
    :reconcile?{mode:'reconcile',orders:await reconcilePending({api,repository,catalog,config,numbers})}
    :await runBatch({numbers,api,repository,catalog,config,apply,force,supervised,allowPendingOtherOrders:supervised,recoverUncertain});}
  catch(e){ledger.finish(null,e);atomic(path.join(directory,'last_error.json'),{at:new Date().toISOString(),error:e.message,run_id:ledger.record.run_id,api_calls:api.metrics});throw e;}
  if(automatic&&apply){
    const pending=Object.values((await repository.load()).orders||{})
      .filter(o=>['sent','uncertain','invoice_sending','invoice_uncertain'].includes(o.status))
      .map(o=>o.number);
    if(pending.length){
      try{
        const queue=JSON.parse(fs.readFileSync(queueFile,'utf8'));
        queue.reconciliation_review||={};
        const now=Date.now();
        const due=pending.filter(n=>now>=Number(queue.reconciliation_review[String(n)]?.retry_after||0))
          .slice(0,Math.max(1,Number(config.automatic?.max_reconciliations_per_run)||10));
        if(due.length){
          const checked=await reconcilePending({api,repository,catalog,config,numbers:due});
          for(let outcome of checked){
            const maxWrites=Math.max(2,Number(config.automatic?.max_remote_writes_per_run)||120);
            const writeBudget=maxWrites-api.metrics.filter(call=>call.write).length;
            if(outcome.status==='confirmed'&&writeBudget>0){
              const resumed=await runBatch({numbers:[outcome.number],api,repository,catalog,config,apply:true,supervised:true,allowPendingOtherOrders:true});
              if(resumed.orders[0])outcome=resumed.orders[0];
            }
            if(['confirmed','invoiced','external_invoiced','manual_hold'].includes(outcome.status)){
              const index=result.orders.findIndex(o=>o.number===outcome.number);
              if(index>=0)result.orders[index]=outcome;
              delete queue.reconciliation_review[String(outcome.number)];
            }else queue.reconciliation_review[String(outcome.number)]={retry_after:now+3600000};
          }
          atomic(queueFile,queue);
          ledger.event('uncertain_reconciliation',{checked:checked.map(o=>({number:o.number,status:o.status}))});
        }
      }catch(e){ledger.event('uncertain_reconciliation_failed',{error:e.message});}
    }
  }
  if(invoiceTransmission)result.invoice_transmission=invoiceTransmission;
  result.api_calls=api.metrics;result.reads=api.metrics.filter(m=>!m.write).length;result.writes=api.metrics.filter(m=>m.write).length;
  const pending=scheduled?pendingSlots(scheduleState):[];
  result.metrics={...(result.metrics||{}),missed_slots_recovered:scheduled?Math.max(0,pending.length-1):0,schedule_delay_minutes:scheduled?scheduleDelayMinutes(slot):null};
  result.executive_summary=executiveSummary(result,api.metrics,result.metrics);result.run_id=ledger.record.run_id;ledger.finish(result);
  atomic(path.join(directory,'last_run.json'),result);
  atomic(path.join(directory,'last_summary.json'),{run_id:result.run_id,finished_at:result.finished_at||new Date().toISOString(),...result.executive_summary});
  if(scheduled)atomic(scheduleFile,{last_completed_slot:slot,completed_at:new Date().toISOString()});
  return result;
}
module.exports={executeConnected};
