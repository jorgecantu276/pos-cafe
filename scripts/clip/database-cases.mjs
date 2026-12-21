import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function clipManualFallbackCases(db,connection,ids) {
  let checks=0;
  const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const deny=async(promise)=>{await assert.rejects(promise);checks++;};
  const [cashier,parallel,admin,anon,service]=await Promise.all([
    connection('authenticated',ids.cashier),connection('authenticated',ids.cashier),
    connection('authenticated',ids.admin),connection('anon'),connection('service_role'),
  ]);
  const rpc=async(client,name,args=[])=>{
    const values=args.map(value=>Array.isArray(value)?JSON.stringify(value):value);
    return (await client.query(`select ${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) result`,values)).rows[0].result;
  };
  await db.query("update cash_registers set status='closed' where status='open'");
  await db.query('update profiles set is_active=true where id=any($1)',[[ids.admin,ids.cashier]]);
  const product=randomUUID(),register=randomUUID();
  await db.query("insert into products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Café respaldo',50,'Bebidas',true,false,'{}')",[product]);
  await db.query("insert into cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
  await db.query("update pos_inventory_items set mode='counted',quantity=10 where product_id=$1",[product]);
  // Retire any unrelated pending phone fixtures left by earlier suites before switching inventory mode.
  await db.query("update pos_phone_orders set status='cancelled' where status='pending'");
  await db.query('delete from cafe_private.inventory_reservations where phone_order_id in (select id from public.pos_phone_orders where status=\'cancelled\')');
  await db.query('update pos_inventory_settings set enabled=true');
  const stock=async()=>(await db.query('select quantity from pos_inventory_items where product_id=$1',[product])).rows[0].quantity;
  const payload={register_id:register,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,
    payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:30};
  const request=randomUUID();
  await rpc(cashier,'pos_clip_prepare',[request,payload]);
  equal(await rpc(cashier,'pos_clip_manual_handoff',[request,true]),false);
  await deny(rpc(cashier,'pos_clip_record_manual',[request]));
  await rpc(service,'pos_clip_fail_prepared',[request,ids.cashier,'terminal_not_active']);
  equal(await rpc(admin,'pos_clip_manual_handoff',[request,true]),false);
  await deny(rpc(anon,'pos_clip_manual_handoff',[request,true]));
  await deny(rpc(cashier,'pos_clip_record_manual',[request]));
  const handoffs=await Promise.all([rpc(cashier,'pos_clip_manual_handoff',[request,true]),rpc(parallel,'pos_clip_manual_handoff',[request,true])]);
  equal(handoffs.sort(),[false,true]);
  equal((await rpc(admin,'pos_clip_pending'))[0].state,'manual_pending');
  const recovery=await rpc(cashier,'pos_clip_resume_manual');
  equal(recovery.requestId,request);equal(recovery.payload,payload);equal(recovery.provider,'clip');equal(recovery.total,50);
  equal(await rpc(admin,'pos_clip_resume_manual'),null);
  await deny(rpc(anon,'pos_clip_resume_manual'));
  await deny(rpc(cashier,'pos_checkout',[randomUUID(),payload]));
  await deny(rpc(cashier,'pos_clip_prepare',[randomUUID(),payload]));
  await deny(rpc(cashier,'pos_abandon_checkout',[request]));
  await deny(db.query("update cash_registers set status='closed' where id=$1",[register]));
  equal(await rpc(cashier,'pos_clip_manual_handoff',[request,false]),true);
  await deny(rpc(cashier,'pos_clip_record_manual',[request]));
  equal(await rpc(cashier,'pos_clip_manual_handoff',[request,true]),true);
  equal(await stock(),10);
  const [manual,replay]=await Promise.all([rpc(cashier,'pos_clip_record_manual',[request]),rpc(parallel,'pos_clip_record_manual',[request])]);
  equal(manual,replay);equal(manual.total,50);equal(manual.pager_number,30);equal(await stock(),9);
  equal((await rpc(service,'pos_clip_get',[request,ids.cashier])).result.id,manual.id);
  equal((await rpc(admin,'pos_clip_pending')).length,0);
  equal(await rpc(cashier,'pos_clip_resume_manual'),null);
  await deny(rpc(cashier,'pos_abandon_checkout',[request]));
  equal(await rpc(cashier,'pos_clip_record_manual',[request]),manual);
  const phone=await rpc(cashier,'pos_phone_save',[randomUUID(),{
    items:payload.items,expected_total:50,customer_id:null,contact_name:'Cliente respaldo',
    contact_phone:'8681112233',order_type:'Para Llevar',order_note:'',
  }]);
  const phoneRequest=randomUUID(),phonePayload={...payload,order_type:'Para Llevar',pager_number:null,phone_order_id:phone.id,phone_order_revision:phone.revision};
  await rpc(cashier,'pos_clip_prepare',[phoneRequest,phonePayload]);
  await rpc(service,'pos_clip_claim',[phoneRequest,ids.cashier,'TESTSERIAL']);
  equal(await rpc(cashier,'pos_clip_manual_handoff',[phoneRequest,true]),false);
  await rpc(service,'pos_clip_settle',[phoneRequest,ids.cashier,null,'unavailable',{code:'ERR10_04'}]);
  equal(await rpc(cashier,'pos_clip_manual_handoff',[phoneRequest,true]),true);
  await deny(rpc(admin,'pos_phone_cancel',[randomUUID(),phone.id,phone.revision,'Canceló',[{line_id:phone.snapshot.items[0].id,return_quantity:1}]]));
  const pickup=await rpc(cashier,'pos_clip_record_manual',[phoneRequest]);
  equal(pickup.phone_order_id,phone.id);equal(pickup.phone_folio,phone.folio);
  equal(await rpc(cashier,'pos_clip_record_manual',[phoneRequest]),pickup);
  equal(await stock(),8);equal((await rpc(admin,'pos_clip_pending')).length,0);
  const red=randomUUID();
  await deny(rpc(anon,'pos_clip_prepare_manual',[red,payload]));
  await rpc(cashier,'pos_clip_prepare_manual',[red,payload]);
  equal((await rpc(service,'pos_clip_get',[red,ids.cashier])).evidence,{preflight_failure:'manual_selected'});
  equal(await rpc(service,'pos_clip_claim',[red,ids.cashier,'TESTSERIAL']),{claimed:false});
  equal(await rpc(cashier,'pos_clip_manual_handoff',[red,true]),true);
  await rpc(cashier,'pos_clip_return_unpaid',[red]);
  await rpc(cashier,'pos_clip_return_unpaid',[red]);
  await deny(rpc(cashier,'pos_clip_manual_handoff',[red,true]));
  equal((await rpc(admin,'pos_clip_pending')).length,0);
  const green=randomUUID();
  await rpc(cashier,'pos_clip_prepare',[green,payload]);
  equal(await rpc(service,'pos_clip_claim',[green,ids.cashier,'TESTSERIAL']),{claimed:true});
  await rpc(cashier,'pos_clip_prepare_manual',[green,payload]);
  equal((await rpc(service,'pos_clip_get',[green,ids.cashier])).state,'dispatching');
  await deny(rpc(cashier,'pos_clip_return_unpaid',[green]));
  equal(await rpc(cashier,'pos_clip_manual_handoff',[green,true]),false);
  await rpc(service,'pos_clip_settle',[green,ids.cashier,null,'unavailable',{code:'ERR10_04'}]);
  await db.query("update cash_registers set status='closed' where id=$1",[register]);
  console.log(`PASS ${checks} manual Clip fallback database assertions: one handoff, retry, permissions, phone pickup, and inventory`);
  return checks;
}

export async function clipDatabaseCases(db,connection,ids) {
  let checks=0;
  const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const deny=async(fn)=>{await assert.rejects(fn);checks++;};
  const cashier=await connection('authenticated',ids.cashier), parallel=await connection('authenticated',ids.cashier);
  const admin=await connection('authenticated',ids.admin), anon=await connection('anon'), service=await connection('service_role');
  await db.query("update cash_registers set status='closed' where status='open'");
  await db.query("update profiles set is_active=true where id=any($1)",[[ids.admin,ids.cashier]]);
  const product=randomUUID(),customer=randomUUID(),register=randomUUID();
  await db.query("insert into products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Café control',50,'Bebidas',true,false,'{}')",[product]);
  await db.query("insert into customers(id,name,points,total_spent) values($1,'Cliente control',50,0)",[customer]);
  await db.query("insert into cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[register,ids.cashier]);
  const payload={register_id:register,items:[{product_id:product,quantity:1,extra_ids:[],note:'Sin azúcar'}],expected_total:50,payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:customer,order_type:'En Local',order_note:'Juntos',pager_number:30};
  const rpc=(client,name,args)=>client.query(`select ${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args).then(r=>r.rows[0].r);
  for (const value of [0,31,1.5,'12',true]) await deny(rpc(cashier,'pos_checkout',[randomUUID(),{...payload,pager_number:value}]));
  const ordinary=await rpc(cashier,'pos_checkout',[randomUUID(),payload]);
  equal(ordinary.pager_number,30);equal(ordinary.items[0].product.note,'Sin azúcar');
  const before=(await db.query('select points,total_spent::text from customers where id=$1',[customer])).rows[0];
  const request=randomUUID();
  await deny(rpc(cashier,'pos_clip_prepare',[randomUUID(),{...payload,expected_total:51}]));
  await deny(rpc(anon,'pos_clip_prepare',[request,payload]));
  const [first,replayed]=await Promise.all([rpc(cashier,'pos_clip_prepare',[request,payload]),rpc(parallel,'pos_clip_prepare',[request,payload])]);
  equal(first,replayed);equal(first.state,'prepared');
  equal((await db.query('select points,total_spent::text from customers where id=$1',[customer])).rows[0],before);
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[request])).rows[0].n,0);
  await deny(rpc(cashier,'pos_clip_prepare',[request,{...payload,pager_number:1}]));
  await deny(rpc(admin,'pos_clip_prepare',[request,payload]));
  await deny(rpc(cashier,'pos_clip_prepare',[randomUUID(),payload]));
  await deny(rpc(cashier,'pos_checkout',[request,payload]));
  await deny(rpc(cashier,'pos_checkout',[randomUUID(),payload]));
  await deny(rpc(cashier,'pos_abandon_checkout',[request]));
  await deny(db.query("update cash_registers set status='closed' where id=$1",[register]));
  for(const client of [cashier,admin,anon]) {
    await deny(rpc(client,'pos_clip_get',[request,ids.cashier]));
    await deny(rpc(client,'pos_clip_claim',[request,ids.cashier,'TESTSERIAL']));
    await deny(client.query('select * from cafe_private.clip_payments'));
  }
  await deny(rpc(cashier,'pos_clip_pending',[]));equal((await rpc(admin,'pos_clip_pending',[]))[0].request_id,request);
  equal(await rpc(service,'pos_clip_get',[request,ids.admin]),null);
  equal(await rpc(service,'pos_clip_claim',[request,ids.cashier,'TESTSERIAL']),{claimed:true});
  equal(await rpc(service,'pos_clip_claim',[request,ids.cashier,'TESTSERIAL']),{claimed:false});
  const row=await rpc(service,'pos_clip_get',[request,ids.cashier]),provider='pinpad-'+randomUUID();
  await rpc(service,'pos_clip_notify',[request,randomUUID(),provider]);
  equal((await rpc(service,'pos_clip_get',[request,ids.cashier])).hints,[]);
  await rpc(service,'pos_clip_notify',[request,row.webhook_key,provider]);
  equal((await rpc(service,'pos_clip_get',[request,ids.cashier])).hints,[provider]);
  await rpc(service,'pos_clip_attach',[request,ids.cashier,provider]);
  await deny(rpc(service,'pos_clip_attach',[request,ids.cashier,'pinpad-'+randomUUID()]));
  // Paid sale uses frozen catalog, customer name, preparation and pager.
  await db.query("update products set price=999,name='Nuevo nombre',is_active=false where id=$1",[product]);
  const evidence={reference:'pos-'+request,device:'TESTSERIAL',amount_cents:5000,paid_cents:5000,tip_cents:0,currency:'MXN',status:'COMPLETED',transaction:randomUUID()};
  for(const change of [{paid_cents:4000},{reference:'other'},{device:'other'},{currency:'USD'},{amount_cents:9900},{tip_cents:100},{status:null},{transaction:null}])
    await deny(rpc(service,'pos_clip_settle',[request,ids.cashier,provider,'completed',{...evidence,...change}]));
  const service2=await connection('service_role');
  const [sale,duplicate]=await Promise.all([rpc(service,'pos_clip_settle',[request,ids.cashier,provider,'completed',evidence]),rpc(service2,'pos_clip_settle',[request,ids.cashier,provider,'completed',evidence])]);
  equal(sale,duplicate);equal(sale.total,50);equal(sale.pager_number,30);equal(sale.items[0].product.name,'Café control');
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[request])).rows[0].n,1);
  equal((await db.query('select points from customers where id=$1',[customer])).rows[0].points,before.points+5);
  equal((await rpc(admin,'pos_clip_pending',[])).length,0);
  await deny(rpc(cashier,'pos_abandon_checkout',[request]));
  // A documented unavailable terminal can release its fence, never a timeout.
  await db.query('update products set price=50,is_active=true where id=$1',[product]);
  const failed=randomUUID();await rpc(cashier,'pos_clip_prepare',[failed,payload]);await rpc(service,'pos_clip_claim',[failed,ids.cashier,'TESTSERIAL']);
  await rpc(service,'pos_clip_settle',[failed,ids.cashier,null,'unavailable',{code:'ERR10_04'}]);
  equal((await rpc(service,'pos_clip_get',[failed,ids.cashier])).state,'failed');
  await rpc(cashier,'pos_abandon_checkout',[failed]);
  const offline=randomUUID(), readinessReason='terminal_not_active';
  await rpc(cashier,'pos_clip_prepare',[offline,payload]);
  for(const client of [cashier,admin,anon]) await deny(rpc(client,'pos_clip_fail_prepared',[offline,ids.cashier,readinessReason]));
  await deny(rpc(service,'pos_clip_fail_prepared',[offline,ids.cashier,'unrecognized']));
  equal(await rpc(service,'pos_clip_fail_prepared',[offline,ids.admin,readinessReason]),false);
  await service.query('begin');
  equal(await rpc(service,'pos_clip_fail_prepared',[offline,ids.cashier,readinessReason]),true);
  const lateClaim=rpc(service2,'pos_clip_claim',[offline,ids.cashier,'TESTSERIAL']);
  await service.query('commit');
  equal(await lateClaim,{claimed:false});
  equal(await rpc(service,'pos_clip_fail_prepared',[offline,ids.cashier,readinessReason]),false);
  const offlineRow=await rpc(service,'pos_clip_get',[offline,ids.cashier]);
  equal(offlineRow.state,'failed');equal(offlineRow.provider_id,null);
  equal(offlineRow.evidence,{preflight_failure:readinessReason});
  equal((await rpc(admin,'pos_clip_pending',[])).length,0);
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[offline])).rows[0].n,0);
  await rpc(cashier,'pos_abandon_checkout',[offline]);


  // Actual gateway + real database RPCs, simulated CLIP only: lost POST response,
  // public webhook delivery, authenticated GET, frozen-price settlement and replay.
  const {ClipGateway}=await import('../../lib/clip-server.ts');
  const {handleClipWebhook}=await import('../../supabase/functions/clip-webhook/index.ts');
  const integration=randomUUID(),integrationProvider='pinpad-'+randomUUID(),transaction=randomUUID();let posts=0;
  await rpc(cashier,'pos_clip_prepare',[integration,{...payload,pager_number:12}]);
  const observedApprovals=new Map();
  const databaseFor=client=>({rpc:async(name,args)=>{
    if((name==='pos_clip_lookup'||name==='pos_clip_note_provider_payment'))return {data:true,error:null}; // Historical baseline predates these RPCs.
    if(name==='pos_clip_record_observation') {
      if(args.p_outcome==='approved') {
        const facts=Object.fromEntries(Object.entries(args.p_observation).filter(([key])=>
          !['reader_ended','payment_seen','identity_verified','reference_matched','proof_kind'].includes(key)));
        observedApprovals.set(args.p_request,{...facts,status:args.p_status,webhook_revision:args.p_revision});
      } else observedApprovals.delete(args.p_request);
      return {data:true,error:null};
    }
    if(name==='pos_clip_replay_approved_observation') {
      const proof=observedApprovals.get(args.p_request);
      if(!proof)return {data:null,error:null};
      name='pos_clip_settle';args={p_request:args.p_request,p_actor:args.p_actor,p_provider:args.p_provider,p_outcome:'completed',p_evidence:proof};
    }
    if(name==='pos_clip_settle_checked') name='pos_clip_settle'; // The baseline predates migration 034.
    assert.ok(['pos_clip_get','pos_clip_claim','pos_clip_fail_prepared','pos_clip_attach','pos_clip_settle','pos_clip_notify'].includes(name));
    const keys=Object.keys(args);assert.ok(keys.every(key=>/^p_[a-z_]+$/.test(key)));
    try {const result=await client.query(`select ${name}(${keys.map((key,index)=>key+'=> $'+(index+1)).join(',')}) result`,Object.values(args));
      const data=result.rows[0].result;
      return {data:name==='pos_clip_get'&&data?{...data,provider_settlement_evidence:observedApprovals.get(args.p_request)??null}:data,error:null};}
    catch(error){return {data:null,error:{message:error.message,code:error.code}};}
  }});
  const database=databaseFor(service);
  const providerFetch=async(url,init)=>{
    if(String(url).endsWith('/devices/status'))return Response.json([{serial_number:'TESTSERIAL',status:'active'}]);
    if(init.method==='POST'){posts++;throw Error('Simulated lost CLIP response');}
    return Response.json({pinpad_request_id:integrationProvider,reference:'pos-'+integration,amount:'50.00',amount_paid:'50.00',tip_amount:'0.00',status:'COMPLETED',
      detail:{pages:{total:1,total_results:1},results:[{transaction_id:transaction,status:'approved',currency:'MXN',amount:50,paid_amount:50,tip_amount:0,amount_refunded:0,device:{id:'TESTSERIAL'}}]}});
  };
  const gateway=new ClipGateway(database,{enabled:true,tokenReady:true,token:'TEST_ONLY_NOT_A_REAL_TOKEN',serial:'TESTSERIAL',webhook:'https://test.invalid/hook'},providerFetch);
  equal((await gateway.start(integration,ids.cashier)).state,'dispatching');
  await gateway.start(integration,ids.cashier);equal(posts,1);
  const stored=await rpc(service,'pos_clip_get',[integration,ids.cashier]);
  const callback=new Request(`https://test.invalid/hook?request=${integration}&key=${stored.webhook_key}`,{method:'POST',body:JSON.stringify({id:integrationProvider,origin:'pinpad-payments-api',event_type:'PINPAD_INTENT_STATUS_CHANGED'})});
  const notification=await handleClipWebhook(callback,key=>key==='SUPABASE_URL'?'https://test.invalid':'test-only-service',async(_url,init)=>{
    const args=JSON.parse(init.body);await database.rpc('pos_clip_notify',args);return new Response(null,{status:204});
  });equal(notification.status,200);
  await db.query('update products set price=150 where id=$1',[product]);
  const verified=await gateway.status(integration,ids.cashier);equal(verified.state,'completed');equal(verified.order.total,50);equal(verified.order.pager_number,12);
  equal((await gateway.status(integration,ids.cashier)).order.id,verified.order.id);equal(posts,1);
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[integration])).rows[0].n,1);
  {
  // Two sessions of the same synthetic installation see the same payment fence.
  // An authenticated canceled lookup may omit totals, but pending/paid conflict
  // must never unlock a manual checkout or issue another provider POST.
  await db.query('update products set price=50 where id=$1',[product]);
  const canceled=randomUUID(),canceledProvider='pinpad-'+randomUUID();let canceledPosts=0,canceledStatus='PENDING';
  await rpc(cashier,'pos_clip_prepare',[canceled,payload]);
  await rpc(service,'pos_clip_claim',[canceled,ids.cashier,'TESTSERIAL']);
  await rpc(service,'pos_clip_attach',[canceled,ids.cashier,canceledProvider]);
  const canceledFetch=async(_url,init)=>{
    if(init.method==='POST'){canceledPosts++;throw Error('Cancellation recovery must not create a payment');}
    return Response.json({pinpad_request_id:canceledProvider,reference:'pos-'+canceled,amount:'50.00',status:canceledStatus,
      ...(canceledStatus==='PAID_CONFLICT'?{status:'CANCELED',amount_paid:'50.00'}:{}),
      detail:{pages:{total:0,total_results:0},results:[]}});
  };
  const canceledConfig={enabled:false,tokenReady:true,token:'SYNTHETIC_TEST_TOKEN',serial:'TESTSERIAL',webhook:'https://test.invalid/hook'};
  const sessionA=new ClipGateway(database,canceledConfig,canceledFetch),sessionB=new ClipGateway(databaseFor(service2),canceledConfig,canceledFetch);
  await Promise.all([sessionA.status(canceled,ids.cashier),sessionB.status(canceled,ids.cashier)]);
  equal((await rpc(service,'pos_clip_get',[canceled,ids.cashier])).state,'pending');
  await deny(rpc(parallel,'pos_checkout',[randomUUID(),payload]));
  canceledStatus='PAID_CONFLICT';
  await sessionB.status(canceled,ids.cashier);
  equal((await rpc(service,'pos_clip_get',[canceled,ids.cashier])).state,'pending');
  await deny(rpc(cashier,'pos_abandon_checkout',[canceled]));
  await deny(db.query("update cash_registers set status='closed' where id=$1",[register]));
  canceledStatus='CANCELED';
  const recovered=await Promise.all([sessionA.status(canceled,ids.cashier),sessionB.status(canceled,ids.cashier)]);
  equal(recovered.map(result=>result.state),['canceled','canceled']);
  equal(canceledPosts,0);
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[canceled])).rows[0].n,0);
  equal((await rpc(service,'pos_clip_get',[canceled,ids.cashier])).request_id,canceled);
  await rpc(parallel,'pos_abandon_checkout',[canceled]);
  const manual=await rpc(parallel,'pos_checkout',[randomUUID(),payload]);
  equal(manual.total,50);
  }
  {

  await db.query('update products set price=50 where id=$1',[product]);
  const canceled=randomUUID(), canceledProvider='pinpad-'+randomUUID();
  await rpc(cashier,'pos_clip_prepare',[canceled,payload]);
  await service.query('begin');
  equal(await rpc(service,'pos_clip_claim',[canceled,ids.cashier,'TESTSERIAL']),{claimed:true});
  const lateFailure=rpc(service2,'pos_clip_fail_prepared',[canceled,ids.cashier,readinessReason]);
  await service.query('commit');
  equal(await lateFailure,false);
  await rpc(service,'pos_clip_attach',[canceled,ids.cashier,canceledProvider]);
  const cancellationGateway=new ClipGateway(database,{enabled:false,tokenReady:true,token:'TEST_ONLY_NOT_A_REAL_TOKEN',serial:'TESTSERIAL',webhook:'https://test.invalid/hook'},async(url,init)=>{
    equal(init.method,'GET');
    equal(new URL(url).searchParams.get('pinpadRequestId'),canceledProvider);
    return Response.json({pinpad_request_id:canceledProvider,reference:'pos-'+canceled,amount:'50.00',status:'CANCELED',
      detail:{pages:{total:0,total_results:0},results:[]}});
  });
  equal((await cancellationGateway.status(canceled,ids.cashier)).state,'canceled');
  equal((await db.query('select count(*)::int n from orders where request_id=$1',[canceled])).rows[0].n,0);
  equal((await rpc(admin,'pos_clip_pending',[])).length,0);
  }
  const backup=JSON.parse(await rpc(service,'pos_business_backup',[]));
  equal(backup.tables['cafe_private.clip_payments'].rows.some(row=>row.request_id===integration&&row.state==='completed'),true);
  equal(backup.tables['cafe_private.clip_webhook_hints'].rows.some(row=>row.request_id===integration),true);
  await db.query("update cash_registers set status='closed' where id=$1",[register]);checks++;
  console.log(`PASS ${checks} CLIP/pager database assertions: permissions, frozen quote, at-most-once dispatch, replay, payment/close fences, verified settlement and loyalty`);
  return checks;
}
