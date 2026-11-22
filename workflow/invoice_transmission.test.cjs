'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {transmitDailyInvoices}=require('./invoice_transmission.cjs');
const {mcpAdapter,FileRepository}=require('./adapters.cjs');
const {executeConnected}=require('./runner.cjs');
const configured=require('./config.json');
const clone=x=>structuredClone(x),noon=Date.parse('2026-11-04T15:50:00Z');
function setup(t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'bling-invoice-test-'));
 assert.ok(directory.startsWith(path.resolve(os.tmpdir())+path.sep));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const config=clone(configured),calls=[],records=new Map(),rows=[];
 const api={async assertWriteAccount(){calls.push('account');},async listPendingInvoices(){calls.push('list');return clone(rows);},
  async getInvoice(id){calls.push('get:'+id);return clone(records.get(id));},async sendInvoice(id){calls.push('send:'+id);records.get(id).situacao=5;}};
 const repository=new FileRepository(path.join(directory,'state'));
 const run=(now=noon)=>transmitDailyInvoices({api,repository,config,directory,clock:()=>now});
 const add=(id=1,patch={})=>{const row={id,numero:String(id),tipo:1,situacao:1,dataEmissao:'2026-11-04 08:00:00',itens:[{codigo:'ADULTO-44',descricao:'Adulto',quantidade:1}],...patch};records.set(id,row);rows.push(row);return row;};
 return {directory,config,calls,records,rows,api,repository,run,add};
}

