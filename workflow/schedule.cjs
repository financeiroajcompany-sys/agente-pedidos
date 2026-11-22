'use strict';
const {localTime}=require('./automatic.cjs');
const times=["06:30","07:00","07:30","08:00","08:30","09:00","09:30","10:00","10:30","11:00","11:30","12:00","12:30","12:55","14:00","15:00","16:00"];
function dueSlot(state,now=Date.now()){
 const local=localTime(now);
 const slots=times.filter(t=>Number(t.slice(0,2))*60+Number(t.slice(3))<=local.minute);
 let latest=slots.length?local.date+'T'+slots.at(-1):null;
 return latest&&(!state?.last_completed_slot||latest>state.last_completed_slot)?latest:null;
}
function pendingSlots(state,now=Date.now()){
 const latest=dueSlot(state,now);if(!latest)return [];
 const local=localTime(now),days=[];const start=state?.last_completed_slot?.slice(0,10)||local.date;
 for(let d=start;;d=new Date(Date.parse(d+'T12:00:00Z')+86400000).toISOString().slice(0,10)){days.push(d);if(d===local.date)break;if(days.length>=8)break;}
 return days.flatMap(d=>times.map(t=>d+'T'+t)).filter(s=>(!state?.last_completed_slot||s>state.last_completed_slot)&&s<=latest);
}
function scheduleDelayMinutes(slot,now=Date.now()){
 if(!slot)return null;const local=localTime(now),slotDate=slot.slice(0,10),slotMinute=Number(slot.slice(11,13))*60+Number(slot.slice(14));
 return Math.max(0,Math.round((Date.parse(local.date+'T12:00:00Z')-Date.parse(slotDate+'T12:00:00Z'))/60000+local.minute-slotMinute));
}
module.exports={dueSlot,pendingSlots,scheduleDelayMinutes,times};
if(require.main===module){const fs=require('node:fs'),path=require('node:path');const file=path.join(__dirname,'state','schedule.json');console.log(JSON.stringify({due_slot:dueSlot(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{})}));}
