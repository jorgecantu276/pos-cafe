import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SavedOrder } from './checkout';
import { canReprintCustomerReceipt, customerSaleDocument, validReceiptIssuer, type PrintLineStyle, type ReceiptOptions, type SalePrintDocument } from './sale-printing';
import { posProfile } from './pos-profile';
import { AccessError, isAuthUnavailable } from './user-management';
import { withDeadline } from './request-deadline';
import { readReceiptIssuer } from './receipt-issuer-server';
import { printConfig, type PrintConfig } from './windows-print-server';
import { receiptPrintGroup, type PrintJournal, type PrintRecoveryAction } from './print-journal-server';
import { requireLocalPrintRequest } from './print-dispatch-server';
import type { SaleItem } from './pos-types';

function legacyReceipt(sale: { id: string; ticket_number: number; total: number; created_at: string; payment_method: string | null;
  tender_mxn: number | null; tender_usd: number | null; exchange_rate: number | null; change_mxn: number | null; order_items: SaleItem[] },
  options: ReceiptOptions, profile: typeof posProfile) {
  if (!sale.order_items?.length || sale.order_items.some(i => !Number.isFinite(Number(i.unit_price)) || !Number.isFinite(Number(i.total_price))
    || Math.round(Number(i.unit_price) * i.quantity * 100) !== Math.round(Number(i.total_price) * 100)))
    throw new AccessError('Esta venta antigua requiere conciliación del responsable.', 409);
  const order: SavedOrder = { id: sale.id, ticket_number: sale.ticket_number, total: Number(sale.total), status: 'completed', created_at: sale.created_at,
    customer_name: 'No registrado en el comprobante original', order_type: 'Tipo de entrega no registrado', order_note: '',
    payment_method: sale.payment_method || 'No registrado', tender_mxn: Number(sale.tender_mxn ?? 0), tender_usd: Number(sale.tender_usd ?? 0),
    exchange_rate: Number(sale.exchange_rate ?? 0), change_mxn: Number(sale.change_mxn ?? 0),
    items: sale.order_items.map((item, index) => ({ id: String(index), quantity: item.quantity, product: {
      id: item.product_id || String(index), name: item.product_snapshot?.name || 'Producto histórico no identificado', price: Number(item.unit_price),
      category: '', note: item.notes || '',
    } })) };
  const document = customerSaleDocument(order, options, profile);
  // Historical records can omit cash values. Preserve their existing text-only copy.
  delete document.receiptGraphic;
  const receivedUnknown = sale.tender_mxn == null || (Number(sale.tender_usd) > 0 && sale.exchange_rate == null);
  document.sections[0] = document.sections[0].map(line => {
    if (receivedUnknown && line.startsWith('Recibido MXN:')) return 'Recibido MXN: no registrado';
    if (receivedUnknown && line.startsWith('Recibido ')) return 'Recibido no registrado';
    if (sale.change_mxn == null && (line.startsWith('Cambio:') || line.startsWith('Cambio '))) return 'Cambio: no registrado';
    return line;
  });
  return document;
}

