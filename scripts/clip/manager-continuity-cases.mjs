import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ClipGateway} from '../../lib/clip-server.ts';

export async function managerContinuityCases(db,ids) {
  let checks=0;
  const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const rpc=async(name,...args)=>(await db.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') value',args)).rows[0].value;
  const role=async(name,actor=ids.cashier)=>{
    await db.query('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role '+name);
  };
  const deny=async fn=>{
    await db.query('savepoint denied_call');
    await assert.rejects(fn);checks++;
    await db.query('rollback to savepoint denied_call');
    await db.query('release savepoint denied_call');
  };
  const takeover=async(request,action,note,generation)=>{
    if(generation===undefined) generation=(await rpc('pos_clip_pending_page',0,request))[0]?.manager_generation;
    return rpc('pos_clip_manager_handoff',request,action,note,generation??0);
  };
  const close=async(register,counted=100)=>{
    const preview=await rpc('pos_shift_summary',register);
    return rpc('pos_manager_close_drawer',randomUUID(),{register,counted,count_confirmed:true,reason:'Responsable verificó el efectivo y el pago anterior',preview});
  };
  for(const scenario of ['manual','manual_late','manual_open','manual_no_charge','cash_returned','cash_received','unknown','refund','chip_reversal','parked_conflict','prepared']) {
    await db.query('begin');
    try {
      const product=randomUUID(),request=randomUUID(),provider='pinpad-'+randomUUID(),tx=randomUUID();
      const amount=scenario==='chip_reversal'?95:scenario==='parked_conflict'?435:50;
      await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Continuidad',$2,'Bebidas',true,false,'{}')",[product,amount]);
      await role('authenticated');
      const first=await rpc('pos_open_shift',randomUUID(),100,20);
      const payload={register_id:first.id,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:amount,payment_method:'tarjeta',
        tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
      const manual=scenario.startsWith('manual'),cash=scenario.startsWith('cash');
      if(manual||cash) {
        await rpc(manual?'pos_clip_prepare_manual':'pos_clip_prepare',request,payload);
        if(manual) eq(await rpc('pos_clip_manual_handoff',request,true),true);
        else {
          eq(await rpc('pos_clip_park',request),true);
          eq(await rpc('pos_clip_set_cash_collection',request,true),true);
        }
      } else {
        await rpc('pos_clip_prepare',request,payload);
        if(scenario!=='prepared') {
          await role('service_role');
          eq((await rpc('pos_clip_claim',request,ids.cashier,'TESTSERIAL')).claimed,true);
          if(['refund','chip_reversal','parked_conflict'].includes(scenario)) await rpc('pos_clip_attach',request,ids.cashier,provider);
        }
      }
      await role('authenticated');
      await deny(()=>takeover(request,'defer_terminal','Terminal confirmada libre',0));
      await role('authenticated',ids.admin);
      await deny(()=>close(first.id));
      if(scenario==='prepared') {
        eq(await takeover(request,'retire_unsent','El intento no salió de Caja'),true);
      } else if(scenario==='unknown') {
        eq(await takeover(request,'defer_terminal','Terminal confirmada libre'),false);
        await db.query('reset role');
        await db.query("update cafe_private.clip_payments set dispatch_claimed_at=clock_timestamp()-interval '3 minutes' where request_id=$1",[request]);
        await role('authenticated',ids.admin);
        eq(await takeover(request,'defer_terminal','Confirmada sin interacción ni solicitud pendiente'),true);
      } else if(['refund','chip_reversal','parked_conflict'].includes(scenario)) {
        await role('service_role');
        const syntheticDb={rpc:async(name,args={})=>{
          try {
            const entries=Object.entries(args);
            const sql='select public.'+name+'('+entries.map(([key],i)=>key+'=> $'+(i+1)).join(',')+') as value';
            return {data:(await db.query(sql,entries.map(([,value])=>value))).rows[0].value,error:null};
          } catch(error) {return {data:null,error};}
        }};
        const refunded={transaction_id:tx,status:'refunded',currency:'MXN',amount,paid_amount:amount,tip_amount:0,amount_refunded:amount,device:{id:'TESTSERIAL'}};
        const pinpad={pinpad_request_id:provider,reference:'pos-'+request,amount:'50',amount_paid:'50',amount_refunded:'50',status:'REFUNDED',serial_number_pos:'TESTSERIAL'};
        const chipPinpad={pinpad_request_id:provider,reference:'pos-'+request,amount:amount.toFixed(2),amount_paid:'0.00',status:'REJECTED'};
        const chipTransaction={...refunded,device:null,metadata:{pinpad_request_id:provider},status_detail:{code:'RE-REF02'},
          refunds:[{type:'total',status:'refunded',amount,reversal_initiator:'CD'}],payment_method:{card:{loyalty:{apply:'not_allowed'}}}};
        let transaction=scenario==='chip_reversal'?chipTransaction:refunded;
        let oldStatus='PENDING',metadataMatches=false,posts=0,nextReference='',nextApproved=false;
        const nextProvider='pinpad-'+randomUUID();
        const gateway=new ClipGateway(syntheticDb,{enabled:true,tokenReady:true,token:'SYNTHETIC',serial:'TESTSERIAL',webhook:'https://test.invalid'},
          async(_url,init)=>{
            const url=new URL(String(_url));
            if(url.pathname.endsWith('/devices/status')) return Response.json([{serial_number:'TESTSERIAL',status:'active'}]);
            if(init?.method==='POST'){
              posts++;
              nextReference=JSON.parse(init.body).reference;
              assert.notEqual(nextReference,'pos-'+request);
              return Response.json({pinpad_request_id:nextProvider});
            }
            assert.equal(init?.method,'GET');
            if(scenario==='parked_conflict'){
              if(url.searchParams.get('pinpadRequestId')===nextProvider){
                return Response.json({pinpad_request_id:nextProvider,reference:nextReference,amount,
                  amount_paid:nextApproved?amount:0,serial_number_pos:'TESTSERIAL',status:nextApproved?'COMPLETED':'PENDING',
                  ...(nextApproved?{detail:{pages:{total:1,total_results:1},results:[{...refunded,
                    transaction_id:randomUUID(),status:'approved',amount_refunded:0}]}}:{})});
              }
              eq(url.searchParams.get('pinpadRequestId'),provider);
              return Response.json({...chipPinpad,status:oldStatus,
                ...(oldStatus==='REJECTED'?{error:{code:'RE-ISS02'}}:{}),
                detail:{pages:{total:1,total_results:1},results:[{...refunded,status:'rejected',amount_refunded:0,device:null,
                  metadata:{pinpad_request_id:metadataMatches?provider:nextProvider}}]}});
            }
            return Response.json({...(scenario==='chip_reversal'?{...chipPinpad,error:{code:'PM-CHIP-VALIDATION'}}:pinpad),
              detail:{pages:{total:1,total_results:1},results:[transaction]}});
          });
        if (scenario==='parked_conflict') {
          await role('authenticated',ids.cashier);
          eq(await rpc('pos_clip_park',request),true);
          const receiptOrder=randomUUID(),duplicateReceiptOrder=randomUUID();
          await rpc('pos_clip_prepare',receiptOrder,{...payload,pager_number:3});
          eq(await rpc('pos_clip_park',receiptOrder),true);
          await rpc('pos_clip_prepare_manual',duplicateReceiptOrder,{...payload,pager_number:4});
          const attempts=Array.from({length:3},()=>randomUUID());
          for(const [index,next] of attempts.entries()){
            await role('authenticated',ids.cashier);
            await rpc('pos_clip_prepare',next,{...payload,pager_number:2});
            await role('service_role');
            oldStatus=index===0?'PENDING':'REJECTED';
            metadataMatches=index===2;
            const result=await gateway.start(next,ids.cashier);
            if(index<2){eq(result.failureReason,'terminal_busy');eq(posts,0);}
            else {eq(result.state,'pending');eq(posts,1);}
          }
          const previous=await rpc('pos_clip_get',request,ids.cashier);
          eq(previous.result,null);
          assert.ok(previous.reader_released_at);checks++;
          await gateway.start(attempts[2],ids.cashier);
          eq(posts,1);
          // Recording an existing manual approval must work while another
          // checkout is on the physical reader.
          const receiptReference='CLIP-'+randomUUID();
          await role('authenticated',ids.barista);
          eq(await rpc('pos_clip_begin_manual_receipt',receiptOrder),false);
          await role('authenticated',ids.cashier);
          await deny(()=>rpc('pos_clip_manual_handoff',receiptOrder,true));
          eq(await rpc('pos_clip_set_cash_collection',receiptOrder,true),true);
          eq(await rpc('pos_clip_begin_manual_receipt',receiptOrder),false);
          eq(await rpc('pos_clip_set_cash_collection',receiptOrder,false),true);
          await db.query('reset role');
          await db.query("update cafe_private.clip_payments set evidence=coalesce(evidence,'{}')||'{\"provider_recheck\":true}' where request_id=$1",[receiptOrder]);
          await role('authenticated',ids.cashier);
          eq(await rpc('pos_clip_begin_manual_receipt',receiptOrder),false);
          await db.query('reset role');
          await db.query("update cafe_private.clip_payments set evidence=evidence-'provider_recheck' where request_id=$1",[receiptOrder]);
          await role('authenticated',ids.cashier);
          eq(await rpc('pos_clip_begin_manual_receipt',receiptOrder),true);
          eq(await rpc('pos_clip_set_cash_collection',receiptOrder,true),false);
          const manualSale=await rpc('pos_clip_record_manual_receipt',receiptOrder,receiptReference);
          assert.ok(manualSale.id);checks++;
          eq(await rpc('pos_clip_record_manual_receipt',receiptOrder,receiptReference),manualSale);
          eq(await rpc('pos_clip_begin_manual_receipt',duplicateReceiptOrder),true);
          await deny(()=>rpc('pos_clip_record_manual_receipt',duplicateReceiptOrder,receiptReference));
          await role('service_role');
          eq((await rpc('pos_clip_get',attempts[2],ids.cashier)).state,'pending');
          nextApproved=true;
          eq((await gateway.status(attempts[2],ids.cashier)).state,'completed');
          eq((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,0);
          eq((await db.query('select count(*)::int n from public.orders where request_id=$1',[attempts[2]])).rows[0].n,1);
          continue;
        }
        if (scenario==='chip_reversal') {
          for(const difference of [{metadata:{pinpad_request_id:'pinpad-other-test'}},{amount_refunded:amount-0.01},
            {refunds:[]},{device:{id:'OTHER'}},{status_detail:{code:'OTHER'}}]) {
            transaction={...chipTransaction,...difference};
            const result=await gateway.status(request,ids.cashier);
            assert.notEqual(result.state,'retired');checks++;
          }
          transaction=chipTransaction;
        }
        eq((await gateway.status(request,ids.cashier)).state,'retired');
        if (scenario==='chip_reversal') {
          const settled=await rpc('pos_clip_get',request,ids.cashier);
          eq(settled.evidence.provider_payment_seen,true);
          eq(settled.evidence.verified_refund.provider_reversal_code,'RE-REF02');
          eq((await gateway.status(request,ids.cashier)).state,'retired');
        }
      } else if(cash) {
        const generation=(await rpc('pos_clip_pending_page',0,request))[0].manager_generation;
        eq(await takeover(request,'cash_received','Una revisión anterior no puede registrar efectivo',generation-1),false);
        eq(await takeover(request,scenario,'Responsable contó caja y confirmó con cliente'),true);
      } else {
        if(scenario==='manual_late') {
          await db.query('reset role');
          await db.query("update cafe_private.clip_payments set evidence=coalesce(evidence,'{}')||jsonb_build_object('late_webhook',true) where request_id=$1",[request]);
          await role('authenticated',ids.admin);
        }
        eq(await takeover(request,'defer_terminal','Fin del cobro manual verificado en terminal'),true);
      }
      await role('authenticated',ids.admin);
      if(scenario==='manual_open') eq(await takeover(request,'manual_receipt','MANUAL-'+randomUUID()),true);
      if(scenario==='manual_open'||scenario==='cash_received') {
        const [print]=await rpc('pos_clip_manager_prints');
        eq(print.requestId,request);
        const grant=await rpc('pos_clip_fulfillment_receipt',print.orderId);
        eq(grant.cashier_id,ids.cashier);
        await role('authenticated',ids.barista);
        eq(await rpc('pos_clip_manager_prints'),[]);
        eq(await rpc('pos_clip_fulfillment_receipt',print.orderId),null);
        await role('authenticated',ids.cashier);
        eq((await rpc('pos_clip_parked')).some(row=>row.requestId===request),false);
        await role('authenticated',ids.admin);
        eq(await rpc('pos_clip_ack_parked',request),false);
        await deny(()=>rpc('pos_clip_ack_manager_print',request,print.orderId,ids.admin));
        await role('service_role');
        eq(await rpc('pos_clip_ack_manager_print',request,print.orderId,ids.barista),false);
        eq(await rpc('pos_clip_ack_manager_print',request,randomUUID(),ids.admin),false);
        eq(await rpc('pos_clip_ack_manager_print',request,print.orderId,ids.admin),true);
        await role('authenticated',ids.admin);
        eq(await rpc('pos_clip_manager_prints'),[]);
        eq((await rpc('pos_clip_fulfillment_receipt',print.orderId)).id,print.orderId);
      }
      const closed=await close(first.id,scenario==='cash_received'?150:100);
      eq(closed.report.cashier_id,ids.cashier);
      await role('authenticated',ids.barista);
      const second=await rpc('pos_open_shift',randomUUID(),100,20);
      const next=randomUUID(), nextProvider='pinpad-'+randomUUID();
      await rpc('pos_clip_prepare',next,{...payload,register_id:second.id,pager_number:2});
      await role('service_role');
      eq((await rpc('pos_clip_claim',next,ids.barista,'TESTSERIAL')).claimed,true);
      await rpc('pos_clip_attach',next,ids.barista,nextProvider);
      const receipt=await rpc('pos_clip_settle_checked',next,ids.barista,nextProvider,'completed',{
        reference:'pos-'+next,device:'TESTSERIAL',amount_cents:amount*100,paid_cents:amount*100,tip_cents:0,
        currency:'MXN',status:'COMPLETED',transaction:randomUUID(),webhook_revision:0
      });
      assert.ok(receipt.id);checks++;
      eq((await rpc('pos_clip_claim',request,ids.cashier,'TESTSERIAL')).claimed,false);
      await role('authenticated',ids.admin);
      if(manual&&scenario!=='manual_open') {
        if(scenario==='manual_no_charge') {
          eq(await takeover(request,'manual_no_charge','Sin cargo verificado en historial de terminal'),true);
          await role('authenticated',ids.barista);
          assert.ok((await rpc('pos_clip_adopt_unpaid',request)).requestId);checks++;
        } else {
          eq(await takeover(request,'manual_receipt','MANUAL-'+randomUUID()),true);
          if(scenario==='manual') eq(await rpc('pos_clip_ack_shift_adjustment',request),true);
          await role('authenticated',ids.barista);
          assert.ok((await rpc('pos_clip_parked')).find(row=>row.requestId===request)?.order?.id);checks++;
        }
      }
      await db.query('reset role');
      eq((await db.query('select count(*)::int n from public.orders where request_id=$1',[request])).rows[0].n,
        (manual&&scenario!=='manual_no_charge')||scenario==='cash_received'?1:0);
    } finally {await db.query('rollback');}
  }
  console.log('PASS '+checks+' manager takeover, counted cut, and next cashier card-payment checks');
  return checks;
}
