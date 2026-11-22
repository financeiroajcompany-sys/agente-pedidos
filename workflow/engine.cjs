'use strict';
const {createHash}=require('node:crypto');
// Pure rules and orchestration. No model calls or credentials.
const copy = x => JSON.parse(JSON.stringify(x));
const stable = x => JSON.stringify(x, function(k,v) {
  return v && !Array.isArray(v) && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v;
});
const norm = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\s+/g,' ').trim();
const kitName = name => norm(name).replace(/^kit\s*\d+\b/,'kit');
function color(s) { const n=norm(s); return ['azul','azul marinho','azul-marinho','azulmarinho','azm'].includes(n)?'azul-marinho':n==='preta'?'preto':['bege claro','bg'].includes(n)?'bege':n==='mr'?'marrom':n; }
// Exact decimal arithmetic for money and quantities, six fractional places.
const SCALE=1000000n;
function dec(v) {
  const m=String(v).match(/^(-?)(\d+)(?:\.(\d{1,6}))?$/);
  if(!m) throw new Error('numero_decimal_invalido');
  return (m[1]?-1n:1n)*(BigInt(m[2])*SCALE+BigInt((m[3]||'').padEnd(6,'0')));
}
function roundDiv(a,b){const sign=a<0n?-1n:1n; a=a<0n?-a:a; return sign*((a+b/2n)/b);}
const cents = v => roundDiv(dec(v),10000n);
function decimalString(v){const sign=v<0n?'-':'';v=v<0n?-v:v;return sign+String(v/SCALE)+'.'+String(v%SCALE).padStart(6,'0');}
function sumLines(o){return o.itens.reduce((s,i)=>s+roundDiv(dec(i.quantidade)*dec(i.valor),SCALE*10000n),0n);}
function totalCents(o){
  const sum=sumLines(o), d=o.desconto||{valor:0,unidade:'REAL'};
  const discount=d.unidade==='REAL'?cents(d.valor):d.unidade==='PERCENTUAL'
    ?roundDiv(sum*dec(d.valor),100n*SCALE):(()=>{throw Error('unidade_desconto_desconhecida');})();
  return sum-discount+cents(o.transporte?.frete||0)+cents(o.outrasDespesas||0)+cents(o.tributacao?.totalIPI||0);
}
function identityDetails(description){
  let m=String(description||'').match(/\bCor\s*:\s*([^;]+);\s*Tamanho\s*:\s*([^;]+)/i);
  if(m)return {color:color(m[1]),size:m[2].trim(),index:m.index};
  m=String(description||'').match(/\bTamanho\s*:\s*([^;]+);\s*Cor\s*:\s*([^;]+)/i);
  return m?{color:color(m[2]),size:m[1].trim(),index:m.index}:null;
}
function itemIdentity(i){const identity=identityDetails(i.descricao);return identity&&{color:identity.color,size:identity.size};}
function blockedChildItem(i){return [i.codigo,i.descricao,i.descricaoDetalhada,i.variation_identity?.size].some(v=>/\b(rn|infantil)\b/i.test(String(v||'')));}
// Compare decision-relevant attributes while excluding unrelated marketing text.
function projection(o){return {
  id:o.id,numero:o.numero,numeroLoja:o.numeroLoja,situacao:o.situacao,notaFiscal:o.notaFiscal,
  total:o.total,totalProdutos:o.totalProdutos,contato:o.contato,loja:o.loja,data:o.data,
  dataSaida:o.dataSaida,dataPrevista:o.dataPrevista,numeroPedidoCompra:o.numeroPedidoCompra,
  itens:o.itens.map(i=>({id:i.id,codigo:i.codigo,produto:i.produto,quantidade:i.quantidade,variation_identity:i.variation_identity??itemIdentity(i),
    valor:i.valor,desconto:i.desconto,unidade:i.unidade,aliquotaIPI:i.aliquotaIPI,
    naturezaOperacao:i.naturezaOperacao,comissao:i.comissao,descricaoDetalhada:i.descricaoDetalhada})),
  desconto:o.desconto,transporte:o.transporte,parcelas:o.parcelas,outrasDespesas:o.outrasDespesas,
  tributacao:o.tributacao,taxas:o.taxas,categoria:o.categoria,vendedor:o.vendedor,
  intermediador:o.intermediador,observacoes:o.observacoes,observacoesInternas:o.observacoesInternas
};}
const fingerprint=o=>stable(projection(o));
// One-time recovery explicitly authorized for these exact Bling orders.
const recoveryOrderIds=new Map();
function serverProjectionMatches(expected,actual){
  if(typeof expected==='string'&&typeof actual==='string'){
    const a=[...expected.trim()],b=[...actual.trim()];
    return a.length===b.length&&a.every((ch,i)=>ch===b[i]||b[i]==='�'&&/\p{Script=Latin}/u.test(ch)&&ch.normalize('NFD')!==ch);
  }
  if(Array.isArray(expected)||Array.isArray(actual))return Array.isArray(expected)&&Array.isArray(actual)&&expected.length===actual.length&&expected.every((v,i)=>serverProjectionMatches(v,actual[i]));
  if(expected&&actual&&typeof expected==='object'&&typeof actual==='object'){
    const keys=Object.keys(expected);
    return keys.length===Object.keys(actual).length&&keys.every(k=>Object.hasOwn(actual,k)&&serverProjectionMatches(expected[k],actual[k]));
  }
  return expected===actual;
}
function eligible(o,config){return o.situacao?.id===config.open_status.id && (config.open_status.native_value===undefined||o.situacao.valor===config.open_status.native_value) && o.notaFiscal?.id===0;}
function sameOrderIdentity(order,row){return order?.id===row.id&&order?.numero===row.numero;}

