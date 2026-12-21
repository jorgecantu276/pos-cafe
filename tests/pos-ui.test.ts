import ClipPaymentStatus from '../app/register/ClipPaymentStatus';
import ClipReaderStatus, { useClipReaderStatus } from '../app/register/ClipReaderStatus';
import * as catalogManagement from '../lib/catalog-management';
import * as drawer from '../lib/drawer';
import DrawerGate from '../app/register/DrawerGate';
import * as deadline from '../lib/request-deadline';
import * as reprint from '../lib/receipt-reprint';
import ProductPhoto from '../components/ProductPhoto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import * as ts from 'typescript';
import * as cart from '../store/useCartStore';
import * as checkout from '../lib/checkout';
import * as printing from '../lib/printing';
import * as salePrinting from '../lib/sale-printing';
import PrintDispatch from '../app/register/PrintDispatch';
import * as shift from '../lib/shift';
import * as types from '../lib/pos-types';
import * as resource from '../lib/use-resource';
import * as shortcuts from '../lib/register-shortcuts';
import RecentTickets from '../app/register/RecentTickets';
import * as drafts from '../lib/cart-draft';
import * as shiftState from '../lib/shift-state';
import PrototypeRegister, {PrototypeCheckout,PrototypeCustomization} from '../app/register/PrototypeRegister';
import WorkspaceRegister, {WorkspaceCheckout,WorkspaceCustomization,WorkspaceOpening,WorkspaceDialog} from '../app/register/WorkspaceRegister';
import PagerPicker from '../app/register/PagerPicker';
import PhoneOrders,{PhoneOrderContact} from '../app/register/PhoneOrders';
import * as phoneOrders from '../lib/phone-orders';

