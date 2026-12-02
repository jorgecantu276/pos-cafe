import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import machine from '../config/cafe-printers.json';
import type { PrintAdapter, PreparedPrint } from './print-journal-server';
import { printDocumentProfile, type PrintQueues, type SalePrintDocument, type SalePrintJob } from './sale-printing';

export interface PrintConfig {
  mode: 'mock' | 'windows'; directory: string;
  queues: PrintQueues;
  baristaStock: { widthMm: number; heightMm: number } | null;
  mockFaults?: string;
  smoothiesReceiptPort?: string;
  smoothiesEnabledAt?: number;
}
export function printConfig(env: Record<string, string | undefined> = process.env): PrintConfig {
  if (!['mock', 'windows'].includes(env.POS_PRINT_MODE ?? '')) throw new Error('La impresión local no está configurada.');
  if (!env.POS_PRINT_DATA_DIR || !path.isAbsolute(env.POS_PRINT_DATA_DIR)) throw new Error('Configura una carpeta absoluta y permanente para el registro de impresión.');
  if (/^(?:\\\\|\/\/)/.test(env.POS_PRINT_DATA_DIR)) throw new Error('El registro de impresión requiere un disco local; no uses una carpeta de red.');
  const smoothiesReceiptPort = env.POS_PRINT_SMOOTHIES_RECEIPT_PORT || undefined;
  const smoothiesEnabledAt = smoothiesReceiptPort ? Date.parse(env.POS_PRINT_SMOOTHIES_ENABLED_AT ?? '') : undefined;
  if (smoothiesReceiptPort && (env.NEXT_PUBLIC_POS_PROFILE !== 'smoothies' || env.POS_PRINT_MODE !== 'windows'
    || !/^COM[1-9]\d{0,2}$/.test(smoothiesReceiptPort) || !Number.isFinite(smoothiesEnabledAt))) {
    throw new Error('Configura el puerto Bluetooth saliente de Smoothies.');
  }
  const queues = { customer: smoothiesReceiptPort || env.POS_PRINT_CUSTOMER_QUEUE || machine.customer.queue, barista: env.POS_PRINT_BARISTA_QUEUE || machine.barista.queue };
  if (queues.customer.toLowerCase() === queues.barista.toLowerCase()) throw new Error('Configura una impresora distinta para tickets y etiquetas.');
  const widthMm = Number(env.POS_PRINT_BARISTA_WIDTH_MM || machine.barista.selectedWidthMm), heightMm = Number(env.POS_PRINT_BARISTA_HEIGHT_MM || machine.barista.selectedHeightMm);
  return { mode: env.POS_PRINT_MODE as PrintConfig['mode'], directory: env.POS_PRINT_DATA_DIR, queues,
    baristaStock: env.POS_PRINT_BARISTA_STOCK_CONFIRMED === '1' && widthMm >= 25 && widthMm <= 150 && heightMm >= 20 && heightMm <= 300 ? { widthMm, heightMm } : null,
    mockFaults: env.POS_PRINT_MOCK_FAULTS, smoothiesReceiptPort, smoothiesEnabledAt };
}

