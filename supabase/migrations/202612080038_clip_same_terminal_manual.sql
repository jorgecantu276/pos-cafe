begin;

-- Local dispatch completion is audit evidence only.
alter table cafe_private.clip_payments add column dispatch_local_finished_at timestamptz;
create function public.pos_clip_finish_local_dispatch(p_request uuid,p_actor uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments set dispatch_local_finished_at=coalesce(dispatch_local_finished_at,now())
    where request_id=p_request and actor_id=p_actor and terminal_serial is not null and state<>'prepared';
  return found;
end $$;
revoke all on function public.pos_clip_finish_local_dispatch(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_finish_local_dispatch(uuid,uuid) to service_role;

-- Preserve replay for old attempts and require a unique reference on new ones.
alter table cafe_private.clip_payments
  add column manual_receipt text,
  add column manual_receipt_required boolean not null default false;
alter table cafe_private.clip_payments alter column manual_receipt_required set default true;
create unique index clip_manual_receipt_unique on cafe_private.clip_payments(manual_receipt) where manual_receipt is not null;
alter function public.pos_clip_record_manual(uuid) rename to pos_clip_record_manual_before_receipts;
revoke all on function public.pos_clip_record_manual_before_receipts(uuid) from public,anon,authenticated,service_role;

create function public.pos_clip_record_manual(p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is not null and p_request is not null then
    perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text||p_request::text,0));
  end if;
  if exists(select 1 from cafe_private.clip_payments p
    where p.request_id=p_request and p.actor_id=auth.uid() and p.result is null
      and p.manual_receipt_required and p.manual_receipt is null) then
    raise exception 'Ingresa la referencia del comprobante de Clip' using errcode='22023';
  end if;
  return public.pos_clip_record_manual_before_receipts(p_request);
end $$;
revoke all on function public.pos_clip_record_manual(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_record_manual(uuid) to authenticated;

create function public.pos_clip_record_manual_receipt(p_request uuid,p_receipt text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  receipt_key text:=upper(btrim(p_receipt));
  payment cafe_private.clip_payments;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if receipt_key is null or length(receipt_key) not between 1 and 120 or receipt_key ~ '[[:cntrl:]]' then
    raise exception 'Ingresa la referencia del comprobante de Clip' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into payment from cafe_private.clip_payments
    where request_id=p_request and actor_id=actor and manual_started and state='failed';
  if not found then raise exception 'No hay un cobro manual para ese pedido'; end if;
  perform 1 from public.cash_registers where id=payment.register_id for update;
  select * into payment from cafe_private.clip_payments where request_id=p_request for update;
  if not payment.manual_started or payment.state<>'failed' then
    raise exception 'El estado del cobro manual cambió';
  end if;
  if payment.manual_receipt is not null and payment.manual_receipt<>receipt_key then
    raise exception 'El pedido ya tiene otro comprobante';
  end if;
  begin
    update cafe_private.clip_payments set manual_receipt=receipt_key where request_id=p_request;
  exception when unique_violation then
    raise exception 'Ese comprobante ya se usó en otro pedido' using errcode='23505';
  end;
  return public.pos_clip_record_manual_before_receipts(p_request);
end $$;
revoke all on function public.pos_clip_record_manual_receipt(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_record_manual_receipt(uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
