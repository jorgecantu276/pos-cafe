import { escapeHtml, writePrintDocument } from './printing';
import { canReprintCustomerReceipt, type PrintLineStyle, type SalePrintDocument, type SalePrintJob } from './sale-printing';
import { posProfile } from './pos-profile';

function renderLummaReprintLine(line: string, style?: PrintLineStyle) {
  if (style === 'separator') return '<hr style="border:0;border-top:1px solid #000;margin:2mm 0"/>';
  if (!line.trim()) return '<div style="height:1.5mm"></div>';
  const amount = /^(.*?) {2,}([+]?\$-?\d+\.\d{2}(?: MXN)?)$/.exec(line);
  const content = amount
    ? `<span>${escapeHtml(amount[1])}</span><span style="text-align:right;white-space:nowrap">${escapeHtml(amount[2])}</span>`
    : escapeHtml(line);
  const centered = style === 'brand' || style === 'receipt-heading' || style === 'footer';
  const weight = style === 'brand' || style === 'drink' || style === 'receipt-total' || style === 'receipt-heading' || style === 'heading' ? 700 : 400;
  const size = style === 'brand' ? '20pt' : style === 'receipt-total' ? '11pt' : '8pt';
  return `<div style="white-space:pre-wrap;font-size:${size};font-weight:${weight};text-align:${centered ? 'center' : 'left'};${
    amount ? 'display:grid;grid-template-columns:minmax(0,1fr) auto;gap:1.5mm;' : ''
  }${style === 'brand' ? 'font-family:Georgia,serif;' : ''}">${content}</div>`;
}

export function renderReceiptReprint(document: SalePrintDocument, status: string, source: 'stored' | 'snapshot' | 'legacy'): string {
  const lumma = document.receiptLayout === 'lumma-fresh-v1';
  const branded = document.receiptBranding?.version === 1;
  const qrRows = document.receiptBranding?.qrRows ?? [];
  const qr = qrRows.length >= 21 && qrRows.length <= 177 && qrRows.every(row=>row.length===qrRows.length&&/^[01]+$/.test(row))
    ? `<svg role="img" aria-label="QR de Instagram" viewBox="0 0 ${qrRows.length} ${qrRows.length}" style="display:block;width:24mm;height:24mm;margin:1mm auto;shape-rendering:crispEdges"><rect width="100%" height="100%" fill="white"/>${qrRows.flatMap((row,y)=>Array.from(row,(bit,x)=>bit==='1'?`<rect x="${x}" y="${y}" width="1" height="1"/>`:'')).join('')}</svg>` : '';
  const lines = document.sections.flatMap((section,s)=>section.map((line,i)=>{
    const style=document.styles?.[s]?.[i];
    if (lumma) return renderLummaReprintLine(line, style);
    if(!branded)return `<div style="white-space:pre-wrap;font-family:monospace">${escapeHtml(line)}</div>`;
    if(style==='logo')return '<svg role="img" aria-label="Cariñito Mío Taller Repostero" viewBox="185 280 820 640" style="display:block;width:43mm;height:33.5mm;margin:auto"><image href="/receipt-branding/carinito-logo-v1.jpg" width="1200" height="1200"/></svg>';
    if(style==='qr')return qr;
    if(style==='separator')return '<hr style="border:0;border-top:1px solid black;margin:2mm 0"/>';
    const cells=line.trim().split(/\s{2,}/);
    if(style==='mono'&&cells.length===3&&((cells[0]==='CANT.'&&cells[1]==='P.UNITARIO'&&cells[2]==='IMPORTE')
      ||(/^\d+$/.test(cells[0])&&cells.slice(1).every(value=>/^\$-?\d+\.\d{2}$/.test(value))))) {
      return `<div style="display:grid;grid-template-columns:25% 38% 37%;font-size:8.5pt;font-weight:bold">${cells.map((value,i)=>`<span style="text-align:${i===0?'left':i===1?'center':'right'}">${escapeHtml(value)}</span>`).join('')}</div>`;
    }
    const centered=['receipt-heading','receipt-total','phone','issuer','meta','quote','social'].includes(style??'');
    const size=style==='receipt-heading'?14:style==='receipt-total'?15:style==='social'?11:style==='quote'?10:8.5;
    return `<div style="white-space:pre-wrap;font-weight:bold;font-size:${size}pt;text-align:${centered?'center':'left'};${style==='quote'?'font-family:Georgia,serif;font-style:italic;':''}">${escapeHtml(line)}</div>`;
  }));
  return `<main style="padding:3mm;font-family:Arial,sans-serif;font-size:11px;line-height:1.4;overflow-wrap:anywhere">
    <h2 style="text-align:center">REIMPRESIÓN</h2>
    ${['cancelled', 'canceled'].includes(status) ? '<h2>VENTA CANCELADA</h2>' : ''}
    ${source !== 'stored' ? `<p>${document.nonFiscal ? 'Copia de la venta guardada.' : 'Copia de la venta guardada con los datos fiscales actuales.'}</p>` : ''}
    ${source === 'legacy' ? '<p>VENTA ANTIGUA: faltan datos del comprobante original.</p>' : ''}
    ${lines.join('')}
  </main>`;
}

