import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Disposable PostgreSQL after migration 035, with no open drawer.
export async function clipShiftAdjustmentCases(db) {
  const actor=randomUUID(), admin=randomUUID(), register=randomUUID(), request=randomUUID();
  const provider=`pinpad-${randomUUID()}`, transaction=randomUUID();
  const call=async(name,...args)=>(await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as value`,args)).rows[0].value;
  let checks=0;
  const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const denied=async(fn)=>{await db.query('savepoint expected_failure');try{await assert.rejects(fn);checks++;}finally{await db.query('rollback to savepoint expected_failure');await db.query('release savepoint expected_failure');}};
  await db.query('begin');
  try {
    await db.query('insert into auth.users(id) values($1),($2)',[actor,admin]);
    await db.query("insert into public.profiles(id,full_name,username,role) values($1,'Test cashier',$3,'cashier'),($2,'Test admin',$4,'admin')",[actor,admin,`cash-${actor}`,`admin-${admin}`]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,actor]);
    const quote={total:225,items:[],payment_method:'tarjeta',tender_mxn:0,exchange_rate:20,pager_number:1};
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at) values($1,$2,$3,'{}',$4,'pending','TESTSERIAL',$5,now())",[request,actor,register,quote,provider]);
    await db.query('savepoint unparked');
    await db.query('update cafe_private.clip_payments set parked_at=null where request_id=$1',[request]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role authenticated');
    const preview=await call('pos_shift_summary',register);
    await denied(()=>call('pos_close_shift',register,100,JSON.stringify([]),preview));
    await db.query('rollback to savepoint unparked');
    await db.query('release savepoint unparked');
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role authenticated');
    const closed=await call('pos_close_shift',register,100,JSON.stringify([]),preview);
    equal(Number(closed.total_sales),0);
    await denied(()=>call('pos_clip_shift_adjustments'));
    await db.query('reset role');
    const cutBefore=(await db.query('select to_jsonb(s) value from public.shifts s where register_id=$1',[register])).rows[0].value;
    const ledger=(await db.query('select status,amount_cents::int,register_id,original_actor_id from cafe_private.clip_shift_adjustments where request_id=$1',[request])).rows[0];
    equal(ledger,{status:'pending',amount_cents:22500,register_id:register,original_actor_id:actor});
    // Known blocker: old unique indexes still couple this historic attempt to
    // the next shift. These assertions document the limitation, not acceptance.
    const laterRegister=randomUUID();
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[laterRegister,actor]);
    await denied(()=>db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state) values($1,$2,$3,'{}',$4,'prepared')",[randomUUID(),actor,laterRegister,quote]));
    await denied(()=>db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial) values($1,$2,$3,'{}',$4,'dispatching','TESTSERIAL')",[randomUUID(),admin,laterRegister,quote]));
    const key=(await db.query('select webhook_key from cafe_private.clip_payments where request_id=$1',[request])).rows[0].webhook_key;
    await db.query('set local role service_role');
    await call('pos_clip_notify',request,key,provider);
    const evidence={reference:`pos-${request}`,device:'TESTSERIAL',amount_cents:22500,paid_cents:22500,tip_cents:0,currency:'MXN',status:'COMPLETED',transaction,webhook_revision:0};
    await denied(()=>call('pos_clip_settle',request,actor,provider,'completed',evidence));
    evidence.webhook_revision=1;
    equal(await call('pos_clip_settle',request,actor,provider,'completed',evidence),null);
    equal(await call('pos_clip_settle',request,actor,provider,'completed',evidence),null);
    await denied(()=>call('pos_clip_settle',request,actor,provider,'completed',{...evidence,transaction:randomUUID()}));
    await db.query('reset role');
    equal((await db.query('select to_jsonb(s) value from public.shifts s where register_id=$1',[register])).rows[0].value,cutBefore);
    equal((await db.query('select count(*)::int n from public.orders where register_id=$1',[register])).rows[0].n,0);
    equal((await db.query('select state from cafe_private.clip_payments where request_id=$1',[request])).rows[0].state,'pending');
    equal((await db.query('select status from cafe_private.clip_shift_adjustments where request_id=$1',[request])).rows[0].status,'approved');
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[admin]);
    await db.query('set local role authenticated');
    equal((await call('pos_clip_shift_adjustments')).some(item=>item.request_id===request&&item.status==='approved'),true);
    equal(await call('pos_clip_ack_shift_adjustment',request),true);
    equal(await call('pos_clip_ack_shift_adjustment',request),true);
  } finally { await db.query('rollback'); }
  console.log(`PASS ${checks} late Clip adjustment assertions: immutable cut, replay, identity and permissions`);
  return checks;
}
