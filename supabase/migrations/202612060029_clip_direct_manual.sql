begin;

-- Prepare and retire the manual-only attempt in one transaction. An already
-- claimed or settled automatic attempt retains its original identity and state.
create function public.pos_clip_prepare_manual(p_request uuid, p_payload jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.pos_clip_prepare(p_request,p_payload);
  update cafe_private.clip_payments
    set state='failed', evidence=jsonb_build_object('preflight_failure','manual_selected'), updated_at=now()
    where request_id=p_request and actor_id=auth.uid() and state='prepared';
end $$;

-- Explicit cashier confirmation that the manual attempt collected no money.
-- Release and retire the identity atomically so a retry cannot reopen it.
create function public.pos_clip_return_unpaid(p_request uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then return; end if;
  update cafe_private.clip_payments set manual_started=false,updated_at=now()
    where request_id=p_request and actor_id=actor and state='failed' and result is null;
  if not found then raise exception 'El pago requiere revisión'; end if;
  perform public.pos_abandon_checkout(p_request);
end $$;

revoke all on function public.pos_clip_prepare_manual(uuid,jsonb),public.pos_clip_return_unpaid(uuid) from public,anon,service_role;
grant execute on function public.pos_clip_prepare_manual(uuid,jsonb),public.pos_clip_return_unpaid(uuid) to authenticated;
notify pgrst,'reload schema';
commit;
