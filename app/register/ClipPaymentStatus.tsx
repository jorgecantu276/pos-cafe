'use client';

import { useEffect, useRef, useState } from 'react';
import { withDeadline } from '@/lib/request-deadline';

export default function ClipPaymentStatus({requestId,total,manualOnly=false,parked=false,initialReceipt='',onReady,onHandoff,onRecordManual,onDiscard,onReviewLater,onRecordCash,onReleaseManual,onCashCollection}:{
  requestId:string; total:number; onReady:(send?:boolean)=>void; onHandoff:(receiptOnly?:boolean)=>Promise<boolean>;
  manualOnly?:boolean; parked?:boolean; initialReceipt?:string; onRecordManual:(receipt:string)=>Promise<void>; onDiscard:()=>Promise<void>;
  onCashCollection?:(begin:boolean)=>Promise<void>; onReleaseManual?:()=>Promise<void>; onReviewLater?:()=>Promise<void>; onRecordCash?:()=>Promise<void>;
}) {
  const ready = useRef(onReady);
  const authorize = useRef(onHandoff);
  const attempted = useRef(false);
  const refresh = useRef<() => void>(() => {});
  const [state,setState] = useState('');
  const [freshCashCollection,setFreshCashCollection] = useState(false);
  const [failureReason,setFailureReason] = useState('');
  const [receipt,setReceipt] = useState(initialReceipt);
  const [changing,setChanging] = useState(false);
  const [instructions,setInstructions] = useState(false);
  const [error,setError] = useState('');
  const [actionError,setActionError] = useState('');
  const [cardPresented,setCardPresented] = useState(false);
  const [terminalReport,setTerminalReport] = useState(false);
  const [canCancelUnclaimed,setCanCancelUnclaimed] = useState(false);
  const [manualReleased,setManualReleased] = useState(false);
  const [providerPaymentSeen,setProviderPaymentSeen] = useState(false);
  const [providerApproved,setProviderApproved] = useState(false);
  const [waited,setWaited] = useState(false);
  useEffect(() => { ready.current=onReady; authorize.current=onHandoff; },[onReady,onHandoff]);

  useEffect(() => {
    let stopped = false, checking = false, timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    const waitNotice = setTimeout(() => setWaited(true), 25_000);
    const controller = new AbortController();
    const check = async () => {
      if (stopped || checking) return;
      checking=true; clearTimeout(timer);
      try {
        const response = await withDeadline(() => fetch(`/api/payments/clip?request=${encodeURIComponent(requestId)}`,{cache:'no-store',signal:controller.signal}),{signal:controller.signal});
        const reply = await withDeadline(() => response.json(),{signal:controller.signal});
        if (stopped) return;
        if (response.status === 404 && reply.notFound === true) {
          setState('not_found'); setInstructions(false); return;
        }
        if (!response.ok || reply.requestId !== requestId) throw new Error();
        consecutiveFailures = reply.state === 'review' || reply.state === 'dispatching' ? consecutiveFailures + 1 : 0;
        if (reply.state === 'completed') { ready.current(); return; }
        setState(reply.state);
        setProviderPaymentSeen(previous=>previous || reply.providerPaymentSeen === true);
        setProviderApproved(reply.providerApproved === true);
        setManualReleased(reply.manualReaderReleased === true);
        setCanCancelUnclaimed(reply.canCancelUnclaimed === true);
        setFailureReason(typeof reply.failureReason === 'string' ? reply.failureReason : '');
        if (reply.state === 'manual_pending') setError('');
        if (reply.state !== 'manual_pending') setInstructions(false);
        if ((reply.state === 'failed' || reply.state === 'canceled') && manualOnly && reply.failureReason !== 'terminal_busy' && !attempted.current) {
          attempted.current=true;
          setChanging(true);
          try {
            const allowed=await authorize.current();
            if (!stopped && allowed) { setInstructions(true); setState('manual_pending'); }
            else if (!stopped) setError('Revisa el pago.');
          } catch {
            if (!stopped) setError('No se pudo abrir el cobro manual. Revisa el pago.');
          } finally {
            if (!stopped) setChanging(false);
          }
        }
      } catch {
        consecutiveFailures++;
        if (!stopped) { setState('review'); setInstructions(false); }
      } finally {
        checking=false;
        if (!stopped) timer=setTimeout(() => void check(),Math.min(12_000,2000 * (1 + consecutiveFailures)));
      }
    };
    refresh.current = () => { void check(); };
    void check();
    window.addEventListener('online',check);
    window.addEventListener('focus',check);
    return () => {
      stopped=true; clearTimeout(timer); clearTimeout(waitNotice); controller.abort();
      window.removeEventListener('online',check);
      window.removeEventListener('focus',check);
    };
  },[requestId,manualOnly]);

  const manual = state === 'manual_pending';
  const cashPending = state === 'cash_pending';
  const checkManualHistory = manual && !instructions;
  const prepared = state === 'prepared' || state === 'not_found';
  const retired = state === 'retired';
  const canceled = state === 'canceled';
  const confirmBeforeCard = state === 'canceled_before_card_review';
  const needsReview = state === 'review' || (waited && (state === 'pending' || state === 'dispatching'));
  const askAboutCard = !providerPaymentSeen && (confirmBeforeCard || (terminalReport && needsReview));
  const terminalBusy = state === 'failed' && failureReason === 'terminal_busy';
  const chipUnreadable = failureReason === 'chip_unreadable';
  const terminalUnavailable = failureReason === 'terminal_not_active' || failureReason === 'terminal_status_unavailable';
  const canChooseManual = !terminalBusy && (state === 'failed' || canceled) && (!manualOnly || Boolean(error));
  const action = async (callback:()=>Promise<void>, failureMessage = 'No se confirmó. Revisa Clip antes de volver a cobrar.') => {
    setChanging(true);
    setActionError('');
    try { await callback(); }
    catch { setActionError(failureMessage); }
    finally { setChanging(false); }
  };
  const confirmBeforeCardCancellation = async (terminalCanceled = false) => {
    const signal = AbortSignal.timeout(12_000);
    const response = await withDeadline(() => fetch('/api/payments/clip',{
      method:'POST',headers:{'Content-Type':'application/json'},signal,
      body:JSON.stringify({action:'confirm_canceled_before_card',requestId,...(terminalCanceled?{terminalCanceled:true}:{})}),
    }),{signal});
    const reply = await withDeadline(() => response.json(),{signal});
    if (!response.ok || reply.requestId !== requestId || !['canceled','failed'].includes(reply.state)) throw new Error();
    setState(reply.state);
  };
  const prepareManual = async (showChargeInstructions: boolean) => {
    if (!await onHandoff(!showChargeInstructions)) throw new Error();
    setError('');
    setInstructions(showChargeInstructions);
    setManualReleased(!showChargeInstructions);
    setState('manual_pending');
  };
  const cancelUnclaimed = async () => {
    const response = await withDeadline(() => fetch('/api/payments/clip',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'cancel_unclaimed',requestId}),signal:AbortSignal.timeout(25_000),
    }),{timeoutMs:25_000});
    if (!response.ok) throw new Error();
    refresh.current();
  };
  return <>
    <div className="workspace-dialog-content caja-clip-content">
      <strong className="caja-clip-amount">{new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(total)} <small className="text-lg">MXN</small></strong>
      <p role="status" className="text-base font-semibold">
        {cashPending ? 'Cobro en efectivo' : manual ? 'Cobro manual' : prepared ? 'Listo para cobrar' : retired ? 'Cobro cerrado' : terminalBusy ? 'La terminal sigue ocupada' : canceled ? 'Pago cancelado' : askAboutCard ? 'Revisa el pago' : canChooseManual ? chipUnreadable ? 'PinPad no leyó el chip' : terminalUnavailable ? 'PinPad no disponible' : 'Sin cobro' : state === 'failed' ? 'Abriendo cobro manual…' : providerApproved ? 'Cobro aprobado; guardando venta' : needsReview ? 'Estamos comprobando el pago' : state === 'pending' ? 'Esperando a PinPad…' : 'Revisando pago…'}
      </p>
      {cashPending ? <p>{freshCashCollection?'Recibe el importe exacto en pesos y guarda la venta.':'Comprueba si ya recibiste el efectivo antes de volver a cobrar.'}</p> : manual ? <p>{instructions
        ? 'Abre la app Clip y cobra el importe. Confirma aquí cuando Clip muestre Aprobado. Si ya cobraste, revisa Transacciones.'
        : 'Busca el pago en Clip y revisa el importe. No vuelvas a cobrar.'}</p>
        : state === 'not_found' ? <p>El pago aún no aparece en Clip.</p>
        : prepared ? null
        : terminalBusy ? <p>Termina o cancela el cobro que aparece en Clip. Caja todavía no envió este pedido.</p>
        : retired ? <p>{failureReason==='fully_refunded'?'Clip confirmó el reembolso completo.':'Este intento ya se cerró. Actualiza los pagos pendientes.'}</p>
        : canceled ? <p>Clip no hizo el cobro.</p>
        : askAboutCard ? <p>{cardPresented ? 'Avisa al encargado. No vuelvas a cobrar este pedido.' : '¿El cliente presentó la tarjeta antes del rechazo o la cancelación?'}</p>
        : canChooseManual ? (terminalUnavailable && <p>Puedes cobrar en la app Clip si la terminal está lista para recibir el pago.</p>)
        : needsReview || providerPaymentSeen ? <>
          {providerApproved && <p>Clip confirmó el cobro. Caja recuperará la venta original.</p>}
          <p>{!parked && onReviewLater ? 'No repitas este cobro. Guarda el pedido y sigue con otro.' : 'No repitas este cobro.'}</p>
          <details><summary>Referencia del pago</summary><p className="break-all">pos-{requestId}</p></details>
        </> : state === 'pending' && <p>Para cancelar, hazlo en la terminal.</p>}
      {manual && <label className="caja-clip-receipt">
        Folio del comprobante Clip
        <input type="text" value={receipt} disabled={changing} maxLength={120} onChange={event=>setReceipt(event.target.value)}/>
      </label>}
      {(actionError || error) && <p role="alert">{actionError || error}</p>}
    </div>
    <footer className="caja-clip-actions">
      {manual && <>
        {!manualReleased && onReleaseManual && <button type="button" disabled={changing} onClick={()=>{
          if (window.confirm('Confirma que el cobro manual ya terminó en Clip y la terminal está libre. El comprobante seguirá pendiente en Caja.')) {
            void action(async()=>{await onReleaseManual();setManualReleased(true);setInstructions(false);});
          }
        }}>Terminal libre, guardar pendiente</button>}
        {!checkManualHistory && <button type="button" disabled={changing} onClick={() => void action(onDiscard)}>No cobré</button>}
        {checkManualHistory && <button type="button" disabled={changing} onClick={() => {
          if (window.confirm('¿Revisaste el historial de Clip y confirmaste que no hubo cobro?')) {
            void action(onDiscard);
          }
        }}>No hubo cobro</button>}
        <button type="button" className="workspace-primary" disabled={changing || !receipt.trim()} onClick={()=>void action(()=>onRecordManual(receipt.trim()))}>Guardar pago con tarjeta</button>
      </>}
      {askAboutCard && !cardPresented && <>
        <button type="button" disabled={changing} onClick={()=>{
          setCardPresented(true);
          if (!parked && onReviewLater) void action(onReviewLater);
        }}>Sí o no sé</button>
        <button type="button" disabled={changing} onClick={()=>void action(async()=>{
          await confirmBeforeCardCancellation(true);
          setTerminalReport(false);
        })}>No pasaron la tarjeta</button>
      </>}
      {terminalBusy && <button type="button" className="workspace-primary" disabled={changing} onClick={()=>void action(onDiscard)}>Volver al pedido</button>}
      {canChooseManual && <>
        <button type="button" disabled={changing} onClick={() => void action(onDiscard)}>{parked ? 'Descartar pedido sin pago' : 'Volver al pedido'}</button>
        <button type="button" className="workspace-primary" disabled={changing} onClick={() => void action(()=>prepareManual(true))}>Cobrar en Clip</button>
        <button type="button" disabled={changing} onClick={() => void action(()=>prepareManual(false))}>Ya pagó con tarjeta</button>
        {onCashCollection && <button type="button" disabled={changing} onClick={()=>void action(async()=>{await onCashCollection(true);setFreshCashCollection(true);setState('cash_pending');})}>Cobrar en efectivo</button>}
      </>}
      {cashPending && onRecordCash && onCashCollection && <>
        <button type="button" disabled={changing} onClick={()=>{if(window.confirm('Confirma que no recibiste efectivo o que ya lo devolviste.'))void action(async()=>{await onCashCollection(false);setFreshCashCollection(false);setState('review');refresh.current();});}}>No quedó efectivo en Caja</button>
        <button type="button" className="workspace-primary" disabled={changing} onClick={()=>{setFreshCashCollection(false);void action(onRecordCash,'No se confirmó el registro del efectivo. No vuelvas a cobrar ni devuelvas el efectivo hasta que el encargado revise la venta y Clip.');}}>Guardar efectivo recibido</button>
      </>}
      {prepared && !parked && <>
        <button type="button" disabled={changing} onClick={() => void action(onDiscard)}>Volver al pedido</button>
        <button type="button" className="workspace-primary" disabled={changing} onClick={() => onReady(true)}>{manualOnly ? 'Preparar cobro manual' : 'Enviar a PinPad'}</button>
      </>}
      {retired &&
        <button type="button" className="workspace-primary" disabled={changing} onClick={()=>void action(onDiscard)}>Volver al pedido</button>
      }
      {!manual && !retired && !canceled && !prepared && state !== 'failed' && (!confirmBeforeCard || cardPresented) &&
        <button type="button" disabled={changing} onClick={() => refresh.current()}>Revisar pago</button>
      }
      {needsReview && !askAboutCard && !providerPaymentSeen && <button type="button" disabled={changing} onClick={() => {
        setTerminalReport(true);
      }}>Pago rechazado o cancelado en terminal</button>}
      {state === 'pending' && canCancelUnclaimed && !providerPaymentSeen &&
        <button type="button" disabled={changing} onClick={()=>void action(cancelUnclaimed)}>Pedir cancelación</button>
      }
      {!parked && onReviewLater && (needsReview || state === 'prepared' || state === 'pending' || state === 'dispatching' || confirmBeforeCard || (manual && (manualReleased || !onReleaseManual))) &&
        <button type="button" className="workspace-primary" disabled={changing} onClick={()=>void action(onReviewLater)}>Guardar y seguir</button>
      }
    </footer>
  </>;
}
