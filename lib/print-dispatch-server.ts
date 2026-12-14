import {phoneOrderDocuments,saleDocuments,type SalePrintDocuments} from './sale-printing';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SavedOrder } from './checkout';
import type { PrintJournal } from './print-journal-server';
import type { PrintConfig } from './windows-print-server';
import { AccessError, isAuthUnavailable } from './user-management';
import { readReceiptIssuer } from './receipt-issuer-server';
import { withDeadline } from './request-deadline';
import {dispatchPhonePreparation,ensurePhonePreparation,readPhonePreparation} from './phone-preparation-server';
import { requestOriginMatches } from './request-origin';

export function requireLocalPrintRequest(request: Request) {
  if (!requestOriginMatches(request, { loopbackOnly: true }) || request.headers.get('x-pos-print') !== '1')
    throw new AccessError('Abre el POS desde la dirección configurada del negocio para imprimir.', 403);
}

export async function handlePrintRequest(request: Request, client: SupabaseClient, journal: PrintJournal, config: PrintConfig,
  acknowledgeManagerPrint?: (requestId:string,orderId:string,actorId:string,signal:AbortSignal)=>Promise<boolean>) {
  requireLocalPrintRequest(request);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
  const { data: { user }, error } = await withDeadline(() => client.auth.getUser(), { signal });
  if (isAuthUnavailable(error)) throw new AccessError('No se pudo comprobar la sesión de impresión.', 503);
  if (error || !user) throw new AccessError('Inicia sesión para consultar la impresión.', 401);
  const profile = await withDeadline(() => client.from('profiles').select('role,is_active').eq('id', user.id).abortSignal(signal).single(), { signal });
  if (profile.error) throw new AccessError('No se pudo comprobar el perfil de impresión.', 503);
  if (!profile.data?.is_active || !['admin', 'cashier', 'barista'].includes(profile.data.role)) throw new AccessError('Sin acceso a impresión.', 403);
  const administrator = profile.data.role === 'admin';
  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => key !== 'scope') || (params.has('scope') && params.get('scope') !== 'all'))
      throw new AccessError('Consulta de impresión inválida.',400);
    if (params.get('scope') === 'all') {
      if (!administrator) throw new AccessError('El responsable debe revisar las copias de otros cajeros.',403);
      const jobs = journal.listAll(), history = journal.recoveryHistory();
      // Hardware acceptance shares this preserved journal, but its local owner
      // and review identities are not Supabase UUIDs. Keep those rows/history;
      // sending them to profiles.id would reject the entire manager read.
      const ids = [...new Set([...jobs.map(job => job.cashierId),...history.flatMap(item=>[item.owner,item.actor])])]
        .filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
      const names = ids.length ? await withDeadline(() => client.from('profiles').select('id,full_name').in('id',ids).abortSignal(signal),{signal}) : {data:[],error:null};
      if (names.error) throw new AccessError('No se pudieron consultar los nombres de los cajeros. Actualiza la lista.',503);
      return { mode: config.mode, canManage: true, actorId: user.id, jobs, history, cashiers:names.data??[] };
    }
    const jobs=journal.listRegister(user.id);
    if (typeof client.rpc==='function') {
      const assigned=await withDeadline(()=>client.rpc('pos_clip_fulfillment_jobs').abortSignal(signal),{signal});
      if (!assigned.error && Array.isArray(assigned.data)) {
        for (const row of assigned.data) if (row.owner!==user.id) jobs.push(...journal.get(row.owner,row.order_id));
      }
    }
    return { mode: config.mode, canManage: administrator, jobs };
  }
  const raw = await request.text();
  if (raw.length > 1024) throw new AccessError('Solicitud de impresión inválida.', 400);
  let input;
  try { input = JSON.parse(raw); } catch { throw new AccessError('Solicitud de impresión inválida.', 400); }
  if (!input || typeof input.orderId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.orderId)
    || (input.audience !== undefined && !['customer', 'barista', 'desserts'].includes(input.audience))
    || (input.action !== undefined && !['retry','confirm_printed','replace_missing'].includes(input.action))
    || Object.keys(input).some(key => !['orderId', 'audience','action','requestId','reason','confirmed','managerRequestId'].includes(key))) throw new AccessError('Solicitud de impresión inválida.', 400);
  const recovery = input.action !== undefined;
  const managerRequestId:unknown=input.managerRequestId;
  if (managerRequestId!==undefined) {
    if (!administrator) throw new AccessError('Revisión exclusiva del responsable.',403);
    if (typeof managerRequestId!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(managerRequestId)
      || recovery || input.audience!==undefined) throw new AccessError('Solicitud de impresión inválida.',400);
    const assigned=await withDeadline(()=>client.rpc('pos_clip_manager_prints').abortSignal(signal),{signal});
    if (assigned.error || !Array.isArray(assigned.data)) throw new AccessError('No se pudo consultar la asignación de impresión.',503);
    if (!assigned.data.some(row=>row.requestId===managerRequestId&&row.orderId===input.orderId))
      throw new AccessError('La asignación de impresión cambió. Actualiza la lista.',409);
  }

  if (recovery && (!administrator || !input.audience)) throw new AccessError('Solo el responsable puede revisar una copia. Selecciona la impresión.',403);
  if (recovery && (typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)
    || typeof input.reason !== 'string' || input.reason.trim().length<10 || input.reason.length>300
    || (input.action !== 'retry' && input.confirmed !== true))) throw new AccessError('Confirma que revisaste el papel y la cola de Windows. Escribe un motivo de 10 a 300 caracteres.',400);
  if (!recovery && ['requestId','reason','confirmed'].some(key => key in input)) throw new AccessError('Solicitud de impresión inválida.',400);
  // Browser supplies only identity, never prices, preparation text, queue names or paths.
  const direct = await withDeadline(() => client.from('orders').select('id,ticket_number,status,cashier_id,receipt_snapshot').eq('id', input.orderId).abortSignal(signal).single(), { signal });
  let sale = direct.data;
  let delegated = false;
  if (!recovery && ((!sale && direct.error?.code === 'PGRST116') || (sale && sale.cashier_id !== user.id))) {
    const grant = await withDeadline(() => client.rpc('pos_clip_fulfillment_receipt',{p_order:input.orderId}).abortSignal(signal), {signal});
    if (grant.error && grant.error.code!=='PGRST202') throw new AccessError('No se pudo comprobar quién debe imprimir esta venta.',503);
    if (grant.data) { sale=grant.data;delegated=true; }
  }
  if (!sale && direct.error) throw new AccessError('No se pudo consultar la venta. Actualiza la impresión; no vuelvas a cobrar.', direct.error.code === 'PGRST116' ? 404 : 503);
  if (!sale || (sale.cashier_id !== user.id && !administrator && !delegated)) throw new AccessError('La venta no pertenece a esta caja.', 403);
  const owner = sale.cashier_id;
  if (owner !== user.id && !delegated && (!recovery || !journal.get(owner,input.orderId).length))
    throw new AccessError('El responsable puede recuperar copias existentes desde Administración → Impresión.',403);
  if (recovery && !journal.get(owner,input.orderId).some(job => job.audience === input.audience))
    throw new AccessError('No existe esta copia en el registro local.',409);
  if (recovery && input.action === 'confirm_printed' && ['completed','cancelled','canceled'].includes(sale.status)) {
    try { journal.authorizeRecovery({ requestId: input.requestId,actor: user.id,owner,orderId: input.orderId,audience: input.audience,action:input.action,reason:input.reason.trim() }); }
    catch (error) { throw new AccessError(error instanceof Error ? error.message : 'No se pudo resolver esta copia.',409); }
    return { mode: config.mode,canManage: administrator,jobs:journal.get(owner,input.orderId) };
  }
  if (sale.status !== 'completed') {
    if (['cancelled', 'canceled'].includes(sale.status)) journal.cancel(owner, input.orderId);
    throw new AccessError('La venta no está completada. No se enviaron copias nuevas.', 409);
  }
  const order = { ...sale.receipt_snapshot, id: sale.id, ticket_number: sale.ticket_number, status: sale.status } as SavedOrder;
  let issuer;
  try { issuer = readReceiptIssuer(); }
  catch { /* The customer job is visibly withheld; a fiscal-config error must not stop barista instructions. */ }
  // A saving cashier may have lost the response before recording a local print
  // intent. Payment must also establish that original preparation in this journal.
  const phoneSale=typeof sale.receipt_snapshot?.phone_order_id==='string';
  if(phoneSale&&input.audience!==undefined&&input.audience!=='customer')throw new AccessError('La preparación del pedido está en su comanda por teléfono.',409);
  journal.ensure(owner, order, config.queues, { issuer },phoneSale?'customer':undefined);
  const preparation=phoneSale&&!recovery?await readPhonePreparation(client,order.phone_order_id!,request.signal):null;
  if(preparation){
    if(preparation.status!=='paid'||preparation.paid_order_id!==order.id||preparation.paid_sale_status!=='completed')throw new AccessError('No se pudo confirmar el pedido pagado antes de imprimir.',409);
    ensurePhonePreparation(journal,preparation,config);
  }
  if (recovery) {
    try { journal.authorizeRecovery({ requestId: input.requestId,actor: user.id,owner,orderId: input.orderId,audience: input.audience,action:input.action,reason:input.reason.trim() }); }
    catch (error) { throw new AccessError(error instanceof Error ? error.message : 'No se pudo resolver esta copia.',409); }
  }
  const [jobs]=await Promise.all([journal.dispatch(owner, order.id, phoneSale?'customer':input.audience, async () => {
    const guardSignal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    const current = delegated
      ? await withDeadline(() => client.rpc('pos_clip_fulfillment_receipt',{p_order:order.id}).abortSignal(guardSignal), {signal:guardSignal})
      : await withDeadline(() => client.from('orders').select('status,cashier_id').eq('id', order.id).abortSignal(guardSignal).single(), { signal: guardSignal });
    if (current.error || !current.data || current.data.cashier_id !== owner)
      throw new Error('No se pudo comprobar la venta. Reintenta esta copia; no vuelvas a cobrar.');
    return current.data.status === 'completed';
  }),preparation?dispatchPhonePreparation(client,journal,preparation,request.signal):Promise.resolve()]);
  if (typeof managerRequestId==='string') {
    const complete=(ownerId:string,orderId:string,documents:SalePrintDocuments,only?:string)=>{
      const entries=Object.entries(documents).filter(([audience,document])=>
        (!only||audience===only)&&(document.sections.length>0||document.blockedReason));
      const stored=journal.get(ownerId,orderId);
      return entries.length>0 && entries.every(([audience])=>stored.some(job=>job.audience===audience&&job.state!=='cancelled'));
    };
    if (!complete(owner,order.id,saleDocuments(order,{issuer}),phoneSale?'customer':undefined)
      || (preparation&&!complete(preparation.created_by,`phone:${preparation.id}`,phoneOrderDocuments(preparation))))
      throw new AccessError('Faltan copias en el registro. Revisa Impresión antes de continuar.',409);
    if (!acknowledgeManagerPrint || !await acknowledgeManagerPrint(managerRequestId,order.id,user.id,AbortSignal.timeout(12000)))
      throw new AccessError('La asignación de impresión cambió. Actualiza la lista.',409);
    return { mode:config.mode,canManage:administrator,jobs,managerAcknowledged:true };
  }
  return { mode: config.mode, canManage: administrator,expectedCopies:jobs.length,jobs};
}
