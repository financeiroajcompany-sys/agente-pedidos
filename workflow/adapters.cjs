'use strict';
const fs=require('node:fs');const path=require('node:path');const os=require('node:os');const crypto=require('node:crypto');
function atomic(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(data,null,2));fs.renameSync(tmp,file);}
class FileRepository{
  constructor(dir){this.dir=dir;this.file=path.join(dir,'state.json');this.lock=path.join(dir,'execution.lock');this.owner=null;}
  async acquire(account){
    fs.mkdirSync(this.dir,{recursive:true});
    const owner={pid:process.pid,hostname:os.hostname(),account,nonce:crypto.randomUUID(),at:new Date().toISOString()};
    try{const fd=fs.openSync(this.lock,'wx');fs.writeFileSync(fd,JSON.stringify(owner));fs.closeSync(fd);this.owner=owner;}
    catch(e){
      if(e.code!=='EEXIST')throw e;
      await this.recoverDeadLock(account);
      const fd=fs.openSync(this.lock,'wx');fs.writeFileSync(fd,JSON.stringify(owner));fs.closeSync(fd);this.owner=owner;
    }
  }
  async load(){const s=fs.existsSync(this.file)?JSON.parse(fs.readFileSync(this.file,'utf8')):{version:1,orders:{}};
    if(this.owner&&s.account_id&&s.account_id!==this.owner.account)throw Error('historico_de_outra_conta');return s;}
  async put(id,record){
    if(!this.owner)throw Error('lock_necessario');
    const s=await this.load();s.account_id=this.owner.account;s.orders[String(id)]=record;atomic(this.file,s);
  }
  async setSource(sku,model,evidence){if(!this.owner)throw Error('lock_necessario');const s=await this.load();
    s.account_id=this.owner.account;s.source_models||={};s.source_evidence||={};s.source_models[sku]=model;s.source_evidence[sku]=evidence;atomic(this.file,s);}
  async setAccountValidation(record){if(!this.owner)throw Error('lock_necessario');const s=await this.load();
    s.account_id=this.owner.account;s.account_validation=record;atomic(this.file,s);}
  async release(){if(!this.owner)return;const owner=JSON.parse(fs.readFileSync(this.lock,'utf8'));
    if(owner.nonce!==this.owner.nonce)throw Error('lock_owner_divergente');fs.unlinkSync(this.lock);this.owner=null;}
  async recoverDeadLock(account){
    const raw=fs.readFileSync(this.lock,'utf8'),l=JSON.parse(raw);
    if(l.hostname!==os.hostname()||l.account!==account||!Number.isSafeInteger(l.pid)||l.pid<=0||!l.nonce)throw Error('lock_identidade_nao_verificada');
    try{process.kill(l.pid,0);throw Error('lock_ativo_processo_ainda_ativo');}catch(e){if(e.code!=='ESRCH')throw e;}
    if(fs.readFileSync(this.lock,'utf8')!==raw)throw Error('lock_alterado_durante_recuperacao');
    fs.unlinkSync(this.lock);
  }
}
function unwrap(result){
  let v=result.structuredContent;
  if(!v){
    const t=result.content?.find(c=>c.type==='text');
    if(!t)throw Error(result.isError?'erro_do_conector':'resposta_sem_dados');
    try{v=JSON.parse(t.text);}catch(e){if(result.isError)throw Error('erro_do_conector',{cause:e});throw e;}
  }
  while(v&&typeof v==='object'){
    if(v.error||v.status>=400){const e=Error(v.error_description||v.error?.message||JSON.stringify(v.error)||'api_error');e.status=v.status;throw e;}
    // An order's own "data" is a date string, not another response envelope.
    if(v.data!==null&&typeof v.data==='object'){v=v.data;continue;}break;
  }
  if(result.isError)throw Error('erro_do_conector');
  return v;
}
function mcpAdapter(tools,options={}){
  const metrics=[];let last=0;
  const wait=options.sleep||((ms)=>new Promise(r=>setTimeout(r,ms)));
  async function invoke(name,args,write=false){
    for(let attempt=0;;attempt++){
      const delay=Math.max(0,350-(Date.now()-last));if(delay)await wait(delay);last=Date.now();const start=Date.now();
      let r;try{r=await tools['mcp__marketplace_connect__'+name](args);const d=unwrap(r);metrics.push({operation:name,write,attempt:attempt+1,ms:Date.now()-start,ok:true,bytes:Buffer.byteLength(JSON.stringify(r),'utf8')});return d;}
      catch(e){metrics.push({operation:name,write,attempt:attempt+1,ms:Date.now()-start,ok:false,status:e.status||null});
        if(write||attempt>=(options.readRetries??1)||![429,502,503,504].includes(e.status))throw e;
        await wait(Math.min(1000*2**attempt,5000));
      }
    }
  }
  return {
    metrics,
    async listOpenOrders(c,onPage){
      const found=new Map(),numbers=new Map();
      for(let page=1;page<=c.max_list_pages;page++){
        const rows=await invoke('bling_orders',{bling_account_id:c.account_id,situacoes:[c.open_status.id],limit:100,page});
        if(!Array.isArray(rows))throw Error('lista_pedidos_invalida');
        for(const row of rows){
          if(!Number.isSafeInteger(row.id)||!Number.isSafeInteger(row.numero)||row.id<=0||row.numero<=0)throw Error('pedido_identificador_invalido');
          if(numbers.has(row.numero)&&numbers.get(row.numero)!==row.id)throw Error('numero_pedido_ambiguo');
          numbers.set(row.numero,row.id);found.set(row.id,row);
        }
        if(onPage)await onPage(rows);
        if(rows.length<100)return [...found.values()];
      }
      throw Error('paginacao_incompleta');
    },
    async assertWriteAccount(c){
      const info=await invoke('list_accounts',{});
      const accounts=info.accounts?.filter(a=>a.marketplace==='bling'&&a.connected)||[];
      if(accounts.length!==1||accounts[0].external_id!==c.account_id)throw Error('rota_de_conta_ambigua');
    },
    async listOrders(numbers,c){
      // One filtered scan for a lot; exact number only for a single order. Never impose an unrequested date window.
      const found=[];const missing=new Set(numbers),seen=new Map();
      for(let page=1;page<=c.max_list_pages;page++){
        const rows=await invoke('bling_orders',{bling_account_id:c.account_id,situacoes:[c.open_status.id],limit:100,page,...(numbers.length===1?{numero:numbers[0]}:{})});
        if(!Array.isArray(rows))throw Error('lista_pedidos_invalida');
        for(const row of rows)if(numbers.includes(row.numero)){
          if(!Number.isSafeInteger(row.id)||row.id<=0)throw Error('pedido_identificador_invalido');
          if(seen.has(row.numero)&&seen.get(row.numero)!==row.id)throw Error('numero_pedido_ambiguo');
          seen.set(row.numero,row.id);
          if(missing.has(row.numero)){found.push(row);missing.delete(row.numero);}
        }
        if(!missing.size||rows.length<100)return found;
      }
      throw Error('paginacao_incompleta');
    },
    async getOrder(id,c){return invoke('bling_get_order',{bling_account_id:c.account_id,id:String(id)});},
    async getProduct(id,c){return invoke('bling_get_product',{bling_account_id:c.account_id,id:String(id)});},
    async listPendingInvoices(c){
      const found=new Map(),policy=c.invoice_transmission;
      for(let page=1;page<=policy.max_list_pages;page++){
        const query=new URLSearchParams({tipo:'1',situacao:'1',limite:'100',pagina:String(page),dataEmissaoInicial:policy.start_date+' 00:00:00'});
        const rows=await invoke('raw_read',{marketplace:'bling',method:'GET',path:'/nfe?'+query});
        if(!Array.isArray(rows))throw Error('lista_notas_invalida');
        for(const row of rows){
          if(!Number.isSafeInteger(row.id)||row.id<=0||!/^\d+$/.test(String(row.numero))||row.tipo!==1||row.situacao!==1)throw Error('nota_pendente_invalida');
          if(found.has(row.id)&&String(found.get(row.id).numero)!==String(row.numero))throw Error('identidade_nota_divergente');
          found.set(row.id,row);
        }
        if(rows.length<100)return [...found.values()];
      }
      throw Error('paginacao_notas_incompleta');
    },
    async getInvoice(id,c){return invoke('bling_get_invoice',{bling_account_id:c.account_id,id:String(id)});},
    async sendInvoice(id,c){return invoke('bling_send_invoice',{bling_account_id:c.account_id,id:String(id)},true);},
    async stock(codes,c){
      const values=[];
      for(let i=0;i<codes.length;i+=100){
        const chunk=codes.slice(i,i+100),seen=new Set();
        for(let page=1;page<=c.max_stock_pages;page++){
          const rows=await invoke('bling_stock',{bling_account_id:c.account_id,deposit_id:c.stock.deposit_id,codigo:chunk,limit:100,page});
          if(!Array.isArray(rows))throw Error('estoque_invalido');
          for(const row of rows){
            const code=row.produto?.codigo;if(!chunk.includes(code)||seen.has(code))throw Error('estoque_codigo_inesperado');
            const dep=row.depositos?.find(d=>d.id===c.stock.deposit_id);
            if(row.depositos && !dep)throw Error('deposito_ausente_na_resposta');
            // Official per-deposit DTO uses saldoVirtualTotal; the unfiltered DTO also has depositos.
            const balance=dep?.saldoVirtual ?? row.saldoVirtualTotal ?? row.saldoVirtual;
            if(typeof balance!=='number'||!Number.isFinite(balance))throw Error('saldo_disponivel_ausente');
            seen.add(code);values.push([code,balance]);
          }
          if(seen.size===chunk.length||rows.length<100)break;
          if(page===c.max_stock_pages)throw Error('paginacao_estoque_incompleta');
        }
        if(seen.size!==chunk.length)throw Error('saldo_incompleto');
      }return values;
    },
    async updateOrder(id,body,c){
      if(!c.write_route.verified)throw Error('rota_escrita_nao_validada');
      return invoke('raw_write',{marketplace:'bling',method:'PUT',path:'/pedidos/vendas/'+id,body},true);
    },
    async emitInvoice(id,c){
      if(!c.invoice?.generate_after_edit)throw Error('geracao_nfe_desabilitada');
      const result=await invoke('raw_write',{marketplace:'bling',method:'POST',path:'/pedidos/vendas/'+id+'/gerar-nfe',body:{}},true);
      return {id:result.idNotaFiscal};
    }
  };
}
module.exports={FileRepository,mcpAdapter,unwrap,atomic};
