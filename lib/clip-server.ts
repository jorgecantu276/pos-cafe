import type { SupabaseClient } from '@supabase/supabase-js';
import { withDeadline } from './request-deadline';
import { AccessError } from './user-management';
import { clipSettings } from './clip-config';
import { classifyClipProviderEvidence, clipCents, type ClipProviderEvidence } from './clip-provider-evidence';

export { clipCents } from './clip-provider-evidence';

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
  provider_observation?: {outcome:'approved'|'no_charge'|'reversed'|'pending'|'review';reason:string;paymentSeen:boolean;readerEnded:boolean;observedRevision:number;observedAt:string;status:string|null}|null;
  provider_settlement_evidence?: Record<string,unknown>|null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class ClipNotSent extends AccessError {
  constructor() { super('El pedido cambió o contiene datos inválidos. Revisa el pedido antes de enviar a CLIP.',409); }
}
export const clipProviderId = (value: unknown): value is string => typeof value === 'string' && /^pinpad-[A-Za-z0-9-]{8,100}$/.test(value);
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
    const activeObservation = ['pending','dispatching','review'].includes(state) ? p.provider_observation : null;
    const providerApproved = activeObservation?.outcome === 'approved' || (Boolean(activeObservation) && Boolean(p.provider_settlement_evidence));
    const providerPaymentSeen = activeObservation?.paymentSeen === true || (['pending','dispatching','review'].includes(state) && p.evidence?.provider_payment_seen === true);
    const chipUnreadable = (state === 'failed' || state === 'manual_pending')
      && p.evidence?.provider_rejection_code === chipReadRejection;
    return { requestId:p.request_id, state, manualReaderReleased,
      ...(p.parked_at ? {parked:true} : {}),
      ...(state === 'completed' ? {order:p.result} : {}),
      ...(providerPaymentSeen ? {providerPaymentSeen:true} : {}),
      ...(providerApproved ? {providerApproved:true} : {}),
      ...(activeObservation ? {providerReviewReason:activeObservation.reason,readerEnded:activeObservation.readerEnded} : {}),
      ...(chipUnreadable ? {failureReason:'chip_unreadable'} : preflightFailure === 'terminal_busy' ? {failureReason:'terminal_busy'} : {}),
      message: recoveredSale ? 'Pago registrado. Venta guardada.' :
        state === 'retired' ? 'El responsable confirmó con Clip que este intento no cobró.' :
        state === 'canceled' ? 'Pago cancelado sin cargo. Puedes volver al pedido.' :
        state === 'canceled_before_card_review' ? 'Clip reportó la cancelación. Confirma si cancelaste antes de pasar la tarjeta.' :
        state === 'manual_pending' ? 'Comprueba el comprobante en la terminal antes de registrar el pago manual.' :
        state === 'completed' ? 'Pago aprobado. Venta guardada.' :
        providerApproved ? 'Clip confirmó el cobro. Caja está guardando la venta. No vuelvas a cobrar.' :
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
  private classify(p: Payment, id: string, data: unknown): ClipProviderEvidence {
    return classifyClipProviderEvidence(data, {
      requestId:p.request_id,providerId:id,storedProviderId:p.provider_id,terminalSerial:p.terminal_serial,
      expectedCents:clipCents(p.quote.total),webhookRevision:p.late_webhook_revision ?? 0,
      providerPaymentSeen:p.evidence?.provider_payment_seen,
    });
  }
  private async persistObservation(p: Payment, id: string, observation: ClipProviderEvidence) {
    const outcome = observation.kind==='approved' ? 'approved' : observation.kind==='refunded' ? 'reversed'
      : observation.kind==='pending' ? 'pending'
      : observation.kind==='canceled' && (observation.proof==='complete_zero_detail'||observation.proof==='sparse_chip') ? 'no_charge' : 'review';
    // A narrow, normalized observation is durable before either settlement or
    // reader release. A later worker may use the same request, but cannot turn
    // an unsupported response into a new charge or financial conclusion.
    const facts = {
      reference:`pos-${p.request_id}`,identity_verified:observation.matchesIntent,reference_matched:observation.referenceMatched,
      payment_seen:observation.paymentEvidence,reader_ended:observation.readerEnded,
      ...(observation.readerProof ? {proof_kind:observation.readerProof} : {}),
      ...(observation.matchesIntent ? {amount_cents:clipCents(p.quote.total),device:p.terminal_serial} : {}),
      ...(observation.kind==='approved' ? {currency:'MXN',paid_cents:observation.evidence.paid_cents,tip_cents:0,
        transaction:observation.evidence.transaction,...(observation.loyaltyCents>0 ? {transaction_paid_cents:observation.cardCents,loyalty_cents:observation.loyaltyCents} : {})} : {}),
      ...(observation.kind==='refunded' ? {currency:'MXN',refunded_cents:observation.evidence.refunded_cents,transaction:observation.evidence.transaction,
        ...(observation.evidence.provider_reversal_code ? {provider_reversal_code:observation.evidence.provider_reversal_code} : {})} : {}),
      ...(observation.kind==='canceled' ? {financial_proof:observation.proof,currency:'MXN',paid_cents:0,tip_cents:0} : {}),
    };
    const saved=await clipRpc(this.db,'pos_clip_record_observation',{
      ...this.args(p),p_provider:id,p_serial:p.terminal_serial,p_status:observation.status,
      p_revision:p.late_webhook_revision??0,p_outcome:outcome,p_reason:observation.reason,p_observation:facts,
    });
    if (saved!==true) throw Error('Provider observation changed');
  }
  async cancelUnclaimed(request: string, actor: string) {
    return this.status(request,actor,undefined,false,undefined,false,true);
  }
  private async retryObservedApproval(p: Payment, id: string, actor: string|null) {
    if (p.provider_id!==id || !p.provider_settlement_evidence || p.manual_started || p.cash_collection_started) return null;
    // The database rechecks the latest immutable approval, revision, provider
    // and collection state under the settlement locks. A JavaScript snapshot
    // alone is not sufficient to replay a financial transition.
    try {
      const receipt=await clipRpc(this.db,'pos_clip_replay_approved_observation',{
        ...this.args(p),p_provider:id,p_revision:p.late_webhook_revision??0,
      });
      return receipt ? this.publicState(await this.read(p.request_id,actor)) : null;
    } catch { return null; }
  }
  private async recordUnavailable(p: Payment,id:string,reason:'provider_unavailable'|'provider_http_error') {
    if (p.provider_id!==id) return;
    try {
      await clipRpc(this.db,'pos_clip_record_observation',{
        ...this.args(p),p_provider:id,p_serial:p.terminal_serial,p_status:null,p_revision:p.late_webhook_revision??0,
        p_outcome:'review',p_reason:reason,p_observation:{reference:`pos-${p.request_id}`,identity_verified:false,
          reference_matched:false,payment_seen:false,reader_ended:false},
      });
    } catch { /* No transport failure can authorize a financial change. */ }
  }
  async reviewLateNotification(request: string, admin: string|null) {
    const p = await this.read(request, null);
    if (!(p.evidence?.late_webhook || p.evidence?.provider_recheck) || !['failed','completed'].includes(p.state) || !Number.isSafeInteger(p.late_webhook_revision))
      throw new AccessError('El aviso requiere conciliación del responsable con Clip. No vuelvas a cobrar.',409);
    const id = p.provider_id ?? (p.hints.length === 1 ? p.hints[0] : null);
    if (!id || !clipProviderId(id)) throw new AccessError('No se identificó el intento de Clip. Solicita ayuda a Clip.',409);
    try {
      let lookup: Awaited<ReturnType<ClipGateway['requestProvider']>>;
      try { lookup=await this.requestProvider(`payment?pinpadRequestId=${encodeURIComponent(id)}`,'GET',undefined,10_000); }
      catch { await this.recordUnavailable(p,id,'provider_unavailable'); throw Error('Unconfirmed'); }
      const {response,data}=lookup;
      if (!response.ok) {
        await this.recordUnavailable(p,id,([408,429].includes(response.status)||response.status>=500)?'provider_unavailable':'provider_http_error');
        throw Error('Unconfirmed');
      }
      const observation=this.classify(p,id,data);
      if (observation.referenceMatched || p.provider_id===id) await this.persistObservation(p,id,observation);
      if (p.state==='failed' && observation.kind==='refunded'
        && await clipRpc(this.db,'pos_clip_record_verified_refund',{p_request:request,p_provider:id,
          p_revision:p.late_webhook_revision,p_admin:admin,p_evidence:observation.evidence})) return {message:'Clip confirmó el reembolso completo.'};
      if (p.state==='failed' && observation.kind==='approved') {
        const recovered=await clipRpc(this.db,'pos_clip_recover_failed_approval',{p_request:request,p_provider:id,
          p_revision:p.late_webhook_revision,p_evidence:observation.evidence,p_admin:admin});
        if (recovered==='duplicate_review') return {message:'Clip confirmó un cobro que requiere revisión.'};
        if (recovered!=='saved') throw Error('Requires review');
        return {message:'Clip confirmó el pago original y Caja guardó la venta.'};
      }
      if (p.state==='completed') {
        if (observation.kind!=='approved' || !p.provider_transaction || observation.evidence.transaction!==p.provider_transaction
          || observation.cardCents!==(p.evidence.transaction_paid_cents??clipCents(p.quote.total))
          || observation.loyaltyCents!==(p.evidence.loyalty_cents??0)) throw Error('Changed');
        const cleared = await clipRpc(this.db,'pos_clip_clear_completed_update',{p_request:request,p_provider:id,
          p_transaction:p.provider_transaction,p_revision:p.late_webhook_revision,p_admin:admin});
        if (!cleared) throw Error('Changed');
        return {message:'Clip confirmó la misma venta. El aviso quedó revisado.'};
      }
      if (!observation.lateNoChargeEligible) throw Error('Unconfirmed');
      const cleared = await clipRpc(this.db,'pos_clip_clear_late_webhook',{p_request:request,p_provider:id,
        p_revision:p.late_webhook_revision,p_admin:admin});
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
    const canReplay=!confirmedBeforeCard && !support && !canceledBeforeDelivery && !terminalCanceledByStaff && !requestCancellation;
    let providerSilent = ids.length === 0;
    for (const id of ids) {
      if (!clipProviderId(id)) continue;
      let lookup: Awaited<ReturnType<ClipGateway['requestProvider']>>;
      try { lookup = await this.requestProvider(`payment?pinpadRequestId=${encodeURIComponent(id)}`,'GET',undefined,10_000); }
      catch {
        providerSilent = true;
        if (canReplay && this.config.tokenReady) {
          const replayed=await this.retryObservedApproval(p,id,actor);
          if (replayed) return replayed;
        }
        await this.recordUnavailable(p,id,'provider_unavailable');
        continue;
      }
      if (!lookup.response.ok) {
        providerSilent = [401,403,404,408,429].includes(lookup.response.status) || lookup.response.status >= 500;
        if (canReplay && ([408,429].includes(lookup.response.status)||lookup.response.status>=500)) {
          const replayed=await this.retryObservedApproval(p,id,actor);
          if (replayed) return replayed;
        }
        await this.recordUnavailable(p,id,([408,429].includes(lookup.response.status)||lookup.response.status>=500)?'provider_unavailable':'provider_http_error');
        continue;
      }
      try {
        const observed=this.classify(p,id,lookup.data);
        // The old request remains authoritative even when the provider cannot
        // give a complete financial proof. Only the authenticated correlated
        // observation can attach a new provider ID.
        if (observed.matchesIntent && !p.provider_id) {
          await clipRpc(this.db,'pos_clip_attach',{...this.args(p),p_provider:id});
          p=await this.read(request,actor);
          if (p.state!=='pending' || p.provider_id!==id || (p.late_webhook_revision??0)!==webhookRevision) return this.publicState(p,'review');
        }
        if (!p.provider_id && observed.referenceMatched && observed.paymentEvidence)
          await clipRpc(this.db,'pos_clip_note_provider_payment',{...this.args(p),p_provider:id});
        if (observed.referenceMatched || p.provider_id===id) {
          await this.persistObservation(p,id,observed);
          p=await this.read(request,actor);
          if (['completed','failed'].includes(p.state)) return this.publicState(p);
          if ((p.late_webhook_revision??0)!==webhookRevision) return this.publicState(p,'review');
        }
        if (!observed.matchesIntent) continue;
        if (observed.kind==='pending') {
          const canCancelUnclaimed=!observed.paymentEvidence && !p.evidence?.provider_payment_seen
            && p.state==='pending' && p.provider_id===id && observed.status==='PENDING';
          if (requestCancellation && canCancelUnclaimed) {
            let canceled = false;
            try {
              const response = await this.requestProvider(`payment/${encodeURIComponent(id)}`,'DELETE',undefined,10_000);
              canceled=response.response.status===200 && (response.data as {pinpad_request_id?:unknown}|null)?.pinpad_request_id===id;
            } catch { /* The terminal may have collected it; reconcile the original intent. */ }
            return await this.statusWithLookup(p,[id],lookupId,actor,false,undefined,canceled,false,false);
          }
          return {...this.publicState(p,observed.paymentEvidence?'review':undefined),canCancelUnclaimed};
        }
        if (observed.kind==='refunded') {
          if (await clipRpc(this.db,'pos_clip_settle_active_refund',{
            p_request:request,p_provider:id,p_revision:webhookRevision,p_evidence:observed.evidence,
          })) return this.publicState(await this.read(request,actor));
          return this.publicState(p,'review');
        }
        if (observed.kind==='approved') {
          if (p.manual_started || p.cash_collection_started) {
            // The original provider capture and separate collection now need
            // explicit reconciliation; never auto-record another sale.
            return this.publicState(p,'review');
          }
          return await this.retryObservedApproval(p,id,actor) ?? this.publicState(await this.read(request,actor),'review');
        }
        // An explicit support decision may close a conflicting rejected detail
        // only under the existing parked-attempt and no-capture fences.
        if (observed.kind==='conflicting' && observed.noCaptureSupportEvidence && support && p.parked_at
          && observed.serialVerified && p.provider_id===id && !['APPROVED','COMPLETED'].includes(p.reader_release_status??'')) {
          await clipRpc(this.db,'pos_clip_settle_checked',{...this.args(p),p_provider:id,p_outcome:'failed',
            p_evidence:{...observed.noCaptureSupportEvidence,confirmation_source:'clip_support_confirmed_no_capture',
              confirmation:support.confirmation,resolved_by:support.admin,resolved_at:new Date().toISOString()}});
          return this.publicState(await this.read(request,actor));
        }
        if (observed.kind==='canceled' && !observed.paymentEvidence && !p.evidence?.provider_payment_seen && p.provider_id===id) {
          let evidence:Record<string,unknown>=observed.evidence;
          if (observed.proof==='complete_zero_detail') {
            // Complete zero-paid detail requires no operator inference.
          } else if (observed.proof==='sparse_chip' && p.state==='pending') {
            evidence={...evidence,confirmation_source:'pinpad_single_intent_chip_read_rejection'};
          } else if (support && p.state==='pending') {
            evidence={...evidence,confirmation_source:'clip_support_confirmed_no_capture',confirmation:support.confirmation,
              resolved_by:support.admin,resolved_at:new Date().toISOString()};
          } else if (observed.proof==='sparse_cancel'||observed.proof==='sparse_paused') {
            const beforeDelivery=observed.proof==='sparse_cancel' && canceledBeforeDelivery;
            if (!confirmedBeforeCard && !beforeDelivery) return this.publicState(p,'canceled_before_card_review');
            evidence={...evidence,...(observed.proof==='sparse_paused'?{provider_rejection_code:pauseRejection}:{}),
              confirmation_source:beforeDelivery?'clip_canceled_before_delivery':'operator_confirmed_before_card'};
          } else return this.publicState(p,'review');
          await clipRpc(this.db,'pos_clip_settle_checked',{...this.args(p),p_provider:id,p_outcome:'failed',p_evidence:evidence});
          return this.publicState(await this.read(request,actor));
        }
        return this.publicState(p,'review');
      } catch { /* Durable normalized evidence is retained if settlement fails; the original attempt stays fenced. */ }
    }
    if (terminalCanceledByStaff && actor && providerSilent) {
      await clipRpc(this.db,'pos_clip_confirm_terminal_cancel_checked',{
        ...this.args(p),p_provider:p.provider_id,p_lookup:lookupId,p_revision:webhookRevision,
      });
      return this.publicState(await this.read(request,actor));
    }
    // Re-read because observation may have committed even when settlement did not.
    return this.publicState(await this.read(request,actor), ids.length>0?'review':undefined);
  }
}
