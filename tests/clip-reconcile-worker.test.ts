import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {SupabaseClient} from '@supabase/supabase-js';
import {ClipGateway} from '../lib/clip-server';
import {ClipReconcileWorker} from '../lib/clip-reconcile-worker';

type Job={requestId:string;kind:'late'|'shift'|'recheck';revision:number;leased:string|null;done:boolean};
function queue(kind:'late'|'shift'|'recheck'='late') {
  const job:Job={requestId:randomUUID(),kind,revision:1,leased:null,done:false};
  const finishes:Record<string,unknown>[]=[];
  const applied:Record<string,unknown>[]=[];
  const db={rpc:async(name:string,args:Record<string,unknown>)=>{
    if(name==='pos_clip_reconcile_claim') {
      if(job.done||job.leased)return {data:null,error:null};
      job.leased=args.p_worker as string;
      return {data:{requestId:job.requestId,kind:job.kind,revision:job.revision},error:null};
    }
    if(name==='pos_clip_reconcile_apply') {
      if(job.leased!==args.p_worker || job.revision!==args.p_revision) {
        return {data:null,error:{message:'lease lost'}};
      }
      applied.push(args);
      return {data:'saved',error:null};
    }
    if(name==='pos_clip_reconcile_mark_recheck')return {data:job.leased===args.p_worker && job.revision===args.p_revision,error:null};
    assert.equal(name,'pos_clip_reconcile_finish');finishes.push(args);
    if(job.leased!==args.p_worker || job.revision!==args.p_revision) return {data:false,error:null};
    job.leased=null;if(args.p_success)job.done=true;
    return {data:true,error:null};
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  return {job,db,finishes,applied};
}
const gateway=(partial:Partial<Pick<ClipGateway,'status'|'reviewLateNotification'>>) => partial as Pick<ClipGateway,'status'|'reviewLateNotification'>;

test('two workers sharing a lease check a late notification once without initiating a charge',async()=>{
  const q=queue();let reads=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const provider=gateway({reviewLateNotification:async(request,actor)=>{
    reads++;assert.equal(request,q.job.requestId);assert.equal(actor,null);await gate;return {message:'verified'};
  }});
  const first=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  const second=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  const inFlight=first.runOnce();await Promise.resolve();await Promise.resolve();
  assert.equal(await second.runOnce(),0);release();assert.equal(await inFlight,1);
  assert.equal(reads,1);assert.equal(q.job.done,true);assert.equal(q.finishes.length,1);assert.equal(q.finishes[0].p_success,true);
});

test('a provider outage remains recoverable after repeated failures and worker restart',async()=>{
  const q=queue();let calls=0;
  const provider=gateway({reviewLateNotification:async()=>{
    if(++calls<=6)throw Error('provider unavailable');return {message:'verified'};
  }});
  const first=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  for(let i=0;i<6;i++)assert.equal(await first.runOnce(),1);
  assert.equal(q.job.done,false);assert.equal(q.finishes.every(item=>item.p_success===false),true);
  const restarted=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  assert.equal(await restarted.runOnce(),1);assert.equal(q.job.done,true);assert.equal(calls,7);
});

test('a closed-shift job checks the original intent and leaves an uncertain payment unresolved',async()=>{
  const q=queue('shift');let state='pending',calls=0;
  const provider=gateway({status:async(request,actor)=>{
    calls++;assert.equal(request,q.job.requestId);assert.equal(actor,null);
    return {requestId:request,state,message:'test',manualReaderReleased:false};
  }});
  const worker=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  assert.equal(await worker.runOnce(),1);assert.equal(q.job.done,false);assert.equal(q.finishes[0].p_success,false);
  state='completed';assert.equal(await worker.runOnce(),1);assert.equal(q.job.done,true);assert.equal(calls,2);
});

test('a newer notification invalidates the old lease completion',async()=>{
  const q=queue();
  const provider=gateway({reviewLateNotification:async()=>{q.job.revision++;return {message:'old read'};}});
  const worker=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  assert.equal(await worker.runOnce(),1);assert.equal(q.job.done,false);
  assert.equal(q.finishes[0].p_revision,1);assert.equal(q.job.revision,2);
});

test('a lookup returning after its lease expired cannot settle after another worker reclaimed it',async()=>{
  const q=queue();
  let entered!:()=>void,release!:()=>void;
  const oldLookupStarted=new Promise<void>(resolve=>{entered=resolve;});
  const oldResult=new Promise<void>(resolve=>{release=resolve;});
  const databaseWrites:unknown[]=[];
  const review=(db:Pick<SupabaseClient,'rpc'>,wait:boolean)=>gateway({
    reviewLateNotification:async(request)=>{
      if(wait){entered();await oldResult;}
      const {data,error}=await db.rpc('pos_clip_recover_failed_approval',{p_request:request});
      databaseWrites.push(error?.message ?? data);
      if(error)throw Error(error.message);
      return {message:'saved'};
    },
  });
  const oldWorker=new ClipReconcileWorker({db:q.db,gateway:db=>review(db,true),batchSize:1});
  const newWorker=new ClipReconcileWorker({db:q.db,gateway:db=>review(db,false),batchSize:1});
  const late=oldWorker.runOnce();
  await oldLookupStarted;
  const expiredLease=q.job.leased;
  q.job.leased=null;
  assert.equal(await newWorker.runOnce(),1);
  release();
  assert.equal(await late,1);
  assert.deepEqual(databaseWrites,['saved','lease lost']);
  assert.equal(q.applied.length,1);
  assert.notEqual(q.applied[0].p_worker,expiredLease);
  assert.equal(q.applied[0].p_action,'pos_clip_recover_failed_approval');
  assert.equal(q.finishes[1].p_success,false);
});

test('an operator observation triggers a provider recheck, never a new charge',async()=>{
  const q=queue('recheck');let reads=0;
  const provider=gateway({reviewLateNotification:async(request,actor)=>{
    reads++;assert.equal(request,q.job.requestId);assert.equal(actor,null);return {message:'verified'};
  }});
  const worker=new ClipReconcileWorker({db:q.db,gateway:()=>provider,batchSize:1});
  assert.equal(await worker.runOnce(),1);assert.equal(reads,1);assert.equal(q.job.done,true);
});

test('a failed provisional attempt is recovered only from matching authenticated approved detail',async()=>{
  const request=randomUUID(),actor=randomUUID(),provider=`pinpad-${randomUUID()}`,transaction=randomUUID();
  const payment={request_id:request,actor_id:actor,state:'failed',terminal_serial:'TESTSERIAL',provider_id:provider,
    quote:{total:50},hints:[],result:null,manual_started:false,late_webhook_revision:3,evidence:{provider_recheck:true}};
  let recoveries=0,refunds=0,posts=0,providerChange:Record<string,unknown>={},outcome='saved';
  const db={rpc:async(name:string,args:Record<string,unknown>)=>{
    if(name==='pos_clip_get')return {data:structuredClone(payment),error:null};
    if(name==='pos_clip_record_observation')return {data:true,error:null};
    assert.equal(args.p_request,request);
    if(name==='pos_clip_record_verified_refund'){refunds++;return {data:true,error:null};}
    assert.equal(name,'pos_clip_recover_failed_approval');
    recoveries++;return {data:outcome,error:null};
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  const fetcher:typeof fetch=async(_url,init)=>{
    if(init?.method==='POST')posts++;
    return Response.json({pinpad_request_id:provider,reference:`pos-${request}`,amount:'50.00',amount_paid:'50.00',status:'COMPLETED',
      detail:{pages:{total:1,total_results:1},results:[{transaction_id:transaction,status:'approved',currency:'MXN',amount:50,paid_amount:50,
        tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'not_allowed'}}}}]},...providerChange});
  };
  const realGateway=new ClipGateway(db,{enabled:true,tokenReady:true,token:'SYNTHETIC',serial:'TESTSERIAL',webhook:'https://test.invalid'},fetcher);
  assert.match((await realGateway.reviewLateNotification(request,null)).message,/guardó la venta/);
  assert.equal(recoveries,1);assert.equal(posts,0);
  providerChange={amount_paid:'49.00'};await assert.rejects(realGateway.reviewLateNotification(request,null));assert.equal(recoveries,1);
  providerChange={};outcome='duplicate_review';payment.manual_started=true;
  assert.match((await realGateway.reviewLateNotification(request,null)).message,/requiere revisión/);
  assert.equal(recoveries,2);assert.equal(posts,0);
  const returned={transaction_id:transaction,status:'approved',currency:'MXN',amount:50,paid_amount:50,
    tip_amount:0,amount_refunded:50,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty:{apply:'not_allowed'}}}};
  providerChange={amount_refunded:50,detail:{pages:{total:1,total_results:1},results:[returned]}};
  assert.match((await realGateway.reviewLateNotification(request,null)).message,/reembolso completo/);
  assert.equal(refunds,1);assert.equal(recoveries,2);
  providerChange={amount_refunded:50,detail:{pages:{total:1,total_results:1},results:[{...returned,amount_refunded:49}]}};
  await assert.rejects(realGateway.reviewLateNotification(request,null));
  assert.equal(refunds,1);assert.equal(posts,0);
});
test('a completed full-card sale with not allowed loyalty clears only matching late approval',async()=>{
  const request=randomUUID(),actor=randomUUID(),provider=`pinpad-${randomUUID()}`,transaction=randomUUID();
  const payment={request_id:request,actor_id:actor,state:'completed',terminal_serial:'TESTSERIAL',provider_id:provider,
    provider_transaction:transaction,quote:{total:225},hints:[],result:{id:randomUUID()},late_webhook_revision:3,
    evidence:{provider_recheck:true}};
  let cleared=0,loyalty:Record<string,unknown>={apply:'not_allowed'};
  const db={rpc:async(name:string,args:Record<string,unknown>)=>{
    if(name==='pos_clip_get')return {data:structuredClone(payment),error:null};
    if(name==='pos_clip_record_observation')return {data:true,error:null};
    assert.equal(name,'pos_clip_clear_completed_update');assert.equal(args.p_transaction,transaction);
    cleared++;return {data:true,error:null};
  }} as unknown as Pick<SupabaseClient,'rpc'>;
  const fetcher:typeof fetch=async(_url,init)=>{
    assert.equal(init?.method,'GET');
    return Response.json({pinpad_request_id:provider,reference:`pos-${request}`,amount:'225.00',amount_paid:'225.00',status:'APPROVED',
      detail:{pages:{total:1,total_results:1},results:[{transaction_id:transaction,status:'approved',currency:'MXN',amount:225,
        paid_amount:225,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'},payment_method:{card:{loyalty}}}]}});
  };
  const realGateway=new ClipGateway(db,{enabled:true,tokenReady:true,token:'SYNTHETIC',serial:'TESTSERIAL',webhook:'https://test.invalid'},fetcher);
  assert.match((await realGateway.reviewLateNotification(request,null)).message,/misma venta/);
  assert.equal(cleared,1);
  loyalty={apply:'not_allowed',spent_points:1};
  await assert.rejects(realGateway.reviewLateNotification(request,null));
  assert.equal(cleared,1);
});
