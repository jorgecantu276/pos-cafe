import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from './request-deadline';
import { AccessError } from './user-management';
import { clipSettings } from './clip-config';

type Client = Pick<SupabaseClient, 'rpc'>;
const readinessMessages = {
  terminal_not_active: 'La terminal CLIP no está activa. Abre PinPad en el lector y vuelve a intentar.',
  terminal_status_unavailable: 'No pudimos comprobar la terminal CLIP. Revisa la conexión y vuelve a intentar.',
  manual_selected: 'Caja no envió un cobro a PinPad.',
  parked_before_dispatch: 'Caja no envió el cobro a PinPad. Puedes usar el cobro manual.',
  dispatch_deadline: 'Caja no envió el cobro a tiempo. Puedes usar el cobro manual.',
};
type ReadinessFailure = keyof typeof readinessMessages;
type ReaderSnapshot = {state:'active'; validForMs:number; expiresWithReading:boolean} | {state:'terminal_not_active'|'terminal_status_unavailable'|'not_configured'};
const chipReadRejection = 'CD-CHIP-CANNOT-READ';
const pauseRejection = 'TX-CANCELLED-BY-PAUSE';
type Payment = {
  request_id: string; actor_id: string; state: string; terminal_serial: string; provider_id: string | null;
  webhook_key: string; quote: {total:number}; hints: string[]; result: unknown;
  manual_started?: boolean;
  parked_at?: string | null;
  evidence?: { preflight_failure?: ReadinessFailure; resolution?: string; provider_payment_seen?: boolean; status?: string; provider_rejection_code?: string } | null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class ClipNotSent extends AccessError {
  constructor() { super('El pedido cambió o contiene datos inválidos. Revisa el pedido antes de enviar a CLIP.',409); }
}
export const clipProviderId = (value: unknown): value is string => typeof value === 'string' && /^pinpad-[A-Za-z0-9-]{8,100}$/.test(value);
export function clipCents(value: unknown): number {
  if (!['string','number'].includes(typeof value) || !/^\d{1,8}(?:\.\d{1,2})?$/.test(String(value))) throw Error('Importe CLIP inválido');
  const amount = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(amount)) throw Error('Importe CLIP inválido');
  return amount;
}
export async function clipRpc(client: Client, name: string, args: Record<string, unknown>) {
  const { data, error } = await withDeadline(() => client.rpc(name, args));
  if (error?.code === 'PCL01' && (name === 'pos_clip_prepare' || name === 'pos_clip_prepare_manual')) throw new ClipNotSent();
  if (error) throw new AccessError('No se confirmó el pago. Compruébalo antes de volver a cobrar.', 503);
  return data;
}
export async function clipStaff(client: SupabaseClient) {
  const { data: { user }, error } = await withDeadline(() => client.auth.getUser());
  if (error || !user) throw new AccessError('Inicia sesión para consultar el pago.', error ? 503 : 401);
  const profile = await withDeadline(() => client.from('profiles').select('role,is_active').eq('id', user.id).single());
  if (profile.error) throw new AccessError('No se pudo comprobar el acceso.', 503);
  if (!profile.data?.is_active || !['admin','cashier','barista'].includes(profile.data.role)) throw new AccessError('Sin acceso a pagos.', 403);
  return { id: user.id, admin: profile.data.role === 'admin' };
}