export function printerAdapter(config: PrintConfig): PrintAdapter {
  return { async prepare(job, document) {
    if (config.mode === 'mock') {
      let fault: string | undefined;
      if (config.mockFaults) {
        try { fault = JSON.parse(readFileSync(config.mockFaults, 'utf8'))[job.audience]; }
        catch { throw new Error('No se pudo leer la simulación de impresora.'); }
      }
      if (fault === 'offline') throw new Error('Simulación: impresora desconectada antes del envío.');
      return { async submit() {
        const filename = path.join(config.directory, 'mock-spool.jsonl');
        appendFileSync(filename, JSON.stringify({ orderId: job.orderId, audience: job.audience, queue: job.queue, document }) + '\n', 'utf8');
        const fd = openSync(filename, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
        if (fault === 'uncertain') throw new Error('Simulated lost spool acknowledgment');
      }, dispose() {} };
    }
    if (process.platform !== 'win32') throw new Error('La impresión física requiere Windows en la PC de caja.');
    if (config.smoothiesReceiptPort) {
      if (job.audience !== 'customer' || job.queue !== config.smoothiesReceiptPort
        || (document.issuerComplete !== true && document.nonFiscal !== true && !document.testOnly)) {
        throw new Error('La copia no corresponde a la impresora Bluetooth de Smoothies.');
      }
      return windowsPrepare(job, document, config);
    }
    if (job.audience === 'customer' && document.kind!=='phone' && document.issuerComplete !== true && !document.testOnly) throw new Error('Faltan los datos fiscales del emisor. Pide al responsable que los configure.');
    if (printDocumentProfile(job.audience,document) === 'barista' && !config.baristaStock) throw new Error('Falta confirmar el tamaño de las etiquetas y el controlador Bluetooth.');
    return windowsPrepare(job, document, config);
  } };
}

export function windowsPrintInput(job: SalePrintJob, document: SalePrintDocument, config: PrintConfig) {
  const profile=printDocumentProfile(job.audience,document);
  return { queue: job.queue, title: `${document.title} ${job.orderId} ${job.audience}`,
    sections: document.sections, styles: document.styles, labelLayout:document.labelLayout, referenceLabels:document.referenceLabels, receiptBranding: document.receiptBranding, verticalLabel: profile === 'barista', layoutTitle: document.title, fontPoints: profile === 'barista' ? 9 : 11,
    identity: { driver: machine[profile].driver, port: machine[profile].port },
    stock: profile === 'barista' ? config.baristaStock : { widthMm: machine.customer.paperWidthMm, heightMm: machine.customer.paperHeightMm } };
}

export function bluetoothReceiptBytes(document: SalePrintDocument) {
  const lines = document.sections.flatMap(section => section.flatMap(line => {
    const text = line.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^ -~]/g, ' ').trimEnd();
    return text.match(/.{1,32}/g) ?? [''];
  }));
  const content = Buffer.from(lines.join('\n') + '\n\n\n\n', 'ascii');
  return Buffer.concat([Buffer.from([0x1b, 0x40]), content]);
}

async function windowsPrepare(job: SalePrintJob, document: SalePrintDocument, config: PrintConfig): Promise<PreparedPrint> {
  // Run the helper under the signed-in cashier's Windows account.
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const helper = config.smoothiesReceiptPort ? 'scripts/smoothies/Print-BluetoothReceipt.ps1' : 'scripts/printing/windows-print.ps1';
  const input = config.smoothiesReceiptPort
    ? { port: config.smoothiesReceiptPort, bytes: bluetoothReceiptBytes(document).toString('base64') }
    : windowsPrintInput(job, document, config);
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(process.cwd(), helper)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  let doneResolve!: () => void, doneReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const done = new Promise<void>((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
  void done.catch(() => {});
  let finished = false;
  const fail = () => { const error = new Error('El servicio de impresión no respondió. Revisa la impresora en Windows.'); readyReject(error); doneReject(error); };
  let timer = setTimeout(() => { fail(); child.kill(); }, 30_000);
  child.on('error', fail); child.stdin.on('error', fail);
  child.stderr.resume(); // Driver diagnostics may contain local paths; never return them to clients.
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.state === 'ready') readyResolve();
      else if (message.state === 'submitted') { finished = true; doneResolve(); }
      else { readyReject(new Error(message.code === 'dessert-content-too-long'
        ? 'Los postres no caben en una etiqueta. Consulta el ticket de la orden para prepararlos.'
        : 'No se pudo enviar la copia. Revisa la conexión y la configuración de la impresora.')); doneReject(new Error('Print helper failed')); }
    } catch { fail(); }
  });
  child.on('exit', () => { clearTimeout(timer); if (!finished) fail(); });
  child.stdin.write(JSON.stringify(input) + '\n');
  try { await ready; }
  catch (error) { clearTimeout(timer); child.kill(); lines.close(); throw error; }
  return { async submit() {
    clearTimeout(timer); timer = setTimeout(() => { fail(); child.kill(); }, 30_000);
    child.stdin.end('PRINT\n');
    await done;
  }, dispose() { clearTimeout(timer); child.kill(); lines.close(); } };
}
