import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {ClipGateway} from '../../lib/clip-server.ts';
import {ClipReconcileWorker} from '../../lib/clip-reconcile-worker.ts';
import {rememberSalePrint,pendingSalePrints} from '../../lib/sale-printing.ts';

export async function staleWorkerFlow(db,ids) {
  const register=randomUUID(),request=randomUUID(),product=randomUUID(),provider='pinpad-'+randomUUID(),transaction=randomUUID();
  await db.query('begin');
  try {
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Recuperación',50,'Bebidas',true,false,'{}')",[product]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[ids.cashier]);
    await db.query('set local role authenticated');
    const payload={register_id:register,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
    await db.query('select public.pos_clip_prepare($1,$2)',[request,payload]);
    await db.query('reset role');await db.query('set local role service_role');
    await db.query('select public.pos_clip_claim($1,$2,$3)',[request,ids.cashier,'TESTSERIAL']);
    await db.query('select public.pos_clip_attach($1,$2,$3)',[request,ids.cashier,provider]);
    await db.query('reset role');await db.query("update cafe_private.clip_payments set dispatch_claimed_at=now()-interval '3 minutes' where request_id=$1",[request]);
    await db.query('set local role service_role');
    const calls=[];
    const client={rpc:async(name,args={})=>{
      try {
        const keys=Object.keys(args);
        const sql='select public.'+name+'('+keys.map((key,i)=>key+'=> $'+(i+1)).join(',')+') as value';
        return {data:(await db.query(sql,keys.map(key=>args[key]))).rows[0].value,error:null};
      } catch(error) {return {data:null,error};}
    }};
    const fetcher=async(url,init)=>{
      calls.push(init?.method||'GET');
      const query=new URL(url);
      assert.equal(query.searchParams.get('pinpadRequestId'),provider);
      assert.equal(new Headers(init?.headers).get('Authorization'),'Basic SYNTHETIC');
      assert.equal(new Headers(init?.headers).get('Pinpad-Include-Detail'),'true');
      assert.equal(init?.method,'GET');
      return Response.json({pinpad_request_id:provider,reference:'pos-'+request,serial_number_pos:'TESTSERIAL',amount:'50.00',amount_paid:'50.00',status:'COMPLETED',
        detail:{pages:{total:1,total_results:1},results:[{transaction_id:transaction,status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'}}]}});
    };
    const config={enabled:true,tokenReady:true,token:'SYNTHETIC',serial:'TESTSERIAL',webhook:'https://test.invalid'};
    const worker=new ClipReconcileWorker({db:client,gateway:leased=>new ClipGateway(leased,config,fetcher),batchSize:1});
    assert.equal(await worker.runOnce(),1);assert.equal(await worker.runOnce(),0);assert.deepEqual(calls,['GET']);
    await db.query('reset role');await db.query('set local role authenticated');
    const rows=(await db.query('select public.pos_clip_parked() value')).rows[0].value;
    const recovered=rows.find(row=>row.requestId===request);
    assert.equal(recovered.state,'completed');assert.ok(recovered.order.id);
    const browser=new JSDOM('',{url:'http://localhost'});
    rememberSalePrint(browser.window.localStorage,'fresh-browser',recovered.order);
    assert.deepEqual(pendingSalePrints(browser.window.localStorage,'fresh-browser'),[recovered.order.id]);
    browser.window.close();
    await db.query('reset role');
    assert.equal((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,1);
    console.log('PASS stale Clip worker through authenticated synthetic GET, SQL sale and fresh-browser print outbox');
    return 6;
  } finally {await db.query('rollback');}
}
