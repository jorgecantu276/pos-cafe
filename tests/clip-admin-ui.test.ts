import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {JSDOM} from 'jsdom';
import {act,createElement, type ComponentType, type ReactNode} from 'react';
import * as ts from 'typescript';
import * as resource from '../lib/use-resource';
import * as deadline from '../lib/request-deadline';

const Box=({children,title}: {children?:ReactNode;title?:string})=>createElement('section',null,title&&createElement('h2',null,title),children);
const Row=({children,label}: {children?:ReactNode;label?:string})=>createElement('div',null,label,children);
const Notice=({children}: {children?:ReactNode})=>createElement('div',{role:'status'},children);
const nodeRequire=createRequire(import.meta.url);
const compiled=ts.transpileModule(readFileSync(new URL('../app/admin/clip/ClipRecovery.tsx',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
const exports:{default?:ComponentType<{inSales?:boolean;onResolved?:()=>void}>}={};
const imports:Record<string,unknown>={'@/lib/use-resource':resource,'@/lib/request-deadline':deadline,'../Settings':{SettingsGroup:Box,SettingsRow:Row,SettingsNotice:Notice}};
new Function('require','exports',compiled)((name:string)=>imports[name]??nodeRequire(name),exports);

test('staff recovery administration displays pending evidence and submits support confirmation once',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://127.0.0.1',pretendToBeVisual:true});
 const saved=new Map<string,PropertyDescriptor|undefined>(); const calls:Record<string,unknown>[]=[];
 let pending=true, reportsRefreshed=0;
 const fetcher=async(url:string,options:RequestInit={})=>{
  if(options.method==='POST'){calls.push(JSON.parse(options.body as string));pending=false;return Response.json({message:'Confirmación guardada'});}
  if(url.includes('shift_adjustments'))return Response.json({adjustments:[]});
  return Response.json({enabled:true,payments:pending?[{request_id:'11111111-1111-4111-8111-111111111111',cashier:'Caja',state:'pending',total:435,pager_number:1,provider_id:'pinpad-test',created_at:'2026-12-12T22:00:00Z'}]:[]});
 };
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,fetch:fetcher,IS_REACT_ACT_ENVIRONMENT:true})){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});}
 const {createRoot}=await import('react-dom/client');
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(createElement(exports.default!,{inSales:true,onResolved:()=>{reportsRefreshed++;}}));await new Promise(r=>setTimeout(r,10));});
  assert.match(dom.window.document.body.textContent!,/Pagos por confirmar.*\$435\.00/);
  assert.match(dom.window.document.body.textContent!,/Revisa Clip antes de volver a cobrar/);
  const button=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Guardar folio')!;
  assert.equal(button.disabled,true);
  const input=[...dom.window.document.querySelectorAll('input')].find(x=>x.getAttribute('maxlength')==='120')!;
  const setter=Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!;
  await act(async()=>{setter.call(input,'CASO-12345');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  assert.equal(button.disabled,false);
  await act(async()=>{button.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));await new Promise(r=>setTimeout(r,10));});
  assert.deepEqual(calls,[{action:'resolve_known_no_capture',requestId:'11111111-1111-4111-8111-111111111111',confirmation:'CASO-12345'}]);
  assert.match(dom.window.document.body.textContent!,/Sin pagos pendientes/);
  assert.equal(reportsRefreshed,1);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}}
});


test('duplicate warning covers both automatic and manual subsequent attempts',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://127.0.0.1',pretendToBeVisual:true});
 const saved=new Map<string,PropertyDescriptor|undefined>();
 const fetcher=async()=>Response.json({enabled:true,payments:[{request_id:'11111111-1111-4111-8111-111111111111',cashier:'Caja',state:'potential_duplicate',review_revision:0,review_transaction:'22222222-2222-4222-8222-222222222222',total:435,pager_number:1,provider_id:'pinpad-test',created_at:'2026-12-12T22:00:00Z'}]});
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,fetch:fetcher,IS_REACT_ACT_ENVIRONMENT:true})){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});}
 const {createRoot}=await import('react-dom/client');
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(createElement(exports.default!,{inSales:true}));await new Promise(r=>setTimeout(r,10));});
  assert.match(dom.window.document.body.textContent!,/otro intento de pago iniciado o registrado/);
  assert.match(dom.window.document.body.textContent!,/no vuelvas a cobrar este pedido/);
  assert.doesNotMatch(dom.window.document.body.textContent!,/cobro manual iniciado/);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}}
});