class Catalog {
  constructor(data,config){
    this.data=data; this.config=config; this.bySku=new Map(); this.byKey=new Map(); this.externalSkus=new Map();this.byModel=new Map();
    this.descriptionModels=new Map(Object.entries(config.description_models||{}).map(([description,model])=>[norm(description),model]));
    this.kitDescriptionModels=new Map(Object.entries(config.kit_description_models||{}).map(([name,model])=>[kitName(name),String(model)]));
    for(const p of data.products){
      if(this.bySku.has(p.sku_pai)||!Number.isSafeInteger(p.id))throw Error('catalogo_invalido');
      this.bySku.set(p.sku_pai,p);
      if(!this.byModel.has(p.model_id))this.byModel.set(p.model_id,[]);
      this.byModel.get(p.model_id).push(p);
      if(p.model_id){const k=this.key(p.model_id,p.cor,p.tamanho); if(this.byKey.has(k))throw Error('catalogo_ambiguo');this.byKey.set(k,p);}
    }
    for(const a of data.sku_aliases||[]){
      if(typeof a.sku!=='string'||!a.sku||this.externalSkus.has(a.sku)||this.bySku.has(a.sku))throw Error('sku_externo_ambiguo');
      if(a.marketplace!=='shein'||!data.models[a.model_id]||typeof a.cor!=='string'||!a.cor||!/^\d+$/.test(a.tamanho))throw Error('sku_externo_invalido');
      this.externalSkus.set(a.sku,a);
    }
  }
  key(m,c,s){return `${m}|${color(c)}|${String(s)}`;}
  expand(order){
    if(order.itens.some(blockedChildItem))throw Error('rn_infantil_nao_autorizado');
    const itens=[],sourceIndexes=[];
    order.itens.forEach((item,index)=>{
      const description=String(item.descricao||'');
      const countInName=description.match(/\bkit\s*(\d+)\b/i),countInSku=String(item.codigo||'').match(/(?:^|-)KIT(\d+)(?:-|$)/i);
      if(!countInName&&!countInSku){itens.push(copy(item));sourceIndexes.push(index);return;}
      const attrs=description.match(/\bCor\s*:\s*([^;]+);\s*Tamanho\s*:\s*([^;]+)/i);
      if(!attrs)throw Error('kit_composicao_nao_identificada');
      const count=Number((countInName||countInSku)[1]);
      if(count<2||count>60||countInName&&countInSku&&Number(countInName[1])!==Number(countInSku[1]))throw Error('kit_quantidade_divergente');
      const base=kitName(description.slice(0,attrs.index));
      const model=this.kitDescriptionModels.get(base);
      if(!model)throw Error('modelo_nao_identificado');
      const colors=attrs[1].split(/\s*\+\s*|\s*\/\s*|\s*,\s*|\s+e\s+/i).map(color),size=attrs[2].trim();
      if(colors.length!==count||colors.some(c=>!c))throw Error('kit_quantidade_divergente');
      if(!this.data.models[model]?.grade.map(String).includes(size))throw Error('tamanho_fora_da_grade');
      if(dec(item.quantidade)<=0n||dec(item.quantidade)%SCALE!==0n)throw Error('kit_quantidade_invalida');
      const price=cents(item.valor);
      if(price<0n||dec(item.valor)!==price*10000n)throw Error('kit_valor_invalido');
      colors.forEach((c,n)=>{
        let product=this.byKey.get(this.key(model,c,size));
        const exception=this.config.kit_component_overrides?.[String(order.numero)];
        if(exception&&order.id===exception.order_id&&item.codigo===exception.source_sku&&description===exception.source_description&&
           c===color(exception.source_color)){
          const target=this.bySku.get(exception.target_sku);
          if(!target||target.model_id!==model||String(target.tamanho)!==size)throw Error('substituicao_autorizada_divergente');
          product=target;
        }
        if(!product)throw Error('kit_componente_nao_identificado');
        const component=copy(item);delete component.id;delete component.variation_identity;
        component.codigo=product.sku_pai;component.produto={id:product.id};component.descricao=product.descricao;
        // Split the original kit unit price in cents, preserving its quantity and all discounts.
        component.valor=Number(price/BigInt(count)+(BigInt(n)<price%BigInt(count)?1n:0n))/100;
        itens.push(component);sourceIndexes.push(index);
      });
    });
    const expanded={...order,itens};
    if(sumLines(expanded)!==sumLines(order)||totalCents(expanded)!==totalCents(order))throw Error('total_divergente');
    return {order:expanded,sourceIndexes};
  }
  identify(item,order){
    if(blockedChildItem(item))throw Error('rn_infantil_nao_autorizado');
    const authorization=order&&this.config.order_item_overrides?.[String(order.numero)];
    const override=authorization?.items?.[item.codigo];
    if(override){
      const source=this.bySku.get(item.codigo),targets=(override.target_skus||[override.target_sku]).map(sku=>this.bySku.get(sku)),target=targets[0],attrs=itemIdentity(item);
      const explicitUnknownColorOverride=!source&&override.product_id===0&&item.produto?.id===0&&
        override.allow_same_size_color_change===true&&override.source_sku===item.codigo&&
        override.source_description===String(item.descricao||'')&&override.source_quantity===item.quantidade&&
        String(override.source_size)===String(target?.tamanho)&&override.target_product===target?.produto&&
        targets.every(p=>p&&p.produto===target.produto&&p.tamanho===target.tamanho);
      const sourceMatches=source
        ?source.id===override.product_id&&source.produto&&source.produto===target?.produto&&attrs&&attrs.color===color(source.cor)&&attrs.size===source.tamanho&&color(source.cor)===color(target.cor)
        :explicitUnknownColorOverride||override.product_id===0&&item.produto?.id===0&&override.source_color&&override.source_size&&override.source_quantity===item.quantidade&&
          color(override.source_color)===color(target?.cor)&&String(override.source_size)!==String(target?.tamanho)&&
          new RegExp(`-${String(override.source_size).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}$`).test(item.codigo)&&
          /(?:^|-)CZA(?:-|$)/i.test(item.codigo)&&!attrs;
      if(order.id!==authorization.order_id||item.produto?.id!==override.product_id||!target||!sourceMatches)throw Error('substituicao_autorizada_divergente');
      return {exact:target,authorizedOverride:true,authorizedTargets:targets,quantity:item.quantidade};
    }
    const identification=order&&this.config.order_item_identifications?.[String(order.numero)];
    const verified=identification?.items?.[item.codigo];
    if(verified){
      if(order.id!==identification.order_id||String(order.numeroLoja)!==identification.marketplace_order||item.produto?.id!==verified.product_id||
        String(item.descricao||'')!==verified.description)throw Error('identificacao_marketplace_divergente');
      const model=String(verified.model_id),c=color(verified.color),size=String(verified.size),definition=this.data.models[model];
      if(!definition?.grade.map(String).includes(size)||!(definition.colors||[]).map(color).includes(c))throw Error('identificacao_marketplace_invalida');
      return {model,color:c,size,exact:this.byKey.get(this.key(model,c,size)),quantity:item.quantidade};
    }
    const known=this.bySku.get(item.codigo), alias=this.config.source_models[item.codigo];
    const description=String(item.descricao||'');
    const external=this.externalSkus.get(item.codigo);
    if(external){
      // The imported SKU identifies the variation even when Bling omits its attributes.
      // Any explicit conflicting attribute keeps the order untouched.
      const c=color(external.cor),size=external.tamanho,model=external.model_id;
      const descColor=description.match(/\bCor\s*:\s*([^;]+)/i);
      const descSize=description.match(/\bTamanho\s*:\s*([^;]+)/i);
      if(descColor&&color(descColor[1])!==c||descSize&&descSize[1].trim()!==size)throw Error('sku_externo_descricao_divergente');
      const definition=this.data.models[model];
      if(!definition.grade.map(String).includes(size))throw Error('tamanho_fora_da_grade');
      if(!(definition.colors||[]).map(color).includes(c))throw Error('sku_original_nao_identificado');
      return {model,color:c,size,exact:this.byKey.get(this.key(model,c,size)),quantity:item.quantidade};
    }
    const attrs=identityDetails(description);
    if(!attrs)throw Error('cor_tamanho_ausentes');
    // A catalog SKU with the same Bling product ID identifies its family even without model_id.
    if(known&&!known.model_id){
      if(item.produto?.id!==known.id||attrs.color!==color(known.cor)||attrs.size!==known.tamanho)throw Error('cadastro_divergente');
      return {family:known.produto,color:color(known.cor),size:known.tamanho,exact:known,quantity:item.quantidade};
    }
    // Feminine mapping is an explicit business rule; other new advertisements require a confirmed mapping.
    const female=/^BMB-F-/.test(item.codigo||'');
    // Description fallback is an exact configured model name; color/size alone never authorize a model.
    const descriptiveModel=this.descriptionModels.get(norm(description.slice(0,attrs.index)));
    const model=known?.model_id||alias||(female?this.config.female_stock_model:null)||descriptiveModel;
    if(!model)throw Error('modelo_nao_identificado');
    const c=attrs.color,size=attrs.size;
    if(known?.model_id&&(color(known.cor)!==c||known.tamanho!==size))throw Error('cadastro_divergente');
    const exact=this.byKey.get(this.key(model,c,size));
    if(!exact){
      const definition=this.data.models[String(model)],grade=definition?.grade?.map(String)||[],colors=(definition?.colors||[]).map(color);
      // A confirmed model/color/grade may use another existing color at the same size.
      // The absent original combination is never fabricated.
      if(!grade.includes(size)||!colors.includes(c))throw Error('sku_original_nao_identificado');
    }
    return {model:String(model),color:c,size,exact,quantity:item.quantidade};
  }
  groups(identity){
    if(identity.authorizedOverride)return [[identity.exact],identity.authorizedTargets.slice(1),[]];
    const {model,color:c,size,exact}=identity;
    if(identity.family){
      const all=this.data.products.filter(p=>!p.model_id&&p.produto===identity.family);
      const next=String(Number(size.split('/')[0])+1)+'/'+String(Number(size.split('/')[1])+1);
      return [[exact],all.filter(p=>p.tamanho===size&&color(p.cor)!==c),
        /^\d+\/\d+$/.test(size)?all.filter(p=>p.tamanho===next):[]];
    }
    const all=this.byModel.get(model)||[];
    const grade=this.data.models[model]?.grade?.map(String)||[];const pos=grade.indexOf(size);
    return [exact?[exact]:[],all.filter(p=>p.tamanho===size&&color(p.cor)!==c),
      pos>=0&&pos<grade.length-1?all.filter(p=>p.tamanho===grade[pos+1]):[]];
  }
  selectionGroups(order,sourceIndexes,index,selected=[],includeRepeated=true){
    const item=order.itens[index],identity=this.identify(item,order);
    const siblings=sourceIndexes.flatMap((source,i)=>source===sourceIndexes[index]?[i]:[]);
    if(siblings.length===1)return this.groups(identity);
    const occupied=new Set(siblings.map(i=>color(this.bySku.get(order.itens[i].codigo)?.cor)));
    for(const i of siblings)if(selected[i])occupied.add(color(selected[i].cor));
    const preferences=[...new Set((this.config.kit_color_preferences?.[identity.color]||[]).map(color))];
    const alternatives=preferences.filter(c=>!occupied.has(c)).map(c=>this.byKey.get(this.key(identity.model,c,identity.size))).filter(Boolean);
    const repeated=includeRepeated?[...new Set([...preferences,...occupied])].filter(c=>occupied.has(c)&&c!==identity.color)
      .map(c=>this.byKey.get(this.key(identity.model,c,identity.size))).filter(Boolean):[];
    return [identity.exact?[identity.exact]:[],...alternatives.map(p=>[p]),...repeated.map(p=>[p])];
  }
  candidates(order){const expanded=this.expand(order);return [...new Set(expanded.order.itens.flatMap((_,i)=>this.selectionGroups(expanded.order,expanded.sourceIndexes,i).flat().map(p=>p.sku_pai)))];}
}
function plan(order,catalog,balances){
  const original=order,{order:expanded,sourceIndexes}=catalog.expand(order);order=expanded;
  const remaining=new Map([...balances].map(([k,v])=>[k,dec(v)]));const selected=[],kit_repetition_checks=[];
  // Stable source item order. No global optimizer changes the user's priorities.
  for(let index=0;index<order.itens.length;index++){
    const item=order.itens[index],q=dec(item.quantidade);if(q<=0n)throw Error('quantidade_invalida');
    const groups=catalog.selectionGroups(order,sourceIndexes,index,selected),uniqueCount=catalog.selectionGroups(order,sourceIndexes,index,selected,false).length;
    const priorities=[];let winner;
    for(let rank=0;rank<groups.length;rank++){const group=groups[rank];
      // Missing balance is unknown, never silently treated as zero.
      if(group.some(p=>!remaining.has(p.sku_pai)))throw Error('saldo_incompleto');
      for(const product of group){
        // Keep enough units for the original colors still to be processed in this kit.
        const reserved=order.itens.reduce((sum,next,j)=>sum+(j>index&&sourceIndexes[j]===sourceIndexes[index]&&next.codigo===product.sku_pai?dec(next.quantidade):0n),0n);
        const available=remaining.get(product.sku_pai)-reserved;
        if(available<q)continue;
        if(!winner||available>remaining.get(winner.sku_pai)||available===remaining.get(winner.sku_pai)&&product.sku_pai<winner.sku_pai)winner=product;
      }
      if(winner){
        if(rank>=uniqueCount)kit_repetition_checks.push({item_index:index,chosen:winner.sku_pai,priorities:copy(priorities)});
        break;
      }
      for(const product of group){
        const reserved=order.itens.reduce((sum,next,j)=>sum+(j>index&&sourceIndexes[j]===sourceIndexes[index]&&next.codigo===product.sku_pai?dec(next.quantidade):0n),0n);
        priorities.push({sku:product.sku_pai,available:decimalString(remaining.get(product.sku_pai)-reserved)});
      }
    }
    if(!winner)throw Error(sourceIndexes.filter(s=>s===sourceIndexes[index]).length>1?'kit_cor_sem_saldo':'sem_substituto');
    remaining.set(winner.sku_pai,remaining.get(winner.sku_pai)-q);
    selected.push(winner);
  }
  if(!kitSelectionValid(catalog,expanded,sourceIndexes,selected,undefined,kit_repetition_checks))throw Error('kit_cor_sem_saldo');
  if(totalCents(order)!==cents(order.total))throw Error('composicao_financeira_nao_conciliada');
  const body=copy(order);for(const k of ['id','total','totalProdutos','situacao'])delete body[k];
  body.itens.forEach((i,n)=>{i.codigo=selected[n].sku_pai;i.produto={id:selected[n].id};i.descricao=selected[n].descricao;});
  // Keep original prices/discounts explicitly: confirmed API behavior avoids catalog-price recalculation.
  if(totalCents(body)!==cents(order.total))throw Error('total_divergente');
  const kit_substitutions=selected.flatMap((p,i)=>sourceIndexes.filter(s=>s===sourceIndexes[i]).length>1&&p.sku_pai!==expanded.itens[i].codigo
    ?[{source_index:sourceIndexes[i],from:expanded.itens[i].codigo,to:p.sku_pai,quantity:body.itens[i].quantidade,reason:kit_repetition_checks.some(c=>c.item_index===i)?'ultima_alternativa_cor_repetida':'cor_original_sem_saldo_tom_proximo_sem_repeticao'}]:[]);
  return {body,selected,sourceIndexes,kit_substitutions,kit_repetition_checks,changed:original.itens.length!==order.itens.length||original.itens.some((i,n)=>i.produto?.id!==selected[n].id||i.codigo!==selected[n].sku_pai)};
}
function kitSelectionValid(catalog,expanded,sourceIndexes,selected,items,repetitionChecks=[]){
  return selected.length===expanded.itens.length&&selected.every((product,i)=>{
    if(sourceIndexes.filter(s=>s===sourceIndexes[i]).length===1)return true;
    if(items&&(items[i]?.codigo!==product.sku_pai||items[i]?.produto?.id!==product.id))return false;
    const groups=catalog.selectionGroups(expanded,sourceIndexes,i,selected.slice(0,i));
    const rank=groups.findIndex(g=>g.some(p=>p.sku_pai===product.sku_pai&&p.id===product.id));
    if(rank<0)return false;
    if(rank<catalog.selectionGroups(expanded,sourceIndexes,i,selected.slice(0,i),false).length)return true;
    const evidence=repetitionChecks.find(c=>c.item_index===i&&c.chosen===product.sku_pai),priorities=groups.slice(0,rank).flat();
    return evidence?.priorities?.length===priorities.length&&priorities.every((p,j)=>
      evidence.priorities[j].sku===p.sku_pai&&dec(evidence.priorities[j].available)<dec(expanded.itens[i].quantidade));
  });
}
function confirmed(after,before,proposed){
  if(cents(after.total)!==cents(before.total)||after.notaFiscal?.id!==0||after.itens.length!==proposed.body.itens.length)return false;
  const want=projection({...before,...proposed.body,total:before.total,totalProdutos:before.totalProdutos});
  const got=projection(after);
  // All preserved business fields must match. New item IDs and server-generated descriptions aren't business changes.
  want.itens.forEach(i=>delete i.id);got.itens.forEach(i=>delete i.id);
  // Bling may trim harmless leading/trailing spaces in text fields while saving.
  return serverProjectionMatches(want,got);
}
function invoiceMatchesPlan(current,original,proposed){
 try{
  if(current?.id!==original?.id||current?.numero!==original?.numero||!proposed?.body?.itens||
     cents(current.total)!==cents(original.total)||current.itens?.length!==proposed.body.itens.length)return false;
  return current.itens.every((item,i)=>{
   const expected=proposed.body.itens[i];
   return item.codigo===expected.codigo&&item.produto?.id===expected.produto?.id&&
    dec(item.quantidade)===dec(expected.quantidade)&&cents(item.valor)===cents(expected.valor)&&
    dec(item.desconto||0)===dec(expected.desconto||0);
  });
 }catch{return false;}
}

