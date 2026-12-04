import { execFile } from 'node:child_process';
import path from 'node:path';
import type { SalePrintDocument } from './sale-printing';

const rasterHeightLimit = 4096;
const rasterBandRows = 96;
const rasterFeed = Buffer.alloc(5, 10);
const graphicError = 'No se pudo preparar el diseño del ticket. Revisa los archivos y las fuentes de impresión de Lumma Fresh.';
const rasterTooLong = 'LUMMA_RECEIPT_GRAPHIC_TOO_LONG';
const supportedStyles = new Set(['brand', 'receipt-heading', 'separator', 'heading', 'receipt-total', 'drink', 'modifier', 'footer', 'mono']);

export function lummaRasterInput(document: SalePrintDocument) {
  const graphic = document.receiptGraphic;
  if (document.receiptLayout !== 'lumma-fresh-v1' || graphic?.version !== 1 || !['sale', 'cut'].includes(graphic.kind))
    throw new Error(graphicError);
  const lines = document.sections.at(-1) ?? [];
  const styles = document.styles?.at(-1) ?? [];
  const headings = document.sections.slice(0, -1).flat();
  if (!lines.length || lines.length !== styles.length || !Array.isArray(graphic.amounts) || headings.length > 2
    || headings.some(line => line !== 'REIMPRESIÓN' && line !== 'VENTA CANCELADA')) throw new Error(graphicError);
  const rows = [];
  let nextAmount = 0;
  for (let index = 0; index < lines.length; index++) {
    const pair = graphic.amounts[nextAmount];
    const style = styles[index];
    if (!supportedStyles.has(style) || typeof lines[index] !== 'string') throw new Error(graphicError);
    if (pair?.line === index) {
      if ((pair.count !== 1 && pair.count !== 2) || index + pair.count > lines.length
        || typeof pair.label !== 'string' || typeof pair.amount !== 'string'
        || (pair.count === 2 && (typeof lines[index + 1] !== 'string' || styles[index + 1] !== style))
        || lines.slice(index, index + pair.count).map(text => text.trim()).join(' ').replace(/\s+/g, ' ')
          !== `${pair.label} ${pair.amount}`.trim().replace(/\s+/g, ' ')) throw new Error(graphicError);
      rows.push({ style, text: pair.label, amount: pair.amount });
      index += pair.count - 1;
      nextAmount++;
    } else if (lines[index] || style === 'separator') {
      const diagnostic = document.testOnly && lines[index] === 'PRUEBA DE IMPRESIÓN · NO ES UNA VENTA';
      if (!diagnostic) rows.push({ style, text: lines[index], amount: '' });
    }
  }
  const sale = graphic.kind === 'sale';
  if (nextAmount !== graphic.amounts.length || rows.filter(row => row.style === 'separator').length !== (sale ? 2 : 4)
    || rows.filter(row => row.style === 'footer').length !== (sale ? 2 : 3)
    || rows.filter(row => row.style === 'brand').length !== 1 || rows.filter(row => row.style === 'receipt-total').length !== 1
    || !rows.some(row => row.style === 'receipt-heading')) throw new Error(graphicError);
  return { kind: graphic.kind, headings, rows, testOnly: document.testOnly === true };
}

function rasterBytes(encoded: string) {
  const body = encoded.trim();
  if (body.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error(graphicError);
  const bytes = Buffer.from(body, 'base64');
  if (bytes[0] !== 0x1b || bytes[1] !== 0x40) throw new Error(graphicError);
  let offset = 2, height = 0;
  while (offset + 8 <= bytes.length && bytes.readUInt32BE(offset) === 0x1d763000) {
    const width = bytes.readUInt16LE(offset + 4);
    const rows = bytes.readUInt16LE(offset + 6);
    if (width !== 48 || !rows || rows > rasterBandRows) throw new Error(graphicError);
    height += rows;
    offset += 8 + width * rows;
  }
  if (!height || height > rasterHeightLimit || !bytes.subarray(offset).equals(rasterFeed))
    throw new Error(graphicError);
  return bytes;
}

export async function renderLummaReceipt(executable: string, document: SalePrintDocument): Promise<Buffer | null> {
  const input = JSON.stringify(lummaRasterInput(document));
  const script = path.join(process.cwd(), 'scripts/smoothies/Render-LummaReceipt.ps1');
  const encoded = await new Promise<string | null>((resolve, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script],
      { timeout: 12_000, maxBuffer: 300_000, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else if (error.code === 2 && stdout.trim() === '' && stderr.trim() === rasterTooLong) resolve(null);
        else reject(new Error(graphicError));
      });
    child.stdin?.on('error', () => reject(new Error(graphicError)));
    child.stdin?.end(input + '\n');
  });
  return encoded === null ? null : rasterBytes(encoded);
}
