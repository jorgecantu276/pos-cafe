import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ClipGateway } from '../../lib/clip-server.ts';
import { handleClipWebhook } from '../../supabase/functions/clip-webhook/index.ts';

export async function clipTurnDatabaseCases(db, connection, ids) {
  const cashier=await connection('authenticated',ids.cashier);
  const otherBrowser=await connection('authenticated',ids.cashier);
  const owner=await connection('authenticated',ids.admin);
  const service=await connection('service_role');
  const register=randomUUID(), product=randomUUID();
  let checks=0;
  const equal=(actual,expected)=>{assert.deepEqual(actual,expected);checks++;};
  const denied=async promise=>{await assert.rejects(promise);checks++;};
  const call=async(client,name,...args)=>(await client.query(
    'select '+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') result',args)).rows[0].result;
  const row=async(sql,args)=> (await db.query(sql,args)).rows[0];
  await db.query("insert into products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Café de turno simulado',50,'Bebidas',true,false,'{}')",[product]);
  await db.query("insert into cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
  await db.query("update pos_inventory_items set mode='counted',quantity=150 where product_id=$1",[product]);
  const payload={register_id:register,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,
    payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:30};
  const cfg={enabled:true,tokenReady:true,token:'TEST_ONLY',serial:'TESTSERIAL',webhook:'https://test.invalid/hook'};
  const entries=new Map(), posts=new Map(), orders=new Set(), folios=new Set();
  let cashContinuations=0;
  let fault='', failReadAfterClaim=false, claimed=false, lastRpcError='';
  const adapter={rpc:async(name,args)=>{
    if(name==='pos_clip_get' && failReadAfterClaim && claimed){
      failReadAfterClaim=false;
      return {data:null,error:{message:'Injected DB read failure',code:'08006'}};
    }
    const names=Object.keys(args);
    try{
      const data=(await service.query('select '+name+'('+names.map((key,i)=>key+'=> $'+(i+1)).join(',')+') result',Object.values(args))).rows[0].result;
      if(name==='pos_clip_claim' && data.claimed)claimed=true;
      return {data,error:null};
    } catch(error){lastRpcError=name+': '+error.message;return {data:null,error:{message:error.message,code:error.code}};}
  }};
  const provider=async(url,init)=>{
    if(String(url).endsWith('/devices/status'))return Response.json([{serial_number:cfg.serial,status:fault==='expired'?'expired':'active'}]);
    if(init.method==='POST'){
      const body=JSON.parse(init.body), request=body.reference.slice(4);
      posts.set(request,(posts.get(request)??0)+1);
      if(fault==='gateway504') return new Response('Timeout',{status:504});
      if(fault==='busy') return Response.json({code:'ERR10_04'},{status:400});
      const id='pinpad-'+randomUUID();
      const status=({ not_delivered:'PENDING', chip_unreadable:'PENDING' })[fault]??'COMPLETED';
      entries.set(request,{id,request,callback:body.webhook_url,transaction:randomUUID(),status});
      if(fault==='lost_ack')throw Error('ACK lost');
      return Response.json({pinpad_request_id:id});
    }
    const id=new URL(url).searchParams.get('pinpadRequestId');
    const entry=[...entries.values()].find(candidate=>candidate.id===id);
    assert.ok(entry);
    if(fault==='lookup_503') return new Response('Offline',{status:503});
    if (entry.status==='REJECTED') {
      return Response.json({pinpad_request_id:entry.id,reference:'pos-'+entry.request,amount:'50.00',
        status:entry.status,is_split_payment_enabled:false,error:{code:entry.code??'CD-CHIP-CANNOT-READ'}});
    }
    const approved=entry.status==='COMPLETED';
    return Response.json({pinpad_request_id:entry.id,reference:'pos-'+entry.request,amount:'50.00',serial_number_pos:cfg.serial,
      amount_paid:approved?'50.00':null,tip_amount:approved?'0.00':null,status:entry.status,
      detail:entry.noDetail?undefined:{pages:{total:Number(approved),total_results:Number(approved)},results:approved?[
        {transaction_id:entry.transaction,status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:cfg.serial}},
      ]:[]}});
  };
  const gateway=new ClipGateway(adapter,cfg,provider);
  const recoveredGateway=new ClipGateway(adapter,{...cfg,enabled:false},provider);
  const prepare=async()=>{const request=randomUUID();await call(cashier,'pos_clip_prepare',request,payload);return request;};
  const webhook=async entry=> handleClipWebhook(new Request(entry.callback,{method:'POST',body:JSON.stringify({
    id:entry.id,origin:'pinpad-payments-api',event_type:'PINPAD_INTENT_STATUS_CHANGED',
  })}),key=>key==='SUPABASE_URL'?'https://test.invalid':'test-only-service',async(_url,init)=>{
    const result=await adapter.rpc('pos_clip_notify',JSON.parse(init.body));
    assert.equal(result.error,null);
    return new Response(null,{status:204});
  });
  const finish=async request=>{
    const recovered=await gateway.status(request,ids.cashier);
    if(recovered.state!=='completed'){
      const journal=await call(service,'pos_clip_get',request,ids.cashier);
      const mock=entries.get(request);
      assert.fail(JSON.stringify({state:recovered.state,dispatch:journal.state,serial:journal.terminal_serial,
        providerId:journal.provider_id,expected:journal.quote.total,posts:posts.get(request),
        simulated:mock&&{id:mock.id,request:mock.request,status:mock.status,transaction:mock.transaction}}));
    }
    checks++;
    equal((await gateway.start(request,ids.cashier)).order.id,recovered.order.id);
    equal(posts.get(request),1);
    return recovered.order;
  };

  for(let n=1;n<=100;n++){
    let request=await prepare();
    fault=({1:'not_delivered',25:'expired',35:'busy',50:'lost_ack',60:'not_delivered',70:'gateway504',75:'lookup_503',85:'chip_unreadable',95:'not_delivered',100:'not_delivered'})[n]??'';
    let sale;
    if(n===45){
      equal(await call(cashier,'pos_clip_park',request),true);
      equal(await call(otherBrowser,'pos_clip_park',request),true);
      equal((await call(service,'pos_clip_claim',request,ids.cashier,cfg.serial)).claimed,false);
      equal((await gateway.start(request,ids.cashier)).state,'failed');
      equal((await call(service,'pos_clip_get',request,ids.cashier)).evidence.preflight_failure,'parked_before_dispatch');
      equal(posts.get(request),undefined);
      equal(await call(otherBrowser,'pos_clip_resume'),null);
    } else if(n===10){
      // The first database read after the claim fails. Clip must already have
      // received exactly one POST, and the next consultation recovers it.
      claimed=false;failReadAfterClaim=true;
      await denied(gateway.start(request,ids.cashier));
      equal(posts.get(request),1);
      equal((await call(otherBrowser,'pos_clip_resume')).requestId,request);
    } else if(n===40){
      // A journal left in prepared has never sent an intent. A delayed start
      // cannot send after Caja retires this ID and gives the order a fresh one.
      equal((await call(otherBrowser,'pos_clip_resume')).requestId,request);
      await call(otherBrowser,'pos_clip_return_unpaid',request);
      equal((await gateway.start(request,ids.cashier)).state,'failed');
      equal(posts.get(request),undefined);
      const notCreated=randomUUID();
      await call(otherBrowser,'pos_clip_return_unpaid',notCreated);
      await denied(call(cashier,'pos_clip_prepare',notCreated,payload));
      request=await prepare();
      await gateway.start(request,ids.cashier);
    } else {
      await Promise.all([gateway.start(request,ids.cashier),gateway.start(request,ids.cashier)]);
    }

    const continueWhileParked=[1,50,100].includes(n);
    if(continueWhileParked){
      const nextRequest=randomUUID();
      const cashPayload={...payload,payment_method:'efectivo',tender_mxn:50,pager_number:29};
      await denied(call(otherBrowser,'pos_checkout',nextRequest,cashPayload));
      equal(await call(cashier,'pos_clip_park',request),true);
      equal(await call(otherBrowser,'pos_clip_park',request),true);
      equal(await call(otherBrowser,'pos_clip_resume'),null);
      const [parked]=await call(otherBrowser,'pos_clip_parked');
      equal(parked.requestId,request);
      equal(parked.blocksCard,true);
      equal(await call(owner,'pos_clip_park',request),false);
      equal(await call(cashier,'pos_clip_ack_parked',request),false);
      await denied(call(cashier,'pos_clip_record_parked_cash',request));
      await denied(call(cashier,'pos_checkout',request,cashPayload));
      const distinctRequest=randomUUID();
      equal((await call(cashier,'pos_clip_prepare',distinctRequest,payload)).state,'prepared');
      await call(cashier,'pos_clip_return_unpaid',distinctRequest);
      await denied(call(cashier,'pos_checkout',randomUUID(),payload));
      await denied(call(cashier,'pos_checkout',randomUUID(),{...payload,payment_method:'otro'}));
      const [first,nextSale]=await Promise.all([call(cashier,'pos_checkout',nextRequest,cashPayload),call(otherBrowser,'pos_checkout',nextRequest,cashPayload)]);
      equal(first,nextSale);
      equal(nextSale.payment_method,'efectivo');
      equal(nextSale.total,50);
      orders.add(nextSale.id);folios.add(nextSale.ticket_number);
      cashContinuations++;
      if(n===1){
        entries.get(request).status='REJECTED';
        entries.get(request).code='TX-CANCELLED-BY-PAUSE';
        equal((await gateway.status(request,ids.cashier)).state,'canceled_before_card_review');
        equal((await gateway.status(request,ids.cashier,undefined,true)).state,'failed');
        await denied(call(cashier,'pos_abandon_checkout',request));
        await denied(db.query('update pos_inventory_settings set enabled=false'));
        equal((await row('select quantity from cafe_private.inventory_reservations where request_id=$1',[request])).quantity,1);
        equal(await call(cashier,'pos_clip_set_cash_collection',request,true),true);
        sale=await call(cashier,'pos_clip_record_parked_cash',request);
        equal(await call(otherBrowser,'pos_clip_record_parked_cash',request),sale);
        equal(sale.payment_method,'efectivo');
        equal(sale.pager_number,30);
        equal(sale.tender_mxn,50);
      } else if(n===100) entries.get(request).status='COMPLETED';
    }

    if(n===25 || n===35 || n===45 || n===85 || n===95){
      if(n===95){
        equal((await gateway.status(request,ids.cashier,undefined,true,undefined,true)).state,'pending');
        await denied(call(cashier,'pos_clip_confirm_terminal_cancel',request,ids.cashier,entries.get(request).id,randomUUID()));
        fault='lookup_503';
        equal((await gateway.status(request,ids.cashier)).state,'review');
        const inFlightLookup=randomUUID();
        equal(await call(service,'pos_clip_lookup',request,ids.cashier,inFlightLookup,true),true);
        try {
          equal((await gateway.status(request,ids.cashier,undefined,true,undefined,true)).state,'pending');
          equal(await call(cashier,'pos_clip_manual_handoff',request,true),false);
        } finally {
          equal(await call(service,'pos_clip_lookup',request,ids.cashier,inFlightLookup,false),true);
        }
        equal((await gateway.status(request,ids.cashier,undefined,true,undefined,true)).state,'failed');
      }
      if(n===85){
        equal(await call(cashier,'pos_clip_park',request),true);
        entries.get(request).status='REJECTED';
      }
      const result=await gateway.status(request,ids.cashier);
      equal(result.state,'failed');
      if(n===85){
        equal(result.failureReason,'chip_unreadable');
        equal((await call(service,'pos_clip_get',request,ids.cashier)).evidence.provider_rejection_code,'CD-CHIP-CANNOT-READ');
        equal((await row('select count(*)::int n from orders where register_id=$1',[register])).n,84+cashContinuations);
      }
      equal(await call(cashier,'pos_clip_manual_handoff',request,true),true);
      equal((await call(otherBrowser,'pos_clip_resume'))?.requestId,[45,85].includes(n)?undefined:request);
      if(n===85){
        const resumed=await recoveredGateway.status(request,ids.cashier);
        equal(resumed.state,'manual_pending');
        equal(resumed.failureReason,'chip_unreadable');
      }
      equal((await row('select quantity from cafe_private.inventory_reservations where request_id=$1',[request])).quantity,1);
      await denied(db.query('update pos_inventory_settings set enabled=false'));
      await db.query('update products set price=51,is_active=false where id=$1',[product]);
      sale=await call(otherBrowser,'pos_clip_record_manual_receipt',request,'receipt-'+request);
      equal(await call(cashier,'pos_clip_record_manual_receipt',request,'receipt-'+request),sale);
      equal(sale.items[0].product.price,50);
      await db.query('update products set price=50,is_active=true where id=$1',[product]);
      equal(posts.get(request),[25,45].includes(n)?undefined:1);
    } else if(n===50){
      equal((await recoveredGateway.status(request,ids.cashier)).state,'dispatching');
      equal(await call(otherBrowser,'pos_clip_resume'),null);
      equal((await webhook(entries.get(request))).status,200);
      equal((await webhook(entries.get(request))).status,200);
      await denied(call(cashier,'pos_clip_return_unpaid',request));
      await db.query("update cafe_private.clip_payments set updated_at=now()-interval '3 minutes' where request_id=$1",[request]);
      equal(await call(owner,'pos_clip_resolve_no_capture',request,'CLIP-TEST-LATE-WEBHOOK'),false);
    } else if(n===60){
      equal((await gateway.status(request,ids.cashier)).state,'pending');
      equal(await call(cashier,'pos_clip_manual_handoff',request,true),false);
      entries.get(request).status='CANCELED';
      entries.get(request).noDetail=true;
      equal((await recoveredGateway.status(request,ids.cashier)).state,'canceled_before_card_review');
      await denied(call(cashier,'pos_clip_return_unpaid',request));
      equal((await recoveredGateway.status(request,ids.cashier,undefined,true)).state,'canceled');
      equal((await call(service,'pos_clip_get',request,ids.cashier)).evidence.confirmation_source,'operator_confirmed_before_card');
      await call(cashier,'pos_clip_return_unpaid',request);
      equal((await gateway.start(request,ids.cashier)).state,'canceled');
      equal(posts.get(request),1);
      request=await prepare();fault='';
      await gateway.start(request,ids.cashier);
    } else if(n===70){
      equal((await recoveredGateway.status(request,ids.cashier)).state,'dispatching');
      await denied(call(cashier,'pos_clip_resolve_no_capture',request,'CLIP-TEST-504'));
      equal(await call(owner,'pos_clip_resolve_no_capture',request,'CLIP-TEST-504'),false);
      await db.query("update cafe_private.clip_payments set updated_at=now()-interval '3 minutes' where request_id=$1",[request]);
      equal(await call(owner,'pos_clip_resolve_no_capture',request,'CLIP-TEST-504'),true);
      equal((await gateway.start(request,ids.cashier)).state,'retired');
      equal((await call(service,'pos_clip_get',request,ids.cashier)).evidence.resolved_by,ids.admin);
      equal(await call(otherBrowser,'pos_clip_manual_handoff',request,true).catch(()=>false),false);
      await call(otherBrowser,'pos_clip_return_unpaid',request);
      equal(posts.get(request),1);
      request=await prepare();fault='';
      await gateway.start(request,ids.cashier);
    } else if(n===75){
      equal((await recoveredGateway.status(request,ids.cashier)).state,'review');
      equal((await call(otherBrowser,'pos_clip_resume')).requestId,request);
      equal(await call(cashier,'pos_clip_manual_handoff',request,true),false);
      fault='';
      entries.get(request).status='APPROVED';
      equal((await recoveredGateway.status(request,ids.cashier)).state,'review');
      equal((await call(service,'pos_clip_get',request,ids.cashier)).evidence.provider_payment_seen,true);
      fault='lookup_503';
      equal((await recoveredGateway.status(request,ids.cashier,undefined,true,undefined,true)).state,'pending');
      equal(await call(cashier,'pos_clip_manual_handoff',request,true),false);
      fault='';
      entries.get(request).status='COMPLETED';
      equal((await recoveredGateway.status(request,ids.cashier)).state,'completed');
    }

    sale??=await finish(request).catch(error=>{throw new Error('Simulated payment '+n+' '+lastRpcError,{cause:error});});
    equal(sale.total,50);
    // A normal webhook may arrive after polling already saved the sale. It
    // never creates a second sale and the verified unchanged update can clear.
    if (entries.get(request)?.status==='COMPLETED' && (await call(service,'pos_clip_get',request,ids.cashier)).state==='completed') {
      equal((await webhook(entries.get(request))).status,200);
      equal((await gateway.status(request,ids.cashier)).order.id,sale.id);
      equal((await gateway.reviewLateNotification(request,ids.admin)).message,'Clip confirmó la misma venta. El aviso quedó revisado.');
    }
    orders.add(sale.id);folios.add(sale.ticket_number);
    if(continueWhileParked || n===45 || n===85){
      const [completed]=await call(otherBrowser,'pos_clip_parked');
      equal(completed.state,'completed');
      equal(completed.order.id,sale.id);
      equal(posts.get(request),n===45?undefined:1);
      equal(await call(cashier,'pos_clip_ack_parked',request),true);
      equal(await call(otherBrowser,'pos_clip_ack_parked',request),true);
      equal(await call(otherBrowser,'pos_clip_park',request),true);
      equal(await call(otherBrowser,'pos_clip_parked'),[]);
      equal((await gateway.status(request,ids.cashier)).parked,true);
    }
    if(n===50 || n===100){
      const sales=n+cashContinuations;
      equal(await row('select count(*)::int n,sum(total)::int revenue from orders where register_id=$1',[register]),{n:sales,revenue:sales*50});
      equal(orders.size,sales);equal(folios.size,sales);
      equal((await call(owner,'pos_clip_pending')).length,0);
      equal(await call(otherBrowser,'pos_clip_resume'),null);
      console.log(`PASS Clip simulated turn at ${n}: ${sales} unique sales and folios including ${cashContinuations} independent cash sales, MXN ${sales*50}, no pending.`);
    }
  }
  equal([...posts.values()].every(count=>count===1),true);
  equal(await row('select quantity from pos_inventory_items where product_id=$1',[product]),{quantity:50-cashContinuations});

  fault='';
  const cancelledRequest=await prepare();
  const original=await gateway.start(cancelledRequest,ids.cashier);
  equal((await webhook(entries.get(cancelledRequest))).status,200);
  equal((await gateway.status(cancelledRequest,ids.cashier)).order.id,original.order.id);
  equal((await call(owner,'pos_clip_pending')).some(p=>p.request_id===cancelledRequest && p.state==='late_webhook'),true);
  equal((await gateway.reviewLateNotification(cancelledRequest,ids.admin)).message,'Clip confirmó la misma venta. El aviso quedó revisado.');
  await call(owner,'pos_cancel_sale',original.order.id);
  const cancelled=(await recoveredGateway.status(cancelledRequest,ids.cashier)).order;
  equal(cancelled.id,original.order.id);
  equal(cancelled.status,'cancelled');
  equal(posts.get(cancelledRequest),1);
  equal((await call(owner,'pos_clip_pending')).length,0);
  const summary=await call(cashier,'pos_shift_summary',register);
  const closing=await call(cashier,'pos_close_shift',register,100,JSON.stringify(summary.expenses),summary);
  equal(Number(closing.total_sales),5000+cashContinuations*50);
  equal(await row('select status from public.cash_registers where id=$1',[register]),{status:'closed'});
  // A late hint is not proof of payment, but it must remain visible and must
  // fence manual recording of the same intent. Duplicate hints are harmless.
  const lateRegister=randomUUID(), lateRequest=randomUUID();
  await db.query("insert into cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[lateRegister,ids.cashier]);
  await call(cashier,'pos_clip_prepare',lateRequest,{...payload,register_id:lateRegister});
  fault='not_delivered';
  equal((await gateway.start(lateRequest,ids.cashier)).state,'pending');
  const lateEntry=entries.get(lateRequest);
  lateEntry.status='CANCELED';fault='';
  equal((await gateway.status(lateRequest,ids.cashier)).state,'canceled');
  equal((await webhook(lateEntry)).status,200);
  equal((await webhook(lateEntry)).status,200);
  const latePayment=await call(service,'pos_clip_get',lateRequest,ids.cashier);
  equal(latePayment.evidence.late_webhook,true);
  equal(latePayment.hints.length,1);
  equal(Number(latePayment.late_webhook_revision),2);
  await denied(call(cashier,'pos_clip_clear_late_webhook',lateRequest,lateEntry.id,2,ids.admin));
  equal(await call(service,'pos_clip_clear_late_webhook',lateRequest,lateEntry.id,1,ids.admin),false);
  equal((await gateway.status(lateRequest,ids.cashier)).state,'review');
  equal((await call(owner,'pos_clip_pending')).some(p=>p.request_id===lateRequest && p.state==='late_webhook'),true);
  await denied(call(cashier,'pos_clip_manual_handoff',lateRequest,true));
  await denied(call(cashier,'pos_clip_return_unpaid',lateRequest));
  equal((await row('select count(*)::int n from orders where register_id=$1',[lateRegister])).n,0);
  lateEntry.status='COMPLETED';
  await denied(gateway.reviewLateNotification(lateRequest,ids.admin));
  equal((await call(service,'pos_clip_get',lateRequest,ids.cashier)).evidence.late_webhook,true);
  lateEntry.status='CANCELED';
  equal((await gateway.reviewLateNotification(lateRequest,ids.admin)).message,'Clip confirmó que ese intento terminó sin cargo. El aviso quedó revisado.');
  equal((await call(service,'pos_clip_get',lateRequest,ids.cashier)).evidence.late_webhook,false);
  equal(await call(cashier,'pos_clip_manual_handoff',lateRequest,true),true);
  equal((await webhook(lateEntry)).status,200);
  equal((await gateway.status(lateRequest,ids.cashier)).state,'manual_pending');
  const manualSale=await call(cashier,'pos_clip_record_manual_receipt',lateRequest,'receipt-'+lateRequest);
  equal((await webhook(lateEntry)).status,200);
  equal((await call(service,'pos_clip_get',lateRequest,ids.cashier)).evidence.late_webhook,true);
  equal((await gateway.status(lateRequest,ids.cashier)).order.id,manualSale.id);
  equal((await gateway.reviewLateNotification(lateRequest,ids.admin)).message,'Clip confirmó que ese intento terminó sin cargo. El aviso quedó revisado.');
  equal((await gateway.status(lateRequest,ids.cashier)).order.id,manualSale.id);
  equal((await row('select count(*)::int n from orders where register_id=$1',[lateRegister])).n,1);
  // An alert remains scoped to the original order and does not stop a new sale.
  const otherRequest=randomUUID();
  await call(cashier,'pos_clip_prepare',otherRequest,{...payload,register_id:lateRegister});
  fault='not_delivered';
  equal((await gateway.start(otherRequest,ids.cashier)).state,'pending');
  const otherEntry=entries.get(otherRequest);
  const beforeHint=await call(service,'pos_clip_get',otherRequest,ids.cashier);
  equal((await webhook(otherEntry)).status,200);
  await denied(call(service,'pos_clip_settle_checked',otherRequest,ids.cashier,otherEntry.id,'failed',
    {webhook_revision:beforeHint.late_webhook_revision}));
  await denied(call(service,'pos_clip_settle_checked',otherRequest,ids.cashier,null,'unavailable',{code:'ERR10_04'}));
  equal((await call(service,'pos_clip_get',otherRequest,ids.cashier)).state,'pending');
  // Simulate a delayed callback after an unavailable result was already saved.
  await db.query("update cafe_private.clip_payments set state='failed',provider_id=null,evidence=jsonb_build_object('code','ERR10_04'),late_webhook_revision=0 where request_id=$1",[otherRequest]);
  await call(service,'pos_clip_notify',otherRequest,beforeHint.webhook_key,otherEntry.id);
  equal((await call(service,'pos_clip_get',otherRequest,ids.cashier)).evidence.late_webhook,true);
  console.log(`PASS ${checks} Clip turn/recovery database assertions, including cancelled sale and shift close.`);
  return checks;
}
