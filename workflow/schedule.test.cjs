'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {dueSlot,pendingSlots,scheduleDelayMinutes,times}=require('./schedule.cjs');
test('only the seventeen approved Sao Paulo slots are eligible',()=>{
 assert.deepEqual(times,["06:30","07:00","07:30","08:00","08:30","09:00","09:30","10:00","10:30","11:00","11:30","12:00","12:30","12:55","14:00","15:00","16:00"]);
 assert.equal(dueSlot({},Date.parse('2026-09-14T09:29:00Z')),null);
 for(const slot of times){
  const date='2026-09-14';
  const now=Date.parse(date+'T'+slot+':00-03:00');
  assert.equal(dueSlot({},now),date+'T'+slot);
  assert.equal(dueSlot({last_completed_slot:date+'T'+slot},now),null);
 }
 assert.equal(dueSlot({last_completed_slot:'2026-09-14T12:30'},Date.parse('2026-09-14T15:50:00Z')),null);
 assert.equal(dueSlot({last_completed_slot:'2026-09-14T12:50'},Date.parse('2026-09-14T15:55:00Z')),'2026-09-14T12:55');
});
test('schedule reports consolidated missed rounds and recovery delay',()=>{
 const now=Date.parse('2026-09-14T18:20:00Z');
 assert.deepEqual(pendingSlots({last_completed_slot:'2026-09-14T12:55'},now),['2026-09-14T14:00','2026-09-14T15:00']);
 assert.equal(scheduleDelayMinutes('2026-09-14T15:00',now),20);
 assert.equal(dueSlot({last_completed_slot:'2026-09-14T16:00'},Date.parse('2026-09-15T08:00:00Z')),null);
});
test('manual automatic round ignores completed schedule and uses mock tools',async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {executeConnected}=require('./runner.cjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bling-manual-'));
 try{
  fs.mkdirSync(path.join(dir,'state'));
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(require('./config.json')));
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify(require('./catalog.json')));
  const schedule=path.join(dir,'state','schedule.json');
  const state=JSON.stringify({last_completed_slot:'9999-12-31T16:00'});
  fs.writeFileSync(schedule,state);
  let reads=0;
  const tools={async mcp__marketplace_connect__bling_orders(){reads++;return {structuredContent:{data:[]}};}};
  const result=await executeConnected({automatic:true,apply:true,directory:dir,tools});
  assert.equal(result.mode,'auto-apply');
  assert.equal(reads,1);
  assert.equal(result.writes,0);
  assert.equal(fs.readFileSync(schedule,'utf8'),state);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('no due schedule makes zero connector calls',async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {executeConnected}=require('./runner.cjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bling-schedule-'));
 try{fs.mkdirSync(path.join(dir,'state'));fs.writeFileSync(path.join(dir,'state','schedule.json'),JSON.stringify({last_completed_slot:'9999-12-31T16:00'}));
 const result=await executeConnected({scheduled:true,directory:dir,tools:{}});assert.equal(result.status,'not_due');assert.equal(result.reads,0);assert.equal(result.writes,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('scheduled round advances while an uncertain order remains isolated',async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {executeConnected}=require('./runner.cjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bling-schedule-uncertain-'));
 const originalNow=Date.now;
 try{
  const config={...require('./config.json'),invoice_transmission:{enabled:false}};
  Date.now=()=>Date.parse('2026-11-22T15:55:00Z');
  const slot=dueSlot({}),previous=slot.slice(0,10)+'T12:00';
  fs.mkdirSync(path.join(dir,'state'));
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(config));
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify(require('./catalog.json')));
  fs.writeFileSync(path.join(dir,'state','schedule.json'),JSON.stringify({last_completed_slot:previous}));
  fs.writeFileSync(path.join(dir,'state','state.json'),JSON.stringify({account_id:config.account_id,account_validation:{account_id:config.account_id,valid_until:Date.now()+600000},orders:{1:{number:1,status:'uncertain',original:{id:1,numero:1}}}}));
  let reconciliationReads=0;
  const tools={
   async mcp__marketplace_connect__bling_orders(){return {structuredContent:{data:[]}};},
   async mcp__marketplace_connect__bling_get_order(){reconciliationReads++;return {structuredContent:{data:{id:1,numero:1,notaFiscal:{id:0}}}};}
  };
  const result=await executeConnected({scheduled:true,directory:dir,tools});
  assert.equal(result.orders.length,0);
  assert.equal(reconciliationReads,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state','schedule.json'),'utf8')).last_completed_slot,slot);
  assert.equal(dueSlot(JSON.parse(fs.readFileSync(path.join(dir,'state','schedule.json'),'utf8'))),null);
 }finally{Date.now=originalNow;fs.rmSync(dir,{recursive:true,force:true});}
});