test('manager can record duplicate review after choosing an outcome and reference',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://127.0.0.1',pretendToBeVisual:true});
 const saved=new Map<string,PropertyDescriptor|undefined>();const calls:Record<string,unknown>[]=[];let pending=true,revision=0;
 const fetcher=async(_url:string,options:RequestInit={})=>{
  if(options.method==='POST'){calls.push(JSON.parse(options.body as string));pending=false;return Response.json({message:'Revisión registrada.'});}
  return Response.json({enabled:true,payments:pending?[{request_id:'11111111-1111-4111-8111-111111111111',cashier:'Caja',state:'potential_duplicate',review_revision:revision,review_transaction:'22222222-2222-4222-8222-222222222222',total:435,pager_number:1,provider_id:'pinpad-test',created_at:'2026-12-12T22:00:00Z'}]:[]});
 };
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,fetch:fetcher,IS_REACT_ACT_ENVIRONMENT:true})){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});}
 const {createRoot}=await import('react-dom/client');const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>{root.render(createElement(exports.default!,{inSales:true}));await new Promise(r=>setTimeout(r,10));});
  const button=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Guardar revisión')!;assert.equal(button.disabled,true);
  const select=dom.window.document.querySelector('select')!;const input=dom.window.document.querySelector<HTMLInputElement>('input[maxlength="200"]')!;
  await act(async()=>{select.value='refund_confirmed';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
   Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,'Clip 12345');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  assert.equal(button.disabled,false);
  revision=1;
  const refresh=[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==='Actualizar pagos')!;
  await act(async()=>{refresh.click();await new Promise(r=>setTimeout(r,10));});
  assert.equal(button.disabled,true);
  assert.equal(select.value,'');
  assert.equal(input.value,'');
  await act(async()=>{select.value='refund_confirmed';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
   Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,'Clip 12345');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{button.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));await new Promise(r=>setTimeout(r,10));});
  assert.deepEqual(calls,[{action:'resolve_duplicate_review',requestId:'11111111-1111-4111-8111-111111111111',outcome:'refund_confirmed',note:'Clip 12345',revision:1,transaction:'22222222-2222-4222-8222-222222222222'}]);
  assert.match(dom.window.document.body.textContent!,/Sin pagos pendientes/);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}}
});


test('manager can explicitly defer an unavailable cashier’s manual Clip payment',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://127.0.0.1',pretendToBeVisual:true});
 const saved=new Map<string,PropertyDescriptor|undefined>();
 const calls:Record<string,unknown>[]=[];
 const requestId='11111111-1111-4111-8111-111111111111';
 let confirmed=false;
 dom.window.confirm=()=>confirmed;
 const fetcher=async(_url:string,options:RequestInit={})=>{
   if(options.method==='POST'){calls.push(JSON.parse(options.body as string));return Response.json({message:'Revisión registrada'});}
   return Response.json({enabled:true,payments:[{request_id:requestId,cashier:'Caja',state:'manual_pending',
     manual_started:true,manager_generation:2,total:50,created_at:'2026-12-12T22:00:00Z'}]});
 };
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,fetch:fetcher,IS_REACT_ACT_ENVIRONMENT:true})){
   saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});
 }
 const {createRoot}=await import('react-dom/client');
 const root=createRoot(dom.window.document.getElementById('root')!);
 try {
   await act(async()=>{root.render(createElement(exports.default!,{inSales:true}));await new Promise(r=>setTimeout(r,10));});
   const select=dom.window.document.querySelector('select')!;
   const note=dom.window.document.querySelector('input')!;
   const button=[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent.includes('Guardar revisión de Caja'))!;
   assert.equal(button.disabled,true);
   await act(async()=>{
     select.value='defer_terminal';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
     Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(note,'Terminal revisada');
     note.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
   });
   assert.equal(button.disabled,false);
   await act(async()=>button.click());
   assert.deepEqual(calls,[]);
   confirmed=true;
   await act(async()=>button.click());
   assert.deepEqual(calls,[{action:'manager_handoff',requestId,resolution:'defer_terminal',note:'Terminal revisada',confirmed:true,generation:2}]);
 } finally {
   await act(async()=>root.unmount());dom.window.close();
   for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
 }
});


test('an assigned sale stays available after a lost print response and is acknowledged on replay',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://127.0.0.1',pretendToBeVisual:true});
 const saved=new Map<string,PropertyDescriptor|undefined>();
 const sale={requestId:'11111111-1111-4111-8111-111111111111',orderId:'22222222-2222-4222-8222-222222222222',ticketNumber:17};
 let acknowledged=false,prints=0;
 const fetcher=async(url:string,options:RequestInit={})=>{
   if(url==='/api/printing'){
     assert.equal(new Headers(options.headers).get('X-Pos-Print'),'1');
     assert.deepEqual(JSON.parse(options.body as string),{orderId:sale.orderId,managerRequestId:sale.requestId});
     if(++prints===1) throw Error('Respuesta de impresión perdida');
     acknowledged=true;
     return Response.json({managerAcknowledged:true,jobs:[
       {orderId:sale.orderId,audience:'customer',state:'submitted'},
       {orderId:sale.orderId,audience:'barista',state:'uncertain'},
     ]});
   }
   return Response.json({enabled:true,payments:[],managerPrints:acknowledged?[]:[sale]});
 };
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,fetch:fetcher,IS_REACT_ACT_ENVIRONMENT:true})){
   saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{configurable:true,value});
 }
 const {createRoot}=await import('react-dom/client');
 const host=dom.window.document.getElementById('root')!;
 const root=createRoot(host);
 const print=async()=>{
   const button=[...host.querySelectorAll('button')].find(item=>item.textContent==='Enviar copias a Impresión');
   assert.ok(button);
   await act(async()=>button.click());
 };
 try {
   await act(async()=>root.render(createElement(exports.default!,{inSales:true,key:'initial'})));
   assert.match(host.textContent!,/Ticket 17/);
   await print();
   assert.equal(acknowledged,false);
   await act(async()=>root.render(createElement(exports.default!,{inSales:true,key:'reload'})));
   await print();
   assert.equal(acknowledged,true);
   assert.equal(prints,2);
   assert.doesNotMatch(host.textContent!,/Ticket 17/);
   assert.ok(host.querySelector('a[href="/admin/impresion"]'));
 } finally {
   await act(async()=>root.unmount());dom.window.close();
   for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
 }
});