test('daily check uses Sao Paulo 12:50 and performs no remote calls outside its daily slot',async t=>{
 const s=setup(t);
 assert.equal((await s.run(noon-60000)).status,'not_due');assert.deepEqual(s.calls,[]);
 assert.equal((await s.run()).status,'completed');assert.deepEqual(s.calls,['account','list']);
 assert.equal((await s.run(noon+20*60000)).status,'already_checked');assert.deepEqual(s.calls,['account','list']);
 await s.run(noon+86400000);assert.deepEqual(s.calls,['account','list','account','list']);
});
test('interrupted daily check resumes without resending an invoice with recorded intent',async t=>{
 const s=setup(t);s.add(1);s.add(2);
 const file=path.join(s.directory,'state','invoice_transmission.json');
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,JSON.stringify({account_id:s.config.account_id,last_attempt_date:'2026-11-05',last_result:{status:'completed',date:'2026-11-04',invoices:[]},invoices:{'1':{number:'1',status:'send_uncertain',attempted_at:'2026-11-05T15:50:00.000Z'}}}));
 const result=await s.run(noon+86400000);
 assert.equal(result.status,'completed');
 assert.deepEqual(result.invoices.map(i=>i.status),['send_uncertain','authorized']);
 assert.deepEqual(s.calls.filter(x=>x.startsWith('send:')),['send:2']);
 assert.equal((await s.run(noon+86400000+60000)).status,'already_checked');
 assert.deepEqual(s.calls.filter(x=>x.startsWith('send:')),['send:2']);
});
test('ignored historical invoices never receive detail or send requests; mixed Infantil blocks the whole invoice',async t=>{
 const s=setup(t);for(const id of s.config.invoice_transmission.ignored_ids)s.add(id);
 s.add(1,{itens:[{codigo:'ADULTO'},{descricao:'Bombacha Infantil'}]});s.add(2,{itens:[{codigo:'SKU-RN'}]});s.add(3);
 const r=await s.run();assert.equal(r.invoices.length,3);
 assert.deepEqual(s.calls,['account','list','get:1','get:2','get:3','send:3','get:3']);
 assert.deepEqual(r.invoices.map(i=>i.status),['blocked','blocked','authorized']);
});
test('existing invoice is read, sent once and confirmed, with no order, product or stock mutation',async t=>{
 const s=setup(t);s.add();const result=await s.run();assert.equal(result.invoices[0].status,'authorized');
 assert.deepEqual(s.calls,['account','list','get:1','send:1','get:1']);
 const state=JSON.parse(fs.readFileSync(path.join(s.directory,'state','invoice_transmission.json')));
 assert.equal(state.invoices['1'].status,'authorized');assert.ok(state.invoices['1'].attempted_at);
});
test('timeout after send persists intent before writing and never resends on later days',async t=>{
 const s=setup(t);s.add();s.api.sendInvoice=async id=>{s.calls.push('send:'+id);
  const state=JSON.parse(fs.readFileSync(path.join(s.directory,'state','invoice_transmission.json')));
  assert.ok(state.invoices[String(id)].attempted_at);throw Error('timeout');};
 assert.equal((await s.run()).invoices[0].status,'send_uncertain');
 assert.equal((await s.run(noon+86400000)).invoices[0].status,'send_uncertain');
 assert.equal(s.calls.filter(x=>x==='send:1').length,1);
 s.records.get(1).situacao=5;s.rows.length=0;
 assert.equal((await s.run(noon+2*86400000)).invoices[0].status,'authorized');
 assert.equal(s.calls.filter(x=>x==='send:1').length,1);
 s.records.get(1).situacao=1;s.rows.push(s.records.get(1));
 assert.equal((await s.run(noon+3*86400000)).invoices[0].status,'send_uncertain');
 assert.equal(s.calls.filter(x=>x==='send:1').length,1);
});
test('uncertain invoice is isolated while the next pending invoice is sent',async t=>{
 const s=setup(t);s.add(1);s.add(2);
 s.api.sendInvoice=async id=>{s.calls.push('send:'+id);if(id===1)throw Error('timeout');s.records.get(id).situacao=5;};
 const first=await s.run();
 assert.deepEqual(first.invoices.map(i=>i.status),['send_uncertain','authorized']);
 assert.deepEqual(s.calls.filter(x=>x.startsWith('send:')),['send:1','send:2']);
 const second=await s.run(noon+86400000);
 assert.equal(second.invoices[0].status,'send_uncertain');
 assert.deepEqual(s.calls.filter(x=>x.startsWith('send:')),['send:1','send:2']);
});
test('crash after successful send is recovered by read even if the pending list no longer contains the invoice',async t=>{
 const s=setup(t);s.add();const originalRead=s.api.getInvoice;let reads=0;
 s.api.getInvoice=async id=>{if(++reads===2)throw Error('confirmation_failed');return originalRead(id);};
 assert.equal((await s.run()).invoices[0].status,'send_uncertain');
 s.rows.length=0;s.api.getInvoice=originalRead;
 assert.equal((await s.run(noon+86400000)).invoices[0].status,'authorized');
 assert.equal(s.calls.filter(x=>x==='send:1').length,1);
});
test('wrong identity, incoming invoice, old date, changed status and missing items cannot be transmitted',async t=>{
 const s=setup(t);s.add(1);s.records.set(1,{...s.records.get(1),id:9});
 s.add(2,{tipo:0});s.add(3,{dataEmissao:'2026-01-23 12:00:00'});s.add(4,{situacao:5});s.add(5,{itens:[]});
 const r=await s.run();assert.equal(r.invoices[0].reason,'identidade_nota_divergente');
 assert.equal(r.invoices[3].status,'authorized');assert.ok(!s.calls.some(x=>x.startsWith('send:')));
});
test('failed listing retries later the same day; unrelated order lock and account history cannot be bypassed',async t=>{
 const s=setup(t);s.api.listPendingInvoices=async()=>{s.calls.push('list');throw Error('offline');};
 assert.equal((await s.run()).status,'failed');await s.run();assert.deepEqual(s.calls,['account','list','account','list']);
 await s.repository.acquire(s.config.account_id);
 await assert.rejects(s.run(noon+86400000),/lock/);await s.repository.release();
 const file=path.join(s.directory,'state','invoice_transmission.json');
 fs.writeFileSync(file,JSON.stringify({account_id:'another',invoices:{}}));
 await assert.rejects(s.run(noon+86400000),/outra_conta/);
});
test('ambiguous account blocks the list and configured per-run cap exposes backlog',async t=>{
 const s=setup(t);s.api.assertWriteAccount=async()=>{throw Error('rota_de_conta_ambigua');};
 assert.equal((await s.run()).error,'rota_de_conta_ambigua');assert.deepEqual(s.calls,[]);
 s.api.assertWriteAccount=async()=>{};s.config.invoice_transmission.max_invoices_per_run=1;s.add(1);s.add(2);
 const result=await s.run(noon+86400000);assert.equal(result.backlog_remaining,1);assert.equal(result.invoices.length,1);
});
test('pending invoice adapter filters server-side by outgoing, pending and start date and completes pagination',async()=>{
 const calls=[];const api=mcpAdapter({async mcp__marketplace_connect__raw_read(args){calls.push(args);
  const page=new URL('https://local.invalid'+args.path).searchParams.get('pagina');
  return {structuredContent:{data:page==='1'?Array.from({length:100},(_,i)=>({id:i+1,numero:String(i+1),tipo:1,situacao:1})):[]}};
 }},{sleep:async()=>{}});
 assert.equal((await api.listPendingInvoices(configured)).length,100);assert.equal(calls.length,2);
 const query=new URL('https://local.invalid'+calls[0].path).searchParams;
 assert.equal(query.get('tipo'),'1');assert.equal(query.get('situacao'),'1');assert.equal(query.get('dataEmissaoInicial'),'2026-11-04 00:00:00');
 assert.equal(calls[0].method,'GET');assert.equal(calls[0].marketplace,'bling');
 await assert.rejects(api.listPendingInvoices({...configured,invoice_transmission:{...configured.invoice_transmission,max_list_pages:1}}),/paginacao_notas_incompleta/);
});
test('send adapter never retries a transient write failure',async()=>{
 let sends=0;const api=mcpAdapter({async mcp__marketplace_connect__bling_send_invoice(){sends++;return {structuredContent:{status:503,error:{message:'offline'}}};}},{sleep:async()=>{}});
 await assert.rejects(api.sendInvoice(1,configured),/offline/);assert.equal(sends,1);assert.equal(api.metrics[0].write,true);
});
test('scheduled runner reuses the daily check without running it in manual order mode',async t=>{
 const s=setup(t);t.mock.method(Date,'now',()=>noon);
 fs.writeFileSync(path.join(s.directory,'config.json'),JSON.stringify(s.config));
 fs.writeFileSync(path.join(s.directory,'catalog.json'),JSON.stringify({account_id:s.config.account_id,products:[],models:{}}));
 const tools={
  async mcp__marketplace_connect__list_accounts(){s.calls.push('account');return {structuredContent:{accounts:[{marketplace:'bling',connected:true,external_id:s.config.account_id}]}};},
  async mcp__marketplace_connect__raw_read(){s.calls.push('invoices');return {structuredContent:{data:[]}};},
  async mcp__marketplace_connect__bling_orders(){s.calls.push('orders');return {structuredContent:{data:[]}};}
 };
 const r=await executeConnected({scheduled:true,directory:s.directory,tools});
 assert.equal(r.invoice_transmission.status,'completed');assert.deepEqual(s.calls,['account','invoices','orders']);
 assert.equal(r.reads,3);assert.equal(r.writes,0);
 t.mock.method(Date,'now',()=>noon+600000);
 const next=await executeConnected({scheduled:true,directory:s.directory,tools});
 assert.equal(next.invoice_transmission.status,'already_checked');assert.deepEqual(s.calls,['account','invoices','orders','orders']);
});
test('on-demand invoice check uses the daily module without processing orders or changing schedule',async t=>{
 const s=setup(t);t.mock.method(Date,'now',()=>noon);
 fs.writeFileSync(path.join(s.directory,'config.json'),JSON.stringify(s.config));
 const tools={
  async mcp__marketplace_connect__list_accounts(){s.calls.push('account');return {structuredContent:{accounts:[{marketplace:'bling',connected:true,external_id:s.config.account_id}]}};},
  async mcp__marketplace_connect__raw_read(){s.calls.push('invoices');return {structuredContent:{data:[]}};}
 };
 const r=await executeConnected({invoiceOnly:true,directory:s.directory,tools});
 assert.equal(r.invoice_transmission.status,'completed');assert.deepEqual(s.calls,['account','invoices']);
 assert.equal(fs.existsSync(path.join(s.directory,'state','schedule.json')),false);
 assert.equal((await executeConnected({invoiceOnly:true,directory:s.directory,tools})).invoice_transmission.status,'already_checked');
 assert.deepEqual(s.calls,['account','invoices']);
});
test('bridge permits existing invoice transmission in scheduled or on-demand mode and restricts invoice listing',async()=>{
 const code=fs.readFileSync(path.join(__dirname,'codex_dispatch.js'),'utf8');
 const dispatch=vm.runInNewContext(code+';dispatchBling',{URL});
 async function run(mode,tool,args,currentName=tool){let reads=0,invoked=0;
  const tools={exec_command:async()=>reads++===0?{session_id:42,output:''}:{output:reads===2?JSON.stringify({id:1,tool,args}):JSON.stringify({ok:true,result:{}})},write_stdin:async()=>({}),[currentName]:async()=>{invoked++;return {};}};
  await dispatch(tools,{mode,numbers:mode==='invoice-check'?[]:[1],directory:'test',nodePath:'node'});return invoked;
 }
 assert.equal(await run('scheduled-apply','mcp__marketplace_connect__bling_send_invoice',{id:'1',bling_account_id:'90000000001'}),1);
 assert.equal(await run('invoice-check','mcp__marketplace_connect__bling_send_invoice',{id:'1',bling_account_id:'90000000001'}),1);
 assert.equal(await run('scheduled-apply','mcp__marketplace_connect__bling_send_invoice',{id:'1',bling_account_id:'90000000001'},'mcp__codex_apps__blingmac_bling_send_invoice'),1);
 await assert.rejects(run('plan','mcp__marketplace_connect__bling_send_invoice',{id:'1',bling_account_id:'90000000001'}),/transmissao_nfe_nao_permitida/);
 await assert.rejects(run('scheduled-apply','mcp__marketplace_connect__raw_read',{marketplace:'bling',method:'GET',path:'/nfe?tipo=0&situacao=1'}),/consulta_nfe_nao_permitida/);
});

