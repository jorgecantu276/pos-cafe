import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Two independent PostgreSQL connections, in a disposable test cluster only.
export async function clipReconcileConcurrencyCases(db,connection,ids) {
  const reg=randomUUID(),request=randomUUID(),product=randomUUID(),provider=`pinpad-${randomUUID()}`,transaction=randomUUID();
  await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Concurrencia Clip',50,'Bebidas',true,false,'{}')",[product]);
  await db.query('update public.pos_inventory_settings set enabled=true where singleton');
  await db.query("update public.pos_inventory_items set mode='counted',quantity=5 where product_id=$1",[product]);
  await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'closed')",[reg,ids.cashier]);
  const quote={total:50,items:[{product:{id:product,name:'Concurrencia Clip',price:50,displayExtras:[],note:''},quantity:1}],payment_method:'tarjeta',tender_mxn:0,exchange_rate:20,pager_number:1};
  await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence) values($1,$2,$3,'{}',$4,'failed','RACECLIP',$5,now(),jsonb_build_object('provider_recheck',true))",[request,ids.cashier,reg,quote,provider]);
  const evidence={reference:`pos-${request}`,device:'RACECLIP',amount_cents:5000,paid_cents:5000,tip_cents:0,currency:'MXN',status:'COMPLETED',transaction};
  const a=await connection('service_role'),b=await connection('service_role');
  try {
    await a.query('begin');
    const sql='select public.pos_clip_recover_failed_approval($1,$2,0,$3,null) as value';
    assert.equal((await a.query(sql,[request,provider,evidence])).rows[0].value,'saved');
    const pending=b.query(sql,[request,provider,evidence]);
    const waiting=await Promise.race([pending.then(()=>false),new Promise(resolve=>setTimeout(()=>resolve(true),150))]);
    assert.equal(waiting,true,'second worker waits for the first transaction');
    await a.query('commit');
    assert.equal((await pending).rows[0].value,'changed');
    assert.equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,1);
    assert.equal((await db.query('select quantity from public.pos_inventory_items where product_id=$1',[product])).rows[0].quantity,4);
    assert.equal((await db.query("select count(*)::int n from public.pos_inventory_movements where product_id=$1 and kind='sale'",[product])).rows[0].n,1);
    assert.equal((await db.query('select status from cafe_private.clip_shift_adjustments where request_id=$1',[request])).rows[0].status,'approved');
    const predecessor=randomUUID(), successor=randomUUID(), nextDrawer=randomUUID(), nextProvider='pinpad-'+randomUUID();
    const nextQuote={...quote,pager_number:2};
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'closed')",[nextDrawer,ids.admin]);
    await db.query(`insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence)
      values($1,$2,$3,'{}',$4,'failed','RACECLIP',$5,now(),'{"late_webhook":true}')`,[predecessor,ids.cashier,reg,nextQuote,nextProvider]);
    await db.query(`insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,parked_at,previous_attempt_id)
      values($1,$2,$3,'{}',$4,'failed',now(),$5)`,[successor,ids.admin,nextDrawer,nextQuote,predecessor]);
    await db.query('update cafe_private.inventory_reservations set request_id=$1 where request_id=$2',[successor,predecessor]);
    // Mark the old attempt transferred before the late notification is visible.
    await db.query("update cafe_private.clip_payments set evidence='{}' where request_id=$1",[predecessor]);
    await db.query(`update cafe_private.clip_payments set parked_done_at=now(),evidence='{"late_webhook":true}' where request_id=$1`,[predecessor]);
    const lateEvidence={...evidence,reference:'pos-'+predecessor,transaction:randomUUID()};
    await db.query('begin');
    try {
      await db.query('select 1 from cafe_private.clip_payments where request_id=$1 for update',[successor]);
      await assert.rejects(a.query(sql,[predecessor,nextProvider,lateEvidence]),{code:'55P03'});
      assert.equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[predecessor])).rows[0].n,0);
    } finally { await db.query('rollback'); }
    assert.equal((await a.query(sql,[predecessor,nextProvider,lateEvidence])).rows[0].value,'saved');
    assert.equal((await db.query('select count(*)::int n from public.orders where request_id=any($1)',[[predecessor,successor]])).rows[0].n,1);
    console.log('PASS 11 Clip independent-connection concurrent recovery assertions');return 11;
  } finally {await a.query('rollback').catch(()=>{});await a.end();await b.end();}
}