// CLIP has no documented creation idempotency guarantee. Claim in PostgreSQL BEFORE
// the single POST. A timeout/crash must never automatically resend that POST.
export class ClipGateway {
  constructor(private db: Client, private config = clipSettings(), private providerFetch: typeof fetch = fetch) {}
  private async requestProvider(path: string, method: string, body: unknown, timeoutMs: number) {
    if (!this.config.tokenReady) throw new AccessError('Falta conectar la terminal CLIP. Pide ayuda al responsable.', 503);
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await withDeadline(() => this.providerFetch(`https://api.payclip.io/f2f/pinpad/v1/${path}`, {
      method, signal, redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Basic ${this.config.token}`, 'Content-Type':'application/json', 'Pinpad-Include-Detail':'true', 'Pinpad-Wait-Response':'false' },
      ...(body ? { body:JSON.stringify(body) } : {}),
    }), { signal });
    // Never surface raw provider errors/headers (they may include credentials or card data).
    const text = await withDeadline(() => response.text(), { signal });
    let data: unknown;
    if (text.length <= 100_000) {
      try { data = JSON.parse(text); } catch { /* An HTTP reply without usable evidence remains unconfirmed. */ }
    }
    return { response, data };
  }
  private async provider(path: string, method = 'GET', body?: unknown) {
    const { response, data } = await this.requestProvider(path, method, body, 10_000);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AccessError('Respuesta de CLIP no confirmada.', 502);
    return { response, data: data as Record<string, unknown> };
  }
  private async terminalReadiness(): Promise<ReaderSnapshot> {
    try {
      const { response, data } = await this.requestProvider('devices/status', 'GET', undefined, 4_000);
      if (response.status !== 200 || !Array.isArray(data)) return {state:'terminal_status_unavailable'};
      const matches = data.filter(reader => reader?.serial_number === this.config.serial);
      const reader = matches[0];
      if (matches.length !== 1 || reader.status !== 'active') return {state:'terminal_not_active'};
      const expiresAt = reader.expires_at == null ? Infinity : Date.parse(reader.expires_at);
      if (Number.isNaN(expiresAt)) return {state:'terminal_status_unavailable'};
      const remaining = expiresAt - Date.now();
      return remaining > 0
        ? {state:'active',validForMs:Math.min(10_000,remaining),expiresWithReading:remaining<=10_000}
        : {state:'terminal_not_active'};
    } catch {
      return {state:'terminal_status_unavailable'};
    }
  }
  async readerStatus() {
    const snapshot: ReaderSnapshot = this.config.tokenReady && /^[A-Za-z0-9-]{5,80}$/.test(this.config.serial)
      ? await this.terminalReadiness()
      : {state:'not_configured'};
    return { ...snapshot, checkedAt: new Date().toISOString() };
  }
  private async read(request: string, actor: string | null): Promise<Payment> {
    if (!uuid.test(request)) throw new AccessError('No se pudo identificar el pago.', 400);
    const payment = await clipRpc(this.db, 'pos_clip_get', { p_request:request, p_actor:actor });
    if (!payment) throw new AccessError('Pago no encontrado.', 404);
    return payment as Payment;
  }
  private args(p: Payment) { return { p_request:p.request_id, p_actor:p.actor_id }; }
  private publicState(p: Payment, review?: 'review' | 'canceled_before_card_review') {
    const recoveredSale = p.state === 'failed' && Boolean(p.result);
    const retired = p.state === 'failed' && !p.parked_at && p.evidence?.resolution === 'clip_confirmed_no_capture';
    const canceled = p.state === 'failed' && p.evidence?.status === 'CANCELED';
    const state = recoveredSale ? 'completed' : retired ? 'retired' : p.manual_started ? 'manual_pending' : canceled ? 'canceled' : review ?? p.state;
    const preflightFailure = p.evidence?.preflight_failure;
    const chipUnreadable = (state === 'failed' || state === 'manual_pending')
      && p.evidence?.provider_rejection_code === chipReadRejection;
    return { requestId:p.request_id, state,
      ...(p.parked_at ? {parked:true} : {}),
      ...(state === 'completed' ? {order:p.result} : {}),
      ...(chipUnreadable ? {failureReason:'chip_unreadable'} : {}),
      message: recoveredSale ? 'Pago registrado. Venta guardada.' :
        state === 'retired' ? 'El responsable confirmó con Clip que este intento no cobró.' :
        state === 'canceled' ? 'Pago cancelado sin cargo. Puedes volver al pedido.' :
        state === 'canceled_before_card_review' ? 'Clip reportó la cancelación. Confirma si cancelaste antes de pasar la tarjeta.' :
        state === 'manual_pending' ? 'Comprueba el comprobante en la terminal antes de registrar el pago manual.' :
        state === 'completed' ? 'Pago aprobado. Venta guardada.' :
        chipUnreadable ? 'PinPad no pudo leer el chip. Este intento no cobró.' :
        state === 'failed' ? (preflightFailure && readinessMessages[preflightFailure]) || 'CLIP no cobró. Puedes volver al pedido.' :
        review || (state === 'dispatching' && !p.provider_id) ? 'El pago sigue sin confirmar. No vuelvas a cobrar; avisa al responsable.' : 'Esperando el pago en CLIP. No vuelvas a cobrar.' };
  }
  async start(request: string, actor: string) {
    const p = await this.read(request, actor);
    if (p.state === 'prepared') {
      if (!this.config.enabled) throw new AccessError('El cobro automático de CLIP está desactivado.', 503);
      const reader = await this.terminalReadiness();
      if (reader.state !== 'active') {
        // If another caller claimed this request first, status returns that payment for recovery.
        await clipRpc(this.db, 'pos_clip_fail_prepared', { ...this.args(p), p_reason:reader.state === 'terminal_not_active' ? reader.state : 'terminal_status_unavailable' });
        return this.status(request, actor);
      }
      // Build the full request before obtaining the one-time dispatch claim.
      const callback = new URL(this.config.webhook);
      callback.searchParams.set('request', request);
      callback.searchParams.set('key', p.webhook_key);
      const body = {
        amount:Number(p.quote.total).toFixed(2), tip_amount:'0.00', reference:`pos-${request}`,
        serial_number_pos:this.config.serial, webhook_url:callback.href,
        preferences:{ is_tip_enabled:false,is_msi_enabled:false,is_mci_enabled:false,is_dcc_enabled:false,
          is_retry_enabled:false,is_split_payment_enabled:false,is_auto_print_receipt_enabled:false,is_share_enabled:false },
      };
      const sendBefore = Date.now() + reader.validForMs;
      const claim = await clipRpc(this.db, 'pos_clip_claim', { ...this.args(p), p_terminal:this.config.serial });
      if (claim?.claimed === true) {
        if (Date.now() >= sendBefore) {
          await clipRpc(this.db, 'pos_clip_settle', {
            ...this.args(p), p_provider:null, p_outcome:'not_sent', p_evidence:{preflight_failure:'dispatch_deadline'},
          });
          return this.status(request, actor);
        }
        try {
          const { response, data } = await this.provider('payment', 'POST', body);
          if (response.status === 400 && data.code === 'ERR10_04') {
            await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:null,p_outcome:'unavailable',p_evidence:{code:'ERR10_04'} });
          } else if (response.ok && clipProviderId(data.pinpad_request_id)) {
            await clipRpc(this.db, 'pos_clip_attach', { ...this.args(p), p_provider:data.pinpad_request_id });
          }
        } catch { /* Persisted dispatch fence remains; recover only by GET or verified webhook hint. */ }
      }
    }
    return this.status(request, actor);
  }
  private matchesIntent(data: Record<string, unknown>, p: Payment, id: string) {
    return data.pinpad_request_id === id && data.reference === `pos-${p.request_id}`
      && clipCents(data.amount) === clipCents(p.quote.total)
      && (data.serial_number_pos == null || data.serial_number_pos === p.terminal_serial);
  }
  async cancelUnclaimed(request: string, actor: string) {
    return this.status(request,actor,undefined,false,undefined,false,true);
  }

  async status(request: string, actor: string | null, candidate?: string, confirmedBeforeCard = false,
    support?: { admin: string; confirmation: string }, terminalCanceledByStaff = false, requestCancellation = false) {
    let p = await this.read(request, actor);
    if (['completed','failed','prepared'].includes(p.state)) return this.publicState(p);
    if (!p.provider_id && !candidate && !p.hints.length && !terminalCanceledByStaff) return this.publicState(p);
    const lookupId = crypto.randomUUID();
    const leaseArgs = {...this.args(p),p_lookup:lookupId};
    if (!await clipRpc(this.db,'pos_clip_lookup',{...leaseArgs,p_begin:true}))
      return this.publicState(await this.read(request,actor));
    let finishedLookup = false;
    try {
      p = await this.read(request,actor);
      const ids = p.provider_id ? [p.provider_id] : [...new Set([...(candidate ? [candidate] : []),...p.hints])].slice(0,1);
      const result = await this.statusWithLookup(p,ids,lookupId,actor,confirmedBeforeCard,support,false,terminalCanceledByStaff,requestCancellation);
      finishedLookup = true;
      return result;
    } finally {
      if (finishedLookup) await clipRpc(this.db,'pos_clip_lookup',{...leaseArgs,p_begin:false});
    }
  }
  private async statusWithLookup(p: Payment, ids: string[], lookupId: string, actor: string|null, confirmedBeforeCard: boolean,
    support: {admin:string;confirmation:string}|undefined, canceledBeforeDelivery: boolean, terminalCanceledByStaff: boolean, requestCancellation: boolean):
      Promise<ReturnType<ClipGateway['publicState']> & { canCancelUnclaimed?: boolean }> {
    if (['completed','failed','prepared'].includes(p.state)) return this.publicState(p);
    const request = p.request_id;
    let providerSilent = ids.length === 0;
    for (const id of ids) {
      if (!clipProviderId(id)) continue;
      let lookup: Awaited<ReturnType<ClipGateway['requestProvider']>>;
      try { lookup = await this.requestProvider(`payment?pinpadRequestId=${encodeURIComponent(id)}`,'GET',undefined,10_000); }
      catch { providerSilent = true; continue; }
      const { response } = lookup;
      if (!response.ok) {
        providerSilent = [401,403,404,408,429].includes(response.status) || response.status >= 500;
        continue;
      }
      if (!lookup.data || typeof lookup.data !== 'object' || Array.isArray(lookup.data)) continue;
      const data = lookup.data as Record<string, unknown>;
      if (data.pinpad_request_id !== id || data.reference !== `pos-${request}`) continue;
      const detail = data.detail as {pages?:{total_results?:number;total?:number};results?:Record<string,unknown>[]} | undefined;
      const results = detail?.results;
      const paymentEvidence = ['COMPLETED','APPROVED'].includes(String(data.status)) ||
        [data.amount_paid,data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded].some(amount => Number(amount)>0) ||
        (Array.isArray(results) && results.some(transaction =>
          String(transaction?.status).toLowerCase()==='approved' || Number(transaction?.paid_amount)>0 || Number(transaction?.amount_refunded)>0));
      if (paymentEvidence) await clipRpc(this.db,'pos_clip_note_provider_payment',{...this.args(p),p_provider:id});
      try {
        if (!this.matchesIntent(data,p,id)) continue;
        if (data.status === 'PENDING' || data.status === 'IN_PROCESS') {
          if (!p.provider_id) await clipRpc(this.db,'pos_clip_attach',{...this.args(p),p_provider:id});
          p = await this.read(request,actor);
          if (requestCancellation && !paymentEvidence && !p.evidence?.provider_payment_seen
            && p.state === 'pending' && p.provider_id === id && data.status === 'PENDING') {
            let canceled = false;
            try {
              const result = await this.requestProvider(`payment/${encodeURIComponent(id)}`,'DELETE',undefined,10_000);
              canceled = result.response.status === 200 && (result.data as {pinpad_request_id?:unknown}|null)?.pinpad_request_id === id;
            } catch { /* The terminal may have collected it; reconcile the original intent. */ }
            return await this.statusWithLookup(p,[id],lookupId,actor,false,undefined,canceled,false,false);
          }
          return { ...this.publicState(p),canCancelUnclaimed:!paymentEvidence && !p.evidence?.provider_payment_seen && p.state === 'pending' && data.status === 'PENDING' };
        }
        const canceled = data.status === 'CANCELED' || data.status === 'REJECTED';
        // Clip may omit the totals on a cancellation. The complete detail must still establish zero paid.
        const paid = clipCents(canceled ? data.amount_paid ?? 0 : data.amount_paid);
        // Clip can omit the summary tip. Approval still requires one verified transaction with zero tip.
        const tip = clipCents(data.tip_amount ?? (canceled ? 0 : results?.[0]?.tip_amount));
        if (tip !== 0 || (canceled && (paymentEvidence || p.evidence?.provider_payment_seen))) continue;
        if (canceled && (paid !== 0 || clipCents(data.paid_amount ?? 0) !== 0
          || clipCents(data.captured_amount ?? 0) !== 0 || clipCents(data.amount_captured ?? 0) !== 0
          || clipCents(data.amount_refunded ?? 0) !== 0)) continue;
        // Only a provider-authenticated lookup can bind a notification to this order.
        if (!p.provider_id) {
          await clipRpc(this.db, 'pos_clip_attach', { ...this.args(p),p_provider:id });
          p = await this.read(request, actor);
          if (p.state !== 'pending' || p.provider_id !== id) return this.publicState(p);
        }
        const providerError = data.error as {code?:unknown} | undefined;
        const chipRejected = data.status === 'REJECTED' && providerError?.code === chipReadRejection;
        const paused = data.status === 'REJECTED' && providerError?.code === pauseRejection;
        const sparseWithoutPayment = data.detail == null && data.transaction_id == null && data.receipt_no == null
          && data.receipt_number == null
          && (data.is_split_payment_enabled == null || data.is_split_payment_enabled === false)
          && (data.is_retry_enabled == null || data.is_retry_enabled === false);
        const evidence = { reference:data.reference,amount_cents:clipCents(data.amount),paid_cents:paid,tip_cents:tip,
          currency:'MXN',device:p.terminal_serial,status:data.status,transaction:'',
          ...(chipRejected ? {provider_rejection_code:chipReadRejection} : {}) };
        const matchesChipRejection = chipRejected && data.is_split_payment_enabled === false
          && p.state === 'pending' && p.provider_id === id && sparseWithoutPayment;
        if (canceled && Array.isArray(results)
          && detail?.pages?.total_results === results.length
          && (detail.pages.total === 1 || (detail.pages.total === 0 && results.length === 0)) && results.every(r =>
            typeof r.status === 'string' && ['canceled','rejected','declined'].includes(r.status.toLowerCase())
            && clipCents(r.paid_amount) === 0 && clipCents(r.tip_amount ?? 0) === 0 && clipCents(r.amount_refunded ?? 0) === 0)) {
          await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:id,p_outcome:'failed',p_evidence:evidence });
        } else if (matchesChipRejection) {
          // The exact single-payment PinPad rejection reports that it could not read the chip.
          await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence,confirmation_source:'pinpad_single_intent_chip_read_rejection' } });
        } else if (support && canceled && p.state === 'pending' && p.provider_id === id && sparseWithoutPayment) {
          // An authenticated terminal final state plus the matching Clip support confirmation.
          await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence,confirmation_source:'clip_support_confirmed_no_capture',
              confirmation:support.confirmation,resolved_by:support.admin,resolved_at:new Date().toISOString() } });
        } else if ((data.status === 'CANCELED' || paused) && p.provider_id === id && sparseWithoutPayment) {
          // A paused PinPad may report REJECTED before any card was presented.
          const beforeDelivery = data.status === 'CANCELED' && canceledBeforeDelivery;
          if (!confirmedBeforeCard && !beforeDelivery) return this.publicState(p,'canceled_before_card_review');
          await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence, ...(paused ? {provider_rejection_code:pauseRejection} : {}),
              confirmation_source:beforeDelivery ? 'clip_canceled_before_delivery' : 'operator_confirmed_before_card' } });
        } else if (['COMPLETED','APPROVED'].includes(String(data.status)) && paid === clipCents(p.quote.total)
          && Array.isArray(results) && results.length === 1 && detail?.pages?.total_results === 1 && detail?.pages?.total === 1) {
          const transaction = results[0], device = transaction.device as {id?:string} | undefined;
          if (transaction.status !== 'approved' || transaction.currency !== 'MXN' || device?.id !== p.terminal_serial
            || clipCents(transaction.amount) !== paid || clipCents(transaction.paid_amount) !== paid
            || clipCents(transaction.tip_amount) !== 0 || clipCents(transaction.amount_refunded) !== 0 || !uuid.test(String(transaction.transaction_id))) continue;
          await clipRpc(this.db, 'pos_clip_settle', { ...this.args(p),p_provider:id,p_outcome:'completed',p_evidence:{...evidence,transaction:transaction.transaction_id} });
        } else return this.publicState(p, 'review');
        return this.publicState(await this.read(request, actor));
      } catch { /* Unknown or malformed evidence retains the original intent. */ }
    }
    if (terminalCanceledByStaff && actor && providerSilent) {
      await clipRpc(this.db,'pos_clip_confirm_terminal_cancel',{...this.args(p),p_provider:p.provider_id,p_lookup:lookupId});
      return this.publicState(await this.read(request,actor));
    }
    return this.publicState(p, ids.length > 0 ? 'review' : undefined);
  }
}
