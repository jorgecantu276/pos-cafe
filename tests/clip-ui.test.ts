import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import ClipPaymentStatus from '../app/register/ClipPaymentStatus';
import ClipReaderStatus, { useClipReaderStatus } from '../app/register/ClipReaderStatus';

test('Caja shows the reader and guides manual recovery only after Clip reports failure', async () => {
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost',pretendToBeVisual:true});
  dom.window.confirm = () => true;
  const properties = new Map<string,PropertyDescriptor|undefined>();
  let state = 'review';
  let readerState = 'active';
  let readerFreshness = 10_000;
  let expiresWithReading = false;
  let failureReason: string | undefined;
  let providerPaymentSeen=false,providerApproved=false;
  let handoffs = 0, saves = 0, discarded = 0, confirmations = 0, parked = 0;
  const receiptOnlyHandoffs: (boolean|undefined)[] = [];
  const recoveryActions: (boolean|undefined)[] = [];
  for (const [key,value] of Object.entries({
    window:dom.window, document:dom.window.document, IS_REACT_ACT_ENVIRONMENT:true,
    fetch:async (url:string,init:RequestInit) => {
      if (init.method==='POST') {
        assert.equal(url,'/api/payments/clip');
        assert.deepEqual(JSON.parse(init.body as string),{action:'confirm_canceled_before_card',requestId:'original',terminalCanceled:true});
        confirmations++;
        return Response.json({requestId:'original',state:'canceled'});
      }
      if (url.endsWith('?reader=1')) return Response.json({state:readerState,validForMs:readerFreshness,expiresWithReading,checkedAt:'2026-12-06T12:25:00Z'});
      assert.equal(url,'/api/payments/clip?request=original');
      if (state === 'not_found') return Response.json({notFound:true},{status:404});
      return Response.json({requestId:'original',state,failureReason,providerPaymentSeen,providerApproved,message:'Estado del cobro'});
    },
  })) {
    properties.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const host=dom.window.document.getElementById('root')!;
  const root=createRoot(host);
  function Reader() { return createElement(ClipReaderStatus,{status:useClipReaderStatus(true)}); }
  const render = (key:string,manualOnly=false,automaticOff=false) => act(async () => root.render(createElement('div',null,
    automaticOff ? createElement(ClipReaderStatus,{status:null,automaticOff:true}) : createElement(Reader),
    createElement(ClipPaymentStatus,{
      key,requestId:'original',total:50,manualOnly,initialReceipt:'CLIP-TEST-934',onReviewLater:async()=>{parked++;},onReady:send=>{recoveryActions.push(send);},
      onHandoff:async receiptOnly=>{handoffs++;receiptOnlyHandoffs.push(receiptOnly);state='manual_pending';return true;},
      onRecordManual:async receipt=>{assert.equal(receipt,'CLIP-TEST-934');saves++;},onDiscard:async()=>{discarded++;},
    }),
  )));
  const button = (label:string) => [...host.querySelectorAll('button')].find(button=>button.textContent===label);
  const click = async (element:HTMLElement) => { await act(async () => element.click()); };
  try {
    await render('review');
    assert.match(host.textContent!,/Clip Total 3.*Lista para cobrar/);
    await act(async()=>dom.window.dispatchEvent(new dom.window.Event('offline')));
    assert.equal(host.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'unavailable');
    assert.equal(button('Guardar pago con tarjeta'),undefined);
    assert.equal(handoffs,0);
    const online=()=>act(async()=>dom.window.dispatchEvent(new dom.window.Event('online')));
    providerPaymentSeen=true;providerApproved=true;
    await online();
    assert.match(host.textContent!,/Cobro aprobado; guardando venta/);
    assert.ok(button('Guardar y seguir'));
    assert.equal(button('Pago rechazado o cancelado en terminal'),undefined);
    providerPaymentSeen=false;providerApproved=false;
    await online();
    assert.equal(button('Pago rechazado o cancelado en terminal'),undefined);
    await render('fresh-pending');
    state='pending';
    readerState='terminal_not_active';
    await online();
    assert.match(host.textContent!,/Desliza hacia arriba y vuelve a abrir PinPad/);
    assert.match(host.textContent!,/Esperando a PinPad/);
    await click(button('Revisar pago')!);
    assert.deepEqual(recoveryActions,[]);
    state='prepared';
    await online();
    await click(button('Enviar a PinPad')!);
    assert.deepEqual(recoveryActions,[true]);
    state='not_found';
    await online();
    assert.ok(button('Enviar a PinPad'));
    state='retired';
    await online();
    assert.ok(button('Volver al pedido'));
    assert.equal(button('Guardar pago con tarjeta'),undefined);
    state='failed';
    await online();
    assert.equal(handoffs,0);
    await click(button('Cobrar en Clip')!);
    assert.match(host.textContent!,/\$50\.00.*Cobro manual/);
    assert.match(host.textContent!,/Abre la app Clip/);
    assert.equal(handoffs,1);
    await render('reloaded');
    assert.match(host.textContent!,/Busca el pago en Clip y revisa el importe/);
    assert.doesNotMatch(host.textContent!,/Abre la app Clip/);
    await click(button('Guardar pago con tarjeta')!);
    assert.equal(saves,1);
    assert.equal(button('No cobré'),undefined);
    assert.equal(handoffs,1);
    assert.equal(discarded,0);
    assert.equal(saves,1);
    state='not_found';
    await render('manual-retry',true,true);
    assert.match(host.textContent!,/Clip Total 3.*Solo cobro manual/);
    assert.equal(button('Enviar a PinPad'),undefined);
    await click(button('Preparar cobro manual')!);
    assert.deepEqual(recoveryActions,[true,true]);
    state='canceled_before_card_review';
    await render('sparse-cancellation');
    assert.match(host.textContent!,/Revisa el pago/);
    assert.equal(button('Guardar pago con tarjeta'),undefined);
    assert.equal(confirmations,0);
    await click(button('Sí o no sé')!);
    assert.equal(button('No pasaron la tarjeta'),undefined);
    assert.equal(confirmations,0);
    await render('confirmed-no-card');
    await click(button('No pasaron la tarjeta')!);
    assert.equal(confirmations,1);
    assert.equal(discarded,0);
    assert.ok(button('Cobrar en Clip'));
    assert.equal(handoffs,1);
    readerState='active'; readerFreshness=750; expiresWithReading=true;
    await online();
    assert.equal(host.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'ready');
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,800));});
    assert.equal(host.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'manual');
    readerFreshness=0; expiresWithReading=false;
    await online();
    assert.equal(host.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'unavailable');
    readerFreshness=10_000;
    // The cashier can stay in the same visible window without reconnecting or moving focus.
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,5200));});
    assert.equal(host.querySelector('.caja-clip-indicator')?.getAttribute('data-state'),'ready');
    state='failed';
    failureReason='chip_unreadable';
    await render('unreadable-chip');
    assert.match(host.textContent!,/PinPad no leyó el chip/);
    assert.ok(button('Cobrar en Clip'));
    assert.equal(handoffs,1);
    await click(button('Ya pagó con tarjeta')!);
    assert.equal(handoffs,2);
    assert.equal(receiptOnlyHandoffs.at(-1),true);
    assert.equal(saves,1);
    assert.match(host.textContent!,/No vuelvas a cobrar/);
    assert.doesNotMatch(host.textContent!,/Abre la app Clip/);
    assert.equal(button('No cobré'),undefined);
    await render('unreadable-chip-reloaded');
    assert.match(host.textContent!,/No vuelvas a cobrar/);
    assert.equal(button('No cobré'),undefined);
    await click(button('Guardar pago con tarjeta')!);
    assert.equal(saves,2);
    assert.equal(confirmations,1);

    state='pending';
    await render('automatic-fallback');
    assert.ok(button('Guardar y seguir'));
    assert.equal(handoffs,2);
    state='review';
    await online();
    assert.equal(handoffs,2);
    state='failed';
    failureReason='terminal_busy';
    await online();
    assert.match(host.textContent!,/La terminal sigue ocupada/);
    assert.ok(button('Volver al pedido'));
    assert.equal(button('Cobrar en Clip'),undefined);
    assert.equal(handoffs,2);
    assert.equal(saves,2);

    failureReason=undefined;
    state='canceled_before_card_review';
    await render('automatic-pause');
    await click(button('No pasaron la tarjeta')!);
    assert.ok(button('Cobrar en Clip'));
    assert.equal(handoffs,2);
    assert.equal(confirmations,2);

    state='review';
    await render('terminal-confirmation-offline');
    assert.equal(button('Guardar pago con tarjeta'),undefined);
    await click(button('Pago rechazado o cancelado en terminal')!);
    await click(button('Sí o no sé')!);
    assert.equal(parked,2);
    assert.equal(confirmations,2);
    assert.equal(button('Cobrar en Clip'),undefined);
    await render('terminal-confirmation-no-card');
    await click(button('Pago rechazado o cancelado en terminal')!);
    await click(button('No pasaron la tarjeta')!);
    assert.ok(button('Cobrar en Clip'));
    assert.equal(handoffs,2);
    assert.equal(confirmations,3);
    assert.equal(saves,2);
  } finally {
    await act(async()=>root.unmount());
    dom.window.close();
    for (const [key,descriptor] of properties) {
      if (descriptor) Object.defineProperty(globalThis,key,descriptor);
      else Reflect.deleteProperty(globalThis,key);
    }
  }
});


