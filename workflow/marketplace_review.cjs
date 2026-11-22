'use strict';
const {unwrap}=require('./adapters.cjs');

const normalize=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function identification(order,marketplace,model,color,size){
 const item=order.itens[0];
 return {[String(order.numero)]:{order_id:order.id,marketplace_order:String(order.numeroLoja),items:{
  [item.codigo]:{product_id:item.produto?.id,description:item.descricao,model_id:String(model),color,size:String(size),evidence:marketplace}
 }}};
}
async function reviewOrder(order,{tools,catalog,config}){
 if(order.itens?.length!==1||!order.numeroLoja||!order.itens[0]?.codigo)return null;
 const item=order.itens[0],store=Number(order.loja?.id);
 if(store===Number(config.marketplace_store_ids?.shein)){
  const data=unwrap(await tools.mcp__codex_apps__sheinmac_shein_order_detail({order_no:String(order.numeroLoja)}));
  const found=data.info?.filter(x=>x.orderNo===String(order.numeroLoja));
  if(found?.length!==1||found[0].orderGoodsInfoList?.length!==1)return null;
  const goods=found[0].orderGoodsInfoList[0];
  if(goods.sellerSku!==item.codigo)return null;
  const aliases=(catalog.sku_aliases||[]).filter(a=>a.marketplace==='shein'&&a.sku===goods.skuCode&&a.item_number===goods.goodsSn);
  if(aliases.length!==1)return null;
  const alias=aliases[0],attr=goods.skuAttribute?.find(a=>a.language==='PT')?.attrName;
  if(!attr||normalize(attr)!==normalize(`${alias.cor}-${alias.tamanho}`))return null;
  return identification(order,'shein_order_detail',alias.model_id,alias.cor,alias.tamanho);
 }
 if(store===Number(config.marketplace_store_ids?.tiktok)){
  const data=unwrap(await tools.mcp__codex_apps__tiktokmac_tiktok_get_order({ids:String(order.numeroLoja)}));
  const found=data.orders?.filter(x=>x.id===String(order.numeroLoja));
  if(found?.length!==1||found[0].line_items?.length!==1)return null;
  const line=found[0].line_items[0];
  if(line.sku_id!==item.codigo||line.product_name!==item.descricao||!/^\d+$/.test(line.sku_name||''))return null;
  const product=unwrap(await tools.mcp__codex_apps__tiktokmac_tiktok_get_product({product_id:line.product_id}));
  if(product.id!==line.product_id||product.title!==line.product_name||!product.skus?.some(s=>s.id===line.sku_id))return null;
  const model=config.shein_models?.[product.external_product_id],definition=catalog.models?.[model];
  if(!definition?.grade.map(String).includes(line.sku_name))return null;
  const title=` ${normalize(product.title)} `;
  const colors=(definition.colors||[]).filter(c=>title.includes(` ${normalize(c)} `));
  if(colors.length!==1)return null;
  return identification(order,'tiktok_order_and_product',model,colors[0],line.sku_name);
 }
 return null;
}
module.exports={reviewOrder};
