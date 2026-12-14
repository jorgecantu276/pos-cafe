import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import * as ts from 'typescript';
import * as server from '../lib/clip-server';
import {AccessError} from '../lib/user-management';

function harness({authenticated=true,admin=false,confirmedState='canceled'}={}) {
  let privileged=0,prepared=0,preparedManual=0,started=0,lookups=0,readers=0,resolutions=0;
  const caller={};
  const gateway=class {
    readerStatus(){readers++;return Promise.resolve({state:'active',checkedAt:'2026-12-06T12:00:00Z'});}
    start(){started++;return Promise.resolve({requestId:'request',state:'pending'});}
    status(request:string,actor:string|null,_candidate?:string,confirmedBeforeCard=false){
      lookups++;
      assert.equal(actor,confirmedBeforeCard || !admin ? 'cashier' : null);
      return Promise.resolve({requestId:request,state:confirmedBeforeCard ? confirmedState : 'pending'});
    }
  };
  const imports:Record<string,unknown>={
    '@supabase/supabase-js':{createClient:()=>{privileged++;return{};}},'@/lib/supabase-server':{serverSupabase:async()=>caller},
    '@/lib/clip-server':{...server,ClipGateway:gateway,clipStaff:async()=>{if(!authenticated)throw new AccessError('Inicia sesión.',401);return{id:'cashier',admin};},
      clipRpc:async(client:unknown,name:string)=>{assert.equal(client,caller);if(name==='pos_clip_prepare')prepared++;else if(name==='pos_clip_prepare_manual')preparedManual++;else if(name==='pos_clip_resolve_no_capture'||name==='pos_clip_ack_shift_adjustment'||name==='pos_clip_manager_handoff'){resolutions++;return true;}else assert.ok(['pos_clip_pending_page','pos_clip_manager_prints','pos_clip_shift_adjustments'].includes(name));return[];}},
    '@/lib/clip-reconcile-worker':{clipReconcileHealth:()=>null},'@/lib/clip-config':{clipSettings:()=>({enabled:true})},'@/lib/user-management':{AccessError},
  };
  const compiled=ts.transpileModule(readFileSync(new URL('../app/api/payments/clip/route.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
  const exports={} as {GET:(request:Request)=>Promise<Response>;POST:(request:Request)=>Promise<Response>};
  const require=createRequire(import.meta.url);new Function('require','exports',compiled)((name:string)=>imports[name]??require(name),exports);
  return {route:exports,get privileged(){return privileged;},get prepared(){return prepared;},get preparedManual(){return preparedManual;},get started(){return started;},get lookups(){return lookups;},get readers(){return readers;},get resolutions(){return resolutions;}};
}
const id='00000000-0000-4000-8000-000000000001';
const post=(body:unknown,origin='http://localhost')=>new Request('http://localhost/api/payments/clip',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
test('only an administrator can view past-shift Clip adjustments without sending a payment',async()=>{
  const request=new Request('http://localhost/api/payments/clip?shift_adjustments=1');
  const cashier=harness();assert.equal((await cashier.route.GET(request)).status,403);
  const owner=harness({admin:true});const response=await owner.route.GET(request);
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{adjustments:[]});
  assert.deepEqual([owner.privileged,owner.started,owner.prepared],[0,0,0]);
});
test('only an administrator can acknowledge an adjustment without creating a payment',async()=>{
  const request={action:'ack_shift_adjustment',requestId:id};
  const cashier=harness();assert.equal((await cashier.route.POST(post(request))).status,403);
  const owner=harness({admin:true});assert.equal((await owner.route.POST(post(request))).status,200);
  assert.deepEqual([owner.resolutions,owner.privileged,owner.started,owner.prepared],[1,0,0,0]);
});
test('reader status is staff-only, uncached and cannot create a payment',async()=>{
  const request = new Request('http://localhost/api/payments/clip?reader=1');
  const denied = harness({authenticated:false});
  assert.equal((await denied.route.GET(request)).status,401);
  assert.equal(denied.readers,0);
  const staff = harness();
  const response = await staff.route.GET(request);
  assert.deepEqual(await response.json(),{state:'active',checkedAt:'2026-12-06T12:00:00Z'});
  assert.match(response.headers.get('Cache-Control')!,/no-store/);
  assert.deepEqual([staff.readers,staff.privileged,staff.started,staff.prepared],[1,0,0,0]);
});
test('actual CLIP route authenticates before credentials/provider construction and rejects cross-origin charges',async()=>{
  const previous=process.env.SUPABASE_SERVICE_ROLE_KEY;process.env.SUPABASE_SERVICE_ROLE_KEY='TEST_ONLY_SECRET';
  try {
    const denied=harness({authenticated:false});assert.equal((await denied.route.POST(post({requestId:id,payload:{payment_method:'tarjeta'}}))).status,401);assert.equal(denied.privileged,0);assert.equal(denied.started,0);
    const cross=harness();assert.equal((await cross.route.POST(post({requestId:id,payload:{payment_method:'tarjeta'}},'https://other.invalid'))).status,403);assert.equal(cross.privileged,0);assert.equal(cross.started,0);
    const normalized=harness();const request=new Request('http://localhost:3111/api/payments/clip',{method:'POST',headers:{Host:'127.0.0.1:3111',Origin:'http://127.0.0.1:3111','Content-Type':'application/json'},body:JSON.stringify({requestId:id,payload:{payment_method:'tarjeta'}})});
    assert.equal((await normalized.route.POST(request)).status,200);assert.equal(normalized.started,1);
    const missing=harness();assert.equal((await missing.route.POST(new Request('http://localhost/api/payments/clip',{method:'POST',body:'{}'}))).status,403);assert.equal(missing.started,0);
    const valid=harness();const response=await valid.route.POST(post({requestId:id,payload:{payment_method:'tarjeta'}}));assert.equal(response.status,200);assert.equal(valid.prepared,1);assert.equal(valid.started,1);assert.match(response.headers.get('Cache-Control')!,/no-store/);assert.equal((await response.text()).includes('TEST_ONLY_SECRET'),false);
  } finally {if(previous===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=previous;}
});
test('actual CLIP recovery checks cashier ownership, restricts external-ID reconciliation to admin and never starts a new charge',async()=>{
  const previous=process.env.SUPABASE_SERVICE_ROLE_KEY;process.env.SUPABASE_SERVICE_ROLE_KEY='TEST_ONLY_SECRET';
  try {
    const cashier=harness();assert.equal((await cashier.route.GET(new Request(`http://localhost/api/payments/clip?request=${id}`))).status,200);assert.equal(cashier.lookups,1);assert.equal(cashier.started,0);
    assert.equal((await cashier.route.POST(post({action:'reconcile',requestId:id,providerId:'pinpad-123456789'}))).status,403);
    const owner=harness({admin:true});assert.equal((await owner.route.POST(post({action:'reconcile',requestId:id,providerId:'pinpad-123456789'}))).status,200);assert.equal(owner.lookups,1);assert.equal(owner.started,0);assert.equal(owner.prepared,0);
  } finally {if(previous===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=previous;}
});
test('red routing creates a manual-only journal and never invokes PinPad dispatch',async()=>{
  const previous=process.env.SUPABASE_SERVICE_ROLE_KEY;process.env.SUPABASE_SERVICE_ROLE_KEY='TEST_ONLY_SECRET';
  try {
    const h=harness();
    const response=await h.route.POST(post({requestId:id,mode:'manual',payload:{payment_method:'tarjeta'}}));
    assert.equal(response.status,200);
    assert.deepEqual([h.preparedManual,h.prepared,h.started,h.lookups],[1,0,0,1]);
  } finally {if(previous===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=previous;}
});

test('confirming a PinPad cancellation is same-origin, cashier-bound and never starts payment',async()=>{
  const previous=process.env.SUPABASE_SERVICE_ROLE_KEY;process.env.SUPABASE_SERVICE_ROLE_KEY='TEST_ONLY_SECRET';
  try {
    const body={action:'confirm_canceled_before_card',requestId:id};
    const h=harness({admin:true});
    assert.equal((await h.route.POST(post(body,'https://other.invalid'))).status,403);
    const response=await h.route.POST(post(body));
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{requestId:id,state:'canceled'});
    assert.deepEqual([h.lookups,h.started,h.prepared,h.preparedManual],[1,0,0,0]);
    const unverified=harness({confirmedState:'review'});
    assert.equal((await unverified.route.POST(post(body))).status,409);
    assert.equal(unverified.started,0);
  } finally {if(previous===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=previous;}
});

test('only the owner can register a Clip support confirmation without reaching the payment provider',async()=>{
  const body={action:'resolve_no_capture',requestId:id,confirmation:'CLIP-TEST-504'};
  const cashier=harness();assert.equal((await cashier.route.POST(post(body))).status,403);
  const owner=harness({admin:true});
  assert.equal((await owner.route.POST(post({...body,confirmation:'x'}))).status,400);
  assert.equal((await owner.route.POST(post(body,'https://other.invalid'))).status,403);
  assert.equal((await owner.route.POST(post(body))).status,200);
  assert.deepEqual([cashier.resolutions,owner.resolutions,owner.privileged,owner.started,owner.lookups],[0,1,0,0,0]);
});


test('manager continuity requires an admin and explicit confirmation, with no provider request',async()=>{
  const body={action:'manager_handoff',requestId:id,resolution:'defer_terminal',generation:2,confirmed:true,note:'Terminal verificada'};
  const cashier=harness();
  assert.equal((await cashier.route.POST(post(body))).status,403);
  const manager=harness({admin:true});
  assert.equal((await manager.route.POST(post({...body,confirmed:false}))).status,400);
  assert.equal((await manager.route.POST(post(body))).status,200);
  assert.deepEqual([manager.resolutions,manager.privileged,manager.started],[1,0,0]);
});