// The caller opens this window synchronously from the tap, before any I/O.
// This preserves the explicit Windows dialog and avoids popup blocking.
type ReceiptSelector = { orderId?: string; ticketNumber?: string };

export async function printHistoricalReceipt(target: Window, selector: ReceiptSelector = {}) {
  try {
    target.document.body.textContent = 'Recuperando comprobante…';
    const response = await fetch(`/api/receipts?${new URLSearchParams(selector)}`, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'No se pudo recuperar el comprobante.');
    if (!canReprintCustomerReceipt(result.document, posProfile.id)) throw new Error('El comprobante está incompleto.');
    const width = posProfile.id === 'smoothies' ? 'receipt-58mm' : 'receipt';
    writePrintDocument(target, renderReceiptReprint(result.document, result.status, result.source), width, `Reimpresión - #${result.ticket}`);
  } catch (error) { target.close(); throw error; }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pendingCopyKey = (orderId: string) => `pos-receipt-copy:v1:${orderId}`;

export async function dispatchHistoricalReceipt(selector: ReceiptSelector = {}) {
  if (!navigator.locks) throw new Error('Abre la dirección HTTPS de la caja para reimprimir.');
  const saleSelector = selector.orderId ?? selector.ticketNumber ?? 'latest';
  const selectionKey = `pos-receipt-selection:v1:${saleSelector}`;
  const storage = window.localStorage;
  // Serialize each selector until the server resolves it. Different selectors
  // for the same sale then share a second lock and the same durable copy ID.
  return navigator.locks.request(selectionKey, { ifAvailable: true }, async selectionLock => {
    if (!selectionLock) throw new Error('Esta reimpresión ya está en curso.');
    let orderId = selector.orderId;
    const pendingOrder = storage.getItem(selectionKey);
    if (!orderId && pendingOrder && storage.getItem(pendingCopyKey(pendingOrder))) orderId = pendingOrder;
    if (!orderId) {
      const query = new URLSearchParams(selector);
      const response = await fetch(`/api/receipts?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'No se pudo recuperar el comprobante.');
      orderId = result.orderId;
    }
    if (!orderId || !uuid.test(orderId)) throw new Error('El comprobante está incompleto.');
    const key = pendingCopyKey(orderId);
    return navigator.locks.request(key, { ifAvailable: true }, async copyLock => {
      if (!copyLock) throw new Error('Esta reimpresión ya está en curso.');
      const copyId = storage.getItem(key) ?? crypto.randomUUID();
      if (!uuid.test(copyId)) throw new Error('Revisa la reimpresión pendiente en Impresión.');
      storage.setItem(selectionKey, orderId);
      storage.setItem(key, copyId);
      try {
        const response = await fetch('/api/receipts', {
          method: 'POST', cache: 'no-store',
          headers: { 'Content-Type': 'application/json', 'X-Pos-Print': '1' },
          body: JSON.stringify({ orderId, copyId }), signal: AbortSignal.timeout(70_000),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'No se confirmó la reimpresión. Comprueba la misma copia en Impresión.');
        const job = (result.jobs as SalePrintJob[] | undefined)?.[0];
        if (job?.orderId !== `receipt-copy:${orderId}:${copyId}`.toLowerCase())
          throw new Error('No se pudo comprobar la reimpresión.');
        if (job.state === 'submitted' || job.state === 'cancelled') {
          storage.removeItem(key);
          storage.removeItem(selectionKey);
        }
        if (job.state !== 'submitted') throw new Error(job.message);
        return result.mode === 'mock' ? 'Copia registrada en impresión de prueba.' : 'Copia enviada a la impresora de la caja.';
      } finally {
        window.dispatchEvent(new window.Event('pos-print-pending'));
      }
    });
  });
}
