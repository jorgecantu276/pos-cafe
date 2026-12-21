import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Disposable database, synthetic provider evidence, migrations through 045.
export async function clipReconcileQueueCases(db,ids) {
  const register=randomUUID(),request=randomUUID(),product=randomUUID(),provider=`pinpad-${randomUUID()}`,transaction='a'+randomUUID().slice(1),worker=randomUUID(),other=randomUUID();
  const call=async(name,...args)=>(await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) value`,args)).rows[0].value;
  let checks=0;const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const rejected=async (action,pattern)=>{
    await db.query('savepoint rejected_lease');
    await assert.rejects(action,pattern);checks++;
    await db.query('rollback to savepoint rejected_lease');
    await db.query('release savepoint rejected_lease');
  };
  await db.query('begin');
  try {
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Producto cola Clip',50,'Bebidas',true,false,'{}')",[product]);
    await db.query('update public.pos_inventory_settings set enabled=true where singleton');
    await db.query("update public.pos_inventory_items set mode='counted',quantity=5 where product_id=$1",[product]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
    const quote={total:50,items:[{product:{id:product,name:'Producto cola Clip',price:50,displayExtras:[],note:''},quantity:1}],payment_method:'tarjeta',tender_mxn:0,exchange_rate:20,pager_number:1};
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence) values($1,$2,$3,'{}',$4,'failed','TESTQUEUE',null,now(),jsonb_build_object('late_webhook',true))",[request,ids.cashier,register,quote]);
    await db.query('insert into cafe_private.clip_webhook_hints(request_id,provider_id) values($1,$2)',[request,provider]);
    await db.query("update public.cash_registers set status='closed' where id=$1",[register]);
    const evidence={reference:`pos-${request}`,device:'TESTQUEUE',amount_cents:5000,paid_cents:5000,tip_cents:0,currency:'MXN',status:'COMPLETED',transaction};
    await db.query('set local role service_role');
    equal(await call('pos_clip_recover_failed_approval',request,provider,0,evidence,null),'saved');
    equal((await call('pos_clip_get',request,ids.cashier)).state,'completed');
    equal(await call('pos_clip_recover_failed_approval',request,provider,0,evidence,null),'changed');
    await db.query('reset role');
    equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,1);
    equal((await db.query('select quantity from public.pos_inventory_items where product_id=$1',[product])).rows[0].quantity,4);
    equal((await db.query('select count(*)::int n from public.pos_inventory_movements where product_id=$1 and kind=$2',[product,'sale'])).rows[0].n,1);
    equal((await db.query('select status from cafe_private.clip_shift_adjustments where request_id=$1',[request])).rows[0].status,'approved');
    // A differently cased UUID is still the same provider transaction. Recovery
    // must roll back the entire attempted second sale, even after a lost webhook.
    await db.query('savepoint case_replay_fixture');
    const caseReplay=randomUUID(),caseProvider=`pinpad-${randomUUID()}`;
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence) values($1,$2,$3,'{}',$4,'failed','TESTQUEUE',$5,now(),jsonb_build_object('provider_recheck',true))",[caseReplay,ids.cashier,register,quote,caseProvider]);
    await db.query('set local role service_role');
    await rejected(()=>call('pos_clip_recover_failed_approval',caseReplay,caseProvider,0,{...evidence,reference:`pos-${caseReplay}`,transaction:transaction.toUpperCase()},null),/duplicate key value/);
    await db.query('reset role');
    equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[caseReplay])).rows[0].n,0);
    equal((await db.query('select provider_transaction,state from cafe_private.clip_payments where request_id=$1',[caseReplay])).rows[0],{provider_transaction:null,state:'failed'});
    // Restore the fixture's inventory hold and all associated state before
    // exercising the independent worker scenarios below.
    await db.query('rollback to savepoint case_replay_fixture');
    await db.query('release savepoint case_replay_fixture');
    const duplicate=randomUUID(),duplicateProvider=`pinpad-${randomUUID()}`;
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,manual_started,evidence) values($1,$2,$3,'{}',$4,'failed','TESTQUEUE',$5,now(),true,jsonb_build_object('provider_recheck',true))",[duplicate,ids.cashier,register,quote,duplicateProvider]);
    await db.query('set local role service_role');
    equal(await call('pos_clip_recover_failed_approval',duplicate,duplicateProvider,0,{...evidence,reference:`pos-${duplicate}`,transaction:randomUUID()},null),'duplicate_review');
    await db.query('reset role');
    equal((await db.query("select evidence->>'potential_duplicate' flag from cafe_private.clip_payments where request_id=$1",[duplicate])).rows[0].flag,'true');
    equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[duplicate])).rows[0].n,0);
    // A missing reservation forces the entire recovery transaction to roll back.
    const broken=randomUUID(),brokenProvider=`pinpad-${randomUUID()}`;
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence) values($1,$2,$3,'{}',$4,'failed','TESTQUEUE',$5,now(),jsonb_build_object('provider_recheck',true))",[broken,ids.cashier,register,quote,brokenProvider]);
    await db.query('delete from cafe_private.inventory_reservations where request_id=$1',[broken]);
    await db.query('savepoint broken_recovery');await db.query('set local role service_role');
    await assert.rejects(call('pos_clip_recover_failed_approval',broken,brokenProvider,0,{...evidence,reference:`pos-${broken}`,transaction:randomUUID()},null));checks++;
    await db.query('rollback to savepoint broken_recovery');await db.query('release savepoint broken_recovery');
    const unchanged=(await db.query('select state,evidence from cafe_private.clip_payments where request_id=$1',[broken])).rows[0];
    equal(unchanged.state,'failed');equal(unchanged.evidence.provider_recheck,true);
    equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[broken])).rows[0].n,0);
    const retry=randomUUID(),retryProvider=`pinpad-${randomUUID()}`;
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at,evidence) values($1,$2,$3,'{}',$4,'failed','TESTQUEUE',$5,now(),jsonb_build_object('confirmation_source','operator_confirmed_before_card','status','CANCELED','paid_cents',0))",[retry,ids.cashier,register,quote,retryProvider]);
    await db.query('set local role service_role');const job=await call('pos_clip_reconcile_claim',worker);
    equal(job.requestId,retry);equal(job.kind,'recheck');equal(await call('pos_clip_reconcile_claim',other),null);
    // Simulate a worker process dying with a durable lease. A restarted worker
    // must reclaim it, and the old worker must be fenced from completing it.
    await db.query('reset role');
    await db.query("update cafe_private.clip_reconcile_queue set lease_until=clock_timestamp()-interval '1 second' where request_id=$1",[retry]);
    await db.query('set local role service_role');
    equal((await call('pos_clip_reconcile_claim',other)).requestId,retry);
    equal(await call('pos_clip_reconcile_finish',worker,retry,job.revision,true),false);
    equal(await call('pos_clip_reconcile_mark_recheck',worker,retry,job.revision),false);
    equal(await call('pos_clip_reconcile_mark_recheck',other,retry,job.revision),true);
    const oldApproval={...evidence,reference:`pos-${retry}`,transaction:randomUUID()};
    await rejected(()=>call('pos_clip_reconcile_apply',worker,retry,job.revision,'pos_clip_recover_failed_approval',{
      p_request:retry,p_provider:retryProvider,p_evidence:oldApproval,
    }),/ya cambió/);
    await db.query('reset role');let p=(await db.query('select evidence from cafe_private.clip_payments where request_id=$1',[retry])).rows[0].evidence;
    equal(p.provider_recheck,true);equal(p.late_webhook,undefined);
    await db.query('set local role service_role');
    equal(await call('pos_clip_reconcile_apply',other,retry,job.revision,'pos_clip_clear_late_webhook',{
      p_request:retry,p_provider:retryProvider,
    }),true);
    equal(await call('pos_clip_reconcile_finish',other,retry,job.revision,true),true);
    await db.query('reset role');p=(await db.query('select evidence from cafe_private.clip_payments where request_id=$1',[retry])).rows[0].evidence;
    equal(p.provider_recheck,false);equal(p.late_review,'provider_confirmed_no_charge');equal(p.late_review_source,'system');

    // Open shifts also get background recovery. A webhook invalidates stale
    // lookup work even when the worker still holds an unexpired lease.
    const parked=randomUUID(),parkedProvider=`pinpad-${randomUUID()}`,openRegister=randomUUID();
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[openRegister,ids.cashier]);
    const nonce=(await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at) values($1,$2,$3,'{}',$4,'pending','TESTQUEUE',$5,null) returning webhook_key",[parked,ids.cashier,openRegister,quote,parkedProvider])).rows[0].webhook_key;
    await db.query('set local role service_role');
    equal(await call('pos_clip_reconcile_claim',worker),null);
    await db.query('reset role');
    await db.query("update cafe_private.clip_payments set updated_at=now()-interval '3 minutes' where request_id=$1",[parked]);
    await db.query('set local role service_role');
    const openJob=await call('pos_clip_reconcile_claim',worker);
    equal(Boolean((await call('pos_clip_get',parked,ids.cashier)).parked_at),true);
    equal(openJob,{requestId:parked,kind:'shift',revision:0});
    await call('pos_clip_notify',parked,nonce,parkedProvider);
    await rejected(()=>call('pos_clip_reconcile_apply',worker,parked,openJob.revision,'pos_clip_note_provider_payment',{
      p_request:parked,p_actor:ids.cashier,p_provider:parkedProvider,
    }),/actualizó el pago/);
    equal((await call('pos_clip_get',parked,ids.cashier)).evidence?.provider_payment_seen,undefined);
    const updated=await call('pos_clip_reconcile_claim',other);
    equal(updated,{requestId:parked,kind:'shift',revision:1});
    await rejected(()=>call('pos_clip_reconcile_apply',other,parked,updated.revision,'pos_clip_claim',{
      p_request:parked,p_actor:ids.cashier,p_terminal:'TESTQUEUE',
    }),/fuera de la conciliación/);
    equal(await call('pos_clip_reconcile_apply',other,parked,updated.revision,'pos_clip_lookup',{
      p_request:parked,p_actor:ids.cashier,p_lookup:randomUUID(),p_begin:true,
    }),true);
    await db.query('reset role');
    await db.query('set local role authenticated');
    await rejected(()=>call('pos_clip_reconcile_apply',other,parked,updated.revision,'pos_clip_note_provider_payment',{
      p_request:parked,p_actor:ids.cashier,p_provider:parkedProvider,
    }),/permission denied/);
  } finally {await db.query('rollback');}
  console.log(`PASS ${checks} Clip queue / provisional approval assertions`);return checks;
}
