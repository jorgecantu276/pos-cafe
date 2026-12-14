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
  for(const scenario of ['manual','manual_late','manual_open','manual_no_charge','cash_returned','cash_received','unknown','refund','prepared']) {
    await db.query('begin');
    try {
      const product=randomUUID(),request=randomUUID(),provider='pinpad-'+randomUUID(),tx=randomUUID();
      await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Continuidad',50,'Bebidas',true,false,'{}')",[product]);
      await role('authenticated');
      const first=await rpc('pos_open_shift',randomUUID(),100,20);
      const payload={register_id:first.id,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,payment_method:'tarjeta',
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
          if(scenario==='refund') await rpc('pos_clip_attach',request,ids.cashier,provider);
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
      } else if(scenario==='refund') {
        await role('service_role');
        const syntheticDb={rpc:async(name,args={})=>{
          try {
            const entries=Object.entries(args);
            const sql='select public.'+name+'('+entries.map(([key],i)=>key+'=> $'+(i+1)).join(',')+') as value';
            return {data:(await db.query(sql,entries.map(([,value])=>value))).rows[0].value,error:null};
          } catch(error) {return {data:null,error};}
        }};
        const gateway=new ClipGateway(syntheticDb,{enabled:true,tokenReady:true,token:'SYNTHETIC',serial:'TESTSERIAL',webhook:'https://test.invalid'},
          async(_url,init)=>{
            assert.equal(init?.method,'GET');
            return Response.json({pinpad_request_id:provider,reference:'pos-'+request,serial_number_pos:'TESTSERIAL',amount:'50',amount_paid:'50',amount_refunded:'50',status:'REFUNDED',
              detail:{pages:{total:1,total_results:1},results:[{transaction_id:tx,status:'refunded',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:50,device:{id:'TESTSERIAL'}}]}});
          });
        eq((await gateway.status(request,ids.cashier)).state,'retired');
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
        reference:'pos-'+next,device:'TESTSERIAL',amount_cents:5000,paid_cents:5000,tip_cents:0,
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
