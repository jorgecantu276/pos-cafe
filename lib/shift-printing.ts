import { posProfile } from './pos-profile';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ShiftReport } from './shift';
import { escapeHtml, writePrintDocument } from './printing';
import { withDeadline } from './request-deadline';
import { forgetSalePrint, rememberSalePrint, type PrintStorage, type SalePrintJob } from './sale-printing';

export type SavedShift = ShiftReport & { register_id?: string; user_name?: string; opened_at?: string; created_at?: string; closed_at?: string; manager_reason?: string | null };
const date = (value?: string) => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat('es-MX', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'America/Matamoros'}).format(new Date(value)) : 'Sin fecha registrada';
export function savedShiftHtml(report: SavedShift, reprint = false) {
  const names = ['starting_cash','total_sales','total_expenses','expected_cash','counted_cash','difference'] as const;
  if (!report.id || names.some(key=>!Number.isFinite(Number(report[key]))) || !Array.isArray(report.expenses_detail)) throw new Error('El corte guardado está incompleto. Actualiza el historial.');
  const money = (value: number | string) => `$${Number(value).toFixed(2)}`;
  const rows = [['Fondo inicial',report.starting_cash],['Ventas totales',report.total_sales],
    ['Ventas en efectivo',Number(report.expected_cash)-Number(report.starting_cash)+Number(report.total_expenses)],
    ['Retiros / gastos',report.total_expenses],['Efectivo esperado',report.expected_cash],['Efectivo contado',report.counted_cash],['Diferencia',report.difference]] as const;
  return `<main style="font:12px Arial,sans-serif;width:70mm;margin:auto;color:#000"><h1>Corte de caja (Z)</h1><h2>${posProfile.shortName}</h2>
    ${reprint?'<p>REIMPRESIÓN DEL CORTE GUARDADO</p>':''}<p>Cajero: ${escapeHtml(report.user_name??'Sin nombre registrado')}</p>
    <p>Apertura: ${date(report.opened_at)}<br>Cierre: ${date(report.closed_at??report.created_at)}</p><p>Folio: ${escapeHtml(report.id)}</p><hr>
    ${rows.map(([label,value])=>`<p style="display:flex;justify-content:space-between"><span>${label}</span><b>${money(value)}</b></p>`).join('')}
    ${report.expenses_detail.length?`<hr><h3>Detalle de gastos</h3>${report.expenses_detail.map(e=>`<p>${escapeHtml(e.desc)}: ${money(e.amount)}</p>`).join('')}`:''}
    ${report.manager_reason?`<p>Cierre realizado por responsable. Motivo: ${escapeHtml(report.manager_reason)}</p>`:''}
    <hr><p>Firma del cajero / responsable</p><p>________________________</p><p>Documento de control interno.</p></main>`;
}
export function printSavedShift(target: Window, report: SavedShift, reprint = false) {
  writePrintDocument(target,savedShiftHtml(report,reprint),'receipt',`Corte Z ${report.id}`);
}
export async function loadSavedShift(client: Pick<SupabaseClient,'rpc'>, id: string): Promise<SavedShift> {
  const {data,error}=await withDeadline(()=>client.rpc('pos_closed_shift',{p_shift:id}));
  if(error)throw new Error(error.message);savedShiftHtml(data);return data;
}

export interface ShiftPrintStatus {
  message: string;
  canCheckAgain: boolean;
}

const directShiftPrints = new Set<string>();
export const hasActiveShiftPrint = (orderId: string) => directShiftPrints.has(orderId);

export const shiftPrintCheckoutKey = (actor: string) => `mi_cafe_checkout_review:${actor}`;

export function retainCutPrintIntent(smoothies: boolean, actor: string) {
  if (!smoothies) return undefined;
  return (report: ShiftReport) => {
    try {
      rememberSalePrint(localStorage, shiftPrintCheckoutKey(actor), { id: `shift:${report.id}`, ticket_number: report.id });
    } catch { /* The saved cut remains available in Historial de Cortes. */ }
  };
}

export async function dispatchSavedShift(id: string, outbox?: { storage: PrintStorage; checkoutKey: string }): Promise<ShiftPrintStatus> {
  const orderId = `shift:${id}`;
  directShiftPrints.add(orderId);
  try {
    if (outbox) {
      try { rememberSalePrint(outbox.storage, outbox.checkoutKey, { id: orderId, ticket_number: id }); }
      catch { /* The server journal and saved report can still recover printing. */ }
    }
    const { job, mode } = await submitShiftPrint(id, orderId);
    if (outbox) {
      try { forgetSalePrint(outbox.storage, outbox.checkoutKey, orderId); }
      catch { /* A retained intent rechecks the same journal entry. */ }
      if (typeof window !== 'undefined') window.dispatchEvent(new window.Event('pos-print-pending'));
    }
    return describeShiftPrint(job.state, mode);
  } finally { directShiftPrints.delete(orderId); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function dispatchSavedShiftCopy(id: string): Promise<ShiftPrintStatus> {
  if (!navigator.locks) throw new Error('Abre el POS desde la dirección segura de la caja para reimprimir.');
  const key = `pos-shift-copy:v1:${id.toLowerCase()}`;
  return navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('La reimpresión de este corte ya está en curso.');
    const copyId = localStorage.getItem(key) ?? crypto.randomUUID();
    if (!uuid.test(copyId)) throw new Error('Comprueba la copia pendiente en Impresión.');
    localStorage.setItem(key, copyId);
    const orderId = `shift-copy:${id}:${copyId}`.toLowerCase();
    const { job, mode } = await submitShiftPrint(id, orderId, copyId);
    if (job.state === 'submitted' || job.state === 'cancelled') localStorage.removeItem(key);
    return describeShiftPrint(job.state, mode, true);
  });
}

async function submitShiftPrint(id: string, orderId: string, copyId?: string): Promise<{ job: SalePrintJob; mode: 'mock' | 'windows' }> {
  const response = await fetch('/api/shift-printing', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'X-Pos-Print': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(copyId ? { shiftId: id, copyId } : { shiftId: id }),
    signal: AbortSignal.timeout(70_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'No se pudo comprobar la impresión del corte.');
  const job: SalePrintJob | undefined = Array.isArray(data.jobs) && data.jobs.length === 1 ? data.jobs[0] : undefined;
  if (job?.orderId !== orderId || job.audience !== 'customer' || !['mock', 'windows'].includes(data.mode))
    throw new Error('No se pudo comprobar la impresión del corte.');
  return { job, mode: data.mode };
}

function describeShiftPrint(state: SalePrintJob['state'], mode: 'mock' | 'windows', isCopy = false): ShiftPrintStatus {
  if (state === 'submitted') return {
    message: isCopy
      ? (mode === 'mock' ? 'Copia del corte registrada en la cola de prueba.' : 'Copia del corte enviada a la impresora.')
      : (mode === 'mock' ? 'Corte registrado en la cola de prueba.' : 'Corte enviado a la impresora.'),
    canCheckAgain: false,
  };
  if (state === 'uncertain') return {
    message: 'Salida del corte por comprobar. Revisa el papel y avisa al responsable antes de pedir otra copia.',
    canCheckAgain: false,
  };
  if (state === 'cancelled') return { message: 'La impresión del corte fue cancelada.', canCheckAgain: false };
  if (state === 'blocked') return {
    message: 'La impresión del corte está detenida. Revisa el papel y la conexión de la impresora.',
    canCheckAgain: true,
  };
  return { message: 'La impresión del corte está en curso.', canCheckAgain: true };
}