test('cashier releases a finished manual interaction and resumes cash safely', async () => {
  const dom = new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});
  dom.window.confirm=()=>true;
  const saved=new Map<string,PropertyDescriptor|undefined>();
  let state='manual_pending',released=0,cashClaims=0,cashSaves=0;
  for (const [key,value] of Object.entries({window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true,
    fetch:async()=>Response.json({requestId:'original',state})})) {
    saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const host=dom.window.document.getElementById('root')!;
  const root=createRoot(host);
  const render=async(key:string)=>act(async()=>{root.render(createElement(ClipPaymentStatus,{
    key,requestId:'original',total:50,parked:true,onReady:()=>{},onHandoff:async()=>true,
    onRecordManual:async()=>{},onDiscard:async()=>{},onReleaseManual:async()=>{released++;},
    onCashCollection:async(begin:boolean)=>{cashClaims+=begin?1:-1;state=begin?'cash_pending':'failed';},
    onRecordCash:async()=>{cashSaves++;throw Error('timeout');}
  }));await new Promise(resolve=>setTimeout(resolve,10));});
  const click=async(label:string)=>{const button=[...host.querySelectorAll('button')].find(item=>item.textContent===label);assert.ok(button,label);await act(async()=>button.click());};
  try {
    await render('manual');
    await click('Terminal libre, guardar pendiente');assert.equal(released,1);
    state='failed';await render('cash');
    await click('Cobrar en efectivo');assert.equal(cashClaims,1);
    assert.match(host.textContent!,/Recibe el importe exacto/);
    await click('Guardar efectivo recibido');assert.equal(cashSaves,1);
    assert.match(host.textContent!,/Comprueba si ya recibiste el efectivo/);
    assert.match(host.textContent!,/No vuelvas a cobrar/);
    await render('resumed');
    assert.match(host.textContent!,/Comprueba si ya recibiste el efectivo/);
    assert.doesNotMatch(host.textContent!,/Recibe el importe exacto/);
    await click('Guardar efectivo recibido');assert.equal(cashSaves,2);
  } finally {
    await act(async()=>root.unmount());dom.window.close();
    for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
  }
});
