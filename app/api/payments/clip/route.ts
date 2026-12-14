import { clipReconcileHealth } from '@/lib/clip-reconcile-worker';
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

    if (body.action === 'manager_handoff') {
      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);
      if (!['retire_unsent','defer_terminal','cash_returned','cash_received','manual_receipt','manual_no_charge'].includes(body.resolution)
        || !Number.isInteger(body.generation) || body.generation<0 || body.generation>2147483647
        || body.confirmed !== true || typeof body.note !== 'string' || body.note.trim().length < 6 || body.note.trim().length > 120)
        throw new AccessError('Confirma la revisión y captura la referencia o nota.',400);
      const saved=await clipRpc(caller,'pos_clip_manager_handoff',{p_request:body.requestId,p_action:body.resolution,p_note:body.note.trim(),p_generation:body.generation});
      if (!saved) throw new AccessError('El estado cambió o el envío aún no terminó. Actualiza antes de continuar.',409);
      return reply({message:'Revisión del encargado registrada.'});
    }

    if (body.action === 'review_late_notification') {

      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);

      return reply(await new ClipGateway(service()).reviewLateNotification(body.requestId,actor.id));

    }

    if (body.action === 'resolve_duplicate_review') {

      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);

      if (!Number.isSafeInteger(body.revision) || body.revision < 0 || typeof body.transaction !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.transaction) || !['refund_confirmed','no_duplicate'].includes(body.outcome) || typeof body.note !== 'string' || body.note.trim().length < 6 || body.note.trim().length > 200)

        throw new AccessError('Indica el resultado y una referencia de la revisión.',400);

      const saved=await clipRpc(caller,'pos_clip_resolve_duplicate',{p_request:body.requestId,p_outcome:body.outcome,p_note:body.note.trim(),p_revision:body.revision,p_transaction:body.transaction});

      if (!saved) throw new AccessError('El pago cambió o falta resolver otro intento o registrar la venta. Actualiza la lista y revisa Clip.',409);

      return reply({message:'Revisión registrada. Los reembolsos se realizan en Clip.'});

    }

    if (body.action === 'ack_shift_adjustment') {

      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);

      const acknowledged=await clipRpc(caller,'pos_clip_ack_shift_adjustment',{p_request:body.requestId});

      if (!acknowledged) throw new AccessError('El ajuste sigue pendiente de conciliación.',409);

      return reply({message:'Ajuste revisado.'});

    }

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

    if (!requestId && params.get('shift_adjustments') === '1') {

      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);

      return reply({adjustments:await clipRpc(caller,'pos_clip_shift_adjustments',{})});

    }

    if (!requestId) {

      if (!actor.admin) throw new AccessError('Revisión exclusiva del responsable.',403);

      const offset=Number(params.get('offset')??0), reference=params.get('reference')?.trim()||null;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>100_000 || (reference && !/^[a-z0-9-]{1,100}$/i.test(reference)))
        throw new AccessError('Consulta de pagos inválida.',400);
      const rows=await clipRpc(caller,'pos_clip_pending_page',{p_offset:offset,p_reference:reference});
      if (!Array.isArray(rows)) throw new AccessError('No se pudo consultar la lista de pagos.',503);
      return reply({enabled:clipSettings().enabled,payments:rows.slice(0,100),hasMore:rows.length>100,managerPrints:await clipRpc(caller,'pos_clip_manager_prints',{}),...(params.get('health')==='1'?{worker:clipReconcileHealth()}:{})});

    }

    return reply(await new ClipGateway(service()).status(requestId,actor.admin ? null : actor.id));

  } catch (error) { return failure(error); }

}
