begin;

-- A parked request has its own reconciliation identity and need not reserve
-- the cashier forever. The terminal index is
-- retained only while a request may still occupy that reader.
drop index cafe_private.clip_one_unresolved_actor;
create unique index clip_one_unresolved_actor on cafe_private.clip_payments(actor_id)
  where state not in ('failed','completed') and parked_at is null;
-- Serial casing must not create a second lock for the same physical reader.
alter table cafe_private.clip_payments
  add column manager_generation integer not null default 0,
  add column dispatch_claimed_at timestamptz,
  add column reader_released_at timestamptz,
  add column reader_release_status text check(reader_release_status in ('APPROVED','COMPLETED','CANCELED','REJECTED'));
drop index cafe_private.clip_one_unresolved_terminal;
create unique index clip_one_unresolved_terminal on cafe_private.clip_payments(upper(terminal_serial))
  where state not in ('failed','completed') and reader_released_at is null;

create function cafe_private.clip_record_dispatch_claim() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.state='dispatching' and old.state='prepared' then new.dispatch_claimed_at:=clock_timestamp(); end if;
  return new;
end $$;
create trigger clip_dispatch_claim_clock before update of state on cafe_private.clip_payments
  for each row execute function cafe_private.clip_record_dispatch_claim();

-- Device release uses the terminal result, independent of financial evidence.
-- The trusted gateway supplies the authenticated PinPad response. A cashier
-- cannot grant this release and the original attempt remains in its state.
create function public.pos_clip_release_reader(p_request uuid,p_actor uuid,p_provider text,p_serial text,p_status text,p_revision bigint)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if p_provider is null or p_serial is null or p_status is null
    or p_status not in ('APPROVED','COMPLETED','CANCELED','REJECTED') then return false; end if;
  update cafe_private.clip_payments set
    reader_released_at=coalesce(reader_released_at,now()),
    reader_release_status=coalesce(reader_release_status,p_status)
    where request_id=p_request and actor_id=p_actor and provider_id=p_provider
      and terminal_serial=p_serial and state in ('dispatching','pending','review')
      and parked_at is not null and late_webhook_revision=p_revision;
  return found;
end $$;
revoke all on function public.pos_clip_release_reader(uuid,uuid,text,text,text,bigint) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_release_reader(uuid,uuid,text,text,text,bigint) to service_role;


create or replace function public.pos_clip_prepare(p_request uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare payment cafe_private.clip_payments; snapshot jsonb; begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or p_payload is null or jsonb_typeof(p_payload)<>'object' or length(p_payload::text)>256000
    or p_payload->>'payment_method' is distinct from 'tarjeta' then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text||p_request::text,0));
  perform 1 from public.cash_registers where id=(p_payload->>'register_id')::uuid for update;
  select * into payment from cafe_private.clip_payments where request_id=p_request;
  if found then
    if payment.actor_id<>auth.uid() then raise exception 'Pago de otro cajero' using errcode='42501'; end if;
    if payment.payload is distinct from p_payload then raise exception 'La identidad del pago cambió'; end if;
    return jsonb_build_object('request_id',p_request,'state',payment.state);
  end if;
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=auth.uid() and request_id=p_request) then
    raise exception 'La solicitud ya fue retirada' using errcode='PCL01';
  end if;
  if exists(select 1 from public.orders where cashier_id=auth.uid() and request_id=p_request) then
    raise exception 'La venta ya existe; recupera su comprobante';
  end if;
  if exists(select 1 from cafe_private.clip_payments p where p.actor_id=auth.uid()
    and (p.state not in ('failed','completed') or (p.manual_started and p.result is null))
    and p.parked_at is null) then
    raise exception 'Resuelve el pago CLIP pendiente';
  end if;
  begin
    if p_payload->>'phone_order_id' is not null then snapshot:=cafe_private.phone_payment_quote(p_payload);
    else
      perform cafe_private.require_order_pager(p_payload);
      snapshot:=cafe_private.clip_quote(p_request,p_payload);
    end if;
  exception when sqlstate 'P0001' or sqlstate '22P02' or sqlstate '22003' or sqlstate '22023' then
    raise exception 'Revisa el pedido antes de enviar a CLIP' using errcode='PCL01';
  end;
  insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote)
    values(p_request,auth.uid(),(p_payload->>'register_id')::uuid,p_payload,snapshot);
  return jsonb_build_object('request_id',p_request,'state','prepared');
end $$;