// Read the original local document without creating or changing its journal.
export function storedCustomerReceipt(owner: string, orderId: string): SalePrintDocument | undefined {
  if (!['mock', 'windows'].includes(process.env.POS_PRINT_MODE ?? '')) return undefined;
  const config = printConfig();
  const filename = path.join(config.directory, `${config.mode}-jobs.sqlite`);
  if (!existsSync(filename)) return undefined;
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const row = db.prepare("SELECT document FROM jobs WHERE owner=? AND order_id=? AND audience='customer'").get(owner, orderId) as { document: string } | undefined;
    return row ? JSON.parse(row.document) as SalePrintDocument : undefined;
  } finally { db.close(); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type ReceiptReadOptions = { stored?: typeof storedCustomerReceipt; issuer?: () => ReceiptOptions['issuer']; profile?: typeof posProfile };

async function readReceipt(request: Request, client: SupabaseClient, params: URLSearchParams, options: ReceiptReadOptions) {
  const product = options.profile ?? posProfile;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
  const { data: { user }, error } = await withDeadline(() => client.auth.getUser(), { signal });
  if (isAuthUnavailable(error)) throw new AccessError('No se pudo comprobar el acceso.', 503);
  if (error || !user) throw new AccessError('Inicia sesión.', 401);
  const profile = await withDeadline(() => client.from('profiles').select('role,is_active').eq('id', user.id).abortSignal(signal).single(), { signal });
  if (profile.error) throw new AccessError('No se pudo comprobar el perfil.', 503);
  if (!profile.data?.is_active || !['admin', 'cashier', 'barista'].includes(profile.data.role)) throw new AccessError('Sin acceso a comprobantes.', 403);
  const id = params.get('orderId'), ticket = params.get('ticketNumber');
  if ([...params.keys()].some(k => !['orderId', 'ticketNumber'].includes(k)) || (id && ticket)
    || (id !== null && !uuid.test(id))
    || (ticket !== null && !/^[1-9]\d{0,14}$/.test(ticket))) throw new AccessError('Folio inválido.', 400);
  let query = client.from('orders').select('*,order_items(product_id,quantity,unit_price,total_price,notes,product_snapshot)');
  if (profile.data.role !== 'admin') query = query.eq('cashier_id', user.id);
  if (id) query = query.eq('id', id);
  else if (ticket) query = query.eq('ticket_number', ticket);
  else query = query.order('created_at', { ascending: false }).limit(1);
  const sale = await withDeadline(() => query.abortSignal(signal).single(), { signal });
  if (sale.error) throw new AccessError('Ticket no encontrado o no disponible.', sale.error.code === 'PGRST116' ? 404 : 503);
  if (!sale.data || (profile.data.role !== 'admin' && sale.data.cashier_id !== user.id)) throw new AccessError('Sin acceso a este ticket.', 403);
  if (!['completed', 'cancelled', 'canceled'].includes(sale.data.status)) throw new AccessError('Venta pendiente de revisión; no se puede emitir un ticket de venta.', 409);
  let document = (options.stored ?? storedCustomerReceipt)(sale.data.cashier_id, sale.data.id);
  let source: 'stored' | 'snapshot' | 'legacy' = 'stored';
  if (!canReprintCustomerReceipt(document, product.id)) {
    const issuer = product.id === 'smoothies' ? undefined : (options.issuer ?? readReceiptIssuer)();
    if (product.id !== 'smoothies' && !validReceiptIssuer(issuer)) throw new AccessError('Configura los datos fiscales del emisor para reimprimir.', 503);
    // The immutable sale snapshot is still the source when no original local
    // document exists (for example, reprinting from another POS installation).
    if (sale.data.receipt_snapshot) {
      const order = { ...sale.data.receipt_snapshot, id: sale.data.id, ticket_number: sale.data.ticket_number, status: 'completed' } as SavedOrder;
      document = customerSaleDocument(order, { issuer }, product);
      source = 'snapshot';
    } else {
      document = legacyReceipt(sale.data, { issuer }, product);
      source = 'legacy';
    }
  }
  return {
    document, source, status: String(sale.data.status), ticket: String(sale.data.ticket_number),
    orderId: String(sale.data.id), owner: String(sale.data.cashier_id), actorId: user.id, administrator: profile.data.role === 'admin',
  };
}

export async function handleReceiptRequest(request: Request, client: SupabaseClient, options: ReceiptReadOptions = {}) {
  const { document, source, status, ticket, orderId } = await readReceipt(request, client, new URL(request.url).searchParams, options);
  return { document, source, status, ticket, orderId };
}

export async function handleReceiptCopyRequest(request: Request, client: SupabaseClient, journal: PrintJournal,
  config: PrintConfig, options: ReceiptReadOptions = {}) {
  requireLocalPrintRequest(request);
  if ((options.profile ?? posProfile).id !== 'smoothies')
    throw new AccessError('La cola de reimpresión es para Lumma Fresh.', 404);
  if (config.mode === 'windows' && !config.smoothiesReceiptPort && !config.smoothiesUsb)
    throw new AccessError('La impresora de tickets de la caja no está configurada.', 503);
  const raw = await request.text();
  let input: Record<string, unknown>;
  try { input = JSON.parse(raw); }
  catch { throw new AccessError('Solicitud de reimpresión inválida.', 400); }
  if (raw.length > 1024 || !input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.orderId !== 'string' || !uuid.test(input.orderId)
    || typeof input.copyId !== 'string' || !uuid.test(input.copyId))
    throw new AccessError('Solicitud de reimpresión inválida.', 400);
  const { orderId, requestId, copyId, action, reason, confirmed, audience } = input;
  const recovery = action !== undefined;
  const allowedKeys = recovery ? ['orderId', 'requestId', 'copyId', 'action', 'reason', 'confirmed', 'audience'] : ['orderId', 'copyId', 'audience'];
  if (Object.keys(input).some(key => !allowedKeys.includes(key)) || (audience !== undefined && audience !== 'customer') || (recovery
    && (audience !== 'customer' || typeof requestId !== 'string' || !uuid.test(requestId)
      || typeof action !== 'string' || !['retry', 'confirm_printed', 'replace_missing'].includes(action) || typeof reason !== 'string'
      || reason.trim().length < 10 || reason.length > 300 || (action !== 'retry' && confirmed !== true))))
    throw new AccessError('Solicitud de reimpresión inválida.', 400);
  const receipt = await readReceipt(request, client, new URLSearchParams({ orderId }), options);
  const jobId = `receipt-copy:${receipt.orderId}:${copyId}`.toLowerCase();
  const exclusiveCopies = receiptPrintGroup(receipt.orderId);
  const { owner, actorId, administrator, status, ticket } = receipt;
  const state = status === 'completed' ? 'completed' : 'cancelled';
  if (recovery && !administrator) throw new AccessError('Solo el responsable puede revisar una copia.', 403);
  if (state === 'cancelled') journal.cancel(owner, receipt.orderId);
  const frozen = journal.getDocument(owner, jobId, 'customer');
  if (recovery && !frozen) throw new AccessError('No existe esta copia en el registro local.', 409);
  // The first section belongs to this copy, separate from the saved ticket.
  // Retire a pre-handoff copy with an outdated cancellation label. A copy
  // that may already be on paper remains eligible for an audited confirmation.
  const frozenCancelled = frozen?.sections[0]?.includes('VENTA CANCELADA');
  if (frozen && frozenCancelled !== (state === 'cancelled') && action !== 'confirm_printed') {
    journal.cancel(owner, jobId);
    if (recovery) throw new AccessError('Esta copia corresponde al estado anterior de la venta. Solicita otra copia desde Ventas.', 409);
    return { mode: config.mode, jobs: journal.get(owner, jobId), expectedCopies: 1 as const };
  }
  try {
    if (action !== 'confirm_printed') {
      const banner = state === 'cancelled' ? ['REIMPRESIÓN', 'VENTA CANCELADA'] : ['REIMPRESIÓN'];
      const document: SalePrintDocument = {
        ...receipt.document,
        title: `Reimpresión #${ticket}`,
        sections: [banner, ...receipt.document.sections],
        styles: [banner.map((): PrintLineStyle => 'receipt-heading'), ...receipt.document.sections.map((_, index) => receipt.document.styles?.[index] ?? [])],
      };
      // Bind this explicit copy to the saved sale and the cancellation label in
      // its frozen document. The original print job keeps its separate identity.
      const identity = { id: jobId, ticket_number: ticket, state };
      journal.ensureDocuments(owner, identity, config.queues, { customer: document, barista: { title: '', sections: [] } }, 'customer', exclusiveCopies);
    }
    if (recovery) journal.authorizeRecovery({ requestId: requestId as string, actor: actorId, owner, orderId: jobId, audience: 'customer',
      action: action as PrintRecoveryAction, reason: (reason as string).trim() }, exclusiveCopies);
  } catch (error) {
    throw new AccessError(error instanceof Error ? error.message : 'No se pudo registrar la reimpresión.', 409);
  }
  const jobs = action === 'confirm_printed' ? journal.get(owner, jobId) : await journal.dispatch(owner, jobId, 'customer', async () => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    const current = await withDeadline(() => client.from('orders').select('status,cashier_id').eq('id', receipt.orderId).abortSignal(signal).single(), { signal });
    if (current.error || !current.data || current.data.cashier_id !== owner)
      throw new Error('No se pudo comprobar la venta. Reintenta esta misma copia.');
    return state === 'completed' ? current.data.status === 'completed' : ['cancelled', 'canceled'].includes(current.data.status);
  });
  return { mode: config.mode, jobs, expectedCopies: 1 as const };
}
