import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {SupabaseClient} from '@supabase/supabase-js';
import {ClipGateway} from '../lib/clip-server';
import {clipSettings} from '../lib/clip-config';
import {executeCheckout,CheckoutRejected,ClipPaymentPending,type CheckoutReview} from '../lib/checkout';
import {handleClipWebhook} from '../supabase/functions/clip-webhook/index';

const request=randomUUID(),actor=randomUUID(),provider='pinpad-'+randomUUID();
const config={enabled:true,tokenReady:true,token:'TEST_ONLY_FAKE_TOKEN',serial:'TESTSERIAL',webhook:'https://test.invalid/functions/v1/clip-webhook'};
function harness(options:{lost?:boolean;postStatus?: number;change?:Record<string,unknown>;unavailable?:boolean;readiness?:()=>Response|Promise<Response>;total?:number;markerStalled?:boolean;markerFirstFailure?:boolean;lookupOverride?:()=>Response|undefined;replayFailure?:()=>boolean}={}) {
  const total=options.total??50;
  const payment={request_id:request,actor_id:actor,state:'prepared',provider_id:null as string|null,terminal_serial:'TESTSERIAL',webhook_key:randomUUID(),hints:[] as string[],quote:{total},result:null as unknown,evidence:null as unknown,parked_at:null as string|null,reader_released_at:null as string|null,
    provider_observation:null as Record<string,unknown>|null,provider_settlement_evidence:null as Record<string,unknown>|null};
  let posts=0,settlements=0,checks=0,claims=0,dispatchFinishes=0,settlementEvidence:unknown;
  let releases=0,replays=0;
  const db={rpc:async(name:string,args:Record<string,unknown>)=>{
    if(name==='pos_clip_finish_local_dispatch'){dispatchFinishes++;if(options.markerStalled)return new Promise<never>(()=>{});if(options.markerFirstFailure&&dispatchFinishes===1)return {data:null,error:{code:'NETWORK'}};return {data:true,error:null};}
    if((name==='pos_clip_lookup'||name==='pos_clip_note_provider_payment'))return {data:true,error:null};
    if(name==='pos_clip_get')return {data:structuredClone(payment),error:null};
    if(name==='pos_clip_claim'){claims++;const claimed=payment.state==='prepared';if(claimed)payment.state='dispatching';return {data:{claimed},error:null};}
    if(name==='pos_clip_fail_prepared'){
      const retired=payment.state==='prepared';
      if(retired){payment.state='failed';payment.evidence={preflight_failure:args.p_reason};}
      return {data:retired,error:null};
    }
    if(name==='pos_clip_release_reader'){assert.equal(args.p_provider,provider);assert.equal(args.p_serial,config.serial);releases++;payment.reader_released_at=new Date().toISOString();return {data:true,error:null};}
    if(name==='pos_clip_attach'){payment.provider_id=args.p_provider as string;payment.state='pending';return {data:null,error:null};}
    if(name==='pos_clip_record_observation'){
      const facts=args.p_observation as Record<string,unknown>;
      assert.equal(facts.reference,'pos-'+request);assert.equal(args.p_provider,provider);
      if(facts.payment_seen)payment.evidence={...(payment.evidence as object|null),provider_payment_seen:true};
      if(facts.reader_ended && payment.parked_at && !payment.reader_released_at){releases++;payment.reader_released_at=new Date().toISOString();}
      payment.provider_observation={outcome:args.p_outcome,reason:args.p_reason,paymentSeen:facts.payment_seen,readerEnded:facts.reader_ended};
      payment.provider_settlement_evidence=args.p_outcome==='approved'?{
        reference:facts.reference,amount_cents:facts.amount_cents,paid_cents:facts.paid_cents,tip_cents:facts.tip_cents,currency:facts.currency,
        device:facts.device,transaction:facts.transaction,status:args.p_status,webhook_revision:args.p_revision,
        ...(facts.loyalty_cents!=null?{transaction_paid_cents:facts.transaction_paid_cents,loyalty_cents:facts.loyalty_cents}:{})
      }:args.p_reason==='provider_unavailable'?payment.provider_settlement_evidence:null;
      return {data:true,error:null};
    }
    if(name==='pos_clip_replay_approved_observation'){
      replays++;
      if(options.replayFailure?.())return {data:null,error:{code:'NETWORK'}};
      if(!payment.provider_settlement_evidence)return {data:null,error:null};
      settlements++;settlementEvidence=payment.provider_settlement_evidence;payment.state='completed';payment.result={id:'order',total};return {data:payment.result,error:null};
    }
    if(name==='pos_clip_settle_checked'){settlements++;settlementEvidence=args.p_evidence;payment.state=args.p_outcome==='completed'?'completed':'failed';payment.result=payment.state==='completed'?{id:'order',total}:null;return {data:payment.result,error:null};}
    assert.fail(`Unexpected RPC ${name}`);
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  const fetcher:typeof fetch=async(url,init)=>{
    assert.equal(new Headers(init?.headers).get('Authorization'),'Basic TEST_ONLY_FAKE_TOKEN');
    assert.equal(init?.redirect,'error');
    if(String(url)==='https://api.payclip.io/f2f/pinpad/v1/devices/status'){
      checks++;
      assert.equal(init?.method,'GET');
      assert.equal(init.body,undefined);
      return optionsReadiness?.()??Response.json([{serial_number:config.serial,status:'active'}]);
    }
    assert.ok(String(url).startsWith('https://api.payclip.io/f2f/pinpad/v1/payment'));
    if(init?.method==='POST') {
      posts++;const body=JSON.parse(init.body as string);
      assert.equal(body.amount,total.toFixed(2));assert.equal(body.reference,'pos-'+request);
      assert.equal(body.preferences.is_split_payment_enabled,false);assert.equal(body.preferences.is_tip_enabled,false);
      const callback=new URL(body.webhook_url);assert.equal(callback.searchParams.get('request'),request);assert.equal(callback.searchParams.get('key'),payment.webhook_key);
      return Response.json({pinpad_request_id:provider});
    }
    return options.lookupOverride?.() ?? Response.json({pinpad_request_id:provider,reference:'pos-'+request,amount:'50.00',amount_paid:'50.00',tip_amount:'0.00',status:'COMPLETED',
      detail:{pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'}}]},...optionsChange});
  };
  const optionsChange=options.change;
  const optionsReadiness=options.readiness;
  const sending:typeof fetch=async(url,init)=>{
    if(init?.method==='POST'&&(options.lost||options.unavailable||options.postStatus)){
      posts++;
      if(options.lost)throw Error('Lost provider response');
      return options.postStatus ? Response.json({error:'Sin confirmación'},{status:options.postStatus}) : Response.json({code:'ERR10_04'},{status:400});
    }
    return fetcher(url,init);
  };
  return {payment,gateway:new ClipGateway(db,config,sending),get posts(){return posts;},get releases(){return releases;},get replays(){return replays;},get settlements(){return settlements;},get checks(){return checks;},get claims(){return claims;},get dispatchFinishes(){return dispatchFinishes;},get settlementEvidence(){return settlementEvidence;}};
}
test('CLIP placeholder/configuration cannot enable charges or expose the token to UI flags',()=>{
  const env={POS_CLIP_ENABLED:'1',POS_CLIP_TOKEN:'REPLACE_WITH_CLIP_BASIC_TOKEN',POS_CLIP_SERIAL:'TESTSERIAL',NEXT_PUBLIC_SUPABASE_URL:'https://test-project.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'test'};
  assert.equal(clipSettings(env).enabled,false);
  assert.equal(clipSettings({...env,POS_CLIP_TOKEN:'dGVzdDprZXktbm90LWEtcmVhbC1zZWNyZXQ='}).enabled,true);
  assert.equal(clipSettings({...env,POS_CLIP_TOKEN:'dGVzdDprZXktbm90LWEtcmVhbC1zZWNyZXQ=',POS_CLIP_WEBHOOK_URL:'http://localhost:3101/hook'}).enabled,false);
});
test('concurrent/replayed CLIP starts dispatch one provider POST and verified approval settles the saved sale',async()=>{
  const h=harness();await Promise.all([h.gateway.start(request,actor),h.gateway.start(request,actor)]);
  assert.equal(h.posts,1);assert.equal(h.payment.state,'completed');
  assert.equal(h.dispatchFinishes,1);
  const before=h.settlements;const replay=await h.gateway.start(request,actor);assert.equal(replay.state,'completed');assert.equal(h.posts,1);assert.equal(h.settlements,before);
});
test('a stalled dispatch marker cannot hold checkout or send a second charge',async()=>{
  const h=harness({markerStalled:true});
  const result=await h.gateway.start(request,actor);
  assert.equal(result.state,'completed');assert.equal(h.posts,1);assert.equal(h.settlements,1);assert.equal(h.dispatchFinishes,2);
  await h.gateway.start(request,actor);assert.equal(h.posts,1);
});
test('a transient marker failure is retried without another provider charge',async()=>{
  const h=harness({markerFirstFailure:true});
  assert.equal((await h.gateway.start(request,actor)).state,'completed');
  assert.equal(h.dispatchFinishes,2);assert.equal(h.posts,1);assert.equal(h.settlements,1);
});
test('an absent, inactive or unverified terminal never creates a provider intent or claims a request',async()=>{
  const active={serial_number:config.serial,status:'active'};
  for(const makeResponse of [
    ()=>Response.json([]),
    ()=>Response.json([{...active,serial_number:'OTHER'}]),
    ...['inactive','expired','unknown'].map(status=>()=>Response.json([{...active,status}])),
    ()=>Response.json([active,{...active,status:'expired'}]),
    ()=>Response.json([{...active,expires_at:new Date(Date.now()-1000).toISOString()}]),
    ()=>Response.json([{...active,expires_at:'bad-date'}]),
    ()=>Response.json([{...active,expired_at:new Date(Date.now()-1000).toISOString(),expires_at:new Date(Date.now()+5000).toISOString()}]),
    ...[401,403,429,503].map(status=>()=>Response.json([active],{status})),
    ()=>Response.json({devices:[active]}),
    ()=>new Response('upstream failure',{status:502}),
    ()=>{throw Error('network unavailable');},
  ]){
    const h=harness({readiness:makeResponse});
    const reply=await h.gateway.start(request,actor);
    assert.equal(reply.state,'failed');assert.match(reply.message,/terminal CLIP/i);
    assert.deepEqual(await h.gateway.status(request,actor),reply);
    assert.equal((await h.gateway.start(request,actor)).state,'failed');
    assert.equal(h.checks,1);assert.equal(h.posts,0);assert.equal(h.claims,0);assert.equal(h.settlements,0);
  }
});
test('Dec 20 $130 issuer rejection releases the parked device without settling conflicting payment evidence',async()=>{
  const detail={pages:{total:1,total_results:1},results:[{status:'rejected',currency:'MXN',paid_amount:130,device:{id:config.serial},amount_refunded:0}]};
  const incident={amount:'130.00',amount_paid:'0.00',error:{code:'RE-ISS01'},detail};
  for (const [status,serial,expected] of [['REJECTED',config.serial,1],['PENDING',config.serial,0],['REJECTED','OTHER',0]] as const) {
    const h=harness({total:130,change:{...incident,status,serial_number_pos:serial}});
    h.payment.state='pending';h.payment.provider_id=provider;h.payment.parked_at='2026-12-12';
    await h.gateway.status(request,actor);
    assert.equal(h.releases,expected);assert.equal(h.settlements,0);assert.equal(h.posts,0);
  }
  const h=harness({total:130,change:{...incident,status:'REJECTED',serial_number_pos:config.serial}});
  h.payment.state='pending';h.payment.provider_id=provider;h.payment.parked_at='2026-12-12';
  assert.equal((await h.gateway.status(request,null,undefined,false,{admin:actor,confirmation:'CASO-12345'})).state,'failed');
  assert.equal(h.releases,1);assert.equal(h.settlements,1);
  assert.equal((h.settlementEvidence as {detail_paid_amount_cents:number}).detail_paid_amount_cents,13000);
});

test('a matching summary cannot release or settle a reader with contradictory detail identity',async()=>{
  for (const identity of [{device:{id:'OTHER'}},{metadata:{pinpad_request_id:'pinpad-'+randomUUID()}}]) {
    const row={status:'rejected',currency:'MXN',paid_amount:0,device:{id:config.serial},amount_refunded:0,...identity};
    const h=harness({change:{status:'REJECTED',amount_paid:'0.00',serial_number_pos:config.serial,
      detail:{pages:{total:1,total_results:1},results:[row]}}});
    h.payment.state='pending';h.payment.provider_id=provider;h.payment.parked_at='2026-12-12';
    await h.gateway.status(request,actor);
    assert.equal(h.releases,0);assert.equal(h.settlements,0);assert.equal(h.posts,0);
  }
});

test('an ambiguous error after PinPad dispatch keeps the original attempt and never resends',async()=>{
  for (const postStatus of [401,404,429,500,503,504]) {
    const h=harness({postStatus});
    assert.equal((await h.gateway.start(request,actor)).state,'dispatching');
    assert.equal((await h.gateway.status(request,actor)).state,'dispatching');
    assert.equal((await h.gateway.start(request,actor)).state,'dispatching');
    assert.equal(h.posts,1);
    assert.equal(h.settlements,0);
  }
});
test('reader display distinguishes active, expired and unavailable without sending payment',async()=>{
  for (const [reader, code, expected] of [['active',200,'active'],['expired',200,'terminal_not_active'],['active',503,'terminal_status_unavailable']] as const) {
    const h = harness({readiness:()=>Response.json([{serial_number:config.serial,status:reader}],{status:code})});
    const status = await h.gateway.readerStatus();
    assert.equal(status.state,expected);
    if (status.state === 'active') assert.equal(status.validForMs, 10_000);
    assert.ok(Number.isFinite(Date.parse(status.checkedAt)));
    assert.deepEqual([h.checks,h.posts,h.claims,h.settlements],[1,0,0,0]);
    assert.equal(h.dispatchFinishes,0);
  }
});

test('Clip expiry shortens the green window, even if the active flag is still set',async()=>{
  const reader = (offset:number) => harness({readiness:()=>Response.json([{
    serial_number:config.serial,status:'active',expires_at:new Date(Date.now()+offset).toISOString(),
  }])});
  const recent=await reader(2500).gateway.readerStatus();
  assert.equal(recent.state,'active');
  assert.ok(recent.state==='active' && recent.validForMs>0 && recent.validForMs<=2500);
  assert.ok(recent.state==='active' && recent.expiresWithReading);
  assert.equal((await reader(-1).gateway.readerStatus()).state,'terminal_not_active');
});
test('a confirmed manual card recovery only records the original Clip attempt',async()=>{
  const pending = {
    requestId:request, provider:'clip-manual', total:50, startedAt:'now',
    payload:{expected_total:50,payment_method:'tarjeta',pager_number:9},
  } as CheckoutReview;
  const receipt = {id:'saved-sale',ticket_number:17,items:[],total:50,payment_method:'tarjeta',pager_number:9};
  let calls=0;
  const client = {rpc:async(name:string,args:unknown)=>{
    assert.equal(name,'pos_clip_record_manual');
    assert.deepEqual(args,{p_request:request});
    if (++calls===1) return {data:null,error:{message:'Lost response',code:'08006'}};
    return {data:receipt,error:null};
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  await assert.rejects(executeCheckout(client,pending),/Lost response/);
  assert.deepEqual(await executeCheckout(client,pending),receipt);
  assert.equal(calls,2);
});
test('failed readiness cannot undo a request another caller already claimed',async()=>{
  let releaseFirst!: (response:Response)=>void;
  const firstResponse=new Promise<Response>(resolve=>{releaseFirst=resolve;});
  let firstStarted!: ()=>void;
  const firstCheck=new Promise<void>(resolve=>{firstStarted=resolve;});
  let checks=0;
  const h=harness({lost:true,readiness:()=>{
    if(++checks===1){firstStarted();return firstResponse;}
    return Response.json([{serial_number:config.serial,status:'active'}]);
  }});
  const lateFailure=h.gateway.start(request,actor);
  await firstCheck;
  assert.equal((await h.gateway.start(request,actor)).state,'dispatching');
  releaseFirst(Response.json([]));
  assert.equal((await lateFailure).state,'dispatching');
  assert.equal(h.claims,1);assert.equal(h.posts,1);
  assert.equal((await h.gateway.status(request,actor)).state,'dispatching');
  assert.equal(h.checks,2);
});
test('a lost provider creation acknowledgment never resends; a late verified callback hint recovers the payment',async()=>{
  const h=harness({lost:true});await h.gateway.start(request,actor);await h.gateway.start(request,actor);
  assert.equal(h.dispatchFinishes,1);
  assert.equal(h.posts,1);assert.equal(h.payment.state,'dispatching');assert.equal(h.settlements,0);
  h.payment.hints=[provider];assert.equal((await h.gateway.status(request,actor)).state,'completed');assert.equal(h.posts,1);assert.equal(h.settlements,1);
  assert.equal(h.checks,1);
});
test('an approved PinPad payment with tip only in the verified transaction settles once',async()=>{
  const h=harness({total:35,change:{status:'APPROVED',amount:'35.00',amount_paid:'35.00',tip_amount:undefined,
    detail:{pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',
      currency:'MXN',amount:35,paid_amount:35,tip_amount:0,amount_refunded:0,device:{id:config.serial}}]}}});
  assert.equal((await h.gateway.start(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.posts,1);
  assert.equal(h.settlements,1);
  assert.equal((h.settlementEvidence as Record<string,unknown>).paid_cents,3500);
});
test('an approved payment combines the verified card and loyalty amounts exactly once',async()=>{
  const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:225,paid_amount:211.21,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'true',spent_points:100,amount:13.79}}}}]};
  const h=harness({total:225,change:{status:'APPROVED',amount:'225.00',amount_paid:'225.00',detail}});
  assert.equal((await h.gateway.start(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.posts,1);assert.equal(h.settlements,1);
  assert.equal((h.settlementEvidence as Record<string,unknown>).transaction_paid_cents,21121);
  assert.equal((h.settlementEvidence as Record<string,unknown>).loyalty_cents,1379);
  assert.equal(JSON.stringify(h.settlementEvidence).includes('spent_points'),false);
});
test('a full $225 approval with loyalty not allowed settles the original attempt exactly once',async()=>{
  const transaction={transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:225,paid_amount:225,
    tip_amount:0,amount_refunded:0,device:{id:config.serial},metadata:{pinpad_request_id:provider},
    payment_method:{card:{loyalty:{apply:'not_allowed'}}}};
  const detail={pages:{total:1,total_results:1},results:[transaction]};
  const h=harness({total:225,change:{status:'APPROVED',amount:'225.00',amount_paid:'225.00',tip_amount:undefined,detail}});
  h.payment.state='pending';h.payment.provider_id=provider;
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.posts,0);assert.equal(h.settlements,1);
  assert.equal((h.settlementEvidence as Record<string,unknown>).paid_cents,22500);
  assert.equal((h.settlementEvidence as Record<string,unknown>).loyalty_cents,undefined);
});
test('a durable approval survives settlement outage and transient provider outage without a second charge',async()=>{
  let settlementUnavailable=true,providerUnavailable=false;
  const h=harness({replayFailure:()=>settlementUnavailable,lookupOverride:()=>providerUnavailable?new Response('',{status:503}):undefined});
  h.payment.state='pending';h.payment.provider_id=provider;
  const pending=await h.gateway.status(request,actor);
  assert.equal(pending.state,'review');assert.equal(pending.providerApproved,true);
  assert.ok(h.payment.provider_settlement_evidence);assert.equal(h.settlements,0);assert.equal(h.replays,1);
  providerUnavailable=true;settlementUnavailable=false;
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.replays,2);assert.equal(h.settlements,1);assert.equal(h.posts,0);
});
test('authorization, missing intent and malformed authenticated evidence never replay a previous approval',async()=>{
  for (const response of [()=>new Response('',{status:401}),()=>new Response('',{status:403}),()=>new Response('',{status:404}),
    ()=>Response.json({pinpad_request_id:provider,reference:'pos-'+request,amount:'50.00',status:'APPROVED'}),()=>new Response('invalid',{status:200})]) {
    let settlementUnavailable=true,changed=false;
    const h=harness({replayFailure:()=>settlementUnavailable,lookupOverride:()=>changed?response():undefined});
    h.payment.state='pending';h.payment.provider_id=provider;
    assert.equal((await h.gateway.status(request,actor)).state,'review');
    changed=true;settlementUnavailable=false;
    assert.notEqual((await h.gateway.status(request,actor)).state,'completed');
    assert.equal(h.replays,1);assert.equal(h.settlements,0);assert.equal(h.posts,0);
  }
});
test('not allowed loyalty never permits contradictory points or an underpaid card',async()=>{
  for (const [paid,loyalty] of [[225,{apply:'not_allowed',amount:1}],[225,{apply:'not_allowed',spent_points:1}],
    [224,{apply:'not_allowed',amount:1,spent_points:100}],[225,{apply:'unknown'}]] as const) {
    const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:225,
      paid_amount:paid,tip_amount:0,amount_refunded:0,device:{id:config.serial},payment_method:{card:{loyalty}}}]};
    const h=harness({total:225,change:{status:'APPROVED',amount:'225.00',amount_paid:'225.00',detail}});
    h.payment.state='pending';h.payment.provider_id=provider;
    assert.notEqual((await h.gateway.status(request,actor)).state,'completed');
    assert.equal(h.posts,0);assert.equal(h.settlements,0);
  }
});
test('Dec 20 $205 approval combines $58.91 card and $146.09 points exactly once',async()=>{
  const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:205,
    paid_amount:58.91,tip_amount:0,amount_refunded:0,device:{id:config.serial},
    payment_method:{card:{loyalty:{apply:'true',spent_points:100,amount:146.09}}}}]};
  const h=harness({total:205,change:{status:'APPROVED',amount:'205.00',amount_paid:'205.00',detail}});
  assert.equal((await h.gateway.start(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.posts,1);assert.equal(h.settlements,1);
  assert.equal((h.settlementEvidence as Record<string,unknown>).paid_cents,20500);
  assert.equal((h.settlementEvidence as Record<string,unknown>).transaction_paid_cents,5891);
  assert.equal((h.settlementEvidence as Record<string,unknown>).loyalty_cents,14609);
});
test('loyalty cannot turn a partial or contradictory payment into a sale',async()=>{
  for(const loyalty of [undefined,{apply:'false',spent_points:100,amount:3.06},{apply:'true',spent_points:0,amount:3.06},
    {apply:'true',spent_points:true,amount:3.06},{apply:'true',spent_points:'100',amount:3.06},
    {apply:'true',spent_points:100,amount:3.05},{apply:'true',spent_points:100,amount:'bad'}]) {
    const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:46.94,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty}}}]};
    const h=harness({change:{status:'APPROVED',detail}});await h.gateway.start(request,actor);
    assert.equal(h.settlements,0);assert.notEqual(h.payment.state,'completed');
  }
});
test('a full card amount with contradictory active loyalty remains in review',async()=>{
  const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'true',spent_points:100,amount:'bad'}}}}]};
  const h=harness({change:{detail}});assert.notEqual((await h.gateway.start(request,actor)).state,'completed');
});
test('loyalty never bypasses reader, refund, tip or pagination checks',async()=>{
  for(const change of [{device:{id:'OTHER'}},{currency:'USD'},{amount_refunded:1},{tip_amount:1}]) {
    const detail={pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:46.94,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'true',spent_points:100,amount:3.06}}},...change}]};
    const h=harness({change:{detail}});await h.gateway.start(request,actor);assert.equal(h.settlements,0);
  }
});
test('unconfirmed all-points and documented multiple-result cases remain pending without repeating POST',async()=>{
  const transaction={transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:0,tip_amount:0,amount_refunded:0,
    device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'true',spent_points:100,amount:50}}}};
  const full=harness({change:{status:'COMPLETED',detail:{pages:{total:1,total_results:1},results:[transaction]}}});
  assert.notEqual((await full.gateway.start(request,actor)).state,'completed');assert.equal(full.posts,1);assert.equal(full.settlements,0);
  for (const detail of [
    // Clip documents multiple transactions per intent. A subset is not proof
    // of the whole amount or of which payment(s) succeeded.
    {pages:{total:1,total_results:2},results:[{...transaction,paid_amount:25},{...transaction,transaction_id:randomUUID(),paid_amount:25}]},
    {pages:{total:2,total_results:2},results:[{...transaction,paid_amount:50}]},
  ]) {
    const h=harness({change:{status:'COMPLETED',detail}});
    await h.gateway.start(request,actor);
    await h.gateway.status(request,actor);
    assert.notEqual(h.payment.state,'completed');assert.equal(h.settlements,0);assert.equal(h.posts,1);
  }
});
test('wrong amounts, references, device/currency, partial payments and malformed approval remain unresolved',async()=>{
  const detail=(change:Record<string,unknown>)=>({pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},...change}]});
  for(const change of [{amount:'51.00'},{amount_paid:'49.00'},{reference:'other'},{tip_amount:'1.00'},
    {amount_refunded:'1.00'},{paid_amount:'49.00'},{captured_amount:'49.00'},{amount_captured:'49.00'},
    {detail:detail({currency:'USD'})},{detail:detail({device:{id:'OTHER'}})},{detail:detail({status:'declined'})},
    {detail:detail({amount_refunded:50})},{detail:{pages:{total:2,total_results:2},results:[]}}, {detail:undefined},
    {tip_amount:undefined,detail:detail({tip_amount:undefined})},{tip_amount:undefined,detail:detail({tip_amount:1})}]) {
    const h=harness({change});await h.gateway.start(request,actor);assert.equal(h.posts,1);assert.equal(h.settlements,0);assert.notEqual(h.payment.state,'completed');
  }
});
test('only the documented unavailable-device rejection releases an unsent payment',async()=>{
  const h=harness({unavailable:true});assert.equal((await h.gateway.start(request,actor)).state,'failed');await h.gateway.start(request,actor);assert.equal(h.posts,1);
});
test('webhook validates nonce/event shape and stores a hint, never an approval or a provider charge',async()=>{
  const key=randomUUID();let calls=0;
  const send:typeof fetch=async(url,init)=>{calls++;assert.equal(String(url),'https://local-test.invalid/rest/v1/rpc/pos_clip_notify');
    assert.deepEqual(JSON.parse(init?.body as string),{p_request:request,p_key:key,p_provider:provider});return new Response(null,{status:204});};
  const env=(name:string)=>name==='SUPABASE_URL'?'https://local-test.invalid':name==='SUPABASE_SERVICE_ROLE_KEY'?'fake-service-secret':undefined;
  // PinPad's published example includes metadata in addition to the ID; it
  // does not provide trustworthy proof of approval in the notification.
  const body={id:provider,origin:'pinpad-payments-api',event_type:'PINPAD_INTENT_STATUS_CHANGED',
    external_id:'test-order',merchant_id:randomUUID(),timestamp:1795203136481,status:'APPROVED'};
  assert.equal((await handleClipWebhook(new Request(`https://hook.invalid?request=${request}&key=${key}`,{method:'POST',body:JSON.stringify(body)}),env,send)).status,200);assert.equal(calls,1);
  assert.equal((await handleClipWebhook(new Request(`https://hook.invalid?request=${request}`,{method:'POST',body:JSON.stringify(body)}),env,send)).status,400);assert.equal(calls,1);
});
test('client payment recovery uses GET, retains pending results and never falls back to manual checkout',async()=>{
  const previous=globalThis.fetch;const pending:CheckoutReview={requestId:request,provider:'clip',startedAt:'today',total:50,payload:{register_id:'r',items:[],payment_method:'tarjeta',expected_total:50,tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:12}};
  let posts=0,reads=0,known=false;
  globalThis.fetch=async(_url,options)=>{if(options?.method==='POST'){posts++;known=true;return Response.json({state:'pending',requestId:request,message:'Esperando CLIP'});}reads++;return known?Response.json({state:'pending',requestId:request,message:'Esperando CLIP'}):Response.json({error:'No encontrado'},{status:404});};
  const db={rpc:()=>assert.fail('No manual checkout for a CLIP payment')} as unknown as Pick<SupabaseClient,'rpc'>;
  try {
    await assert.rejects(executeCheckout(db,pending),ClipPaymentPending);await assert.rejects(executeCheckout(db,pending),ClipPaymentPending);assert.equal(posts,1);assert.equal(reads,2);
    globalThis.fetch=async()=>Response.json({error:'Revisa el catálogo',notSent:true},{status:409});
    await assert.rejects(executeCheckout(db,pending),CheckoutRejected);
  }
  finally{globalThis.fetch=previous;}
});

test('checking a missing or prepared journal never sends without the explicit continue action',async()=>{
  const original=globalThis.fetch;
  const pending={requestId:request,provider:'clip',startedAt:'today',total:50,payload:{expected_total:50}} as CheckoutReview;
  let state='prepared',posts=0;
  globalThis.fetch=async(_url,options)=>{
    if(options?.method==='POST'){posts++;return Response.json({requestId:request,state:'pending'});}
    return state==='missing' ? Response.json({notFound:true},{status:404}) : Response.json({requestId:request,state});
  };
  const db={rpc:()=>assert.fail('No ordinary checkout for Clip')} as unknown as Pick<SupabaseClient,'rpc'>;
  try {
    await assert.rejects(executeCheckout(db,pending,undefined,false),ClipPaymentPending);
    state='missing';
    await assert.rejects(executeCheckout(db,pending,undefined,false),ClipPaymentPending);
    assert.equal(posts,0);
    await assert.rejects(executeCheckout(db,pending,undefined,true),ClipPaymentPending);
    assert.equal(posts,1);
  } finally {globalThis.fetch=original;}
});
