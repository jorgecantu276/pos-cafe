import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function clipProviderObservationCases(db,ids) {
  let checks=0;
  const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const rpc=async(name,...args)=>(await db.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') value',args)).rows[0].value;
  const asRole=async(name,actor=ids.cashier)=>{
    await db.query('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role '+name);
  };
  const deny=async(fn,pattern)=>{
    await db.query('savepoint denied_observation');
    await assert.rejects(fn,pattern);checks++;
    await db.query('rollback to savepoint denied_observation');
    await db.query('release savepoint denied_observation');
  };
  await db.query('begin');
  try {
    const request=randomUUID(),provider='pinpad-'+randomUUID(),transaction=randomUUID(),product=randomUUID();
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Observation',50,'Bebidas',true,false,'{}')",[product]);
    await asRole('authenticated');
    const register=await rpc('pos_open_shift',randomUUID(),100,20);
    const payload={register_id:register.id,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,payment_method:'tarjeta',
      tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
    await rpc('pos_clip_prepare',request,payload);
    const base={reference:'pos-'+request,amount_cents:5000,identity_verified:true,reference_matched:true,payment_seen:true,
      reader_ended:true,device:'TESTSERIAL',proof_kind:'serial_verified'};
    const observation=(status,outcome,reason,facts=base,rev=0)=>rpc('pos_clip_record_observation',request,ids.cashier,provider,'TESTSERIAL',status,rev,outcome,reason,facts);
    await deny(()=>observation('APPROVED','review','invalid_money'),/permission denied/);
    await asRole('service_role');
    eq((await rpc('pos_clip_claim',request,ids.cashier,'TESTSERIAL')).claimed,true);
    await rpc('pos_clip_attach',request,ids.cashier,provider);
    eq(await observation('APPROVED','review','invalid_money',{...base,card_number:'synthetic forbidden'}),false);
    eq(await observation('APPROVED','review','invalid_money',base,1),false);
    eq(await observation('APPROVED','review','invalid_money'),true);
    eq(await observation('APPROVED','review','invalid_money'),true);
    const get=()=>rpc('pos_clip_get',request,ids.cashier);
    eq((await get()).parked_at,null);eq((await get()).reader_released_at,null);
    eq((await get()).provider_observation.reason,'invalid_money');
    eq((await get()).evidence.provider_payment_seen,true);
    const worker=randomUUID(),job=await rpc('pos_clip_reconcile_claim',worker);
    eq(job.requestId,request);eq((await get()).parked_at,null);
    const args={p_request:request,p_actor:ids.cashier,p_provider:provider,p_serial:'TESTSERIAL',p_status:'APPROVED',p_revision:0,
      p_outcome:'review',p_reason:'invalid_money',p_observation:base};
    await deny(()=>rpc('pos_clip_reconcile_apply',randomUUID(),request,0,'pos_clip_record_observation',args),/ya cambió/);
    eq(await rpc('pos_clip_reconcile_apply',worker,request,0,'pos_clip_record_observation',args),true);
    eq(await rpc('pos_clip_reconcile_finish',worker,request,0,false),true);
    eq(await rpc('pos_clip_reconcile_claim',randomUUID()),null); // Existing lease/backoff retained.
    await asRole('postgres');
    eq((await db.query('select count(*)::int n from cafe_private.clip_provider_observations where request_id=$1',[request])).rows[0].n,1);
    await asRole('authenticated',ids.admin);
    eq((await rpc('pos_clip_pending_page',0,request))[0].provider_observation.reason,'invalid_money');
    await asRole('authenticated');
    eq(await rpc('pos_clip_park',request),true);
    await asRole('service_role');
    eq((await get()).reader_release_status,'APPROVED');eq((await get()).state,'pending');
    const next=randomUUID(),nextProvider='pinpad-'+randomUUID();
    await asRole('authenticated');
    await rpc('pos_clip_prepare',next,{...payload,pager_number:2});
    await asRole('service_role');
    eq((await rpc('pos_clip_claim',next,ids.cashier,'TESTSERIAL')).claimed,true);
    await rpc('pos_clip_attach',next,ids.cashier,nextProvider);
    const approved={...base,paid_cents:5000,tip_cents:0,currency:'MXN',transaction};
    eq(await observation('APPROVED','approved','verified_approval',approved),true);
    eq((await get()).provider_settlement_evidence.transaction,transaction);
    eq(await observation(null,'review','provider_unavailable',{reference:base.reference,identity_verified:false,reference_matched:false,
      payment_seen:false,reader_ended:false}),true);
    eq((await get()).provider_observation.reason,'provider_unavailable');
    eq((await get()).provider_settlement_evidence.transaction,transaction);
    eq(await observation('APPROVED','review','invalid_money'),true); // A/B/A chronology.
    eq((await get()).provider_observation.reason,'invalid_money');
    eq((await get()).provider_settlement_evidence,null);
    eq(await rpc('pos_clip_replay_approved_observation',request,ids.cashier,provider,0),null);
    await deny(()=>rpc('pos_clip_settle_checked',request,ids.cashier,provider,'failed',{
      reference:'pos-'+request,device:'TESTSERIAL',amount_cents:5000,paid_cents:0,currency:'MXN',status:'REJECTED',webhook_revision:0}),/informó una aprobación/);
    eq(await observation('APPROVED','approved','verified_approval',approved),true);
    const receipt=await rpc('pos_clip_replay_approved_observation',request,ids.cashier,provider,0);
    eq(receipt.total,50);
    eq((await rpc('pos_clip_replay_approved_observation',request,ids.cashier,provider,0)).id,receipt.id);
    const payment=await get();
    await rpc('pos_clip_notify',request,payment.webhook_key,provider);
    eq(await rpc('pos_clip_replay_approved_observation',request,ids.cashier,provider,0),null);
    await asRole('postgres');
    eq((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,1);
    eq((await db.query('select count(*)::int n from cafe_private.clip_provider_observations where request_id=$1',[request])).rows[0].n,5);
    eq((await db.query('select state from cafe_private.clip_payments where request_id=$1',[next])).rows[0].state,'pending');
    // A webhook changes revision even when the final proof was valid. A later
    // explicit park may release only the freshly verified reader evidence.
    await asRole('service_role');
    const nextFacts={...base,reference:'pos-'+next};
    const nextObservation=revision=>rpc('pos_clip_record_observation',next,ids.cashier,nextProvider,'TESTSERIAL','REJECTED',revision,'review','contradictory_rejection',nextFacts);
    eq(await nextObservation(0),true);
    const nextState=await rpc('pos_clip_get',next,ids.cashier);
    await rpc('pos_clip_notify',next,nextState.webhook_key,nextProvider);
    await asRole('authenticated');
    eq(await rpc('pos_clip_park',next),true);
    await asRole('service_role');
    eq((await rpc('pos_clip_get',next,ids.cashier)).reader_released_at,null);
    eq(await nextObservation(0),false);
    eq(await nextObservation(1),true);
    eq((await rpc('pos_clip_get',next,ids.cashier)).reader_release_status,'REJECTED');
    // A failed attempt with a late contradictory approval must remain fenced
    // even if Clip subsequently reports a complete-zero cancellation.
    const late=randomUUID(),lateProvider='pinpad-'+randomUUID();
    await asRole('authenticated');
    await rpc('pos_clip_prepare',late,{...payload,pager_number:3});
    await asRole('service_role');
    eq((await rpc('pos_clip_claim',late,ids.cashier,'TESTSERIAL')).claimed,true);
    await rpc('pos_clip_attach',late,ids.cashier,lateProvider);
    const zero={reference:'pos-'+late,device:'TESTSERIAL',amount_cents:5000,paid_cents:0,tip_cents:0,currency:'MXN',status:'REJECTED',webhook_revision:0};
    await rpc('pos_clip_settle_checked',late,ids.cashier,lateProvider,'failed',zero);
    const lateState=()=>rpc('pos_clip_get',late,ids.cashier);
    await rpc('pos_clip_notify',late,(await lateState()).webhook_key,lateProvider);
    const lateFacts={...base,reference:'pos-'+late};
    eq(await rpc('pos_clip_record_observation',late,ids.cashier,lateProvider,'TESTSERIAL','APPROVED',1,'review','invalid_money',lateFacts),true);
    eq(await rpc('pos_clip_record_observation',late,ids.cashier,lateProvider,'TESTSERIAL','CANCELED',1,'no_charge','verified_zero_detail',{
      ...lateFacts,payment_seen:false,paid_cents:0,tip_cents:0,currency:'MXN',financial_proof:'complete_zero_detail'}),true);
    await deny(()=>rpc('pos_clip_clear_late_webhook',late,lateProvider,1,ids.admin),/informó una aprobación/);
    eq((await lateState()).evidence.late_webhook,true);
  } finally {await db.query('rollback');}
  console.log('PASS '+checks+' durable Clip observation checks: verification, dedup chronology, queue/lease, park/release, approval replay');
  return checks;
}
