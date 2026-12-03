import type { SupabaseClient } from '@supabase/supabase-js';
import type { SavedOrder } from './checkout';
import { isSerialPrintQueue, PrintCopyPending, receiptPrintGroup, type PrintJournal } from './print-journal-server';
import type { PrintConfig } from './windows-print-server';
import { AccessError, isAuthUnavailable } from './user-management';
import { readReceiptIssuer } from './receipt-issuer-server';
import { withDeadline } from './request-deadline';
import {dispatchPhonePreparation,ensurePhonePreparation,readPhonePreparation} from './phone-preparation-server';
import { requestOriginMatches } from './request-origin';
import { posProfile } from './pos-profile';

export function requireLocalPrintRequest(request: Request) {
  if (!requestOriginMatches(request, { loopbackOnly: true }) || request.headers.get('x-pos-print') !== '1')
    throw new AccessError('Abre el POS desde la dirección configurada del negocio para imprimir.', 403);
}

export async function handlePrintRequest(request: Request, client: SupabaseClient, journal: PrintJournal, config: PrintConfig) {
  requireLocalPrintRequest(request);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
  const { data: { user }, error } = await withDeadline(() => client.auth.getUser(), { signal });
  if (isAuthUnavailable(error)) throw new AccessError('No se pudo comprobar la sesión de impresión.', 503);
  if (error || !user) throw new AccessError('Inicia sesión para consultar la impresión.', 401);
  const profile = await withDeadline(() => client.from('profiles').select('role,is_active').eq('id', user.id).abortSignal(signal).single(), { signal });
  if (profile.error) throw new AccessError('No se pudo comprobar el perfil de impresión.', 503);
  if (!profile.data?.is_active || !['admin', 'cashier', 'barista'].includes(profile.data.role)) throw new AccessError('Sin acceso a impresión.', 403);
  const administrator = profile.data.role === 'admin';
  const usb = config.mode === 'windows' && config.smoothiesUsb?.queue === config.queues.customer ? config.smoothiesUsb : undefined;
  const usbBinding = usb && JSON.stringify([usb.queue,usb.port,usb.driver,usb.deviceInstanceId]);
  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => key !== 'scope') || (params.has('scope') && params.get('scope') !== 'all'))
      throw new AccessError('Consulta de impresión inválida.',400);
    if (params.get('scope') === 'all') {
      if (!administrator) throw new AccessError('El responsable debe revisar las copias de otros cajeros.',403);
      const eligible = usb ? journal.usbRerouteCandidates() : undefined;
      const jobs = journal.listAll().map(job => eligible && job.audience === 'customer' && eligible.has(job.orderId)
        ? { ...job, canRerouteUsb: true } : job);
      const history = [...journal.recoveryHistory(), ...journal.usbRerouteHistory()]
        .sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.requestId.localeCompare(a.requestId)).slice(0, 50);
      // Hardware acceptance shares this preserved journal, but its local owner
      // and review identities are not Supabase UUIDs. Keep those rows/history;
      // sending them to profiles.id would reject the entire manager read.
      const ids = [...new Set([...jobs.map(job => job.cashierId),...history.flatMap(item=>[item.owner,item.actor])])]
        .filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
      const names = ids.length ? await withDeadline(() => client.from('profiles').select('id,full_name').in('id',ids).abortSignal(signal),{signal}) : {data:[],error:null};
      if (names.error) throw new AccessError('No se pudieron consultar los nombres de los cajeros. Actualiza la lista.',503);
      return { mode: config.mode, canManage: true, actorId: user.id, jobs, history, cashiers:names.data??[], usbQueue:usb?.queue };
    }
    return { mode: config.mode, canManage: administrator, jobs: journal.listRegister(user.id) };
  }
  const raw = await request.text();
  if (raw.length > 1024) throw new AccessError('Solicitud de impresión inválida.', 400);
  let input;
  try { input = JSON.parse(raw); } catch { throw new AccessError('Solicitud de impresión inválida.', 400); }
  if (!input || typeof input.orderId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.orderId)
    || (input.audience !== undefined && !['customer', 'barista', 'desserts'].includes(input.audience))
    || (input.action !== undefined && !['retry','confirm_printed','replace_missing','reroute_usb'].includes(input.action))
    || Object.keys(input).some(key => !['orderId', 'audience','action','requestId','reason','confirmed','previousQueue'].includes(key))) throw new AccessError('Solicitud de impresión inválida.', 400);
  const recovery = input.action !== undefined;
  const rerouteUsb = input.action === 'reroute_usb';
  if (recovery && (!administrator || !input.audience)) throw new AccessError('Solo el responsable puede revisar una copia. Selecciona la impresión.',403);
  if (recovery && (typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)
    || typeof input.reason !== 'string' || input.reason.trim().length<10 || input.reason.length>300
    || (input.action !== 'retry' && input.confirmed !== true))) throw new AccessError('Confirma que revisaste el papel y la cola de Windows. Escribe un motivo de 10 a 300 caracteres.',400);
  if (!recovery && ['requestId','reason','confirmed'].some(key => key in input)) throw new AccessError('Solicitud de impresión inválida.',400);
  if (rerouteUsb ? input.audience !== 'customer' || !isSerialPrintQueue(input.previousQueue) : 'previousQueue' in input)
    throw new AccessError('Selecciona un ticket original y su conexión anterior.',400);
  // Browser supplies only identity, never prices, preparation text, queue names or paths.
  const sale = await withDeadline(() => client.from('orders').select('id,ticket_number,status,cashier_id,receipt_snapshot').eq('id', input.orderId).abortSignal(signal).single(), { signal });
  if (sale.error) throw new AccessError('No se pudo consultar la venta. Actualiza la impresión; no vuelvas a cobrar.', sale.error.code === 'PGRST116' ? 404 : 503);
  if (!sale.data || (sale.data.cashier_id !== user.id && !administrator)) throw new AccessError('La venta no pertenece a esta caja.', 403);
  const owner = sale.data.cashier_id;
  if (owner !== user.id && (!recovery || !journal.get(owner,input.orderId).length))
    throw new AccessError('El responsable puede recuperar copias existentes desde Administración → Impresión.',403);
  if (recovery && !journal.get(owner,input.orderId).some(job => job.audience === input.audience))
    throw new AccessError('No existe esta copia en el registro local.',409);
  if (rerouteUsb) {
    if (!usb || !usbBinding) throw new AccessError('Configura la impresora USB de Lumma Fresh antes de cambiar la conexión del ticket.',409);
    if (sale.data.status !== 'completed' || typeof sale.data.receipt_snapshot?.phone_order_id === 'string')
      throw new AccessError('Solo se puede cambiar la conexión de un ticket original de una venta completada.',409);
    try {
      journal.rerouteBlockedOriginalToUsb({ requestId:input.requestId,actor:user.id,owner,orderId:input.orderId,
        reason:input.reason.trim(),previousQueue:input.previousQueue,targetQueue:usb.queue,targetBinding:usbBinding });
    } catch (error) {
      throw new AccessError(error instanceof Error ? error.message : 'No se pudo cambiar la conexión del ticket.',409);
    }
    return { mode:config.mode,canManage:administrator,jobs:journal.get(owner,input.orderId) };
  }
  if (recovery && input.action === 'confirm_printed' && ['completed','cancelled','canceled'].includes(sale.data.status)) {
    try { journal.authorizeRecovery({ requestId: input.requestId,actor: user.id,owner,orderId: input.orderId,audience: input.audience,action:input.action,reason:input.reason.trim() }); }
    catch (error) { throw new AccessError(error instanceof Error ? error.message : 'No se pudo resolver esta copia.',409); }
    return { mode: config.mode,canManage: administrator,jobs:journal.get(owner,input.orderId) };
  }
  if (sale.data.status !== 'completed') {
    if (['cancelled', 'canceled'].includes(sale.data.status)) journal.cancel(owner, input.orderId);
    throw new AccessError('La venta no está completada. No se enviaron copias nuevas.', 409);
  }
  const order = { ...sale.data.receipt_snapshot, id: sale.data.id, ticket_number: sale.data.ticket_number, status: sale.data.status } as SavedOrder;
  const savedUsbBinding = journal.usbRerouteBinding(owner,order.id);
  if (savedUsbBinding && savedUsbBinding !== usbBinding)
    throw new AccessError('Vuelve a conectar la impresora USB verificada para este ticket.',409);
  const receiptGroup = posProfile.id === 'smoothies' ? receiptPrintGroup(order.id) : undefined;
  if (config.smoothiesEnabledAt !== undefined && Date.parse(order.created_at) < config.smoothiesEnabledAt
    && !journal.get(owner, order.id).length) {
    throw new AccessError('Esta venta se guardó antes de activar la impresora de tickets.', 409);
  }
  let issuer;
  try { issuer = readReceiptIssuer(); }
  catch { /* The customer job is visibly withheld; a fiscal-config error must not stop barista instructions. */ }
  // A saving cashier may have lost the response before recording a local print
  // intent. Payment must also establish that original preparation in this journal.
  const phoneSale=typeof sale.data.receipt_snapshot?.phone_order_id==='string';
  if(phoneSale&&input.audience!==undefined&&input.audience!=='customer')throw new AccessError('La preparación del pedido está en su comanda por teléfono.',409);
  const customerOnly = phoneSale || Boolean(config.smoothiesReceiptPort || usb);
  try {
    journal.ensure(owner, order, config.queues, { issuer }, customerOnly ? 'customer' : undefined, receiptGroup);
  } catch (error) {
    if (error instanceof PrintCopyPending) throw new AccessError(error.message, 409);
    throw error;
  }
  const preparation=phoneSale&&!recovery?await readPhonePreparation(client,order.phone_order_id!,request.signal):null;
  if(preparation){
    if(preparation.status!=='paid'||preparation.paid_order_id!==order.id||preparation.paid_sale_status!=='completed')throw new AccessError('No se pudo confirmar el pedido pagado antes de imprimir.',409);
    ensurePhonePreparation(journal,preparation,config);
  }
  if (recovery) {
    try { journal.authorizeRecovery({ requestId: input.requestId,actor: user.id,owner,orderId: input.orderId,audience: input.audience,action:input.action,reason:input.reason.trim() }, input.audience === 'customer' ? receiptGroup : undefined); }
    catch (error) { throw new AccessError(error instanceof Error ? error.message : 'No se pudo resolver esta copia.',409); }
  }
  const [jobs]=await Promise.all([journal.dispatch(owner, order.id, customerOnly && !input.audience ? 'customer' : input.audience, async () => {
    const guardSignal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    const current = await withDeadline(() => client.from('orders').select('status,cashier_id').eq('id', order.id).abortSignal(guardSignal).single(), { signal: guardSignal });
    if (current.error || !current.data || current.data.cashier_id !== owner)
      throw new Error('No se pudo comprobar la venta. Reintenta esta copia; no vuelvas a cobrar.');
    return current.data.status === 'completed';
  }),preparation?dispatchPhonePreparation(client,journal,preparation,request.signal):Promise.resolve()]);
  return { mode: config.mode, canManage: administrator,expectedCopies:jobs.length,jobs};
}
