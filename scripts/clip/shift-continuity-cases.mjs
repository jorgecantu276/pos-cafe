import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Disposable PostgreSQL after migration 036; no open drawer. Rolled back.
export async function clipShiftContinuityCases(db) {
  let checks=0;
  for (const [sameCashier,sameShift] of [[true,false],[false,false],[true,true]]) checks+=await runCase(db,sameCashier,sameShift);
  console.log(`PASS ${checks} Clip continuity assertions across one and two cashiers`);
  return checks;
}

async function runCase(db,sameCashier,sameShift) {
  const actor=randomUUID(), oldRegister=randomUUID(), oldRequest=randomUUID(), nextRequest=randomUUID(), manualRequest=randomUUID(), product=randomUUID();
  const newRegister=sameShift?oldRegister:randomUUID();
  const oldActor=sameCashier?actor:randomUUID();
  const oldProvider=`pinpad-${randomUUID()}`;
  const call=async(name,...args)=>(await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as value`,args)).rows[0].value;
  let checks=0;
  const equal=(a,b)=>{assert.deepEqual(a,b);checks++;};
  const denied=async(fn)=>{await db.query('savepoint expected_failure');try{await assert.rejects(fn);checks++;}finally{await db.query('rollback to savepoint expected_failure');await db.query('release savepoint expected_failure');}};
  await db.query('begin');
  try {
    await db.query('insert into auth.users(id) values($1)',[actor]);
    await db.query("insert into public.profiles(id,full_name,username,role) values($1,'Test cashier',$2,'cashier')",[actor,`cash-${actor}`]);
    if (!sameCashier) {
      await db.query('insert into auth.users(id) values($1)',[oldActor]);
      await db.query("insert into public.profiles(id,full_name,username,role) values($1,'Old cashier',$2,'cashier')",[oldActor,`cash-${oldActor}`]);
    }
    await db.query("insert into public.products(id,name,price,category,is_active,customizable,wizard_steps) values($1,'Continuidad',50,'Bebidas',true,false,'{}')",[product]);
    await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[oldRegister,oldActor]);
    const quote={total:50,items:[],payment_method:'tarjeta',tender_mxn:0,exchange_rate:20,pager_number:1};
    await db.query("insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,terminal_serial,provider_id,parked_at) values($1,$2,$3,'{}',$4,'pending','TESTSERIAL1',$5,now())",[oldRequest,oldActor,oldRegister,quote,oldProvider]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[oldActor]);
    await db.query('set local role authenticated');
    if (!sameShift) {
      const preview=await call('pos_shift_summary',oldRegister);
      await call('pos_close_shift',oldRegister,100,JSON.stringify([]),preview);
    }
    await db.query('reset role');
    if (!sameShift) await db.query("insert into public.cash_registers(id,opened_by,initial_balance,exchange_rate,status) values($1,$2,100,20,'open')",[newRegister,actor]);
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    await db.query('set local role authenticated');
    const parked=await call('pos_clip_parked');
    equal(parked.some(row=>row.requestId===oldRequest&&row.closedShift===!sameShift&&row.blocksCard&&!row.readerReleased),sameCashier);
    const payload={register_id:newRegister,items:[{product_id:product,quantity:1,extra_ids:[],note:''}],expected_total:50,
      payment_method:'tarjeta',tender_mxn:0,tender_usd:0,customer_id:null,order_type:'En Local',order_note:'',pager_number:1};
    await call('pos_clip_prepare_manual',manualRequest,payload);
    await denied(()=>call('pos_clip_manual_handoff',manualRequest,true));
    await denied(()=>call('pos_clip_release_reader',oldRequest,oldActor,oldProvider,'TESTSERIAL1','REJECTED',0));
    equal((await call('pos_clip_prepare',nextRequest,payload)).state,'prepared');
    await db.query('reset role');
    await db.query('set local role service_role');
    equal(await call('pos_clip_claim',nextRequest,actor,'TESTSERIAL1'),{claimed:false,reason:'terminal_busy'});
    equal(await call('pos_clip_release_reader',oldRequest,oldActor,oldProvider,'TESTSERIAL1','IN_PROCESS',0),false);
    equal(await call('pos_clip_release_reader',oldRequest,oldActor,oldProvider,'WRONGSERIAL','REJECTED',0),false);
    equal(await call('pos_clip_release_reader',oldRequest,oldActor,oldProvider,'TESTSERIAL1','REJECTED',1),false);
    equal(await call('pos_clip_release_reader',oldRequest,oldActor,oldProvider,'TESTSERIAL1','REJECTED',0),true);
    await db.query('reset role');await db.query('set local role authenticated');
    await denied(()=>call('pos_clip_manual_handoff',manualRequest,true));
    await db.query('reset role');
    // Claim the next checkout on the same device while the old financial row remains pending.
    await db.query('set local role service_role');
    equal(await call('pos_clip_claim',nextRequest,actor,'TESTSERIAL1'),{claimed:true});
    await db.query('reset role');
    const old=(await db.query('select state,result,reader_release_status from cafe_private.clip_payments where request_id=$1',[oldRequest])).rows[0];
    equal(old,{state:'pending',result:null,reader_release_status:'REJECTED'});
  } finally {await db.query('rollback');}
  return checks;
}