for(const [appearance, role, clipEnabled, manual, inactiveReader, parkedRun, confirmedFailure] of [['owner','cashier',false,false,false,false],['prototype','cashier',false,false,false,false],['workspace','cashier',false,false,false,false],['workspace','admin',false,false,false,false],['workspace','admin',true,false,false,false],['workspace','cashier',true,true,false,false],['workspace','cashier',true,true,true,false],['workspace','admin',true,false,false,true],['workspace','cashier',true,false,false,false,true]] as const) test(confirmedFailure ? 'Caja offers manual payment only after a verified PinPad failure in the same checkout' : parkedRun ? 'Caja parks a pending Clip sale, completes unrelated cash and card sales, then prints the late approval in the background' : `the actual ${appearance} ${role} POS ${manual?`with manual Clip (${inactiveReader?'red':'green'}) `:clipEnabled?'with CLIP ':''}preserves recovery and automatically dispatches both synthetic copies`, async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1',pretendToBeVisual:true });
  dom.window.open = () => ({ close() {} } as Window);
  dom.window.confirm = () => true;
  let foregroundBusy=false;
  Object.defineProperty(dom.window.navigator,'locks',{value:{request:async (key:string,_options:unknown,action:(lock:object|null)=>Promise<unknown>)=>
    action(foregroundBusy && key==='pos-checkout:mi_cafe_checkout_review:fixture-user'?null:{})}});
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const alerts: string[] = [];
  let printJobs: salePrinting.SalePrintJob[] = [];
  const dispatches: string[] = [];
  let clipApproved = false, clipLookupOutage = false, restoreClipJournal = false, parkedBackgroundLookups = 0;
  let clipAttempt: checkout.CheckoutReview|undefined;
  let clipResult: checkout.SavedOrder|undefined;
  let clipStarts = 0;
  let manualStarted = false;
  let nextClipAttempt: string | undefined;
  let parked = false, parkedAcknowledged = false;
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, localStorage: dom.window.localStorage,
    alert: (message: string) => alerts.push(message), confirm: () => true, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url:string, options:RequestInit) => {
      if(url==='/api/backups') return Response.json({ok:true});
      if(url==='/api/payments/clip?reader=1') return Response.json({state:inactiveReader?'terminal_not_active':'active',validForMs:10_000,checkedAt:'2026-12-06T12:25:00Z'});
      if(url.startsWith('/api/payments/clip?')) {
        const requested=new URL(url,'http://127.0.0.1').searchParams.get('request');
        if (parked && clipAttempt?.requestId===requested) parkedBackgroundLookups++;
        if (nextClipAttempt && requested === nextClipAttempt) {
          const next = {...clipResultTemplate, id:'fixture-next-card',ticket_number:1236,total:85,pager_number:13};
          return Response.json({state:'completed',requestId:requested,order:next});
        }
        if (clipLookupOutage && clipAttempt?.requestId === requested) return Response.json({error:'Tiempo de espera'},{status:503});
        if (!clipAttempt || requested!==clipAttempt.requestId) return Response.json({notFound:true},{status:404});
        if (manual || confirmedFailure) return Response.json({requestId:requested,state:manualStarted?'manual_pending':'failed',failureReason:inactiveReader?'terminal_not_active':undefined});
        if (!clipApproved) return Response.json({state:'pending',requestId:requested});
        if (!clipResult) {
          const result=await client.rpc('pos_checkout',{p_payload:clipAttempt.payload!});
          clipResult=result.data as checkout.SavedOrder;
        }
        return Response.json({state:'completed',requestId:requested,order:clipResult,parked});
      }
      if(url==='/api/payments/clip') {
        assert.equal(clipEnabled,true);assert.equal(options.method,'POST');const body=JSON.parse(options.body as string);
        assert.equal(body.payload.payment_method,'tarjeta');
        assert.equal(body.mode,undefined);
        clipStarts++;
        if (parked && clipAttempt?.requestId !== body.requestId) {
          nextClipAttempt=body.requestId;
          const next = {...clipResultTemplate, id:'fixture-next-card',ticket_number:1236,total:85,pager_number:13};
          return Response.json({state:'completed',requestId:body.requestId,order:next});
        }
        clipAttempt={provider:'clip',requestId:body.requestId,payload:body.payload,startedAt:'2026-12-06',total:body.payload.expected_total};
        if (manual || confirmedFailure) return Response.json({requestId:body.requestId,state:'failed'});
        return new Response('Timeout',{status:504});
      }
      assert.equal(url, '/api/printing');
      if(options.method==='POST') {
        const body=JSON.parse(options.body as string);assert.ok(body.orderId==='fixture-order' || (parkedRun && ['fixture-cash','fixture-next-card'].includes(body.orderId)));dispatches.push(body.orderId);
        printJobs=[...printJobs.filter(job=>job.orderId!==body.orderId),...(['customer','barista'] as const).map(audience=>({orderId:body.orderId,ticket:body.orderId==='fixture-cash'?'1235':body.orderId==='fixture-next-card'?'1236':'1234',audience,queue:audience==='customer'?'POS80 Printer':'Y813BT Sticker',state:'submitted' as const,message:'Enviado a Windows',attempts:1,updatedAt:'2026-10-30'}))];
      }
      return Response.json({mode:'mock',jobs:options.method==='POST'?printJobs.filter(job=>job.orderId===JSON.parse(options.body as string).orderId):printJobs});
    } })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  cart.useCartStore.getState().clearCart();
  const {createRoot} = await import('react-dom/client');
  let root = createRoot(dom.window.document.getElementById('root')!);
  const fixtureProduct = { id: '00000000-0000-4000-8000-000000000001', name: 'Cappuccino', price: 80, category: 'Bebidas', image_url: null, is_active: true, customizable: false, wizard_steps: [] };
  const clipResultTemplate = {id:'fixture-order',ticket_number:1234,status:'completed',total:85,customer_name:'Invitado',
    order_type:'En Local',order_note:'',created_at:'2026-12-06T12:10:00Z',payment_method:'tarjeta',
    tender_mxn:0,tender_usd:0,exchange_rate:20,change_mxn:0,pager_number:13,
    items:[{id:'fixture-line',quantity:1,product:fixtureProduct}]};
  const fixtures: Record<string, unknown> = {
    profiles: { full_name: 'Prueba local', role, is_active: true },
    products: [fixtureProduct], extras: [],
    cash_registers: { id: 'local-shift', opened_at: '2026-10-27T12:00:00Z', initial_balance: 100, exchange_rate: 20 },
    customers: {id:'local-member',name:'Cliente de prueba',phone:'000',customer_code:'LOCAL',birth_date:null,points:50,total_spent:0,accept_promos:false},
  };
  let release!: () => void;
  const delayedAuth = new Promise<void>(resolve => { release = resolve; });
  let submitted: checkout.CheckoutPayload | undefined;
  let authenticatedUser='fixture-user';
  let favoriteReads=0;
  let closed = false;
  let newShiftOpens = 0;
  let printedCuts = 0;
  const closeRequests: unknown[] = [];
  let authChanged!: (_event:string, session:{user:{id:string}}|null)=>void;
  const client = {
    auth: { getUser: async () => { await delayedAuth; return { data: { user: { id: authenticatedUser } }, error: null }; },
      onAuthStateChange: (callback:typeof authChanged) => {authChanged=callback;return {data:{subscription:{unsubscribe:()=>{}}}};} },
    from: (table: string) => {
      assert.ok(table in fixtures, `Unexpected read: ${table}`);
      const result = Promise.resolve({ data: fixtures[table], error: null });
      const query = Object.assign(result, { select: () => query, eq: () => query, order: () => query,
        abortSignal: () => query, single: () => query, maybeSingle: () => query });
      return query;
    },
    rpc: (name: string, args: { p_payload: checkout.CheckoutPayload }) => {
      if (name==='pos_clip_manual_handoff' || name==='pos_clip_record_manual_receipt') {
        assert.equal((args as unknown as {p_request:string}).p_request,clipAttempt?.requestId);
        if (name==='pos_clip_manual_handoff') {
          assert.equal(manualStarted,false);
          manualStarted=true;
          return Promise.resolve({error:null,data:true});
        }
        assert.equal(manualStarted,true);
        assert.equal((args as unknown as {p_receipt:string}).p_receipt,'CLIP-1234');
        args = {p_payload:clipAttempt!.payload!};
        name = 'pos_checkout';
      }
      if(name==='pos_clip_resume'){const result=Promise.resolve({error:null,data:restoreClipJournal?clipAttempt:null});return Object.assign(result,{abortSignal:()=>result});}
      if(name==='pos_clip_parked'){
        const data=parked && !parkedAcknowledged && clipAttempt ? [{requestId:clipAttempt.requestId,total:clipAttempt.total,
          state:clipResult?'completed':'pending',blocksCard:!clipResult,order:clipResult}]:[];
        const result=Promise.resolve({error:null,data});return Object.assign(result,{abortSignal:()=>result});
      }
      if(name==='pos_clip_park'){
        assert.equal((args as unknown as {p_request:string}).p_request,clipAttempt?.requestId);
        parked=true;return Promise.resolve({error:null,data:true});
      }
      if(name==='pos_clip_ack_parked'){
        assert.equal((args as unknown as {p_request:string}).p_request,clipAttempt?.requestId);
        assert.deepEqual(printJobs.filter(job=>job.orderId==='fixture-order').map(job=>job.orderId),['fixture-order','fixture-order']);
        parkedAcknowledged=true;return Promise.resolve({error:null,data:true});
      }
      if(name==='pos_inventory_register'){const result=Promise.resolve({error:null,data:{enabled:false,items:[]}});return Object.assign(result,{abortSignal:()=>result});}
      if(name==='get_register_shortcuts'){favoriteReads++;const result=Promise.resolve(favoriteReads===1?{error:{message:'Synthetic favorites connection failure'},data:null}:{error:null,data:{product_ids:[fixtureProduct.id],revision:1}});return Object.assign(result,{abortSignal:()=>result});}
      if(name==='pos_drawer_status'){const result=Promise.resolve({error:null,data:{rate:20,active:closed?null:{id:'local-shift',cashier_id:authenticatedUser,cashier_name:'Prueba'},handoff:null,cashiers:role==='admin'?[{id:'next-cashier',name:'Ana'},{id:'other-cashier',name:'Luis'}]:[]}});return Object.assign(result,{abortSignal:()=>result});}
      if(name==='pos_shift_summary') {
        const register = (args as unknown as {p_register:string}).p_register;
        const result=Promise.resolve({error:null,data:{register_id:register,status:closed?'closed':'open',opened_at:'2026-10-27T12:00:00Z',
          starting_cash:100,exchange_rate:20,total_sales:0,cash_sales:0,expected_cash:100,expenses:[],expenses_revision:0,payments:{}}});
        return Object.assign(result,{abortSignal:()=>result});
      }
      if(name==='pos_close_shift') {
        closeRequests.push(args);
        closed=true;
        fixtures.cash_registers=null;
        const result=Promise.resolve(closeRequests.length===1 ? {data:null,error:{code:'08007',message:'Se perdió la respuesta'}}
          : {error:null,data:{id:'saved-close',starting_cash:100,total_sales:0,total_expenses:0,
            expected_cash:100,counted_cash:0,difference:-100,expenses_detail:[]}});
        return Object.assign(result,{abortSignal:()=>result});
      }
      if(name==='pos_open_shift') {
        newShiftOpens++;
        const {p_cash} = args as unknown as {p_cash:number};
        assert.equal(p_cash,newShiftOpens===1 ? 0 : 20);
        closed=false;
        const register={id:'next-shift',status:'open',opened_at:'2026-10-27T13:00:00Z',initial_balance:p_cash,exchange_rate:20};
        fixtures.cash_registers=register;
        return Promise.resolve({error:null,data:register});
      }
      assert.equal(name, 'pos_checkout'); submitted = args.p_payload;
      const cash=parkedRun && submitted.payment_method==='efectivo';
      return { error: null, data: { id: cash?'fixture-cash':'fixture-order', ticket_number: cash?1235:1234, status: 'completed', total: fixtureProduct.price,
        items: [{ id: 'fixture-line', quantity: 1, product: { ...fixtureProduct, category: 'Bebidas', image_url: undefined } }],
        customer_name: 'Invitado', created_at: '2026-10-27T12:10:00Z', order_type: 'En Local', order_note: '',
        payment_method: cash?'efectivo':'tarjeta', tender_mxn: cash?submitted.tender_mxn:0, tender_usd: 0, exchange_rate: 20, change_mxn: 0, pager_number:args.p_payload.pager_number } };
    },
  };
  const nodeRequire = createRequire(import.meta.url);
  const router = { replace: () => {}, refresh: () => {} };
  const imports: Record<string, unknown> = { '@/lib/drawer':drawer,'./DrawerGate':{default:DrawerGate,__esModule:true}, '@/lib/request-deadline':deadline, '@/lib/receipt-reprint':reprint, '@/lib/supabase': { supabase: client }, '@/store/useCartStore': cart,
    '@/lib/checkout': checkout, '@/lib/printing': printing, '@/lib/sale-printing':salePrinting, './PrintDispatch':{default:PrintDispatch,__esModule:true}, './printing.css':{}, '@/lib/shift': shift, '@/lib/shift-state':shiftState,
    './PrototypeRegister':{default:PrototypeRegister,PrototypeCheckout,PrototypeCustomization,__esModule:true}, './prototype.css':{}, './PagerPicker':{default:PagerPicker,__esModule:true},'./PhoneOrders':{default:PhoneOrders,PhoneOrderContact,__esModule:true},'@/lib/phone-orders':phoneOrders,
    './WorkspaceRegister':{default:WorkspaceRegister,WorkspaceCheckout,WorkspaceCustomization,WorkspaceOpening,WorkspaceDialog,__esModule:true}, './workspace.css':{}, '@/lib/pos-types': types, '@/lib/use-resource': resource, '@/lib/cart-draft': drafts, 'next/navigation': { useRouter: () => router } };
  const source = readFileSync(new URL('../app/register/Register.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: { default?: ComponentType<{appearance:'owner'|'prototype'|'workspace';clipEnabled?:boolean}> } = {};
  imports['@/lib/register-shortcuts'] = shortcuts; imports['@/lib/catalog-management'] = catalogManagement;
  imports['./ClipReaderStatus'] = { default: ClipReaderStatus, useClipReaderStatus, __esModule: true };
  imports['./ClipPaymentStatus'] = { default: ClipPaymentStatus, __esModule: true };
  imports['./RecentTickets'] = { default: RecentTickets, __esModule: true };
  imports['@/lib/shift-printing'] = { printSavedShift: () => { printedCuts++; } };
  new Function('require', 'exports', compiled)((name: string) => name === '@/components/ProductPhoto' ? { default: ProductPhoto, __esModule: true } : imports[name] ?? nodeRequire(name), exports);
  const button = (text: string) => {
    const element = [...dom.window.document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label')??b.textContent?.trim()) === text);
    assert.ok(element, `Missing button: ${text}`); return element;
  };
  const click = async (element: Element) => { await act(async () => element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))); };
  try {
    await act(async () => root.render(createElement(exports.default!,{appearance,clipEnabled})));
    assert.equal(button(appearance==='owner'?'Pagar Ahora':'Cobrar').disabled, true);
    await act(async () => { release(); });
    assert.equal(dom.window.document.querySelector('[role="alert"]'), null);
    let screen = dom.window.document.getElementById('root')!.firstElementChild!;
    assert.ok(screen.classList.contains('bg-[#F5F5F7]'));
    if(appearance==='owner') assert.ok([...screen.children].some(e => e.classList.contains('w-[420px]')));
    else assert.ok(screen.querySelector(appearance==='workspace'?'.workspace-body':'.prototype-workspace'));
    assert.match(screen.textContent!, /Orden [Aa]ctual/);
    if(appearance==='workspace') {
      const gateway=screen.querySelector<HTMLAnchorElement>('.workspace-admin-gateway');
      if(role==='admin') { assert.equal(gateway?.textContent,'Administración'); assert.equal(gateway?.getAttribute('href'),'/admin'); }
      else assert.equal(gateway,null);
    }
    const product = appearance==='workspace' ? screen.querySelector('.workspace-product')! : [...screen.querySelectorAll('h3')].find(e => e.textContent === fixtureProduct.name)!;
    assert.ok(product); await click(appearance==='workspace'?product:product.parentElement!);
    assert.equal(cart.useCartStore.getState().getTotal(), 80);
    if (appearance === 'workspace') {
      assert.match(screen.textContent!, /No se pudieron cargar los favoritos/);
      const cartBeforeFavorites = dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user'));
      await click(button('Reintentar favoritos'));
      assert.equal(favoriteReads, 2);
      assert.equal(cart.useCartStore.getState().getTotal(), 80);
      assert.equal(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')), cartBeforeFavorites);
      assert.equal(screen.querySelectorAll('.workspace-favorites-group .workspace-product').length, 1);
      assert.doesNotMatch(screen.textContent!, /No se pudieron cargar los favoritos/);
      assert.ok(screen.querySelector('[aria-label="Categorías del menú"]'));
      assert.equal(screen.querySelector('[aria-label="Aumentar cantidad"]'), null);
      await click(button('Editar Cappuccino'));
      const draftBeforeEdit = dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user'));
      await click(button('Aumentar cantidad'));
      await click(button('Nota de preparación'));
      await click(button('a'));
      assert.equal(cart.useCartStore.getState().getTotal(), 80);
      assert.equal(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')), draftBeforeEdit);
      await click(button('Cerrar Cappuccino'));
      assert.equal(cart.useCartStore.getState().getTotal(), 80);
      assert.equal(cart.useCartStore.getState().items[0].product.note ?? '', '');
      await click(button('Editar Cappuccino'));
      await click(button('Aumentar cantidad'));
      await click(button('Nota de preparación'));
      await click(button('a'));
      await click(button('Guardar cambios'));
      assert.equal(cart.useCartStore.getState().getTotal(), 160);
      assert.equal(cart.useCartStore.getState().items[0].product.note, 'a');
      const savedEdit = JSON.parse(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user'))!);
      assert.notEqual(JSON.stringify(savedEdit), draftBeforeEdit);
      await click(button('Editar Cappuccino'));
      await click(button('Reducir cantidad'));
      await click(button('Guardar cambios'));
      assert.equal(cart.useCartStore.getState().getTotal(), 80);
      await click(button('Editar Cappuccino'));
      await click(button('Quitar'));
      assert.equal(cart.useCartStore.getState().items.length, 0);
      assert.equal(button('Cobrar').disabled, true);
      await click(product);
    }
    await act(async () => {
      cart.useCartStore.getState().setOrderType('Para Llevar');
      cart.useCartStore.getState().setOrderNote('Entrega en puerta');
      cart.useCartStore.getState().setCustomerId('local-member');
    });
    assert.ok(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')));
    await act(async () => root.unmount());
    assert.equal(cart.useCartStore.getState().items.length, 0);
    root = createRoot(dom.window.document.getElementById('root')!);
    await act(async () => root.render(createElement(exports.default!,{appearance,clipEnabled})));
    screen = dom.window.document.getElementById('root')!.firstElementChild!;
    assert.equal(cart.useCartStore.getState().getTotal(), 80);
    assert.equal(cart.useCartStore.getState().orderNote, 'Entrega en puerta');
    assert.match(screen.textContent!, /Cliente de prueba/);
    const beforeSwitch=dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user'));
    authenticatedUser='another-cashier';
    await act(async()=>authChanged('SIGNED_IN',{user:{id:authenticatedUser}}));
    assert.equal(cart.useCartStore.getState().items.length,0);
    assert.equal(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')),beforeSwitch);
    authenticatedUser='fixture-user';
    await act(async()=>root.unmount()); root=createRoot(dom.window.document.getElementById('root')!);
    await act(async()=>root.render(createElement(exports.default!,{appearance,clipEnabled})));
    screen=dom.window.document.getElementById('root')!.firstElementChild!;
    assert.equal(cart.useCartStore.getState().getTotal(),80);
    assert.equal(Boolean(submitted),false, 'Restoring a draft must never submit a payment');
    assert.equal(button(appearance==='owner'?'Pagar Ahora':'Cobrar').disabled,true,'An order cannot be charged before choosing a control');
    await click(button('Control de entrega: Elegir control'));await click(button('Control 30'));
    assert.equal(cart.useCartStore.getState().pagerNumber,30);assert.equal(cart.useCartStore.getState().getTotal(),80);
    let expectedTotal=80;
    if (appearance==='workspace') {
      const unchangedDraft=dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user'));
      await click(button('Editar Cappuccino'));
      fixtureProduct.price=85;
      await act(async()=>{dom.window.dispatchEvent(new dom.window.Event('focus'));});
      assert.match(screen.textContent!,/El menú cambió/);
      assert.equal(button('Actualizar menú').disabled,true,'Catalog replacement waits for the open editor');
      assert.equal(cart.useCartStore.getState().getTotal(),80);
      assert.equal(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')),unchangedDraft);
      await click(button('Cerrar Cappuccino'));
      await click(button('Cobrar'));
      assert.equal(screen.querySelector('dialog[aria-label="Cobrar"]'),null,'Known changed catalog cannot open a new checkout');
      await click(button('Actualizar menú'));
      expectedTotal=85;
      assert.equal(cart.useCartStore.getState().getTotal(),85);
      assert.equal(cart.useCartStore.getState().customerId,'local-member');
      assert.equal(cart.useCartStore.getState().orderNote,'Entrega en puerta');
      assert.equal(cart.useCartStore.getState().orderType,'Para Llevar');
      assert.doesNotMatch(screen.textContent!,/El menú cambió/);
      assert.ok(alerts.some(message=>/Los precios cambiaron/.test(message))); alerts.length=0;
    }
    if (process.env.POS_UI_PREVIEW) writeFileSync(process.env.POS_UI_PREVIEW, screen.outerHTML);
    await click(button(appearance==='owner'?'Pagar Ahora':'Cobrar'));
    const checkoutDialog=screen.querySelector<HTMLDialogElement>('dialog[aria-label="Cobrar"]');
    if(appearance==='owner'){assert.match(screen.textContent!,/Detalles de Orden/);await click(button('Continuar'));assert.match(screen.textContent!,/Finalizar Venta/);}
    else if(appearance==='prototype') assert.match(screen.textContent!,/Cobrar orden/);
    else assert.ok(screen.querySelector('dialog[aria-label="Cobrar"]'));
    if (clipEnabled) {
      assert.match(screen.querySelector('.workspace-order .caja-clip-indicator')?.textContent ?? '', inactiveReader ? /Clip Total 3.*Cobro manual/ : /Clip Total 3.*Lista para cobrar/);
      assert.equal(screen.querySelector('dialog[aria-label="Cobrar"] .caja-clip-indicator'),null);
      assert.equal(button('Tarjeta').disabled,false);
      assert.doesNotMatch(checkoutDialog?.textContent ?? '',/Cobrar en Clip/);
    }
    await click(button('Tarjeta'));
    if (manual || confirmedFailure) {
      assert.equal(clipStarts,1);
      await click(button('Cobrar en Clip'));
      assert.equal(submitted,undefined);
      assert.match(checkoutDialog?.textContent ?? '',/Abre la app Clip/);
      const receipt = checkoutDialog!.querySelector<HTMLInputElement>('.caja-clip-receipt input')!;
      assert.ok(button('Guardar pago con tarjeta').disabled);
      await act(async()=>{
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(receipt,'CLIP-1234');
        receipt.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
      });
      assert.equal(button('Guardar pago con tarjeta').disabled,false,'typing the receipt enables save');
      await click(button('Guardar pago con tarjeta'));
      assert.equal(clipStarts,1);
      assert.ok(screen.querySelector('dialog[aria-label="Venta guardada"]')===checkoutDialog, checkoutDialog?.textContent ?? 'checkout dialog should advance in place');
    } else if(clipEnabled) {
      assert.ok(checkoutDialog);
      assert.ok(screen.querySelector('dialog[aria-label="Pago con tarjeta"]')===checkoutDialog, 'checkout dialog should advance in place');
      assert.ok(dom.window.document.activeElement===checkoutDialog.querySelector('h2'), 'payment title should receive focus');
      const escape = new dom.window.Event('cancel',{cancelable:true});
      assert.equal(checkoutDialog.dispatchEvent(escape),false);
      assert.ok(checkoutDialog.open);
      assert.equal(clipStarts,1);
      assert.match(screen.querySelector('.caja-clip-indicator')?.textContent ?? '',/Pago por confirmar/);
      assert.equal(screen.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'busy');
      const reconnect=()=>act(async()=>{dom.window.dispatchEvent(new dom.window.Event('online'));});
      clipLookupOutage=true;
      await reconnect();
      assert.match(checkoutDialog.textContent!,/Estamos comprobando el pago/);
      assert.doesNotMatch(checkoutDialog.textContent!,/Guardar pago con tarjeta/);
      assert.doesNotMatch(checkoutDialog.textContent!,/Cobrar en Clip/);
      if (parkedRun) {
        await click(button('Guardar y seguir'));
        assert.ok(parked);
        assert.equal(dom.window.localStorage.getItem('mi_cafe_checkout_review:fixture-user'),null);
        assert.equal(cart.useCartStore.getState().items.length,0);
        assert.match(screen.textContent!,/1 pago por confirmar/);
        assert.equal(screen.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'ready');
        await click(button('Cappuccino, $85.00'));
        assert.equal(cart.useCartStore.getState().items.length,1);
        await click(button('Control de entrega: Elegir control'));
        await click(button('Control 12'));
        await click(button('Cobrar'));
        assert.equal(button('Tarjeta').disabled,false);
        assert.equal(button('Efectivo').disabled,false);
        assert.doesNotMatch(screen.querySelector('dialog[aria-label="Cobrar"]')!.textContent!,/Cobrar en Clip/);
        await click(button('Importe exacto'));
        await click(button('Confirmar pago'));
        assert.equal(submitted?.payment_method,'efectivo');
        assert.match(screen.querySelector('dialog[aria-label="Venta guardada"]')?.textContent??'',/1235/);
        assert.equal(parkedAcknowledged,false);
        await click(button('Nueva venta'));
        await click(button('Cappuccino, $85.00'));
        await click(button('Control de entrega: Elegir control'));
        await click(button('Control 13'));
        await click(button('Cobrar'));
        await click(button('Tarjeta'));
        assert.match(screen.querySelector('dialog[aria-label="Venta guardada"]')?.textContent??'',/1236/);
        assert.equal(parkedAcknowledged,false);
        assert.ok(nextClipAttempt && nextClipAttempt !== clipAttempt?.requestId);
        clipLookupOutage=false;
        foregroundBusy=true;
        clipApproved=true;
        // The backend reconciliation worker settles the original request;
        // the cashier's list polling only observes that durable result.
        const workerResult=await client.rpc('pos_checkout',{p_payload:clipAttempt!.payload!});
        clipResult=workerResult.data as checkout.SavedOrder;
        await reconnect();
        assert.equal(parkedAcknowledged,true);
        assert.equal(parkedBackgroundLookups,0);
        assert.deepEqual(dispatches,['fixture-cash','fixture-next-card','fixture-order']);
        assert.match(screen.querySelector('dialog[aria-label="Venta guardada"]')?.textContent??'',/1236/);
        assert.equal(clipStarts,2);
        return;
      }
      clipLookupOutage=false;
      await reconnect();
      assert.match(checkoutDialog.textContent!,/Esperando a PinPad/);
      clipApproved=true;
      await reconnect();
      assert.ok(screen.querySelector('dialog[aria-label="Venta guardada"]')===checkoutDialog, 'checkout dialog should advance in place');
      assert.equal(clipStarts,1);
    }
    if(appearance!=='owner'&&!clipEnabled){assert.equal(button('Confirmar pago').disabled,true);await click(screen.querySelector(appearance==='workspace'?'.workspace-card-confirm input':'.prototype-card-confirm input')!);}
    if(!clipEnabled) await click(button('Confirmar pago'));
    assert.equal(submitted?.payment_method, 'tarjeta'); assert.equal(submitted?.expected_total, expectedTotal);
    assert.equal(submitted?.order_type, 'Para Llevar'); assert.equal(submitted?.order_note, 'Entrega en puerta');
    assert.equal(submitted?.customer_id, 'local-member');
    assert.equal(submitted?.pager_number,30);
    assert.match(dom.window.document.body.textContent!, appearance==='workspace'?/Venta guardada/:/Venta guardada/);
    assert.equal(dom.window.localStorage.getItem(drafts.cartDraftKey('fixture-user')), null);
    assert.equal(cart.useCartStore.getState().items.length, 0);
    assert.equal(cart.useCartStore.getState().pagerNumber,null,'A new sale requires its own control');
    assert.equal(printJobs.length,2);assert.ok(dispatches.length>=1);
    assert.match(dom.window.document.body.textContent!,/Ticket del cliente/);assert.match(dom.window.document.body.textContent!,/Etiquetas del barista/);
    assert.equal(salePrinting.pendingSalePrints(dom.window.localStorage,'mi_cafe_checkout_review:fixture-user').length,0);
    assert.equal(alerts.length, 0);
    if(appearance==='workspace') {
      await click(button('Nueva venta'));
      await click(button('Terminar turno'));
      const closing = screen.querySelector<HTMLDialogElement>('dialog[aria-label="Cierre de caja"]')!;
      assert.ok(closing?.open);
      const content = closing.querySelector('.pos-closing-content')!;
      assert.equal(content.firstElementChild?.tagName,'FIELDSET','The first step precedes expenses and counting');
      assert.equal(closing.querySelectorAll('select').length,0,'Touch choices do not use small select menus');
      const confirm = closing.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      assert.ok(closing.querySelector('footer')?.contains(confirm),'Count confirmation stays with the fixed actions');
      assert.equal(button('Confirmar cierre').disabled,true);
      await click(confirm);
      assert.equal(button('Confirmar cierre').disabled,false,'Zero counts still require explicit confirmation');
      await click(button('Entregar a otro cajero'));
      assert.equal(confirm.checked,false,'Changing the operation requires a fresh confirmation');
      await click(confirm);
      assert.equal(button('Confirmar entrega').disabled,true,'A handoff requires a recipient');
      if(role==='admin') {
        await click(button('Ana'));
        assert.equal(confirm.checked,false);
        await click(confirm);
        assert.equal(button('Confirmar entrega').disabled,false);
        await click(button('Luis'));
        assert.equal(button('Ana').getAttribute('aria-pressed'),'false');
        assert.equal(button('Luis').getAttribute('aria-pressed'),'true');
        assert.equal(button('Confirmar entrega').disabled,true,'Changing recipients resets the confirmation');
      } else assert.match(closing.textContent!,/No hay otro cajero disponible/);
      await click(button('Volver a caja'));
      assert.equal(screen.querySelector('dialog[aria-label="Cierre de caja"]'),null);
      assert.equal(alerts.length,0);
      await click(button('Terminar turno'));
      await click(screen.querySelector<HTMLInputElement>('dialog[aria-label="Cierre de caja"] input[type="checkbox"]')!);
      await click(button('Confirmar cierre'));
      assert.ok(screen.querySelector('dialog[aria-label="Cierre por comprobar"]'));
      assert.equal(closeRequests.length,1,screen.querySelector('dialog[aria-label="Cierre por comprobar"]')?.textContent ?? '');
      assert.equal(newShiftOpens,0);
      await click(button('Comprobar cierre'));
      assert.deepEqual(closeRequests[0],closeRequests[1],'La comprobación recupera el mismo corte.');
      assert.equal(printedCuts,0,'Comprobar no imprime automáticamente un corte.');
      assert.ok(screen.querySelector('dialog[aria-label="Caja cerrada"]'));
      await click(button('Abrir nuevo turno'));
      const nextOpening=screen.querySelector('dialog[aria-label="Abrir caja"]');
      assert.ok(nextOpening);
      assert.match(nextOpening.textContent!,/Fondo inicial MXN\$0\.00/);
      await click(button('Abrir caja'));
      assert.equal(newShiftOpens,1);
      assert.equal(screen.querySelector('dialog[aria-label="Abrir caja"]'),null);
      await click(button('Terminar turno'));
      await click(screen.querySelector<HTMLInputElement>('dialog[aria-label="Cierre de caja"] input[type="checkbox"]')!);
      await click(button('Confirmar cierre'));
      assert.ok(screen.querySelector('dialog[aria-label="Caja cerrada"]'));
      assert.equal(printedCuts,1);
      await click(button('Abrir nuevo turno'));
      await click(button('Agregar una pieza de 20 pesos'));
      await click(button('Abrir caja'));
      assert.equal(newShiftOpens,2);
      assert.equal(alerts.length,0);
    }
    if(clipEnabled && !manual && !confirmedFailure){
      const key='mi_cafe_checkout_review:fixture-user';
      const priorDispatches=dispatches.length;
      assert.equal(dom.window.localStorage.getItem(key),null);
      assert.ok(clipAttempt?.payload && clipResult);
      clipAttempt={...clipAttempt,requestId:crypto.randomUUID(),payload:{...clipAttempt.payload,register_id:'next-shift'}};
      clipResult={...clipResult,id:'cancelled-clip-sale',status:'cancelled'};
      clipApproved=false;
      restoreClipJournal=true;
      await act(async()=>root.unmount());
      root=createRoot(dom.window.document.getElementById('root')!);
      await act(async()=>root.render(createElement(exports.default!,{appearance,clipEnabled})));
      assert.equal(checkout.readCheckoutReview(dom.window.localStorage.getItem(key))?.requestId,clipAttempt.requestId);
      assert.ok(dom.window.document.querySelector('dialog[aria-label="Pago con tarjeta"]'));
      clipApproved=true;
      await act(async()=>{dom.window.dispatchEvent(new dom.window.Event('online'));});
      assert.equal(dom.window.localStorage.getItem(key),null);
      assert.equal(dom.window.document.querySelector('dialog[aria-label="Venta guardada"]'),null);
      assert.ok(alerts.some(message=>/La venta fue cancelada/.test(message)));
      assert.equal(dispatches.length,priorDispatches);
      assert.equal(clipStarts,1);
    }
    // Only the simulated dispatch endpoint was called; no physical printer or live service.
  } finally {
    await act(async () => root.unmount()); cart.useCartStore.getState().clearCart(); dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