-- Staff confirms the physical interaction is over. Financial state stays open.
alter table cafe_private.clip_payments add column manual_reader_released_at timestamptz;
create function public.pos_clip_release_manual_reader(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  perform pg_advisory_xact_lock(hashtextextended('clip-cafe-reader',0));
  update cafe_private.clip_payments set manual_reader_released_at=coalesce(manual_reader_released_at,now()),
    parked_at=coalesce(parked_at,now()),updated_at=now()
    where request_id=p_request and actor_id=actor and state='failed' and manual_started
      and result is null and parked_done_at is null;
  return found;
end $$;
revoke all on function public.pos_clip_release_manual_reader(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_release_manual_reader(uuid) to authenticated;

create or replace function public.pos_clip_manual_handoff(p_request uuid,p_begin boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); payment cafe_private.clip_payments;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or p_begin is null then raise exception 'Solicitud CLIP inválida'; end if;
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
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then
    raise exception 'Solicitud descartada; revisa el pago con el responsable';
  end if;
  if payment.manual_started=p_begin then return false; end if;
  if p_begin then
    if exists(select 1 from cafe_private.clip_payments p where p.request_id<>p_request
      and ((p.state not in ('failed','completed') and p.reader_released_at is null)
        or (p.manual_started and p.result is null and p.manual_reader_released_at is null))) then
      raise exception 'La terminal tiene un cobro en curso';
    end if;
    if payment.parked_at is null then
      if payment.payload->>'phone_order_id' is not null then payment.quote:=cafe_private.phone_payment_quote(payment.payload);
      else payment.quote:=cafe_private.clip_quote(p_request,payment.payload); end if;
      perform cafe_private.hold_clip_inventory(payment);
    end if;
  end if;
  update cafe_private.clip_payments set manual_started=p_begin,manual_reader_released_at=null,quote=payment.quote,updated_at=now() where request_id=p_request;
  return true;
end $$;

-- Serialize automatic and manual claims for the café's one reader.
alter function public.pos_clip_claim(uuid,uuid,text) rename to pos_clip_claim_before_manual_terminal_fence;
create function public.pos_clip_claim(p_request uuid,p_actor uuid,p_terminal text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare serial text:=upper(btrim(p_terminal)); conflict_name text;
begin
  if serial is null or serial !~ '^[A-Z0-9-]{5,80}$' then raise exception 'Terminal inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended('clip-cafe-reader',0));
  if exists(select 1 from cafe_private.clip_payments p
    where p.request_id<>p_request and p.manual_started and p.result is null and p.manual_reader_released_at is null) then
    return jsonb_build_object('claimed',false,'reason','terminal_busy');
  end if;
  begin
    return public.pos_clip_claim_before_manual_terminal_fence(p_request,p_actor,p_terminal);
  exception when unique_violation then
    get stacked diagnostics conflict_name=CONSTRAINT_NAME;
    if conflict_name='clip_one_unresolved_terminal' then
      return jsonb_build_object('claimed',false,'reason','terminal_busy');
    end if;
    raise;
  end;
end $$;
revoke all on function public.pos_clip_claim(uuid,uuid,text),public.pos_clip_claim_before_manual_terminal_fence(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_claim(uuid,uuid,text) to service_role;

create or replace function public.pos_clip_fail_prepared(p_request uuid,p_actor uuid,p_reason text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if p_reason is null or p_reason not in ('terminal_not_active','terminal_status_unavailable','terminal_busy') then
    raise exception 'Motivo de disponibilidad CLIP inválido' using errcode='22023';
  end if;
  update cafe_private.clip_payments set state='failed',evidence=jsonb_build_object('preflight_failure',p_reason),updated_at=now()
    where request_id=p_request and actor_id=p_actor and state='prepared';
  return found;
end $$;

-- Keep the original terminal's blocking state visible. Clients may offer the
-- separate, explicitly confirmed alternate-terminal manual path.
create or replace function public.pos_clip_parked() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
    'requestId',p.request_id,'total',p.quote->'total','pagerNumber',p.quote->'pager_number','startedAt',p.created_at,
    'state',case when p.result is not null then 'completed' when p.manual_started then 'manual_pending' else p.state end,
    'blocksCard',(p.state not in ('failed','completed') and p.reader_released_at is null) or (p.manual_started and p.result is null and p.manual_reader_released_at is null),
    'closedShift',r.status='closed',
    'readerReleased',p.reader_released_at is not null or p.manual_reader_released_at is not null,
    'order',case when p.result is not null then public.pos_clip_get(p.request_id,p.actor_id)->'result' end
  ) order by p.parked_at) from cafe_private.clip_payments p
    join public.cash_registers r on r.id=p.register_id
    where p.actor_id=auth.uid() and p.parked_at is not null and p.parked_done_at is null),'[]');
end $$;
notify pgrst,'reload schema';
commit;
