import { createClient } from '@supabase/supabase-js';
import { serverSupabase } from '@/lib/supabase-server';
import { ClipGateway, ClipNotSent, clipProviderId, clipRpc, clipStaff } from '@/lib/clip-server';
import { clipSettings } from '@/lib/clip-config';
import { AccessError } from '@/lib/user-management';
import { requestOriginMatches } from '@/lib/request-origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const reply = (data: unknown, status = 200) => Response.json(data, {status,headers:{'Cache-Control':'private, no-store, max-age=0',Vary:'Cookie'}});
function service() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new AccessError('Falta configurar el servicio de pagos.', 503);
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false,autoRefreshToken:false}});
}
const failure = (error: unknown) => reply({error:error instanceof AccessError ? error.message : 'No se confirmó el pago. Consulta el mismo pago antes de continuar.',...(error instanceof ClipNotSent ? {notSent:true} : {}),...(error instanceof AccessError && error.status === 404 ? {notFound:true} : {})},error instanceof AccessError ? error.status : 503);
export async function POST(request: Request) {
  try {
    const caller = await serverSupabase(), actor = await clipStaff(caller);
    if (!requestOriginMatches(request, { requireOrigin: true })) throw new AccessError('Origen de solicitud inválido.',403);
    const raw = await request.text();
    if (raw.length > 256_000) throw new AccessError('Pedido demasiado grande.',400);
    const body = JSON.parse(raw);
    if (!body || typeof body.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.requestId)) throw new AccessError('Pago inválido.',400);
    if (body.action === 'resolve_no_capture' || body.action === 'resolve_known_no_capture') {
      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);
      if (typeof body.confirmation !== 'string' || body.confirmation.trim().length < 6 || body.confirmation.trim().length > 120)
        throw new AccessError('Ingresa el folio de confirmación de soporte de Clip.',400);
      if (body.action === 'resolve_known_no_capture') {
        const status = await new ClipGateway(service()).status(body.requestId,null,undefined,false,
          {admin:actor.id,confirmation:body.confirmation.trim()});
        if (!['failed','canceled','completed','manual_pending'].includes(status.state))
          throw new AccessError('Clip aún no confirma el cierre de ese intento. Consulta el pago antes de continuar.',409);
        return reply(status);
      }
      const resolved = await clipRpc(caller,'pos_clip_resolve_no_capture',{p_request:body.requestId,p_confirmation:body.confirmation});
      if (!resolved) throw new AccessError('El pago cambió, tiene un folio disponible o todavía está en revisión. Actualiza el estado.',409);
      return reply({message:'Clip confirmó que no hubo cobro. Caja puede continuar con el pedido.'});
    }
    const db = service(), gateway = new ClipGateway(db);
    if (body.action === 'cancel_unclaimed') return reply(await gateway.cancelUnclaimed(body.requestId,actor.id));
    if (body.action === 'confirm_canceled_before_card') {
      const status = await gateway.status(body.requestId,actor.id,undefined,true,undefined,body.terminalCanceled === true);
      if (status.state !== 'canceled' && status.state !== 'failed') throw new AccessError('No se confirmó la cancelación sin cargo. Comprueba el mismo pago antes de continuar.',409);
      return reply(status);
    }
    if (body.action === 'reconcile') {
      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);
      if (!clipProviderId(body.providerId)) throw new AccessError('Identificador CLIP inválido.',400);
      return reply(await gateway.status(body.requestId,null,body.providerId));
    }
    if (body.action !== undefined || (body.mode !== undefined && body.mode !== 'manual') || !body.payload || body.payload.payment_method !== 'tarjeta') throw new AccessError('Pedido CLIP inválido.',400);
    // Existing payments remain recoverable by GET even after switching integration off.
    if (!clipSettings().enabled) throw new AccessError('CLIP aún no está configurado o activado.',503);
    const manual = body.mode === 'manual';
    await clipRpc(caller,manual ? 'pos_clip_prepare_manual' : 'pos_clip_prepare',{p_request:body.requestId,p_payload:body.payload});
    return reply(manual ? await gateway.status(body.requestId,actor.id) : await gateway.start(body.requestId,actor.id));
  } catch (error) { return failure(error); }
}
export async function GET(request: Request) {
  try {
    const caller = await serverSupabase(), actor = await clipStaff(caller);
    const params = new URL(request.url).searchParams;
    const requestId = params.get('request');
    if (!requestId && params.get('reader') === '1') return reply(await new ClipGateway(caller).readerStatus());
    if (!requestId) {
      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);
      return reply({enabled:clipSettings().enabled,payments:await clipRpc(caller,'pos_clip_pending',{})});
    }
    return reply(await new ClipGateway(service()).status(requestId,actor.admin ? null : actor.id));
  } catch (error) { return failure(error); }
}
