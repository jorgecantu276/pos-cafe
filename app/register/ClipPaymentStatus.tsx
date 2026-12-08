'use client';

import { useEffect, useRef, useState } from 'react';
import { withDeadline } from '@/lib/request-deadline';

export default function ClipPaymentStatus({requestId,total,manualOnly=false,autoFallback=false,parked=false,onReady,onHandoff,onRecordManual,onDiscard,onReviewLater,onRecordCash}:{
  requestId:string; total:number; onReady:(send?:boolean)=>void; onHandoff:()=>Promise<boolean>;
  manualOnly?:boolean; autoFallback?:boolean; parked?:boolean; onRecordManual:()=>void; onDiscard:()=>Promise<void>;
  onReviewLater?:()=>Promise<void>; onRecordCash?:()=>Promise<void>;
}) {
  const ready = useRef(onReady);
  const authorize = useRef(onHandoff);
  const attempted = useRef(false);
  const refresh = useRef<() => void>(() => {});
  const [state,setState] = useState('');
  const [chipUnreadable,setChipUnreadable] = useState(false);
  const [changing,setChanging] = useState(false);
  const [instructions,setInstructions] = useState(false);
  const [error,setError] = useState('');
  const [actionError,setActionError] = useState('');
  const [cardPresented,setCardPresented] = useState(false);
  const [canCancelUnclaimed,setCanCancelUnclaimed] = useState(false);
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
        setCanCancelUnclaimed(reply.canCancelUnclaimed === true);
        setChipUnreadable(reply.failureReason === 'chip_unreadable');
        if (reply.state === 'manual_pending') setError('');
        if (reply.state !== 'manual_pending') setInstructions(false);
        if ((reply.state === 'failed' || reply.state === 'canceled') && (manualOnly || autoFallback) && !attempted.current) {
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
  },[requestId,manualOnly,autoFallback]);

  const manual = state === 'manual_pending';
  const checkManualHistory = manual && !instructions;
  const prepared = state === 'prepared' || state === 'not_found';
  const retired = state === 'retired';
  const canceled = state === 'canceled';
  const confirmBeforeCard = state === 'canceled_before_card_review';
  const canChooseManual = (state === 'failed' || canceled) && (!manualOnly || Boolean(error));
  const needsReview = state === 'review' || (waited && (state === 'pending' || state === 'dispatching'));
  const action = async (callback:()=>Promise<void>) => {
    setChanging(true);
    setActionError('');
    try { await callback(); }
    catch { setActionError('No se confirmó. Revisa Clip antes de volver a cobrar.'); }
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
    if (autoFallback && !attempted.current) {
      attempted.current=true;
      await prepareManual(true);
    }
  };
  const prepareManual = async (showChargeInstructions: boolean) => {
    if (!await onHandoff()) throw new Error();
    setError('');
    setInstructions(showChargeInstructions);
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
        {manual ? 'Cobro manual' : prepared ? 'Listo para cobrar' : retired ? 'Cobro cerrado' : canceled ? 'Pago cancelado' : confirmBeforeCard ? 'Revisa el pago' : canChooseManual ? chipUnreadable ? 'PinPad no leyó el chip' : 'Sin cobro' : state === 'failed' ? 'Abriendo cobro manual…' : needsReview ? 'Pago pendiente' : state === 'pending' ? 'Esperando a PinPad…' : 'Revisando pago…'}
      </p>
      {manual ? <p>{instructions
        ? 'Abre la app Clip y cobra el importe. Confirma aquí cuando Clip muestre Aprobado. Si ya cobraste, revisa Transacciones.'
        : 'Busca el pago en Clip y revisa el importe. No vuelvas a cobrar.'}</p>
        : state === 'not_found' ? <p>El pago aún no aparece en Clip.</p>
        : prepared ? null
        : retired || canceled ? <p>Clip no hizo el cobro.</p>
        : confirmBeforeCard ? <p>{cardPresented ? 'Avisa al encargado. No vuelvas a cobrar este pedido.' : '¿El cliente presentó la tarjeta antes de la cancelación?'}</p>
        : canChooseManual ? null
        : needsReview ? <>
          <p>{!parked && onReviewLater ? 'No repitas este cobro. Guarda el pedido y sigue con otro.' : 'No repitas este cobro.'}</p>
          <details><summary>Referencia del pago</summary><p className="break-all">pos-{requestId}</p></details>
        </> : state === 'pending' && <p>Para cancelar, hazlo en la terminal.</p>}
      {(actionError || error) && <p role="alert">{actionError || error}</p>}
    </div>
    <footer className="caja-clip-actions">
      {manual && <>
        {!checkManualHistory && <button type="button" disabled={changing} onClick={() => void action(onDiscard)}>No cobré</button>}
        {checkManualHistory && <button type="button" disabled={changing} onClick={() => {
          if (window.confirm('¿Revisaste el historial de Clip y confirmaste que no hubo cobro?')) {
            void action(onDiscard);
          }
        }}>No hubo cobro</button>}
        <button type="button" className="workspace-primary" disabled={changing} onClick={onRecordManual}>Pago aprobado por terminal</button>
      </>}
      {confirmBeforeCard && !cardPresented && <>
        <button type="button" disabled={changing} onClick={()=>setCardPresented(true)}>Sí o no sé</button>
        <button type="button" disabled={changing} onClick={()=>void action(()=>confirmBeforeCardCancellation(true))}>No pasaron la tarjeta</button>
      </>}
      {canChooseManual && <>
        <button type="button" disabled={changing} onClick={() => void action(onDiscard)}>{parked ? 'Descartar pedido sin pago' : 'Volver al pedido'}</button>
        <button type="button" className="workspace-primary" disabled={changing} onClick={() => void action(()=>prepareManual(true))}>Cobrar en Clip</button>
        <button type="button" disabled={changing} onClick={() => void action(()=>prepareManual(false))}>Ya pagó con tarjeta</button>
        {onRecordCash && <button type="button" disabled={changing} onClick={()=>void action(onRecordCash)}>Registrar efectivo recibido</button>}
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
      {needsReview && !confirmBeforeCard && <button type="button" disabled={changing} onClick={() => {
        if (window.confirm('¿Viste este cobro cancelado en Clip y el cliente nunca presentó la tarjeta?'))
          void action(()=>confirmBeforeCardCancellation(true));
      }}>Pago cancelado en terminal</button>}
      {state === 'pending' && canCancelUnclaimed &&
        <button type="button" disabled={changing} onClick={()=>void action(cancelUnclaimed)}>Pedir cancelación</button>
      }
      {!parked && onReviewLater && (needsReview || state === 'prepared' || state === 'pending' || state === 'dispatching' || confirmBeforeCard || manual) &&
        <button type="button" className="workspace-primary" disabled={changing} onClick={()=>void action(onReviewLater)}>Guardar y seguir</button>
      }
    </footer>
  </>;
}
