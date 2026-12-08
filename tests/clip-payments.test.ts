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
function harness(options:{lost?:boolean;postStatus?: number;change?:Record<string,unknown>;unavailable?:boolean;readiness?:()=>Response|Promise<Response>}={}) {
  const payment={request_id:request,actor_id:actor,state:'prepared',provider_id:null as string|null,terminal_serial:'TESTSERIAL',webhook_key:randomUUID(),hints:[] as string[],quote:{total:50},result:null as unknown,evidence:null as unknown};
  let posts=0,settlements=0,checks=0,claims=0;
  const db={rpc:async(name:string,args:Record<string,unknown>)=>{
    if((name==='pos_clip_lookup'||name==='pos_clip_note_provider_payment'))return {data:true,error:null};
    if(name==='pos_clip_get')return {data:structuredClone(payment),error:null};
    if(name==='pos_clip_claim'){claims++;const claimed=payment.state==='prepared';if(claimed)payment.state='dispatching';return {data:{claimed},error:null};}
    if(name==='pos_clip_fail_prepared'){
      const retired=payment.state==='prepared';
      if(retired){payment.state='failed';payment.evidence={preflight_failure:args.p_reason};}
      return {data:retired,error:null};
    }
    if(name==='pos_clip_attach'){payment.provider_id=args.p_provider as string;payment.state='pending';return {data:null,error:null};}
    if(name==='pos_clip_settle'){settlements++;payment.state=args.p_outcome==='completed'?'completed':'failed';payment.result=payment.state==='completed'?{id:'order',total:50}:null;return {data:payment.result,error:null};}
    assert.fail(`Unexpected RPC ${name}`);
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  const fetcher:typeof fetch=async(url,options)=>{
    assert.equal(new Headers(options?.headers).get('Authorization'),'Basic TEST_ONLY_FAKE_TOKEN');
    assert.equal(options?.redirect,'error');
    if(String(url)==='https://api.payclip.io/f2f/pinpad/v1/devices/status'){
      checks++;
      assert.equal(options?.method,'GET');
      assert.equal(options.body,undefined);
      return optionsReadiness?.()??Response.json([{serial_number:config.serial,status:'active'}]);
    }
    assert.ok(String(url).startsWith('https://api.payclip.io/f2f/pinpad/v1/payment'));
    if(options?.method==='POST') {
      posts++;const body=JSON.parse(options.body as string);
      assert.equal(body.amount,'50.00');assert.equal(body.reference,'pos-'+request);
      assert.equal(body.preferences.is_split_payment_enabled,false);assert.equal(body.preferences.is_tip_enabled,false);
      const callback=new URL(body.webhook_url);assert.equal(callback.searchParams.get('request'),request);assert.equal(callback.searchParams.get('key'),payment.webhook_key);
      return Response.json({pinpad_request_id:provider});
    }
    return Response.json({pinpad_request_id:provider,reference:'pos-'+request,amount:'50.00',amount_paid:'50.00',tip_amount:'0.00',status:'COMPLETED',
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
  return {payment,gateway:new ClipGateway(db,config,sending),get posts(){return posts;},get settlements(){return settlements;},get checks(){return checks;},get claims(){return claims;}};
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
  const before=h.settlements;const replay=await h.gateway.start(request,actor);assert.equal(replay.state,'completed');assert.equal(h.posts,1);assert.equal(h.settlements,before);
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
  assert.equal(h.posts,1);assert.equal(h.payment.state,'dispatching');assert.equal(h.settlements,0);
  h.payment.hints=[provider];assert.equal((await h.gateway.status(request,actor)).state,'completed');assert.equal(h.posts,1);assert.equal(h.settlements,1);
  assert.equal(h.checks,1);
});
test('an approved PinPad payment with tip only in the verified transaction settles once',async()=>{
  const h=harness({change:{status:'APPROVED',tip_amount:undefined}});
  assert.equal((await h.gateway.start(request,actor)).state,'completed');
  assert.equal((await h.gateway.status(request,actor)).state,'completed');
  assert.equal(h.posts,1);
  assert.equal(h.settlements,1);
});
test('wrong amounts, references, device/currency, partial payments and malformed approval remain unresolved',async()=>{
  const detail=(change:Record<string,unknown>)=>({pages:{total:1,total_results:1},results:[{transaction_id:randomUUID(),status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},...change}]});
  for(const change of [{amount:'51.00'},{amount_paid:'49.00'},{reference:'other'},{tip_amount:'1.00'},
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
  const body={id:provider,origin:'pinpad-payments-api',event_type:'PINPAD_INTENT_STATUS_CHANGED',status:'APPROVED'};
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