test('partial invoice queue resumes same day without rereading checked rows',async t=>{
 const s=setup(t);
 for(let id=1;id<=21;id++)s.add(id);
 assert.equal((await s.run()).status,'partial');
 const before=s.calls.length;
 const resumed=await s.run(noon+80*60000);
 assert.equal(resumed.status,'completed');
 assert.deepEqual(resumed.invoices.map(invoice=>invoice.id),[21]);
 assert.deepEqual(s.calls.slice(before),['account','list','get:21','send:21','get:21']);
 assert.equal((await s.run(noon+140*60000)).status,'already_checked');
});

test('failed invoice read retries later the same day and other notes advance',async t=>{
 const s=setup(t);s.add(1);s.add(2);
 const read=s.api.getInvoice;let unavailable=true;
 s.api.getInvoice=async id=>{
  if(id===1&&unavailable){unavailable=false;throw Error('mock read failure');}
  return read(id);
 };
 const first=await s.run();
 assert.equal(first.status,'partial');assert.equal(first.backlog_remaining,1);
 assert.equal(first.invoices[0].status,'read_failed');assert.equal(first.invoices[1].status,'authorized');
 const next=await s.run(noon+80*60000);
 assert.deepEqual(next.invoices.map(invoice=>invoice.id),[1]);
 assert.deepEqual(s.calls.filter(call=>call.startsWith('send:')),['send:2','send:1']);
});

test('failed post-send confirmation resumes through read only in the same day',async t=>{
 const s=setup(t);s.add();
 const read=s.api.getInvoice;let reads=0;
 s.api.getInvoice=async id=>{if(++reads===2)throw Error('mock confirmation failure');return read(id);};
 const first=await s.run();
 assert.equal(first.status,'partial');assert.equal(first.invoices[0].status,'send_uncertain');
 s.rows.length=0;
 const next=await s.run(noon+80*60000);
 assert.equal(next.invoices[0].status,'authorized');
 assert.equal(s.calls.filter(call=>call==='send:1').length,1);
});
