'use client';

import { useEffect, useState } from 'react';

const labels = {
  active: 'Terminal lista',
  terminal_not_active: 'Terminal no disponible',
  terminal_status_unavailable: 'Estado de terminal sin confirmar',
  not_configured: 'Terminal sin configurar',
};
type ReaderState = keyof typeof labels;
type ReaderStatus = { state: ReaderState; checkedAt?: string };

export function useClipReaderStatus(enabled: boolean) {
  const [status, setStatus] = useState<ReaderStatus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let online = window.navigator.onLine;
    let request: AbortController | undefined;
    let nextCheck: ReturnType<typeof setTimeout> | undefined;
    let readyUntil: ReturnType<typeof setTimeout> | undefined;
    let freshDeadline = 0;
    let expiredState:ReaderState='terminal_status_unavailable';
    const clearReady = (state:ReaderState) => {
      freshDeadline=0;
      setStatus({state});
    };
    const check = async () => {
      if (stopped || !online || document.hidden) return;
      if (freshDeadline && performance.now() >= freshDeadline) clearReady(expiredState);
      if (request) return;
      clearTimeout(nextCheck);
      const current = new AbortController();
      request = current;
      const started = performance.now();
      try {
        const response = await fetch('/api/payments/clip?reader=1', {
          cache: 'no-store', signal: AbortSignal.any([current.signal, AbortSignal.timeout(6500)]),
        });
        const reply = await response.json();
        if (!response.ok || !Object.hasOwn(labels, reply?.state)) throw new Error();
        if (current.signal.aborted) return;
        clearTimeout(readyUntil);
        freshDeadline=0;
        if (reply.state === 'active') {
          if (typeof reply.validForMs !== 'number' || !Number.isFinite(reply.validForMs) || reply.validForMs<0) throw new Error();
          const freshFor = Math.min(10_000,reply.validForMs) - (performance.now() - started);
          expiredState=reply.expiresWithReading === true ? 'terminal_not_active' : 'terminal_status_unavailable';
          if (freshFor <= 0) { clearReady(expiredState); return; }
          freshDeadline=performance.now()+freshFor;
          readyUntil = setTimeout(()=>clearReady(expiredState),freshFor);
        }
        setStatus({state:reply.state,checkedAt:reply.checkedAt});
      } catch {
        if (!current.signal.aborted) {
          clearTimeout(readyUntil);
          clearReady('terminal_status_unavailable');
        }
      } finally {
        if (request === current) {
          request = undefined;
          if (!stopped && online && !document.hidden) nextCheck = setTimeout(() => void check(),5_000);
        }
      }
    };
    const disconnect = () => {
      online=false;
      request?.abort(); request=undefined;
      clearTimeout(nextCheck); clearTimeout(readyUntil);
      clearReady('terminal_status_unavailable');
    };
    const reconnect = () => { online=true; void check(); };
    if (online) void check(); else disconnect();
    window.addEventListener('focus',check);
    window.addEventListener('online',reconnect);
    window.addEventListener('offline',disconnect);
    document.addEventListener('visibilitychange',check);
    return () => {
      stopped = true; request?.abort(); clearTimeout(nextCheck); clearTimeout(readyUntil);
      window.removeEventListener('focus',check);
      window.removeEventListener('online',reconnect);
      window.removeEventListener('offline',disconnect);
      document.removeEventListener('visibilitychange',check);
    };
  }, [enabled]);
  return enabled ? status : null;
}

export default function ClipReaderStatus({status,name='Clip Total 3',paymentPending=false,automaticOff=false}:{
  status:ReaderStatus|null; name?:string; paymentPending?:boolean; automaticOff?:boolean;
}) {
  const active = status?.state === 'active';
  const inactive = status?.state === 'terminal_not_active';
  const indicator = paymentPending ? 'busy' : automaticOff ? 'off' : active ? 'ready' : inactive ? 'manual' : status ? 'unavailable' : 'checking';
  return (
    <div className="caja-clip-indicator" data-state={indicator}>
      <span aria-hidden="true" className="caja-clip-light" />
      <div>
        <strong>{name}</strong>
        <span role="status">{paymentPending ? 'Pago por confirmar' : automaticOff ? 'Solo cobro manual' : active ? 'Lista para cobrar' : status ? 'Cobro manual' : 'Revisando terminal…'}</span>
        {!paymentPending && !automaticOff && inactive && <span>Desliza hacia arriba y vuelve a abrir PinPad.</span>}
        {!paymentPending && !automaticOff && status?.state === 'terminal_status_unavailable' && <span>Revisa la conexión</span>}
      </div>
    </div>
  );
}