// With unknown remote reservation behavior, approve only choices that are identical
// whether each prior allocation is already reflected in live stock or still absent.
function invariantReservationChoice(order,catalog,live,holds,proposed){
  const expanded=catalog.expand(order);order=expanded.order;
  const upper=new Map([...live].map(([s,v])=>[s,dec(v)]));
  const lower=new Map([...upper].map(([s,v])=>[s,v-(holds.get(s)||0n)]));
  for(let i=0;i<order.itens.length;i++){
    const item=order.itens[i],q=dec(item.quantidade),groups=catalog.selectionGroups(order,expanded.sourceIndexes,i,proposed.selected.slice(0,i)),chosen=proposed.selected[i];
    const rank=groups.findIndex(g=>g.some(p=>p.sku_pai===chosen.sku_pai));
    if(rank<0||lower.get(chosen.sku_pai)<q)return false;
    for(let g=0;g<rank;g++)if(groups[g].some(p=>upper.get(p.sku_pai)>=q))return false;
    for(const p of groups[rank]){
      if(p.sku_pai===chosen.sku_pai||upper.get(p.sku_pai)<q)continue;
      const other=upper.get(p.sku_pai),own=lower.get(chosen.sku_pai);
      if(other>own||other===own&&p.sku_pai<chosen.sku_pai)return false;
    }
    lower.set(chosen.sku_pai,lower.get(chosen.sku_pai)-q);upper.set(chosen.sku_pai,upper.get(chosen.sku_pai)-q);
  }
  return true;
}
async function runBatch({numbers,api,repository,catalog:catalogData,config,apply=false,force=false,supervised=false,allowPendingOtherOrders=false,recoverUncertain=false,clock=()=>Date.now(),discoveredRows}){
  if(!Array.isArray(numbers)||!numbers.length||numbers.some(n=>!Number.isSafeInteger(n)||n<=0))throw Error('numeros_invalidos');
  if(recoverUncertain&&(!apply||!supervised||!allowPendingOtherOrders||numbers.some(n=>!recoveryOrderIds.has(n))))throw Error('recuperacao_nao_autorizada');
  if(catalogData.account_id!==config.account_id)throw Error('catalogo_conta_divergente');
  const requested=[...new Set(numbers)];const catalog=new Catalog(catalogData,copy(config));
  const catalogVersion=createHash('sha256').update(stable(catalogData)).digest('hex');
  const uncertainReservations=!config.stock.reservation_policy_verified||typeof config.stock.reserves_on_update!=='boolean';
  let invoiceIssued=false;
  const result={mode:apply?(supervised?'apply-supervised':'apply'):'plan',orders:[],calls:[],input_tokens:null,output_tokens:null,started_at:new Date(clock()).toISOString()};
  const call=async(op,fn)=>{const start=clock();try{const r=await fn();result.calls.push({op,ms:clock()-start,ok:true});return r;}catch(e){result.calls.push({op,ms:clock()-start,ok:false});throw e;}};
  await repository.acquire(config.account_id);
  try{
    if(apply&&(!config.open_status.verified||!config.write_route.verified||uncertainReservations&&!supervised))throw Error('configuracao_de_escrita_pendente');
    const saved=await repository.load();
    if(apply&&!supervised&&!config.stock.reserves_on_update&&Object.values(saved.orders||{}).some(r=>r.allocation_state==='not_migrated'))throw Error('historico_estoque_nao_reconciliado');
    Object.assign(catalog.config.source_models,saved.source_models||{});
    if(!allowPendingOtherOrders&&Object.values(saved.orders||{}).some(o=>['sent','uncertain','invoice_sending','invoice_uncertain'].includes(o.status)))throw Error('reconciliar_gravacao_anterior');
    if(apply&&api.assertWriteAccount){
      const valid=saved.account_validation?.account_id===config.account_id&&clock()<saved.account_validation.valid_until;
      if(!valid){await call('account',()=>api.assertWriteAccount(config));
        if(repository.setAccountValidation)await repository.setAccountValidation({account_id:config.account_id,validated_at:clock(),valid_until:clock()+(config.write_route.cache_ttl_ms??1800000)});
      }else result.calls.push({op:'account_cache',ms:0,ok:true});
    }
    // Known number→ID mappings go straight to detail; eligibility is still verified there.
    const knownRows=[],unknown=[];
    for(const number of requested){const entry=Object.entries(saved.orders||{}).find(([,r])=>r.number===number&&r.original?.id);
      if(entry)knownRows.push({id:Number(entry[0]),numero:number});else unknown.push(number);
    }
    const listed=discoveredRows??(unknown.length?await call('list',()=>api.listOrders(unknown,config)):[]);
    const rows=[...knownRows,...listed];
    const byNumber=new Map(rows.filter(r=>requested.includes(r.numero)).map(r=>[r.numero,r]));
    const previews=[];
    const initialDetails=new Map();
    const newRows=requested.map(n=>byNumber.get(n)).filter(row=>row&&!saved.orders?.[String(row.id)]);
    for(let start=0;start<newRows.length;start+=3){
      const batch=newRows.slice(start,start+3);
      const details=await Promise.all(batch.map(row=>call('detail_initial',()=>api.getOrder(row.id,config))));
      batch.forEach((row,index)=>initialDetails.set(row.id,details[index]));
    }
    const defer=async(row,original,reason,candidates=[])=>repository.put(row.id,{
      number:row.numero,status:'deferred',original:copy(original),reason,candidates,
      rules_version:config.version,catalog_version:catalogVersion,
      retry_after:clock()+(config.pending_retry_ms??300000),updated_at:new Date(clock()).toISOString()
    });
    for(const n of requested){
      const row=byNumber.get(n);if(!row){result.orders.push({number:n,status:'not_eligible'});continue;}
      const record=saved.orders?.[String(row.id)];
      if(allowPendingOtherOrders&&['sent','uncertain','invoice_sending','invoice_uncertain'].includes(record?.status)&&!(recoverUncertain&&record.status==='uncertain'&&row.id===recoveryOrderIds.get(n))){
        result.orders.push({number:n,status:'unchanged',reason:'gravacao_pendente'});continue;
      }
      if(record?.status==='manual_hold'){
        result.orders.push({number:n,status:'unchanged',reason:'manual_hold'});continue;
      }
      if(record?.status==='external_invoiced'){
        result.orders.push({number:n,status:'unchanged',reason:'faturado_fora_do_plano'});continue;
      }
      let original=record?.original;
      let recovery=false;
      if(recoverUncertain){
        const recoveryAttempts=(record?.recovery_attempt_history?.length||0)+(record?.recovery_attempted_at?1:0);
        const recoveryLimit=1;
        if(row.id!==recoveryOrderIds.get(n)||record?.status!=='uncertain'||recoveryAttempts>=recoveryLimit||!record.proposed||!record.before_fingerprint){
          result.orders.push({number:n,status:'unchanged',reason:'recuperacao_nao_autorizada'});continue;
        }
        const current=await call('recovery_detail',()=>api.getOrder(row.id,config));
        if(!sameOrderIdentity(current,row)||!eligible(current,config)||fingerprint(current)!==record.before_fingerprint){
          result.orders.push({number:n,status:'unchanged',reason:'recuperacao_pedido_divergente'});continue;
        }
        original=current;recovery=true;
      }
      if(record?.status==='deferred'&&!force&&record.rules_version===config.version&&record.catalog_version===catalogVersion&&clock()<record.retry_after){
        result.orders.push({number:n,status:'deferred',reason:record.reason,retry_after:new Date(record.retry_after).toISOString()});continue;
      }
      if(['confirmed','invoiced'].includes(record?.status)){
        const current=await call('detail',()=>api.getOrder(row.id,config));
        if(!sameOrderIdentity(current,row)){result.orders.push({number:n,status:'unchanged',reason:'pedido_identidade_divergente'});continue;}
        if(record.status==='confirmed'&&record.proposed){
          let exact=false;
          try{const expanded=catalog.expand(record.original);exact=kitSelectionValid(catalog,expanded.order,expanded.sourceIndexes,record.proposed.selected,record.proposed.body.itens,record.proposed.kit_repetition_checks);}
          catch{exact=false;}
          if(!exact){await repository.put(row.id,{...record,status:'manual_hold',reason:'kit_composicao_divergente'});
            result.orders.push({number:n,status:'unchanged',reason:'kit_composicao_divergente'});continue;}
        }
        const same=fingerprint(current)===record.after_fingerprint||record.status==='invoiced'&&Number(current.notaFiscal?.id)===record.invoice_id;
        if(same&&apply&&record.status==='confirmed'&&(record.proposed||record.outcome==='no_change')&&config.invoice?.generate_after_edit&&
           Number(current.notaFiscal?.id)===0&&!current.itens.some(blockedChildItem)&&
           (record.outcome==='no_change'||confirmed(current,record.original,record.proposed))){
          const invoiceRecord={...record,status:'invoice_sending',invoice_requested_at:new Date(clock()).toISOString()};
          await repository.put(row.id,invoiceRecord);
          let invoice;
          invoiceIssued=true;
          try{invoice=await call('emit_invoice',()=>api.emitInvoice(row.id,config));}
          catch{await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'geracao_nfe_sem_confirmacao'});result.orders.push({number:n,status:'invoice_uncertain'});continue;}
          const invoiceId=Number(invoice?.id||invoice?.notaFiscal?.id||invoice?.data?.id);
          if(!Number.isSafeInteger(invoiceId)||invoiceId<=0){await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'id_nfe_ausente'});result.orders.push({number:n,status:'invoice_uncertain'});continue;}
          await repository.put(row.id,{...record,status:'invoiced',invoice_id:invoiceId,invoice_generated_at:new Date(clock()).toISOString()});
          result.orders.push({number:n,status:'invoiced',invoice_id:invoiceId});continue;
        }
        result.orders.push({number:n,status:same?(record.status==='invoiced'?'already_invoiced':'already_confirmed'):'external_change'});continue;
      }
       if(!original)original=initialDetails.get(row.id)||await call('detail_initial',()=>api.getOrder(row.id,config));
      if(!sameOrderIdentity(original,row)){result.orders.push({number:n,status:'unchanged',reason:'pedido_identidade_divergente'});continue;}
      if(!eligible(original,config)){result.orders.push({number:n,status:'not_eligible'});continue;}
      try{
        for(const item of catalog.expand(original).order.itens){
          try{catalog.identify(item,original);}catch(e){
            if(e.message!=='modelo_nao_identificado'||!api.getProduct)throw e;
            const product=await call('resolve_product',()=>api.getProduct(item.produto.id,config));
            const components=product.estrutura?.componentes||[];
            const matched=components.length===1&&components[0].quantidade===1
              ?catalogData.products.find(p=>p.id===components[0].produto.id&&p.model_id):null;
            const attrs=identityDetails(item.descricao);
            if(!matched||!attrs||attrs.color!==color(matched.cor)||attrs.size!==matched.tamanho)throw Error('modelo_nao_identificado',{cause:e});
            catalog.config.source_models[item.codigo]=matched.model_id;
            if(repository.setSource)await repository.setSource(item.codigo,matched.model_id,{product_id:product.id,component_id:matched.id});
          }
        }
        if(!record)await repository.put(row.id,{number:row.numero,status:'inspected',original:copy(original),rules_version:config.version,updated_at:new Date(clock()).toISOString()});
        previews.push({row,original,candidates:catalog.candidates(original),recovery,
          recovery_attempted_at:record?.recovery_attempted_at,recovery_attempt_history:record?.recovery_attempt_history||[]});
      }
      catch(e){await defer(row,original,e.message);result.orders.push({number:n,status:'unchanged',reason:e.message});}
    }
    // Shared candidate stock read for the micro-batch. Adapter handles paging/chunking and reports requests.
    const invoiceIssuedBeforePreviews=invoiceIssued;
    let candidates=[...new Set(previews.flatMap(p=>p.candidates))];
    let balances=candidates.length&&!invoiceIssued?new Map(await call('stock',()=>api.stock(candidates,config))):new Map();
    let stockAt=clock();const commitments=new Map();
    // When updates do not reserve in Bling, keep conservative holds until explicitly reconciled/released.
    if(!config.stock.reserves_on_update||uncertainReservations)for(const record of Object.values(saved.orders||{})){
      if((['confirmed','manual_hold'].includes(record.status)||allowPendingOtherOrders&&['sent','uncertain','invoice_sending','invoice_uncertain'].includes(record.status))&&!record.allocation_released){
        const allocations=record.allocation||record.proposed?.selected?.map((p,i)=>({sku:p.sku_pai,quantity:record.proposed.body.itens[i].quantidade}))||(supervised?record.after?.itens?.map(i=>({sku:i.codigo,quantity:i.quantidade})):[])||[];
        for(const a of allocations)commitments.set(a.sku,(commitments.get(a.sku)||0n)+dec(a.quantity));
      }
    }
    for(let previewIndex=0;previewIndex<previews.length;previewIndex++){const pre=previews[previewIndex];
      if(invoiceIssuedBeforePreviews)break;
      const {row,original}=pre;
      if(!invoiceIssued&&clock()-stockAt>config.stock.max_age_ms){
        balances=new Map(await call('stock_refresh',()=>api.stock(candidates,config)));stockAt=clock();
      }
      const fresh=await call('detail_final',()=>api.getOrder(row.id,config));
      if(!invoiceIssued&&clock()-stockAt>config.stock.max_age_ms){
        balances=new Map(await call('stock_refresh',()=>api.stock(candidates,config)));stockAt=clock();
      }
      if(!eligible(fresh,config)||fingerprint(fresh)!==fingerprint(original)){
        result.orders.push({number:row.numero,status:'unchanged',reason:'pedido_mudou'});continue;
      }
      const effective=new Map([...balances].map(([s,v])=>[s,decimalString(dec(v)-(commitments.get(s)||0n))]));
      let proposed;try{proposed=plan(fresh,catalog,effective);}catch(e){await defer(row,original,e.message,pre.candidates);result.orders.push({number:row.numero,status:'unchanged',reason:e.message});continue;}
      if(supervised&&uncertainReservations&&!invariantReservationChoice(fresh,catalog,balances,commitments,proposed)){
        result.orders.push({number:row.numero,status:'unchanged',reason:'reserva_incerta_afeta_escolha'});continue;
      }
      const summary={number:row.numero,total:fresh.total,changes:proposed.selected.map((p,i)=>({from:fresh.itens[proposed.sourceIndexes[i]].codigo,to:p.sku_pai,quantity:proposed.body.itens[i].quantidade})),
        ...(proposed.kit_substitutions.length?{kit_substitutions:proposed.kit_substitutions}:{})};
      if(!proposed.changed){
        proposed.selected.forEach((p,i)=>commitments.set(p.sku_pai,(commitments.get(p.sku_pai)||0n)+dec(proposed.body.itens[i].quantidade)));
        const unchangedRecord={number:row.numero,status:'confirmed',outcome:'no_change',original:copy(original),
          rules_version:config.version,catalog_version:catalogVersion,after:projection(fresh),after_fingerprint:fingerprint(fresh),
          allocation:proposed.selected.map((p,i)=>({sku:p.sku_pai,quantity:proposed.body.itens[i].quantidade})),updated_at:new Date(clock()).toISOString()};
        if(apply)await repository.put(row.id,unchangedRecord);
        if(apply&&config.invoice?.generate_after_edit&&!fresh.itens.some(blockedChildItem)){
          const invoiceRecord={...unchangedRecord,status:'invoice_sending',invoice_requested_at:new Date(clock()).toISOString()};
          await repository.put(row.id,invoiceRecord);
          let invoice;
          invoiceIssued=true;
          try{invoice=await call('emit_invoice',()=>api.emitInvoice(row.id,config));}
          catch{await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'geracao_nfe_sem_confirmacao'});result.orders.push({...summary,status:'invoice_uncertain'});break;}
          const invoiceId=Number(invoice?.id||invoice?.notaFiscal?.id||invoice?.data?.id);
          if(!Number.isSafeInteger(invoiceId)||invoiceId<=0){await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'id_nfe_ausente'});result.orders.push({...summary,status:'invoice_uncertain'});break;}
          await repository.put(row.id,{...unchangedRecord,status:'invoiced',invoice_id:invoiceId,invoice_generated_at:new Date(clock()).toISOString()});
          result.orders.push({...summary,status:'invoiced',invoice_id:invoiceId});continue;
        }
        result.orders.push({...summary,status:'no_change'});continue;
      }
      if(!apply){
        proposed.selected.forEach((p,i)=>commitments.set(p.sku_pai,(commitments.get(p.sku_pai)||0n)+dec(proposed.body.itens[i].quantidade)));
        result.orders.push({...summary,status:'planned'});continue;
      }
      const record={number:row.numero,status:'sent',original:copy(original),before_fingerprint:fingerprint(fresh),
        proposed:copy(proposed),rules_version:config.version,catalog_version:catalogVersion,updated_at:new Date(clock()).toISOString()};
      if(pre.recovery){
        record.recovery_attempt_history=[...pre.recovery_attempt_history,...(pre.recovery_attempted_at?[pre.recovery_attempted_at]:[])];
        record.recovery_attempted_at=new Date(clock()).toISOString();
      }
      // Persist before the side effect. A failed save must prevent the write.
      await repository.put(row.id,record);
      let writeError=null;try{await call('write',()=>api.updateOrder(row.id,proposed.body,config));}catch(e){writeError=e;}
      let after;
      try{after=await call('confirm',()=>api.getOrder(row.id,config));}catch{
        await repository.put(row.id,{...record,status:'uncertain',reason:'confirmacao_indisponivel'});
        result.orders.push({...summary,status:'uncertain'});break;
      }
      if(!confirmed(after,fresh,proposed)){
        await repository.put(row.id,{...record,status:'uncertain',reason:writeError?'resposta_de_escrita_incerta':'resultado_divergente',after:projection(after)});
        result.orders.push({...summary,status:'uncertain'});break;
      }
      const confirmedRecord={...record,status:'confirmed',after:projection(after),after_fingerprint:fingerprint(after),
        allocation:proposed.selected.map((p,i)=>({sku:p.sku_pai,quantity:proposed.body.itens[i].quantidade}))};
      await repository.put(row.id,confirmedRecord);
      if(config.invoice?.generate_after_edit){
        if(after.itens.some(blockedChildItem)){
          await repository.put(row.id,{...confirmedRecord,reason:'rn_infantil_nao_autorizado'});
          result.orders.push({...summary,status:'confirmed',reason:'rn_infantil_nao_autorizado'});continue;
        }
        const invoiceRecord={...confirmedRecord,status:'invoice_sending',invoice_requested_at:new Date(clock()).toISOString()};
        await repository.put(row.id,invoiceRecord);
        let invoice;
        invoiceIssued=true;
        try{invoice=await call('emit_invoice',()=>api.emitInvoice(row.id,config));}
        catch{await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'geracao_nfe_sem_confirmacao'});result.orders.push({...summary,status:'invoice_uncertain'});break;}
        const invoiceId=Number(invoice?.id||invoice?.notaFiscal?.id||invoice?.data?.id);
        if(!Number.isSafeInteger(invoiceId)||invoiceId<=0){await repository.put(row.id,{...invoiceRecord,status:'invoice_uncertain',reason:'id_nfe_ausente'});result.orders.push({...summary,status:'invoice_uncertain'});break;}
        await repository.put(row.id,{...confirmedRecord,status:'invoiced',invoice_id:invoiceId,invoice_generated_at:new Date(clock()).toISOString()});
        result.orders.push({...summary,status:'invoiced',invoice_id:invoiceId});
      }else result.orders.push({...summary,status:'confirmed'});
      // Every choice after the shared stock read consumes a local hold. This keeps the
      // remaining batch safe without another stock request after an NF-e attempt.
      proposed.selected.forEach((p,i)=>commitments.set(p.sku_pai,(commitments.get(p.sku_pai)||0n)+dec(proposed.body.itens[i].quantidade)));
    }
    for(const number of requested)if(!result.orders.some(o=>o.number===number))result.orders.push({number,status:'not_processed',reason:'lote_interrompido'});
    result.orders.sort((a,b)=>requested.indexOf(a.number)-requested.indexOf(b.number));
    result.finished_at=new Date(clock()).toISOString();
    result.reads=result.calls.filter(c=>!['write','emit_invoice'].includes(c.op)).length;result.writes=result.calls.filter(c=>['write','emit_invoice'].includes(c.op)).length;
    return result;
  } finally {await repository.release();}
}
async function reconcilePending({api,repository,catalog:catalogData,config,numbers}){
  await repository.acquire(config.account_id);const results=[];
  try{const saved=await repository.load();for(const [id,r] of Object.entries(saved.orders||{})){
    if(!['sent','uncertain','invoice_sending','invoice_uncertain'].includes(r.status))continue;
    if(numbers&&!numbers.includes(r.number))continue;
    let current;try{current=await api.getOrder(Number(id),config);}
    catch{results.push({number:r.number,status:'uncertain',reason:'consulta_de_reconciliacao_indisponivel'});continue;}
    const linkedInvoice=Number(current.notaFiscal?.id);
    if(['sent','uncertain'].includes(r.status)&&Number.isSafeInteger(linkedInvoice)&&linkedInvoice>0){
      if(invoiceMatchesPlan(current,r.original,r.proposed)){
        await repository.put(id,{...r,status:'invoiced',invoice_id:linkedInvoice,invoice_reconciled_at:new Date().toISOString()});
        results.push({number:r.number,status:'invoiced',invoice_id:linkedInvoice});
      }else{
        await repository.put(id,{...r,status:'external_invoiced',invoice_id:linkedInvoice,allocation_released:true,
          reason:'nfe_vinculada_com_itens_divergentes',invoice_reconciled_at:new Date().toISOString()});
        results.push({number:r.number,status:'external_invoiced',invoice_id:linkedInvoice,reason:'nfe_vinculada_com_itens_divergentes'});
      }
      continue;
    }
    if(['invoice_sending','invoice_uncertain'].includes(r.status)){
      const invoiceId=Number(current.notaFiscal?.id);
      if(Number.isSafeInteger(invoiceId)&&invoiceId>0){await repository.put(id,{...r,status:'invoiced',invoice_id:invoiceId,invoice_reconciled_at:new Date().toISOString()});results.push({number:r.number,status:'invoiced',invoice_id:invoiceId});}
      else results.push({number:r.number,status:'invoice_uncertain',reason:'nfe_ainda_nao_vinculada_sem_reemissao'});
      continue;
    }
    if(r.proposed&&confirmed(current,r.original,r.proposed)){
      let exact=false;
      try{const catalog=new Catalog(catalogData,config),expanded=catalog.expand(r.original);
        exact=kitSelectionValid(catalog,expanded.order,expanded.sourceIndexes,r.proposed.selected,r.proposed.body.itens,r.proposed.kit_repetition_checks);}
      catch{exact=false;}
      if(!exact){await repository.put(id,{...r,status:'manual_hold',reason:'kit_composicao_divergente'});
        results.push({number:r.number,status:'manual_hold',reason:'kit_composicao_divergente'});continue;}
      await repository.put(id,{...r,status:'confirmed',after:projection(current),after_fingerprint:fingerprint(current),reconciled_at:new Date().toISOString(),
        allocation:r.proposed.selected.map((p,i)=>({sku:p.sku_pai,quantity:r.proposed.body.itens[i].quantidade}))});
      results.push({number:r.number,status:'confirmed'});
    }else results.push({number:r.number,status:'uncertain',reason:'resultado_ainda_nao_confirmado_sem_reenvio'});
  }return results;}finally{await repository.release();}
}
module.exports={Catalog,plan,confirmed,projection,fingerprint,totalCents,cents,dec,runBatch,reconcilePending,invariantReservationChoice,blockedChildItem};
