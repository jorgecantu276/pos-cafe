import path from 'node:path';
import { serverSupabase } from '@/lib/supabase-server';
import { handleReceiptCopyRequest, handleReceiptRequest } from '@/lib/receipt-reprint-server';
import { PrintJournal } from '@/lib/print-journal-server';
import { requireLocalPrintRequest } from '@/lib/print-dispatch-server';
import { printConfig, printerAdapter } from '@/lib/windows-print-server';
import { AccessError } from '@/lib/user-management';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Cookie' };
export async function GET(request: Request) {
  try { return Response.json(await handleReceiptRequest(request, await serverSupabase()), { headers }); }
  catch (error) {
    return Response.json({ error: error instanceof AccessError ? error.message : 'No se pudo recuperar el comprobante. Revisa la conexión y la configuración del emisor.' },
      { status: error instanceof AccessError ? error.status : 503, headers });
  }
}

export async function POST(request: Request) {
  let journal: PrintJournal | undefined;
  try {
    requireLocalPrintRequest(request);
    const config = printConfig();
    journal = new PrintJournal(path.join(config.directory, `${config.mode}-jobs.sqlite`), printerAdapter(config));
    return Response.json(await handleReceiptCopyRequest(request, await serverSupabase(), journal, config), { headers });
  } catch (error) {
    return Response.json({ error: error instanceof AccessError ? error.message : 'No se confirmó la reimpresión. Comprueba la misma copia en Impresión.' },
      { status: error instanceof AccessError ? error.status : 503, headers });
  } finally { journal?.close(); }
}
