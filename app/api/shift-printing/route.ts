import path from 'node:path';
import { posProfile } from '@/lib/pos-profile';
import { requireLocalPrintRequest } from '@/lib/print-dispatch-server';
import { PrintJournal } from '@/lib/print-journal-server';
import { handleShiftPrintRequest } from '@/lib/shift-printing-server';
import { serverSupabase } from '@/lib/supabase-server';
import { AccessError } from '@/lib/user-management';
import { printConfig, printerAdapter } from '@/lib/windows-print-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Cookie' };

export async function POST(request: Request) {
  let journal: PrintJournal | undefined;
  try {
    requireLocalPrintRequest(request);
    if (posProfile.id !== 'smoothies') throw new AccessError('Impresión de corte no disponible.', 404);
    const config = printConfig();
    journal = new PrintJournal(path.join(config.directory, `${config.mode}-jobs.sqlite`), printerAdapter(config));
    return Response.json(await handleShiftPrintRequest(request, await serverSupabase(), journal, config), { headers });
  } catch (error) {
    return Response.json({
      error: error instanceof AccessError ? error.message
        : 'No se pudo consultar la impresión del corte. El estado del turno se revisa en Cortes.',
    }, { status: error instanceof AccessError ? error.status : 503, headers });
  } finally { journal?.close(); }
}
