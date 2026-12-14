import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Disposable PostgreSQL only. Each scenario rolls back its changes.
export async function clipSameTerminalManualCases(db) {
  let checks=0;
  for (const [sameCashier,sameShift] of [[true,true],[false,false]]) checks+=await runCase(db,sameCashier,sameShift);
  console.log(`PASS ${checks} one-terminal manual fallback checks`);
  return checks;
}

async function runCase(db,sameCashier,sameShift) {
  const actor=randomUUID(), oldActor=sameCashier?actor:randomUUID(), oldRegister=randomUUID();
  const newRegister=sameShift?oldRegister:randomUUID(), product=randomUUID(), oldRequest=randomUUID();
  const request1=randomUUID(),provider=`pinpad-${randomUUID()}`;
  const call=async(name,...args)=>(await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as value`,args)).rows[0].value;
  let checks=0;
  const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const denied=async(fn)=>{await db.query('savepoint expected_failure');try{await assert.rejects(fn);checks++;}finally{await db.query('rollback to savepoint expected_failure');await db.query('release savepoint expected_failure');}};
  await db.query('begin');
  try {
    await db.query('insert into auth.users(id) values($1)',[actor]);
    await db.query("insert into public.profiles(id,full_name,username,role) values($1,'Test cashier',$2,'cashier')",[actor,`cash-${actor}`]);
    if (!sameCashier) {
      await db.query('insert into auth.users(id) values($1)',[oldActor]);
      await db.query("insert into public.profiles(id,full_name,username,role) values($1,'Old cashier',$2,'cashier')",[oldActor,`cash-${oldActor}`]);
    }
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Prueba manual',50,'Bebidas',true,false,'{}')",[product]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[oldRegister,oldActor]);
    const quote={total:50,items:[],payment_method:'tarjeta',tender_mxn:0,exchange_rate:20,pager_number:1};
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at) values($1,$2,$3,'{}',$4,'pending','TESTSERIAL1',$5,now())",[oldRequest,oldActor,oldRegister,quote,provider]);
    const oldKey=(await db.query('select webhook_key from cafe_private.clip_payments where request_id=$1',[oldRequest])).rows[0].webhook_key;
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[oldActor]);
    await db.query('set local role authenticated');
    if (!sameShift) {
      const preview=await call('pos_shift_summary',oldRegister);
      await call('pos_close_shift',oldRegister,100,JSON.stringify([]),preview);
    }
    await db.query('reset role');
    if (!sameShift) await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[newRegister,actor]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role authenticated');
    const payload={register_id:newRegister,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,
      payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
    await call('pos_clip_prepare_manual',request1,payload);
    await denied(()=>call('pos_clip_manual_handoff',request1,true));
    await db.query('reset role');await db.query('set local role service_role');
    // An early webhook can attach a provider ID while the POST is still in
    // flight: it must not permit manual handoff before the local finish marker.
    await call('pos_clip_notify',oldRequest,oldKey,provider);
    await db.query('reset role');await db.query('set local role authenticated');
    await denied(()=>call('pos_clip_manual_handoff',request1,true));
    await db.query('reset role');await db.query('set local role service_role');
    equal(await call('pos_clip_finish_local_dispatch',oldRequest,oldActor),true);
    await db.query('reset role');await db.query('set local role authenticated');
    // A completed local POST does not establish that the terminal is free.
    await denied(()=>call('pos_clip_manual_handoff',request1,true));
    await db.query('reset role');await db.query('set local role service_role');
    const revision=(await call('pos_clip_get',oldRequest,oldActor)).late_webhook_revision;
    equal(await call('pos_clip_release_reader',oldRequest,oldActor,provider,'TESTSERIAL1','REJECTED',revision),true);
    await db.query('reset role');await db.query('set local role authenticated');
    equal(await call('pos_clip_manual_handoff',request1,true),true);
    await denied(()=>call('pos_clip_record_manual',request1));
    const receipt='rec-'+request1;
    equal(await call('pos_clip_release_manual_reader',request1),true);
    equal((await call('pos_clip_parked')).some(row=>row.requestId===request1&&row.state==='manual_pending'&&!row.blocksCard),true);
    await db.query('savepoint independent_card');
    const next=randomUUID();
    await call('pos_clip_prepare',next,payload);
    await db.query('reset role');await db.query('set local role service_role');
    equal((await call('pos_clip_claim',next,actor,'TESTSERIAL1')).claimed,true);
    await db.query('reset role');await db.query('set local role authenticated');
    await db.query('rollback to savepoint independent_card');await db.query('release savepoint independent_card');
    const sale=await call('pos_clip_record_manual_receipt',request1,receipt);
    equal((await call('pos_clip_record_manual_receipt',request1,' '+receipt.toUpperCase()+' ')).id,sale.id);
    const another=randomUUID();
    await call('pos_clip_prepare_manual',another,payload);
    equal(await call('pos_clip_manual_handoff',another,true),true);
    await denied(()=>call('pos_clip_record_manual_receipt',another,receipt));
    equal((await call('pos_clip_record_manual_receipt',another,'rec-'+another)).total,50);
  } finally {await db.query('rollback');}
  return checks;
}
