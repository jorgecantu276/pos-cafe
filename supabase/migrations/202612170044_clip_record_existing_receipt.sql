begin;

create function cafe_private.clip_manual_handoff(p_request uuid,p_begin boolean,p_receipt_only boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); payment cafe_private.clip_payments;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or p_begin is null or p_receipt_only is null or (p_receipt_only and not p_begin) then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into payment from cafe_private.clip_payments where request_id=p_request and actor_id=actor and state='failed';
  if not found or payment.result is not null or payment.parked_done_at is not null then return false; end if;
  perform 1 from public.cash_registers where id=payment.register_id and status='open' and opened_by=actor for update;
  if not found then raise exception 'Revisa el turno antes de usar el cobro manual'; end if;
  -- The café has one drawer and one reader. Serialize manual and API
  -- initiation without accepting a terminal identifier from the browser.
  perform pg_advisory_xact_lock(hashtextextended('clip-cafe-reader',0));
  select * into payment from cafe_private.clip_payments where request_id=p_request and actor_id=actor and state='failed' for update;
  if not found or payment.result is not null or payment.parked_done_at is not null then return false; end if;
  if p_receipt_only and (payment.cash_collection_started or payment.evidence->>'late_webhook'='true'
    or payment.evidence->>'provider_recheck'='true') then return false; end if;
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then
    raise exception 'Solicitud descartada; revisa el pago con el responsable';
  end if;
  if payment.manual_started=p_begin then return false; end if;
  if p_begin then
    if not p_receipt_only and exists(select 1 from cafe_private.clip_payments p where p.request_id<>p_request
      and ((p.state not in ('failed','completed') and p.reader_released_at is null)
        or (p.manual_started and p.result is null and p.manual_reader_released_at is null))) then
      raise exception 'La terminal tiene un cobro en curso';
    end if;
    if payment.parked_at is null then
      if not p_receipt_only then
        if payment.payload->>'phone_order_id' is not null then payment.quote:=cafe_private.phone_payment_quote(payment.payload);
        else payment.quote:=cafe_private.clip_quote(p_request,payment.payload); end if;
      end if;
      perform cafe_private.hold_clip_inventory(payment);
    end if;
  end if;
  update cafe_private.clip_payments set manual_started=p_begin,
    manual_reader_released_at=case when p_receipt_only then clock_timestamp() end,
    manual_receipt_required=manual_receipt_required or p_receipt_only,
    quote=payment.quote,updated_at=now() where request_id=p_request;
  return true;
end $$;

revoke all on function cafe_private.clip_manual_handoff(uuid,boolean,boolean) from public,anon,authenticated,service_role;

create or replace function public.pos_clip_manual_handoff(p_request uuid,p_begin boolean) returns boolean
language sql security definer set search_path='' as $$
  select cafe_private.clip_manual_handoff(p_request,p_begin,false);
$$;

-- The cashier already has a receipt. Opening this form never reserves PinPad.
create function public.pos_clip_begin_manual_receipt(p_request uuid) returns boolean
language sql security definer set search_path='' as $$
  select cafe_private.clip_manual_handoff(p_request,true,true);
$$;

revoke all on function public.pos_clip_begin_manual_receipt(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_begin_manual_receipt(uuid) to authenticated;

notify pgrst,'reload schema';
commit;
