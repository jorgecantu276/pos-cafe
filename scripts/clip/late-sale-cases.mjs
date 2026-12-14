import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Requires isolated PostgreSQL with migrations through 037 and no open drawer.
export async function clipLateSaleCases(db,ids) {
  const register=randomUUID(),request=randomUUID(),product=randomUUID();
  const provider=`pinpad-${randomUUID()}`,transaction=randomUUID();
  const call=async(name,...args)=>(await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as value`,args)).rows[0].value;
  let checks=0;const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  await db.query('begin');
  try {
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Producto prueba ajuste',50,'Bebidas',true,false,'{}')",[product]);
    await db.query("update public.pos_inventory_settings set enabled=true where singleton");
    await db.query("update public.pos_inventory_items set mode='counted',quantity=5 where product_id=$1",[product]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
    const payload={register_id:register,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,
      payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.cashier]);await db.query('set local role authenticated');
    await call('pos_clip_prepare',request,payload);
    await db.query('reset role');await db.query('set local role service_role');
    equal((await call('pos_clip_claim',request,ids.cashier,'TESTSERIAL')).claimed,true);
    await call('pos_clip_attach',request,ids.cashier,provider);
    await db.query('reset role');await db.query('set local role authenticated');
    equal(await call('pos_clip_park',request),true);
    const before=await call('pos_shift_summary',register);
    const cut=await call('pos_close_shift',register,100,JSON.stringify([]),before);
    equal(Number(cut.total_sales),0);
    await db.query('reset role');
    const savedCut=(await db.query('select to_jsonb(s) value from public.shifts s where register_id=$1',[register])).rows[0].value;
    await db.query("update cafe_private.clip_shift_adjustments set status='approved' where request_id=$1",[request]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.admin]);await db.query('set local role authenticated');
    equal(await call('pos_clip_ack_shift_adjustment',request),false);
    await db.query('reset role');
    await db.query("update cafe_private.clip_shift_adjustments set status='pending' where request_id=$1",[request]);
    // With the only reader still uncertain, serve a distinct cash order in the
    // next shift. The same reader becomes reusable after the original resolves.
    const nextRegister=randomUUID(),nextRequest=randomUUID();
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[nextRegister,ids.cashier]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.cashier]);await db.query('set local role authenticated');
    equal((await call('pos_checkout',nextRequest,{...payload,register_id:nextRegister,pager_number:2,payment_method:'efectivo',tender_mxn:50})).total,50);
    await db.query('reset role');
    await db.query('set local role service_role');
    equal(await call('pos_clip_release_reader',request,ids.cashier,provider,'TESTSERIAL','REJECTED',0),true);
    await db.query('reset role');
    const cardRequest=randomUUID(),cardProvider=`pinpad-${randomUUID()}`,cardTransaction=randomUUID();
    await db.query('set local role authenticated');
    await call('pos_clip_prepare',cardRequest,{...payload,register_id:nextRegister,pager_number:3});
    await db.query('reset role');await db.query('set local role service_role');
    equal((await call('pos_clip_claim',cardRequest,ids.cashier,'TESTSERIAL')).claimed,true);
    await call('pos_clip_attach',cardRequest,ids.cashier,cardProvider);
    const evidence={reference:`pos-${request}`,device:'TESTSERIAL',amount_cents:5000,paid_cents:5000,tip_cents:0,
      currency:'MXN',status:'COMPLETED',transaction,webhook_revision:0};
    const sale=await call('pos_clip_settle_checked',request,ids.cashier,provider,'completed',evidence);
    equal(sale.total,50);equal(typeof sale.ticket_number,'number');
    const replay=await call('pos_clip_settle_checked',request,ids.cashier,provider,'completed',evidence);
    equal(replay.id,sale.id);equal(replay.ticket_number,sale.ticket_number);
    equal((await call('pos_clip_get',request,ids.cashier)).result.id,sale.id);
    equal((await call('pos_clip_settle_checked',cardRequest,ids.cashier,cardProvider,'completed',
      {...evidence,reference:`pos-${cardRequest}`,transaction:cardTransaction})).total,50);
    await db.query('reset role');
    equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,1);
    equal((await db.query('select count(*)::int n from public.pos_inventory_movements where order_id=$1 and kind=$2',[sale.id,'sale'])).rows[0].n,1);
    equal((await db.query('select quantity from public.pos_inventory_items where product_id=$1',[product])).rows[0].quantity,2);
    equal((await db.query('select count(*)::int n from cafe_private.inventory_reservations where request_id=$1',[request])).rows[0].n,0);
    equal((await db.query('select to_jsonb(s) value from public.shifts s where register_id=$1',[register])).rows[0].value,savedCut);
    equal((await db.query('select sale_id from cafe_private.clip_shift_adjustments where request_id=$1',[request])).rows[0].sale_id,sale.id);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.admin]);await db.query('set local role authenticated');
    equal(Number((await call('pos_shift_summary',register)).total_sales),0);
    equal(Number((await call('pos_shift_summary',nextRegister)).total_sales),100);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.cashier]);
    const nextSummary=await call('pos_shift_summary',nextRegister);
    equal(Number((await call('pos_close_shift',nextRegister,150,JSON.stringify([]),nextSummary)).total_sales),100);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.admin]);
    const adjustments=await call('pos_clip_shift_adjustments');
    equal(adjustments.some(a=>a.request_id===request&&a.sale_id===sale.id&&a.ticket_number===sale.ticket_number),true);
    await db.query('reset role');
    await db.query("update cafe_private.clip_payments set evidence=evidence||'{\"late_webhook\":true}'::jsonb where request_id=$1",[request]);
    await db.query('set local role authenticated');
    equal(await call('pos_clip_ack_shift_adjustment',request),false);
    await db.query('reset role');
    await db.query("update cafe_private.clip_payments set evidence=evidence||'{\"late_webhook\":false}'::jsonb where request_id=$1",[request]);
    await db.query('set local role authenticated');
    equal(await call('pos_clip_ack_shift_adjustment',request),true);
    equal(await call('pos_clip_ack_shift_adjustment',request),true);
    const report=await call('pos_sales_report','all',null,null,sale.id,0,null);
    equal(Number(report.summary.sales),50);equal(report.orders.length,1);equal(report.orders[0].id,sale.id);
  } finally {await db.query('rollback');}
  console.log(`PASS ${checks} post-shift sale assertions: single folio, stock, immutable cut, separate adjustment, sales report and replay`);
  return checks;
}
