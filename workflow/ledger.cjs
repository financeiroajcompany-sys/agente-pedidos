'use strict';
const path=require('node:path');const crypto=require('node:crypto');const {atomic}=require('./adapters.cjs');
function createLedger(directory,{mode,slot=null,clock=()=>Date.now()}={}){
 const started=clock();const record={version:1,run_id:`${new Date(started).toISOString().replace(/[:.]/g,'-')}-${crypto.randomUUID().slice(0,8)}`,
  mode,scheduled_slot:slot,started_at:new Date(started).toISOString(),status:'running',events:[],orders:[]};
 const file=path.join(directory,'state','ledger',record.run_id+'.json');
 const save=()=>atomic(file,record);save();
 // Keep the hot path cheap: events stay in memory and are flushed once at the end.
 // Per-order crash safety remains in FileRepository's transactional state.
 return {record,file,event(type,data={}){record.events.push({at:new Date(clock()).toISOString(),type,...data});},
  order(order,calls=[],elapsed_ms=0){record.orders.push({...order,elapsed_ms,stages:calls.map(c=>({operation:c.op,elapsed_ms:c.ms,ok:c.ok}))});},
  finish(result,error=null){record.finished_at=new Date(clock()).toISOString();record.elapsed_ms=Math.max(0,clock()-started);
   record.status=error?'failed':['failed','partial'].includes(result?.invoice_transmission?.status)||result?.invoice_transmission?.invoices?.some(i=>i.status!=='authorized'&&i.status!=='not_pending')||result?.orders?.some(o=>/uncertain/.test(o.status))?'attention_required':result?.circuit_breaker?.triggered?'limited':'completed';
   record.error=error?.message||null;record.metrics=result?.metrics||null;record.executive_summary=result?.executive_summary||null;save();return record;}};
}
function executiveSummary(result,apiMetrics=[],extra={}){
 const orders=result.orders||[],byReason={};for(const o of orders)if(o.reason)byReason[o.reason]=(byReason[o.reason]||0)+1;
 const completed=orders.filter(o=>['invoiced','already_invoiced','confirmed','already_confirmed','no_change'].includes(o.status)).length;
 const uncertain=orders.filter(o=>/uncertain/.test(o.status)).length;
 return {processed:orders.length,completed,blocked_or_deferred:orders.length-completed-uncertain,uncertain,
  blocked_by_reason:byReason,reads:apiMetrics.filter(m=>!m.write).length,writes:apiMetrics.filter(m=>m.write).length,
  ...(result.invoice_transmission?{invoice_transmission:result.invoice_transmission}:{}),
  backlog_remaining:result.metrics?.backlog_remaining??0,cutoff_due:result.metrics?.due_by_cutoff??null,
  next_day_shipping:result.shipping_next_day?.length??0,missed_slots_recovered:extra.missed_slots_recovered??0,
  schedule_delay_minutes:extra.schedule_delay_minutes??null,
  tokens:{input:null,output:null,total:null,source:'unavailable_in_local_executor'},
  credits:{total:null,source:'unavailable_in_local_executor'}};
}
module.exports={createLedger,executiveSummary};
