'use client';

import { useCallback, useRef, useState } from 'react';
import { useResource } from '@/lib/use-resource';
import { withDeadline } from '@/lib/request-deadline';
import { SettingsGroup, SettingsRow, SettingsNotice } from '../Settings';

type PendingPayment = {request_id:string;cashier:string;state:string;total:number;pager_number:number|null;provider_id:string|null;created_at:string};
export default function ClipPage() {
  const [data,setData] = useState<{enabled:boolean;payments:PendingPayment[]}>({enabled:false,payments:[]});
  const [ids,setIds] = useState<Record<string,string>>({}), [message,setMessage] = useState(''), [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const [confirmations,setConfirmations] = useState<Record<string,string>>({});
  const load = useCallback(async () => {
    const response = await withDeadline(() => fetch('/api/payments/clip',{cache:'no-store',signal:AbortSignal.timeout(12000)}));
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'No se pudo consultar CLIP.');
    return result;
  },[]);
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
      setMessage(result.message); await reload();
    } catch (failure) {setMessage(failure instanceof Error ? failure.message : 'No se pudo comprobar el pago.');}
    finally {lock.current=false;setBusy(false);}
  };
  return <div className="settings-page"><div className="settings-page-heading"><h1>Terminal CLIP</h1><button type="button" className="settings-button" disabled={loading||busy} onClick={()=>void reload()}>Actualizar</button></div>
    {error&&<SettingsNotice error>{error}</SettingsNotice>}{message&&<SettingsNotice>{message}</SettingsNotice>}
    <SettingsGroup title="Conexión"><SettingsRow label="Cobro automático" detail={!loading&&!error ? data.enabled ? 'El POS envía el importe a la terminal.' : 'Cobra en la terminal y registra el pago con tarjeta.' : undefined}><span className={`settings-badge${!loading&&!error&&data.enabled?' is-on':''}`}>{loading?'Consultando…':error?'No disponible':data.enabled?'Activado':'Desactivado'}</span></SettingsRow></SettingsGroup>
    <SettingsGroup title="Pagos Clip pendientes">
      {!loading&&!error&&data.payments.length===0&&<p className="settings-empty">Sin pagos pendientes.</p>}
      {loading&&<p className="settings-empty" role="status">Cargando pagos…</p>}
      {data.payments.map(payment=><article key={payment.request_id} className="settings-job">
        <div className="settings-job-heading"><h3>{payment.cashier}</h3><span className="settings-value">${Number(payment.total).toFixed(2)}</span></div>
        <p>{new Date(payment.created_at).toLocaleString('es-MX',{timeZone:'America/Matamoros'})}{payment.pager_number?` · Control ${payment.pager_number}`:''}</p>
        {payment.state === 'manual_pending'
          ? <SettingsNotice>Revisa el cobro manual en el historial de Clip.</SettingsNotice>
          : payment.state === 'failed' ? <SettingsNotice>Sin cobro. Abre el pedido en Caja.</SettingsNotice>
          : payment.state === 'prepared' ? <SettingsNotice>Pedido listo para cobrar en Caja.</SettingsNotice>
          : <><SettingsNotice>Revisa Clip antes de volver a cobrar.</SettingsNotice>
          <div className="settings-editor"><label>Folio del pago en CLIP<input value={ids[payment.request_id]??payment.provider_id??''} disabled={busy} placeholder="pinpad-…" onChange={event=>setIds(previous=>({...previous,[payment.request_id]:event.target.value.trim()}))}/></label><div><button type="button" className="is-primary" disabled={busy||!(ids[payment.request_id]||payment.provider_id)} onClick={()=>void resolve(payment)}>Revisar pago</button></div></div></>}
        {(payment.state === 'dispatching' || payment.state === 'pending') && <details className="settings-details">
          <summary>Clip confirmó que no hubo cobro</summary>
          <p>Pide a soporte de Clip que confirme que el pago terminó sin cargo. Anota el folio. {payment.provider_id?'Caja también revisará el pago.':'Disponible después de dos minutos.'}</p>
          <p className="break-all">Referencia para Clip <strong>pos-{payment.request_id}</strong></p>
          <div className="settings-editor"><label>Folio de soporte<input maxLength={120} value={confirmations[payment.request_id]??''} disabled={busy}
            onChange={event=>setConfirmations(previous=>({...previous,[payment.request_id]:event.target.value}))}/></label>
            <div><button type="button" disabled={busy||((confirmations[payment.request_id]??'').trim().length<6)}
              onClick={()=>void resolve(payment,true)}>Guardar folio</button></div></div>
        </details>}
        <details className="settings-details"><summary>Detalles del pago</summary><p className="break-all">Referencia: {payment.request_id}</p></details>
      </article>)}
    </SettingsGroup>
  </div>;
}
