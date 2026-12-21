'use client';

import { useCallback, useRef, useState } from 'react';
import { useResource } from '@/lib/use-resource';
import { withDeadline } from '@/lib/request-deadline';
import { SettingsGroup, SettingsRow, SettingsNotice } from '../Settings';

type PendingPayment = {request_id:string;cashier:string;state:string;total:number;pager_number:number|null;provider_id:string|null;created_at:string;manual_started?:boolean;cash_collection_started?:boolean;manager_generation?:number;sale_recorded?:boolean;review_revision?:number;review_transaction?:string|null;needs_attention?:boolean;reconcile_attempts?:number|null;reconcile_next_at?:string|null;provider_observation?:{outcome:string;reason:string;paymentSeen:boolean;readerEnded:boolean}|null};
const handoffKey=(payment:PendingPayment)=>payment.request_id+':'+payment.manager_generation;
const reviewKey=(payment:PendingPayment)=>[payment.request_id,payment.review_revision,payment.review_transaction].join(':');
type ManagerPrint = {requestId:string;orderId:string;ticketNumber:number};
type ShiftAdjustment = {request_id:string;register_id:string;amount_cents:number;status:'pending'|'approved'|'no_charge';created_at:string;acknowledged_at:string|null;sale_id?:string|null;ticket_number?:number|null;sale_created_at?:string|null;sale_status?:string|null};
export default function ClipRecovery({ inSales = false, onResolved }: { inSales?: boolean; onResolved?: () => void }) {
  const [offset,setOffset] = useState(0);
  const [search,setSearch] = useState('');
  const [reference,setReference] = useState('');
  const [data,setData] = useState<{enabled:boolean;payments:PendingPayment[];hasMore?:boolean;managerPrints?:ManagerPrint[];worker?:{lastPass:string;status:string;stale:boolean}|null}>({enabled:false,payments:[]});
  const [adjustments,setAdjustments] = useState<ShiftAdjustment[]>([]);
  const [adjustmentsUnavailable,setAdjustmentsUnavailable] = useState(false);
  const [ids,setIds] = useState<Record<string,string>>({}), [message,setMessage] = useState(''), [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const [confirmations,setConfirmations] = useState<Record<string,string>>({});
  const [duplicateOutcomes,setDuplicateOutcomes] = useState<Record<string,string>>({});
  const [duplicateNotes,setDuplicateNotes] = useState<Record<string,string>>({});
  const [handoffActions,setHandoffActions]=useState<Record<string,string>>({});
  const [handoffNotes,setHandoffNotes]=useState<Record<string,string>>({});

  const load = useCallback(async () => {
    const response = await withDeadline(() => fetch('/api/payments/clip?'+new URLSearchParams({offset:String(offset),reference,...(!inSales?{health:'1'}:{})}),{cache:'no-store',signal:AbortSignal.timeout(12000)}));
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'No se pudo consultar CLIP.');
    if (inSales) return result;
    try {
      const adjustmentResponse=await withDeadline(()=>fetch('/api/payments/clip?shift_adjustments=1',{cache:'no-store',signal:AbortSignal.timeout(12000)}));
      const adjustmentResult=await adjustmentResponse.json();
      if (!adjustmentResponse.ok || !Array.isArray(adjustmentResult.adjustments)) throw Error();
      setAdjustments(adjustmentResult.adjustments);setAdjustmentsUnavailable(false);
    } catch { setAdjustments([]);setAdjustmentsUnavailable(true); }
    return result;
  },[inSales,offset,reference]);
  const {loading,error,reload} = useResource(load,{enabled:false,payments:[]},setData);
  const resolve = async (payment:PendingPayment, noCapture = false) => {
    if (lock.current) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response = await withDeadline(() => fetch('/api/payments/clip',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(noCapture
          ? {action:payment.provider_id?'resolve_known_no_capture':'resolve_no_capture',requestId:payment.request_id,confirmation:confirmations[payment.request_id]}
          : {action:'reconcile',requestId:payment.request_id,providerId:ids[payment.request_id] || payment.provider_id}),signal:AbortSignal.timeout(20000)}),{timeoutMs:20000});
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'No se pudo comprobar el pago.');
      setMessage(result.message); await reload(); onResolved?.();
    } catch (failure) {setMessage(failure instanceof Error ? failure.message : 'No se pudo comprobar el pago.');}
    finally {lock.current=false;setBusy(false);}
  };
  const reviewLate = async (payment:PendingPayment) => {
    if (lock.current) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response=await withDeadline(()=>fetch('/api/payments/clip',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'review_late_notification',requestId:payment.request_id}),signal:AbortSignal.timeout(20000)}),{timeoutMs:20000});
      const result=await response.json();
      if (!response.ok) {await reload();throw Error(result.error || 'No se pudo revisar el aviso.');}
      setMessage(result.message);await reload();onResolved?.();
    } catch (failure) {setMessage(failure instanceof Error ? failure.message : 'No se pudo revisar el aviso.');}
    finally {lock.current=false;setBusy(false);}
  };
  const resolveDuplicate = async (payment:PendingPayment) => {
    if (lock.current) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response=await withDeadline(()=>fetch('/api/payments/clip',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'resolve_duplicate_review',requestId:payment.request_id,outcome:duplicateOutcomes[reviewKey(payment)],note:duplicateNotes[reviewKey(payment)],revision:payment.review_revision,transaction:payment.review_transaction}),signal:AbortSignal.timeout(20000)}),{timeoutMs:20000});
      const result=await response.json();if(!response.ok){await reload();throw Error(result.error || 'No se pudo guardar la revisión.');}
      setMessage(result.message);await reload();onResolved?.();
    } catch(failure){setMessage(failure instanceof Error ? failure.message : 'No se pudo guardar la revisión.');}
    finally {lock.current=false;setBusy(false);}
  };
  const managerHandoff = async (payment:PendingPayment) => {
    if(lock.current) return;
    const key=handoffKey(payment);
    const resolution=handoffActions[key];
    if(!window.confirm(resolution==='defer_terminal'
      ? 'Confirma en la terminal que el cobro original terminó y que no queda una solicitud pendiente para ese cobro.'
      : 'Confirma el resultado que verificaste para este pedido.')) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response=await withDeadline(()=>fetch('/api/payments/clip',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'manager_handoff',requestId:payment.request_id,resolution,note:handoffNotes[key],confirmed:true,generation:payment.manager_generation}),
        signal:AbortSignal.timeout(12000)}));
      const result=await response.json();
      if(!response.ok) throw Error(result.error||'No se pudo registrar la revisión.');
      setMessage(result.message);await reload();onResolved?.();
    } catch(error){setMessage(error instanceof Error?error.message:'No se pudo registrar la revisión.');}
    finally{lock.current=false;setBusy(false);}
  };

  const dispatchManagerPrint = async (sale:ManagerPrint) => {
    if(lock.current) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response=await withDeadline(()=>fetch('/api/printing',{method:'POST',cache:'no-store',
        headers:{'X-Pos-Print':'1','Content-Type':'application/json'},body:JSON.stringify({orderId:sale.orderId,managerRequestId:sale.requestId}),
        signal:AbortSignal.timeout(70000)}),{timeoutMs:70000});
      const result=await response.json();
      if(response.status===409) await reload();
      if(!response.ok || result.managerAcknowledged!==true)
        throw Error(result.error||'No se pudieron registrar todas las copias. Puedes volver a consultar.');
      setMessage('Copias registradas. Revisa su estado en Impresión.');
      await reload();
    } catch(error){setMessage(error instanceof Error?error.message:'No se pudo registrar la impresión.');}
    finally{lock.current=false;setBusy(false);}
  };

  const acknowledgeAdjustment = async (item:ShiftAdjustment) => {
    if (lock.current) return;
    lock.current=true;setBusy(true);setMessage('');
    try {
      const response=await withDeadline(()=>fetch('/api/payments/clip',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'ack_shift_adjustment',requestId:item.request_id}),signal:AbortSignal.timeout(20000)}),{timeoutMs:20000});
      const result=await response.json();if(!response.ok)throw Error(result.error || 'No se pudo registrar la revisión.');
      setMessage(result.message);await reload();onResolved?.();
    } catch(failure){setMessage(failure instanceof Error ? failure.message : 'No se pudo registrar la revisión.');}
    finally {lock.current=false;setBusy(false);}
  };
  const feedback = <>{error && <SettingsNotice error>{error}</SettingsNotice>}{message && <SettingsNotice>{message} <a href="/admin/impresion">Revisar impresión</a></SettingsNotice>}</>;
  const managerPrints = !error && Boolean(data.managerPrints?.length) && <SettingsGroup title="Ventas recuperadas por imprimir">
    {data.managerPrints?.map(sale=><article key={sale.requestId} className="settings-job">
      <p>Ticket {sale.ticketNumber}</p>
      <button type="button" disabled={busy||loading} onClick={()=>void dispatchManagerPrint(sale)}>Enviar copias a Impresión</button>
    </article>)}
  </SettingsGroup>;
  const pending = <SettingsGroup title={inSales ? "Pagos por confirmar" : "Pagos Clip pendientes"}>
      {!loading&&!error&&data.payments.length===0&&<p className="settings-empty">Sin pagos pendientes.</p>}
      {loading&&<p className="settings-empty" role="status">Cargando pagos…</p>}
      {inSales && feedback}
      {inSales && <button type="button" className="settings-button" disabled={loading || busy} onClick={()=>void reload()}>Actualizar pagos</button>}
      {!inSales && <form onSubmit={event=>{event.preventDefault();setOffset(0);setReference(search.trim());}}>
        <label>Referencia del pago <input value={search} onChange={event=>setSearch(event.target.value)} maxLength={100}/></label>
        <button type="submit" disabled={loading||busy}>Buscar</button>
        {reference&&<button type="button" onClick={()=>{setSearch('');setReference('');setOffset(0);}}>Ver todos</button>}
      </form>}
      {!error && data.payments.map(payment=><article key={payment.request_id} className="settings-job">
        <div className="settings-job-heading"><h3>{payment.cashier}</h3><span className="settings-value">${Number(payment.total).toFixed(2)}</span></div>
        <p>{new Date(payment.created_at).toLocaleString('es-MX',{timeZone:'America/Matamoros'})}{payment.pager_number?` · Control ${payment.pager_number}`:''}</p>
        {payment.needs_attention && <SettingsNotice>Caja todavía no pudo confirmar el resultado después de {payment.reconcile_attempts ?? 0} consultas. Revisa el pago en Clip.</SettingsNotice>}
        {payment.provider_observation?.outcome==='approved' && !payment.sale_recorded && <SettingsNotice>Clip confirmó el cobro. Caja conserva la aprobación y recuperará la venta original. No vuelvas a cobrar.</SettingsNotice>}
        {payment.provider_observation?.outcome==='review' && <SettingsNotice>{payment.provider_observation.paymentSeen
          ? 'Clip reportó datos de un cobro que requieren conciliación. Conserva el pedido y comprueba el pago.'
          : ['provider_unavailable','provider_http_error'].includes(payment.provider_observation.reason)
          ? 'No se pudo consultar Clip. Caja volverá a comprobar el mismo pago.'
          : 'La respuesta de Clip requiere revisión. Comprueba el pago original.'}</SettingsNotice>}
        {['potential_duplicate','discarded_capture'].includes(payment.state)
          ? <><SettingsNotice>{payment.state==='discarded_capture'?'Clip confirmó un cobro en un pedido descartado. Confirma el reembolso en Clip.':'Clip confirmó el cobro original y hay otro intento de pago iniciado o registrado para este pedido. Revisa ambos pagos en Clip y no vuelvas a cobrar este pedido.'}</SettingsNotice>
          <details className="settings-details"><summary>Registrar revisión del encargado</summary>
            <p>Si hubo un cobro duplicado, realiza el reembolso en Clip antes de registrarlo aquí. Caja no hace el reembolso.</p>
            <div className="settings-editor"><label>Resultado<select value={duplicateOutcomes[reviewKey(payment)]??''} disabled={busy} onChange={event=>setDuplicateOutcomes(previous=>({...previous,[reviewKey(payment)]:event.target.value}))}>
              <option value="">Selecciona un resultado</option><option value="refund_confirmed">Reembolso confirmado en Clip</option>{payment.state!=='discarded_capture'&&<option value="no_duplicate">Confirmé que no hubo doble cobro</option>}</select></label>
              <label>Referencia o nota de la revisión<input maxLength={200} value={duplicateNotes[reviewKey(payment)]??''} disabled={busy} onChange={event=>setDuplicateNotes(previous=>({...previous,[reviewKey(payment)]:event.target.value}))}/></label>
              <div><button type="button" disabled={busy||payment.review_revision==null||!payment.review_transaction||!duplicateOutcomes[reviewKey(payment)]||(duplicateNotes[reviewKey(payment)]??'').trim().length<6} onClick={()=>void resolveDuplicate(payment)}>Guardar revisión</button></div></div>
          </details></>
          : payment.state === 'late_webhook'
          ? <><SettingsNotice>Clip envió una actualización después de cerrar el intento. No vuelvas a cobrar. Comprueba en Clip el cobro original y cualquier pago manual; la notificación no confirma por sí sola que haya un cargo.</SettingsNotice>{(!payment.manual_started||payment.sale_recorded)&&<button type="button" disabled={busy} onClick={()=>void reviewLate(payment)}>Revisar actualización en Clip</button>}</>
          : payment.state === 'cash_pending' ? <SettingsNotice>Confirma con el cajero si recibió o devolvió el efectivo. Termina el registro en Caja.</SettingsNotice>
          : payment.state === 'manual_pending'
          ? <SettingsNotice>Revisa el cobro manual en el historial de Clip.</SettingsNotice>
          : payment.state === 'failed' ? <SettingsNotice>Sin cobro. Abre el pedido en Caja.</SettingsNotice>
          : payment.state === 'prepared' ? <SettingsNotice>Pedido listo para cobrar en Caja.</SettingsNotice>
          : <><SettingsNotice>Revisa Clip antes de volver a cobrar.</SettingsNotice>
          <div className="settings-editor"><label>Folio del pago en CLIP<input value={ids[payment.request_id]??payment.provider_id??''} disabled={busy} readOnly={Boolean(payment.provider_id)} placeholder="pinpad-…" onChange={event=>setIds(previous=>({...previous,[payment.request_id]:event.target.value.trim()}))}/></label><div><button type="button" className="is-primary" disabled={busy||!(ids[payment.request_id]||payment.provider_id)} onClick={()=>void resolve(payment)}>Comprobar en Clip</button></div></div></>}
        {(payment.state === 'dispatching' || payment.state === 'pending' || payment.state === 'review') && payment.provider_observation?.outcome!=='approved' && <details className="settings-details">
          <summary>Clip confirmó que no hubo cobro</summary>
          <p>Pide a soporte de Clip que confirme que el pago terminó sin cargo. Anota el folio. {payment.provider_id?'Caja también revisará el pago.':'Disponible después de dos minutos.'}</p>
          <p className="break-all">Referencia para Clip <strong>pos-{payment.request_id}</strong></p>
          <div className="settings-editor"><label>Folio de soporte<input maxLength={120} value={confirmations[payment.request_id]??''} disabled={busy}
            onChange={event=>setConfirmations(previous=>({...previous,[payment.request_id]:event.target.value}))}/></label>
            <div><button type="button" disabled={busy||((confirmations[payment.request_id]??'').trim().length<6)}
              onClick={()=>void resolve(payment,true)}>Guardar folio</button></div></div>
        </details>}
        {!payment.sale_recorded&&(payment.manual_started||payment.cash_collection_started||['prepared','dispatching','pending','review'].includes(payment.state))&&
          <details className="settings-details"><summary>Resolver para entregar Caja</summary>
            <div className="settings-editor">
              <label>Resultado
                <select value={handoffActions[handoffKey(payment)]??''} disabled={busy}
                  onChange={event=>setHandoffActions(previous=>({...previous,[handoffKey(payment)]:event.target.value}))}>
                  <option value="">Selecciona un resultado</option>
                  {payment.state==='prepared'&&<option value="retire_unsent">Cerrar intento que no se envió</option>}
                  {(payment.manual_started||['dispatching','pending','review'].includes(payment.state))&&
                    <option value="defer_terminal">Terminal libre, dejar pago por revisar</option>}
                  {payment.manual_started&&<><option value="manual_receipt">Registrar cobro manual confirmado</option>
                    <option value="manual_no_charge">Confirmé que no hubo cobro manual</option></>}
                  {payment.cash_collection_started&&<><option value="cash_received">Registrar efectivo confirmado</option>
                    <option value="cash_returned">No quedó efectivo en Caja</option></>}
                </select>
              </label>
              <label>{handoffActions[handoffKey(payment)]==='manual_receipt'?'Folio del comprobante Clip':'Referencia o nota'}
                <input maxLength={120} value={handoffNotes[handoffKey(payment)]??''} disabled={busy}
                  onChange={event=>setHandoffNotes(previous=>({...previous,[handoffKey(payment)]:event.target.value}))}/>
              </label>
              <button type="button" disabled={busy||payment.manager_generation==null||!handoffActions[handoffKey(payment)]||(handoffNotes[handoffKey(payment)]??'').trim().length<6}
                onClick={()=>void managerHandoff(payment)}>Guardar revisión de Caja</button>
            </div>
          </details>}
        <details className="settings-details"><summary>Detalles del pago</summary><p className="break-all">Referencia: {payment.request_id}</p></details>
      </article>)}
      {offset>0&&<button type="button" disabled={loading||busy} onClick={()=>setOffset(offset-100)}>Anterior</button>}
      {data.hasMore&&<button type="button" disabled={loading||busy} onClick={()=>setOffset(offset+100)}>Siguiente</button>}
    </SettingsGroup>;
  if (inSales) {
    if (loading && !data.payments.length) return null;
    if (!offset && !data.payments.length && !data.managerPrints?.length && !error && !message) return null;
    return <>{managerPrints}{pending}</>;
  }
  return <div className="settings-page"><div className="settings-page-heading"><h1>Terminal CLIP</h1><button type="button" className="settings-button" disabled={loading||busy} onClick={()=>void reload()}>Actualizar</button></div>
    {feedback}
    <SettingsGroup title="Conexión"><SettingsRow label="Cobro automático" detail={!loading&&!error ? data.enabled ? 'El POS envía el importe a la terminal.' : 'Cobra en la terminal y registra el pago con tarjeta.' : undefined}><span className={`settings-badge${!loading&&!error&&data.enabled?' is-on':''}`}>{loading?'Consultando…':error?'No disponible':data.enabled?'Activado':'Desactivado'}</span></SettingsRow></SettingsGroup>
    {!loading&&!error&&data.worker!==undefined&&<SettingsNotice error={!data.worker||data.worker.stale||data.worker.status!=='running'}>
      {data.worker?.status==='running'&&!data.worker.stale?'Conciliación automática activa.':data.worker?.status==='database_unavailable'?'La conciliación automática no pudo consultar Caja.':'Sin actividad reciente de conciliación automática.'}
    </SettingsNotice>}
    <SettingsGroup title="Pagos de turnos anteriores">
      {!loading&&!error&&adjustmentsUnavailable&&<SettingsNotice error>No se pudieron consultar los ajustes de turnos. Los pagos Clip permanecen disponibles abajo.</SettingsNotice>}
      {!loading&&!error&&!adjustmentsUnavailable&&adjustments.length===0&&<p className="settings-empty">Sin ajustes pendientes.</p>}
      {adjustments.map(item=><article key={item.request_id} className="settings-job">
        <div className="settings-job-heading"><h3>{item.status==='approved'?'Pago confirmado después del corte':item.status==='no_charge'?'Sin cargo':'Pendiente de conciliación'}</h3><span className="settings-value">${(Number(item.amount_cents)/100).toFixed(2)}</span></div>
        <p>El corte original no cambia. {item.status==='approved'&&item.ticket_number!=null?`Venta registrada con folio ${item.ticket_number}.`:item.status==='approved'?'El pago requiere terminar la conciliación del pedido.':'Consulta Clip antes de volver a cobrar.'}</p>
        {item.sale_status==='cancelled'&&<SettingsNotice error>La venta fue cancelada en Caja. Comprueba el reembolso en Clip; la cancelación no devuelve el dinero.</SettingsNotice>}
        {item.sale_created_at&&<p>Registrada al conciliar: {new Date(item.sale_created_at).toLocaleString('es-MX',{timeZone:'America/Matamoros'})}. Confirma el ticket en Ventas e Impresión.</p>}
        {item.sale_id&&<a href="/admin/ventas">Ver venta y recibo</a>}
        {item.acknowledged_at ? <p>Revisión registrada.</p> : item.sale_id&&<button type="button" disabled={busy} onClick={()=>void acknowledgeAdjustment(item)}>Marcar revisión</button>}
        <details className="settings-details"><summary>Detalles</summary><p className="break-all">Pedido {item.request_id} · Turno {item.register_id}</p></details>
      </article>)}
    </SettingsGroup>
    {managerPrints}
    {pending}
  </div>;
}
