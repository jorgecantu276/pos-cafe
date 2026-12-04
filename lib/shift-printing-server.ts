import type { SupabaseClient } from '@supabase/supabase-js';
import { posProfile } from './pos-profile';
import { requireLocalPrintRequest } from './print-dispatch-server';
import { PrintCopyPending, type PrintJournal, type PrintRecoveryAction } from './print-journal-server';
import { withDeadline } from './request-deadline';
import { smoothiesReceiptColumns, type PrintLineStyle, type ReceiptGraphicAmount, type SalePrintDocument } from './sale-printing';
import type { SavedShift } from './shift-printing';
import { AccessError, isAuthUnavailable } from './user-management';
import type { PrintConfig } from './windows-print-server';

type StoredShift = SavedShift & { cashier_id: string };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const amounts = ['starting_cash', 'total_sales', 'total_expenses', 'expected_cash', 'counted_cash', 'difference'] as const;
const dateFormat = new Intl.DateTimeFormat('es-MX', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Matamoros' });
const date = (value?: string) => value && Number.isFinite(Date.parse(value))
  ? dateFormat.format(new Date(value)) : 'Sin fecha registrada';
const label = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
const money = (value: string | number) => {
  const amount = Number(value);
  return `${amount < 0 ? '-' : ''}$${Math.abs(amount).toFixed(2)} MXN`;
};
const isAmount = (value: unknown) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
  && Number.isFinite(Number(value));

function shiftDocument(report: StoredShift, ticket: string, reprint: boolean): SalePrintDocument {
  const lines: string[] = [], styles: PrintLineStyle[] = [];
  const formattedAmounts: ReceiptGraphicAmount[] = [];
  const add = (line: string, style: PrintLineStyle = 'mono') => { lines.push(line); styles.push(style); };
  const addAmount = (name: string, value: string | number, style: PrintLineStyle = 'mono') => {
    const amount = money(value);
    const split = name.length + amount.length + 2 > smoothiesReceiptColumns;
    formattedAmounts.push({ line: lines.length, count: split ? 2 : 1, label: name, amount });
    if (split) {
      add(name, style);
      add(amount.padStart(smoothiesReceiptColumns), style);
    } else {
      add(name + amount.padStart(smoothiesReceiptColumns - name.length), style);
    }
  };
  const cashSalesCents = [report.expected_cash, -Number(report.starting_cash), report.total_expenses]
    .reduce<number>((sum, amount) => sum + Math.round(Number(amount) * 100), 0);
  add('Lumma Fresh', 'brand');
  add('');
  add('CORTE DE CAJA (Z)', 'receipt-heading');
  if (reprint) add('REIMPRESIÓN', 'receipt-heading');
  add('', 'separator');
  add(`Folio: ${ticket}`);
  add(`Cajero: ${label(report.user_name || 'Sin nombre registrado')}`);
  add(`Apertura: ${date(report.opened_at)}`);
  add(`Cierre: ${date(report.closed_at ?? report.created_at)}`);
  add('', 'separator');
  add('MOVIMIENTOS DEL TURNO', 'heading');
  add('');
  addAmount('Ventas totales', report.total_sales, 'heading');
  addAmount('Fondo inicial', report.starting_cash);
  addAmount('Ventas en efectivo', cashSalesCents / 100);
  addAmount('Retiros / gastos', -Number(report.total_expenses));
  if (report.expenses_detail.length) {
    for (const expense of report.expenses_detail) addAmount(`  ${label(expense.desc)}`, expense.amount);
  }
  add('', 'separator');
  add('ARQUEO DE EFECTIVO', 'heading');
  add('');
  addAmount('Efectivo esperado', report.expected_cash);
  addAmount('Efectivo contado', report.counted_cash, 'heading');
  add('');
  addAmount('DIFERENCIA', report.difference, 'receipt-total');
  const difference = Number(report.difference);
  add(difference === 0 ? 'Caja cuadrada' : difference < 0 ? 'Faltante de caja' : 'Sobrante de caja');
  if (report.manager_reason) {
    add('');
    add(`Cerrado por responsable: ${label(report.manager_reason)}`);
  }
  add('', 'separator');
  add('Firma del cajero / responsable', 'footer');
  add('________________________', 'footer');
  add('Documento de control interno.', 'footer');
  return { title: reprint ? `Reimpresión de corte Z #${ticket}` : `Corte Z #${ticket}`,
    sections: [lines], styles: [styles], receiptLayout: 'lumma-fresh-v1',
    receiptGraphic: { version: 1, kind: 'cut', amounts: formattedAmounts }, nonFiscal: true };
}

export async function handleShiftPrintRequest(request: Request, client: SupabaseClient, journal: PrintJournal, config: PrintConfig,
  profileId = posProfile.id) {
  requireLocalPrintRequest(request);
  if (profileId !== 'smoothies' || request.method !== 'POST') throw new AccessError('Impresión de corte no disponible.', 404);
  if (config.mode === 'windows' && !config.smoothiesReceiptPort && !config.smoothiesUsb)
    throw new AccessError('Configura la impresora de tickets en la PC de caja.', 503);

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
  const { data: { user }, error } = await withDeadline(() => client.auth.getUser(), { signal });
  if (isAuthUnavailable(error)) throw new AccessError('No se pudo comprobar la sesión de impresión.', 503);
  if (error || !user) throw new AccessError('Inicia sesión para imprimir el corte.', 401);
  const profile = await withDeadline(() =>
    client.from('profiles').select('role,is_active').eq('id', user.id).abortSignal(signal).single(), { signal });
  if (profile.error) throw new AccessError('No se pudo comprobar el acceso.', 503);
  const administrator = profile.data?.role === 'admin';
  if (!profile.data?.is_active || !['admin', 'cashier', 'barista'].includes(profile.data.role))
    throw new AccessError('Sin acceso a impresión.', 403);

  const raw = await request.text();
  if (raw.length > 2048) throw new AccessError('Solicitud de impresión inválida.', 400);
  let input;
  try { input = JSON.parse(raw); } catch { throw new AccessError('Solicitud de impresión inválida.', 400); }
  if (!input || typeof input.shiftId !== 'string' || !uuid.test(input.shiftId)
    || (input.copyId !== undefined && (typeof input.copyId !== 'string' || !uuid.test(input.copyId)))
    || (input.audience !== undefined && input.audience !== 'customer')
    || Object.keys(input).some(key => !['shiftId', 'copyId', 'audience', 'action', 'requestId', 'reason', 'confirmed'].includes(key)))
    throw new AccessError('Solicitud de impresión inválida.', 400);
  const action: PrintRecoveryAction | undefined = input.action;
  if (action !== undefined && !['retry', 'confirm_printed', 'replace_missing'].includes(action))
    throw new AccessError('Solicitud de impresión inválida.', 400);
  if (action !== undefined && !administrator) throw new AccessError('Solo el responsable puede revisar una copia.', 403);
  if (action !== undefined && (input.audience !== 'customer' || typeof input.requestId !== 'string' || !uuid.test(input.requestId)
    || typeof input.reason !== 'string' || input.reason.trim().length < 10 || input.reason.length > 300
    || (action !== 'retry' && input.confirmed !== true)))
    throw new AccessError('Selecciona la copia y confirma qué revisaste antes de reponerla.', 400);
  if (action === undefined && ['requestId', 'reason', 'confirmed'].some(key => key in input))
    throw new AccessError('Solicitud de impresión inválida.', 400);

  const shiftId = input.shiftId.toLowerCase();
  const readReport = async (deadline: AbortSignal) => {
    const result = await withDeadline(() => client.rpc('pos_closed_shift', { p_shift: shiftId }).abortSignal(deadline), { signal: deadline });
    if (result.error?.code === '42501' || (!result.error && !result.data))
      throw new AccessError('Corte guardado no disponible.', 403);
    if (result.error) throw new AccessError('No se pudo consultar el corte guardado. Vuelve a consultar la impresión.', 503);
    const report: StoredShift = result.data;
    if (report.id !== shiftId || typeof report.cashier_id !== 'string' || !uuid.test(report.cashier_id)
      || (!administrator && report.cashier_id !== user.id))
      throw new AccessError('Corte guardado no disponible.', 403);
    return report;
  };
  const report = await readReport(signal);
  if (amounts.some(key => !isAmount(report[key])) || !Array.isArray(report.expenses_detail)
    || report.expenses_detail.some(expense => !expense || typeof expense.desc !== 'string' || !isAmount(expense.amount)))
    throw new AccessError('El corte guardado está incompleto. Actualiza el historial.', 409);

  const owner = report.cashier_id;
  const originalId = `shift:${shiftId}`;
  const copyPrefix = `shift-copy:${shiftId}:`;
  const exclusiveCopies = { originalId, copyPrefix };
  const orderId = input.copyId ? copyPrefix + input.copyId.toLowerCase() : originalId;
  const ticket = shiftId.slice(0, 8).toUpperCase();
  if (action !== undefined) {
    try {
      journal.authorizeRecovery({
        requestId: input.requestId, actor: user.id, owner, orderId, audience: 'customer',
        action, reason: input.reason.trim(),
      }, exclusiveCopies);
    } catch (error) {
      throw new AccessError(error instanceof Error ? error.message : 'No se pudo resolver esta copia.', 409);
    }
  } else {
    const customer = shiftDocument(report, ticket, Boolean(input.copyId));
    // Retries preserve the same frozen document. New copies wait for pending or uncertain ones.
    try {
      journal.ensureDocuments(owner, { id: orderId, ticket_number: ticket }, config.queues,
        { customer, barista: { title: '', sections: [] } }, 'customer', exclusiveCopies);
    } catch (error) {
      if (error instanceof PrintCopyPending) throw new AccessError(error.message, 409);
      throw error;
    }
  }
  const jobs = action === 'confirm_printed' ? journal.get(owner, orderId) : await journal.dispatch(owner, orderId, 'customer', async () => {
    await readReport(AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]));
    return true;
  });
  return { mode: config.mode, canManage: administrator, expectedCopies: jobs.length, jobs };
}
