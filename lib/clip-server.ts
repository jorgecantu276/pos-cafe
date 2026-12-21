import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from './request-deadline';
import { AccessError } from './user-management';
import { clipSettings } from './clip-config';

type Client = Pick<SupabaseClient, 'rpc'>;
const readinessMessages = {
  terminal_not_active: 'La terminal CLIP no está activa. Abre PinPad en el lector y vuelve a intentar.',
  terminal_status_unavailable: 'No pudimos comprobar la terminal CLIP. Revisa la conexión y vuelve a intentar.',
  terminal_busy: 'La terminal tiene un cobro en curso. Termina o cancela el cobro que aparece en Clip.',
  manual_selected: 'Caja no envió un cobro a PinPad.',
  parked_before_dispatch: 'Caja no envió el cobro a PinPad. Puedes usar el cobro manual.',
  dispatch_deadline: 'Caja no envió el cobro a tiempo. Puedes usar el cobro manual.',
};
type ReadinessFailure = keyof typeof readinessMessages;
type ReaderSnapshot = {state:'active'; validForMs:number; expiresWithReading:boolean} | {state:'terminal_not_active'|'terminal_status_unavailable'|'not_configured'};
const chipReadRejection = 'CD-CHIP-CANNOT-READ';
const pauseRejection = 'TX-CANCELLED-BY-PAUSE';
type Payment = {
  request_id: string; actor_id: string; state: string; terminal_serial: string; provider_id: string | null; provider_transaction?: string | null;
  webhook_key: string; quote: {total:number}; hints: string[]; result: unknown;
  manual_started?: boolean; late_webhook_revision?: number;
  parked_at?: string | null;
  parked_done_at?: string | null;
  cash_collection_started?: boolean;
  manual_reader_released_at?: string | null;
  reader_released_at?: string | null;
  reader_release_status?: string | null;
  evidence?: { preflight_failure?: ReadinessFailure; resolution?: string; provider_payment_seen?: boolean; verified_refund?: unknown; status?: string; provider_rejection_code?: string; late_webhook?: boolean; provider_recheck?: boolean; transaction_paid_cents?: number; loyalty_cents?: number } | null;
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
      const expiryFields = [reader.expired_at, reader.expires_at].filter(value => value != null);
      const expiresAt = expiryFields.length ? Math.min(...expiryFields.map(value => Date.parse(value))) : Infinity;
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
    const manualReaderReleased=Boolean(p.manual_reader_released_at);
    if (p.evidence?.late_webhook && !(p.parked_done_at && p.evidence.verified_refund && !p.result)) return {requestId:p.request_id, state:p.result ? 'completed' : p.cash_collection_started ? 'cash_pending' : p.manual_started ? 'manual_pending' : 'review',manualReaderReleased, ...(p.parked_at ? {parked:true} : {}),
      ...(p.result ? {order:p.result} : {}), message:'Clip notificó una actualización después de cerrar este intento. No vuelvas a cobrar; avisa al responsable.'};
    if (p.parked_done_at && !p.result) return {requestId:p.request_id,state:'retired',manualReaderReleased,...(p.parked_at?{parked:true}:{}),...(p.evidence?.verified_refund?{failureReason:'fully_refunded'}:{}),message:p.evidence?.verified_refund?'Clip confirmó el reembolso completo.':'Este intento ya se cerró. Actualiza los pagos pendientes.'};
    const recoveredSale = p.state === 'failed' && Boolean(p.result);
    const retired = p.state === 'failed' && !p.parked_at && p.evidence?.resolution === 'clip_confirmed_no_capture';
    const canceled = p.state === 'failed' && p.evidence?.status === 'CANCELED';
    const state = recoveredSale ? 'completed' : retired ? 'retired' : p.cash_collection_started ? 'cash_pending' : p.manual_started ? 'manual_pending' : canceled ? 'canceled' : review ?? p.state;
    const preflightFailure = p.evidence?.preflight_failure;
    const chipUnreadable = (state === 'failed' || state === 'manual_pending')
      && p.evidence?.provider_rejection_code === chipReadRejection;
    return { requestId:p.request_id, state, manualReaderReleased,
      ...(p.parked_at ? {parked:true} : {}),
      ...(state === 'completed' ? {order:p.result} : {}),
      ...(chipUnreadable ? {failureReason:'chip_unreadable'} : preflightFailure === 'terminal_busy' ? {failureReason:'terminal_busy'} : {}),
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
      let sendBefore = Date.now() + reader.validForMs;
      const claimArgs = { ...this.args(p), p_terminal:this.config.serial };
      let claim = await clipRpc(this.db, 'pos_clip_claim', claimArgs);
      if (claim?.reason === 'terminal_busy' && typeof claim.parkedRequestId === 'string'
        && uuid.test(claim.parkedRequestId) && claim.parkedRequestId !== request) {
        // Resolve an old reservation on demand, even while the worker is backing off.
        // This lookup never sends a charge. The database still arbitrates the next claim.
        try { await withDeadline(() => this.status(claim.parkedRequestId, null), {timeoutMs:3_000}); }
        catch { /* If the old attempt remains unresolved its reservation still applies. */ }
        const freshReader = await this.terminalReadiness();
        if (freshReader.state === 'active') {
          sendBefore = Date.now() + freshReader.validForMs;
          claim = await clipRpc(this.db, 'pos_clip_claim', claimArgs);
        } else {
          await clipRpc(this.db, 'pos_clip_fail_prepared', {
            ...this.args(p), p_reason:freshReader.state === 'terminal_not_active' ? freshReader.state : 'terminal_status_unavailable',
          });
          return this.status(request, actor);
        }
      }
      if (claim?.claimed === false && claim.reason === 'terminal_busy') {
        await clipRpc(this.db, 'pos_clip_fail_prepared', {...this.args(p),p_reason:'terminal_busy'});
        return this.status(request,actor);
      }
      if (claim?.claimed === true) {
        if (Date.now() >= sendBefore) {
          await clipRpc(this.db, 'pos_clip_settle_checked', {
            ...this.args(p), p_provider:null, p_outcome:'not_sent', p_evidence:{preflight_failure:'dispatch_deadline'},
          });
          return this.status(request, actor);
        }
        try {
          let providerResult: Awaited<ReturnType<ClipGateway['provider']>>;
          try { providerResult = await this.provider('payment', 'POST', body); }
          finally {
            // A local completion is not proof of Clip's result. If this marker
            // cannot be saved, same-reader manual mode stays unavailable.
            const finish=()=>clipRpc(this.db,'pos_clip_finish_local_dispatch',this.args(p)).catch(()=>false);
            const marker=finish();
            // A retry is safe because the marker is idempotent and records only
            // local POST completion. Neither attempt can initiate a charge.
            const saved=await withDeadline(()=>marker,{timeoutMs:500}).catch(()=>false);
            if (saved!==true) void finish();
          }
          const { response, data } = providerResult;
          if (response.status === 400 && data.code === 'ERR10_04') {
            await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:null,p_outcome:'unavailable',p_evidence:{code:'ERR10_04'} });
          } else if (response.ok && clipProviderId(data.pinpad_request_id)) {
            await clipRpc(this.db, 'pos_clip_attach', { ...this.args(p), p_provider:data.pinpad_request_id });
          }
        } catch { /* Persisted dispatch fence remains; recover only by GET or verified webhook hint. */ }
      }
    }
    return this.status(request, actor);
  }
  private matchesIntent(data: Record<string, unknown>, p: Payment, id: string) {
    const detail = data.detail as {results?:Record<string,unknown>[]} | undefined;
    const results = detail?.results;
    return data.pinpad_request_id === id && data.reference === `pos-${p.request_id}`
      && clipCents(data.amount) === clipCents(p.quote.total)
      && (data.serial_number_pos == null || data.serial_number_pos === p.terminal_serial)
      && (!Array.isArray(results) || results.every(row => {
        const serial = (row?.device as {id?:unknown}|undefined)?.id;
        const intent = (row?.metadata as {pinpad_request_id?:unknown}|undefined)?.pinpad_request_id;
        return row && (serial == null || serial === p.terminal_serial) && (intent == null || intent === id);
      }));
  }
  private approvedEvidence(data:Record<string,unknown>,p:Payment,id:string) {
    const detail=data.detail as {pages?:{total_results?:number;total?:number};results?:Record<string,unknown>[]} | undefined;
    const results=detail?.results;
    if (!this.matchesIntent(data,p,id) || !['COMPLETED','APPROVED'].includes(String(data.status))
      || !Array.isArray(results) || results.length!==1 || detail?.pages?.total_results!==1 || detail.pages.total!==1) return null;
    const transaction=results[0], device=transaction.device as {id?:string}|undefined;
    const paid=clipCents(data.amount_paid), tip=clipCents(data.tip_amount ?? transaction.tip_amount);
    if (paid!==clipCents(p.quote.total) || tip!==0 || clipCents(data.amount_refunded ?? 0)!==0
      || [data.paid_amount,data.captured_amount,data.amount_captured].some(value=>value!=null && clipCents(value)!==paid)) return null;
    const loyalty=(transaction.payment_method as {card?:{loyalty?:{apply?:unknown;spent_points?:unknown;amount?:unknown}}}|undefined)?.card?.loyalty;
    const transactionPaid=clipCents(transaction.paid_amount);
    const pointsAmount=transactionPaid!==paid && loyalty?.apply==='true' && typeof loyalty.spent_points==='number'
      && Number.isSafeInteger(loyalty.spent_points) && loyalty.spent_points>0 ? clipCents(loyalty.amount) : 0;
    const paidWithPoints=transactionPaid>0 && pointsAmount>0 && transactionPaid+pointsAmount===paid;
    if ((transactionPaid===paid && loyalty!=null && ((loyalty.apply!=='false' && loyalty.apply!==false)
      || (loyalty.amount!=null && clipCents(loyalty.amount)!==0) || (loyalty.spent_points!=null && loyalty.spent_points!==0)))
      || [transaction.amount_paid,transaction.captured_amount,transaction.amount_captured].some(value=>value!=null && clipCents(value)!==transactionPaid)
      || transaction.status!=='approved' || transaction.currency!=='MXN' || device?.id!==p.terminal_serial
      || clipCents(transaction.amount)!==paid || (transactionPaid!==paid && !paidWithPoints)
      || clipCents(transaction.tip_amount)!==0 || clipCents(transaction.amount_refunded)!==0 || !uuid.test(String(transaction.transaction_id))) return null;
    return {reference:data.reference,amount_cents:clipCents(data.amount),paid_cents:paid,tip_cents:tip,
      currency:'MXN',device:p.terminal_serial,status:data.status,transaction:transaction.transaction_id,
      webhook_revision:p.late_webhook_revision ?? 0,...(paidWithPoints ? {transaction_paid_cents:transactionPaid,loyalty_cents:pointsAmount} : {})};
  }
  async cancelUnclaimed(request: string, actor: string) {
    return this.status(request,actor,undefined,false,undefined,false,true);
  }

  private fullRefundEvidence(p:Payment,id:string,data:Record<string,unknown>) {
      const detail = data.detail as {pages?:{total_results?:number;total?:number};results?:Record<string,unknown>[]} | undefined;
      const results=detail?.results;
      if (this.matchesIntent(data,p,id)
        && detail?.pages?.total===1 && detail.pages.total_results===1 && results?.length===1) {
        const tx=results[0], expected=clipCents(p.quote.total);
        const device=(tx.device as {id?:unknown}|undefined)?.id;
        const loyalty=(tx.payment_method as {card?:{loyalty?:{apply?:unknown;amount?:unknown;spent_points?:unknown}}}|undefined)?.card?.loyalty;
        const declaredRefund = device===p.terminal_serial
          && ['COMPLETED','APPROVED','REFUNDED'].includes(String(data.status))
          && ['approved','refunded'].includes(String(tx.status))
          && clipCents(data.amount_paid)===expected;
        // Clip reports a chip reversal with a zero net payment at the PinPad
        // level. Its transaction can omit the device, but must bind to this
        // exact PinPad request and include the completed reversal.
        const refund = Array.isArray(tx.refunds) && tx.refunds.length===1 ? tx.refunds[0] : null;
        const chipReversal = data.status==='REJECTED' && tx.status==='refunded'
          && (tx.status_detail as {code?:unknown}|undefined)?.code==='RE-REF02'
          && (tx.metadata as {pinpad_request_id?:unknown}|undefined)?.pinpad_request_id===id
          && (tx.device==null || device===p.terminal_serial)
          && (data.is_split_payment_enabled==null || data.is_split_payment_enabled===false)
          && (data.is_retry_enabled==null || data.is_retry_enabled===false)
          && clipCents(data.amount_paid)===0
          && refund?.type==='total' && refund.status==='refunded' && refund.reversal_initiator==='CD'
          && clipCents(refund.amount)===expected;
        if (expected>0 && p.terminal_serial && tx.currency==='MXN'
          && (declaredRefund || chipReversal) && clipCents(tx.paid_amount)===expected
          && [data.paid_amount,data.captured_amount,data.amount_captured,tx.amount_paid,tx.captured_amount,tx.amount_captured]
            .every(value=>value==null || clipCents(value)===expected)
          && (data.tip_amount==null || clipCents(data.tip_amount)===0)
          && (loyalty==null || ((loyalty.apply==='false'||loyalty.apply===false||(chipReversal&&loyalty.apply==='not_allowed'))
            && (loyalty.amount==null || clipCents(loyalty.amount)===0) && (loyalty.spent_points==null || loyalty.spent_points===0)))
          && uuid.test(String(tx.transaction_id)) && clipCents(tx.amount)===expected
          && clipCents(tx.amount_refunded)===expected && clipCents(tx.tip_amount)===0
          && (data.amount_refunded==null || clipCents(data.amount_refunded)===expected)) {
          return {reference:data.reference,device:p.terminal_serial,currency:tx.currency,transaction:tx.transaction_id,refunded_cents:expected,
            ...(chipReversal ? {provider_reversal_code:'RE-REF02'} : {})};
        }
      }
      return null;
  }

  async reviewLateNotification(request: string, admin: string|null) {
    const p = await this.read(request, null);
    if (!(p.evidence?.late_webhook || p.evidence?.provider_recheck) || !['failed','completed'].includes(p.state) || !Number.isSafeInteger(p.late_webhook_revision))
      throw new AccessError('El aviso requiere conciliación del responsable con Clip. No vuelvas a cobrar.',409);
    const id = p.provider_id ?? (p.hints.length === 1 ? p.hints[0] : null);
    if (!id || !clipProviderId(id)) throw new AccessError('No se identificó el intento de Clip. Solicita ayuda a Clip.',409);
    try {
      const {response,data} = await this.provider(`payment?pinpadRequestId=${encodeURIComponent(id)}`);
      const detail = data.detail as {pages?:{total_results?:number;total?:number};results?:Record<string,unknown>[]} | undefined;
      const results = detail?.results;
      const refund=response.ok && p.state==='failed' ? this.fullRefundEvidence(p,id,data) : null;
      if (refund && await clipRpc(this.db,'pos_clip_record_verified_refund',{p_request:request,p_provider:id,
        p_revision:p.late_webhook_revision,p_admin:admin,p_evidence:refund})) return {message:'Clip confirmó el reembolso completo.'};
      if (p.state==='failed' && response.ok && ['COMPLETED','APPROVED'].includes(String(data.status))) {
        const evidence=this.approvedEvidence(data,p,id);
        if (!evidence) throw Error('Unconfirmed');
        const recovered=await clipRpc(this.db,'pos_clip_recover_failed_approval',{p_request:request,p_provider:id,
          p_revision:p.late_webhook_revision,p_evidence:evidence,p_admin:admin});
        if (recovered==='duplicate_review') return {message:'Clip confirmó un cobro que requiere revisión.'};
        if (recovered!=='saved') throw Error('Requires review');
        return {message:'Clip confirmó el pago original y Caja guardó la venta.'};
      }
      if (p.state === 'completed') {
        const tx = Array.isArray(results) && results.length === 1 ? results[0] : undefined;
        const device = tx?.device as {id?:unknown} | undefined;
        const loyalty = (tx?.payment_method as {card?:{loyalty?:{apply?:unknown;amount?:unknown;spent_points?:unknown}}} | undefined)?.card?.loyalty;
        const recordedCardAmount = p.evidence.transaction_paid_cents ?? clipCents(p.quote.total);
        if (!response.ok || !this.matchesIntent(data,p,id) || !['COMPLETED','APPROVED'].includes(String(data.status))
          || clipCents(data.amount_paid) !== clipCents(p.quote.total) || !tx || detail?.pages?.total !== 1 || detail.pages.total_results !== 1
          || clipCents(data.tip_amount ?? 0) !== 0 || clipCents(data.amount_refunded ?? 0) !== 0
          || tx.status !== 'approved' || tx.currency !== 'MXN' || device?.id !== p.terminal_serial
          || !p.provider_transaction || tx.transaction_id !== p.provider_transaction
          || clipCents(tx.amount) !== clipCents(p.quote.total) || clipCents(tx.paid_amount) !== recordedCardAmount
          || clipCents(tx.tip_amount) !== 0 || clipCents(tx.amount_refunded) !== 0
          || [tx.amount_paid,tx.captured_amount,tx.amount_captured].some(value => value != null && clipCents(value) !== recordedCardAmount)
          || (p.evidence.loyalty_cents != null && (loyalty?.apply !== 'true' || clipCents(loyalty.amount) !== p.evidence.loyalty_cents
            || typeof loyalty.spent_points !== 'number' || !Number.isSafeInteger(loyalty.spent_points) || loyalty.spent_points <= 0))
          || (p.evidence.loyalty_cents == null && loyalty != null && ((loyalty.apply !== 'false' && loyalty.apply !== false)
            || (loyalty.amount != null && clipCents(loyalty.amount) !== 0) || (loyalty.spent_points != null && loyalty.spent_points !== 0))))
          throw Error('Changed');
        const cleared = await clipRpc(this.db,'pos_clip_clear_completed_update',{p_request:request,p_provider:id,
          p_transaction:p.provider_transaction,p_revision:p.late_webhook_revision,p_admin:admin});
        if (!cleared) throw Error('Changed');
        return {message:'Clip confirmó la misma venta. El aviso quedó revisado.'};
      }
      if (!response.ok || !this.matchesIntent(data,p,id) || data.serial_number_pos !== p.terminal_serial || !['CANCELED','REJECTED'].includes(String(data.status))
        || data.transaction_id != null || data.receipt_no != null || data.receipt_number != null
        || data.is_split_payment_enabled === true || data.is_retry_enabled === true
        || [data.amount_paid,data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded,data.tip_amount]
          .some(value => clipCents(value ?? 0) !== 0)
        || !Array.isArray(results) || detail?.pages?.total_results !== results.length
        || !(detail.pages.total === 1 || (detail.pages.total === 0 && results.length === 0))
        || !results.every(r => typeof r.status === 'string' && ['canceled','rejected','declined'].includes(r.status.toLowerCase())
          && clipCents(r.paid_amount) === 0 && [r.amount_paid,r.captured_amount,r.amount_captured,r.tip_amount,r.amount_refunded]
            .every(value => clipCents(value ?? 0) === 0)))
        throw Error('Unconfirmed');
      const cleared = await clipRpc(this.db,'pos_clip_clear_late_webhook',{p_request:request,p_provider:id,p_revision:p.late_webhook_revision,p_admin:admin});
      if (!cleared) throw Error('Changed');
      return {message:'Clip confirmó que ese intento terminó sin cargo. El aviso quedó revisado.'};
    } catch { throw new AccessError('No se pudo confirmar el estado de este pago con Clip, o llegó otra actualización. No vuelvas a cobrar; concilia con Clip.',409); }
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
    const webhookRevision = p.late_webhook_revision ?? 0;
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
          String(transaction?.status).toLowerCase()==='approved' || [transaction?.paid_amount,transaction?.amount_paid,
            transaction?.captured_amount,transaction?.amount_captured,transaction?.amount_refunded].some(amount=>Number(amount)>0)));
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
        const refund=this.fullRefundEvidence(p,id,data);
        if (refund) {
          if (!p.provider_id) await clipRpc(this.db,'pos_clip_attach',{...this.args(p),p_provider:id});
          if (await clipRpc(this.db,'pos_clip_settle_active_refund',{
            p_request:request,p_provider:id,p_revision:webhookRevision,p_evidence:refund,
          })) return this.publicState(await this.read(request,actor));
          return this.publicState(p,'review');
        }
        const canceled = data.status === 'CANCELED' || data.status === 'REJECTED';
        const finalStatus = canceled || data.status === 'APPROVED' || data.status === 'COMPLETED';
        const providerError = data.error as {code?:unknown} | undefined;
        const chipRejected = data.status === 'REJECTED' && providerError?.code === chipReadRejection;
        const paused = data.status === 'REJECTED' && providerError?.code === pauseRejection;
        const sparseWithoutPayment = data.detail == null && data.transaction_id == null && data.receipt_no == null
          && data.receipt_number == null
          && (data.is_split_payment_enabled == null || data.is_split_payment_enabled === false)
          && (data.is_retry_enabled == null || data.is_retry_enabled === false);
        const resultSerials = Array.isArray(results) ? results.map(row => (row?.device as {id?:unknown}|undefined)?.id) : [];
        const serialVerified = data.serial_number_pos === p.terminal_serial
          || (data.serial_number_pos == null && resultSerials.length > 0 && resultSerials.every(serial => serial === p.terminal_serial));
        // Some authenticated final responses omit the reader serial and device.
        // A complete detail linked to the stored PinPad request can release its
        // reservation while the financial outcome remains under review.
        const linkedDetail = data.serial_number_pos == null && p.provider_id === id
          && detail?.pages?.total === 1 && results && results.length > 0
          && detail.pages.total_results === results.length
          && results.every((row,index) => (row?.metadata as {pinpad_request_id?:unknown}|undefined)?.pinpad_request_id === id
            && (resultSerials[index] === p.terminal_serial || row.device == null));
        const linkedSparseEnd = p.parked_at && !p.reader_released_at && data.serial_number_pos == null
          && p.provider_id === id && (data.status === 'CANCELED' || paused)
          && sparseWithoutPayment && !paymentEvidence && !p.evidence?.provider_payment_seen
          && [data.amount_paid,data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded,data.tip_amount]
            .every(value => clipCents(value ?? 0) === 0);
        if (p.parked_at && !p.reader_released_at && finalStatus && (serialVerified || linkedDetail || linkedSparseEnd)) {
            if (!p.provider_id) {
              await clipRpc(this.db,'pos_clip_attach',{...this.args(p),p_provider:id});
              p = await this.read(request,actor);
              if (p.state !== 'pending' || p.provider_id !== id) return this.publicState(p);
            }
            await clipRpc(this.db,'pos_clip_release_reader',{...this.args(p),p_provider:id,p_serial:p.terminal_serial,
              p_status:data.status,p_revision:webhookRevision});
        }
        // Clip may omit the totals on a cancellation. The complete detail must still establish zero paid.
        const paid = clipCents(canceled ? data.amount_paid ?? 0 : data.amount_paid);
        // Clip can omit the summary tip. Approval still requires one verified transaction with zero tip.
        const tip = clipCents(data.tip_amount ?? (canceled ? 0 : results?.[0]?.tip_amount));
        // A manager can file Clip support's explicit no-capture confirmation
        // for the conflicting rejected-detail case. Keep the disagreement in
        // the journal, and reject any independent capture/refund evidence.
        const rejectedDetail = results?.[0];
        if (support && data.status === 'REJECTED' && data.amount_paid != null && paid === 0 && tip === 0
          && p.parked_at && serialVerified && p.provider_id === id
          && !['APPROVED','COMPLETED'].includes(p.reader_release_status ?? '')
          && data.transaction_id == null && data.receipt_no == null && data.receipt_number == null
          && data.is_split_payment_enabled !== true && data.is_retry_enabled !== true
          && detail?.pages?.total === 1 && detail.pages.total_results === 1 && results?.length === 1
          && rejectedDetail?.status === 'rejected' && (rejectedDetail.currency == null || rejectedDetail.currency === 'MXN')
          && (rejectedDetail.device as {id?:unknown}|undefined)?.id === p.terminal_serial
          && clipCents(rejectedDetail.paid_amount) === clipCents(p.quote.total)
          && [data.paid_amount,data.captured_amount,data.amount_captured,data.amount_refunded,
            rejectedDetail.amount_paid,rejectedDetail.captured_amount,rejectedDetail.amount_captured,
            rejectedDetail.amount_refunded,rejectedDetail.tip_amount].every(value => clipCents(value ?? 0) === 0)) {
          await clipRpc(this.db,'pos_clip_settle_checked',{...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{reference:data.reference,device:p.terminal_serial,amount_cents:clipCents(p.quote.total),paid_cents:0,
              tip_cents:0,currency:'MXN',status:'REJECTED',webhook_revision:webhookRevision,detail_paid_amount_cents:clipCents(rejectedDetail.paid_amount),
              confirmation_source:'clip_support_confirmed_no_capture',confirmation:support.confirmation,resolved_by:support.admin,
              resolved_at:new Date().toISOString()}});
          return this.publicState(await this.read(request,actor));
        }
        if (tip !== 0 || (canceled && (paymentEvidence || p.evidence?.provider_payment_seen))) continue;
        if (canceled && (data.transaction_id != null || data.receipt_no != null || data.receipt_number != null
          || data.is_split_payment_enabled === true || data.is_retry_enabled === true
          || paid !== 0 || clipCents(data.paid_amount ?? 0) !== 0
          || clipCents(data.captured_amount ?? 0) !== 0 || clipCents(data.amount_captured ?? 0) !== 0
          || clipCents(data.amount_refunded ?? 0) !== 0)) continue;
        // Only a provider-authenticated lookup can bind a notification to this order.
        if (!p.provider_id) {
          await clipRpc(this.db, 'pos_clip_attach', { ...this.args(p),p_provider:id });
          p = await this.read(request, actor);
          if (p.state !== 'pending' || p.provider_id !== id) return this.publicState(p);
        }
        const evidence = { reference:data.reference,amount_cents:clipCents(data.amount),paid_cents:paid,tip_cents:tip,
          currency:'MXN',device:p.terminal_serial,status:data.status,transaction:'',webhook_revision:webhookRevision,
          ...(chipRejected ? {provider_rejection_code:chipReadRejection} : {}) };
        const matchesChipRejection = chipRejected && data.is_split_payment_enabled === false
          && p.state === 'pending' && p.provider_id === id && sparseWithoutPayment;
        if (canceled && Array.isArray(results)
          && detail?.pages?.total_results === results.length
          && (detail.pages.total === 1 || (detail.pages.total === 0 && results.length === 0)) && results.every(r =>
            typeof r.status === 'string' && ['canceled','rejected','declined'].includes(r.status.toLowerCase())
            && clipCents(r.paid_amount) === 0 && [r.amount_paid,r.captured_amount,r.amount_captured,r.tip_amount,r.amount_refunded]
              .every(value => clipCents(value ?? 0) === 0))) {
          await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:id,p_outcome:'failed',p_evidence:evidence });
        } else if (matchesChipRejection) {
          // The exact single-payment PinPad rejection reports that it could not read the chip.
          await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence,confirmation_source:'pinpad_single_intent_chip_read_rejection' } });
        } else if (support && canceled && p.state === 'pending' && p.provider_id === id && sparseWithoutPayment) {
          // An authenticated terminal final state plus the matching Clip support confirmation.
          await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence,confirmation_source:'clip_support_confirmed_no_capture',
              confirmation:support.confirmation,resolved_by:support.admin,resolved_at:new Date().toISOString() } });
        } else if ((data.status === 'CANCELED' || paused) && p.provider_id === id && sparseWithoutPayment) {
          // A paused PinPad may report REJECTED before any card was presented.
          const beforeDelivery = data.status === 'CANCELED' && canceledBeforeDelivery;
          if (!confirmedBeforeCard && !beforeDelivery) return this.publicState(p,'canceled_before_card_review');
          await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{ ...evidence, ...(paused ? {provider_rejection_code:pauseRejection} : {}),
              confirmation_source:beforeDelivery ? 'clip_canceled_before_delivery' : 'operator_confirmed_before_card' } });
        } else if (['COMPLETED','APPROVED'].includes(String(data.status)) && paid === clipCents(p.quote.total)
          && Array.isArray(results) && results.length === 1 && detail?.pages?.total_results === 1 && detail?.pages?.total === 1) {
          const approved=this.approvedEvidence(data,p,id);
          if (!approved) continue;
          await clipRpc(this.db, 'pos_clip_settle_checked', { ...this.args(p),p_provider:id,p_outcome:'completed',p_evidence:{...approved,webhook_revision:webhookRevision} });
        } else return this.publicState(p, 'review');
        return this.publicState(await this.read(request, actor));
      } catch { /* Unknown or malformed evidence retains the original intent. */ }
    }
    if (terminalCanceledByStaff && actor && providerSilent) {
      await clipRpc(this.db,'pos_clip_confirm_terminal_cancel_checked',{
        ...this.args(p),p_provider:p.provider_id,p_lookup:lookupId,p_revision:webhookRevision,
      });
      return this.publicState(await this.read(request,actor));
    }
    return this.publicState(p, ids.length > 0 ? 'review' : undefined);
  }
}
