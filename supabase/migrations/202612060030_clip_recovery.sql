begin;

-- Both payment modes reserve against the same frozen order before any external charge.
create function cafe_private.hold_clip_inventory(p_payment cafe_private.clip_payments) returns void
language plpgsql security definer set search_path='' as $$
declare line record; i public.pos_inventory_items; held integer; begin
  if p_payment.payload->>'phone_order_id' is not null then return; end if;
  perform 1 from public.pos_inventory_settings where singleton for share;
  if not (select enabled from public.pos_inventory_settings where singleton) then return; end if;
  perform 1 from public.products where id in(select (v->'product'->>'id')::uuid from jsonb_array_elements(p_payment.quote->'items') v) order by id for update;
  for line in select (v->'product'->>'id')::uuid product_id,sum((v->>'quantity')::int)::int quantity from jsonb_array_elements(p_payment.quote->'items') v group by 1 order by 1 loop
    select * into strict i from public.pos_inventory_items where product_id=line.product_id for update;
    select coalesce(sum(quantity),0) into held from cafe_private.inventory_reservations where product_id=line.product_id;
    if (i.mode='availability' and not i.available) or (i.mode='counted' and i.quantity is not null and i.quantity-held<line.quantity) then
      raise exception 'Existencias insuficientes. Revisa el pedido antes de enviar a CLIP' using errcode='PCL01';
    end if;
    insert into cafe_private.inventory_reservations(request_id,product_id,quantity) values(p_payment.request_id,line.product_id,line.quantity);
  end loop;
  return;
end $$;
create or replace function cafe_private.reserve_clip_inventory() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform cafe_private.hold_clip_inventory(new);
  return new;
end $$;

create or replace function cafe_private.release_clip_inventory() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.state='completed' or (new.state='failed' and (not new.manual_started or new.result is not null)) then
    perform 1 from public.products where id in(
      select product_id from cafe_private.inventory_reservations where request_id=new.request_id
    ) order by id for update;
    if (new.state='completed' or new.result is not null) and exists(
      select 1 from cafe_private.inventory_reservations where request_id=new.request_id
    ) then raise exception 'Quedan reservas CLIP sin liquidar'; end if;
    delete from cafe_private.inventory_reservations where request_id=new.request_id;
  end if;
  return new;
end $$;
drop trigger release_clip_inventory on cafe_private.clip_payments;
create trigger release_clip_inventory after update of state, manual_started, result on cafe_private.clip_payments
for each row execute function cafe_private.release_clip_inventory();

create function cafe_private.clip_manual_inventory_setting_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.enabled<>old.enabled and exists(
    select 1 from cafe_private.clip_payments where manual_started and result is null
  ) then raise exception 'Resuelve el cobro manual CLIP antes de cambiar el inventario'; end if;
  return new;
end $$;
create trigger clip_manual_inventory_setting_fence before update of enabled on public.pos_inventory_settings
for each row execute function cafe_private.clip_manual_inventory_setting_fence();

-- Use the same sale ledger, line snapshots, phone linkage, and loyalty in both modes.
create function cafe_private.write_clip_sale(p cafe_private.clip_payments) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  total numeric := (p.quote->>'total')::numeric;
  o public.orders;
  line jsonb;
  cid uuid;
  earned integer;
  receipt jsonb;
begin
  cid:=nullif(p.payload->>'customer_id','')::uuid; earned:=case when cid is null then 0 else floor(total/10)::integer end;
  if cid is not null then update public.customers set points=coalesce(points,0)+earned,total_spent=coalesce(total_spent,0)+total,last_visit=now() where id=cid; end if;
  insert into public.orders(register_id,customer_id,cashier_id,subtotal,discount,total,payment_method,status,request_id,request_payload,points_awarded,tender_mxn,tender_usd,exchange_rate,change_mxn,pager_number)
    values(p.register_id,cid,p.actor_id,total,0,total,'tarjeta','completed',p.request_id,p.payload,earned,0,0,(p.quote->>'exchange_rate')::numeric,0,(p.quote->>'pager_number')::integer) returning * into o;
  for line in select value from jsonb_array_elements(p.quote->'items') loop
    insert into public.order_items(order_id,product_id,quantity,unit_price,total_price,notes,product_snapshot)
      values(o.id,(line->'product'->>'id')::uuid,(line->>'quantity')::integer,(line->'product'->>'price')::numeric,
        (line->>'quantity')::integer*(line->'product'->>'price')::numeric,
        concat_ws(' · ',nullif(line->'product'->>'note',''),(select string_agg(v->>'name',', ') from jsonb_array_elements(line->'product'->'displayExtras') v)),line->'product');
  end loop;
  receipt:=p.quote||jsonb_build_object('created_at',o.created_at);
  update public.orders set receipt_snapshot=receipt where id=o.id;
  receipt:=receipt||jsonb_build_object('id',o.id,'ticket_number',o.ticket_number,'status','completed');
  return receipt;
end $$;

create or replace function public.pos_clip_settle(p_request uuid,p_actor uuid,p_provider text,p_outcome text,p_evidence jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; r public.cash_registers; total numeric; receipt jsonb; begin
  select register_id into r.id from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  select * into r from public.cash_registers where id=r.id for update;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found then raise exception 'Pago no disponible'; end if;
  if p.state='completed' then return public.pos_clip_get(p_request,p_actor)->'result'; end if;
  if p.state='failed' then return null; end if;
  if p.state='prepared' then raise exception 'Pago no enviado'; end if;
  if p_outcome='not_sent' and p.state='dispatching' and p.provider_id is null
    and p_evidence=jsonb_build_object('preflight_failure','dispatch_deadline') and not exists(
      select 1 from cafe_private.clip_webhook_hints where request_id=p_request
    ) then
    update cafe_private.clip_payments set state='failed',evidence=p_evidence,updated_at=now() where request_id=p_request;
    return null;
  end if;
  if p_outcome='unavailable' and p.provider_id is null and p_evidence=jsonb_build_object('code','ERR10_04') then
    update cafe_private.clip_payments set state='failed',evidence=p_evidence,updated_at=now() where request_id=p_request; return null;
  end if;
  if p.provider_id is distinct from p_provider or p_provider is null then raise exception 'Pago CLIP no vinculado'; end if;
  total:=(p.quote->>'total')::numeric;
  if p_evidence->>'reference' is distinct from ('pos-'||p_request::text)
    or p_evidence->>'device' is distinct from p.terminal_serial
    or (p_evidence->>'amount_cents')::bigint is distinct from (total*100)::bigint
    or p_evidence->>'currency' is distinct from 'MXN' then raise exception 'El pago no corresponde al pedido'; end if;
  if p_outcome='failed' and p_evidence->>'status' in ('CANCELED','REJECTED') and (p_evidence->>'paid_cents')::bigint=0 then
    update cafe_private.clip_payments set state='failed',evidence=p_evidence,updated_at=now() where request_id=p_request; return null;
  end if;
  if p_outcome is distinct from 'completed' or coalesce(p_evidence->>'status','') not in ('COMPLETED','APPROVED')
    or (p_evidence->>'paid_cents')::bigint is distinct from (total*100)::bigint
    or (p_evidence->>'tip_cents')::bigint is distinct from 0 or coalesce(p_evidence->>'transaction','') !~ '^[0-9a-fA-F-]{36}$' then raise exception 'Aprobación CLIP incompleta'; end if;
  if r.status<>'open' or r.opened_by<>p_actor then raise exception 'Concilia el turno antes de completar el pago recibido'; end if;
  receipt:=cafe_private.write_clip_sale(p);
  update cafe_private.clip_payments set state='completed',provider_transaction=p_evidence->>'transaction',evidence=p_evidence,result=receipt,updated_at=now() where request_id=p_request;
  return receipt;
end $$;

create or replace function public.pos_clip_manual_handoff(p_request uuid, p_begin boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  payment cafe_private.clip_payments;
begin
  if not cafe_private.is_staff() then
    raise exception 'Staff required' using errcode='42501';
  end if;
  if p_request is null or p_begin is null then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into payment from cafe_private.clip_payments
    where request_id=p_request and actor_id=actor and state='failed';
  if not found or payment.result is not null then return false; end if;
  perform 1 from public.cash_registers
    where id=payment.register_id and status='open' and opened_by=actor for update;
  if not found then raise exception 'Revisa el turno antes de usar el cobro manual'; end if;
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then
    raise exception 'Solicitud descartada; revisa el pago con el responsable';
  end if;
  if payment.manual_started=p_begin then return false; end if;
  if p_begin then
    if exists(select 1 from cafe_private.clip_payments where actor_id=actor and request_id<>p_request
      and (state not in ('failed','completed') or (manual_started and result is null))) then
      raise exception 'Resuelve el otro pago pendiente antes de cobrar';
    end if;
    if payment.payload->>'phone_order_id' is not null then
      payment.quote:=cafe_private.phone_payment_quote(payment.payload);
    else
      payment.quote:=cafe_private.clip_quote(p_request,payment.payload);
    end if;
    perform cafe_private.hold_clip_inventory(payment);
  end if;
  update cafe_private.clip_payments set manual_started=p_begin,quote=payment.quote,updated_at=now() where request_id=p_request;
  return true;
end $$;

create or replace function public.pos_clip_get(p_request uuid,p_actor uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select to_jsonb(p) || jsonb_build_object('hints',coalesce((
    select jsonb_agg(h.provider_id order by h.created_at desc)
    from cafe_private.clip_webhook_hints h where h.request_id=p.request_id
  ),'[]')) || case when p.result is not null then jsonb_build_object(
    'result',p.result || jsonb_build_object('status',coalesce((
      select o.status from public.orders o where o.id=(p.result->>'id')::uuid
    ),'review'))
  ) else '{}'::jsonb end
  from cafe_private.clip_payments p where p.request_id=p_request and (p_actor is null or p.actor_id=p_actor)
$$;

create function public.pos_clip_resume() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  return (
    select jsonb_build_object('requestId',p.request_id,'startedAt',p.created_at,
      'total',p.quote->'total','payload',p.payload,'provider','clip')
    from cafe_private.clip_payments p
    where p.actor_id=auth.uid() and (p.state in ('prepared','dispatching','pending') or (p.manual_started and p.result is null))
    order by p.updated_at desc limit 1
  );
end $$;

create or replace function public.pos_clip_prepare(p_request uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare payment cafe_private.clip_payments; snapshot jsonb; begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or p_payload is null or jsonb_typeof(p_payload)<>'object' or length(p_payload::text)>256000 or p_payload->>'payment_method' is distinct from 'tarjeta' then raise exception 'Solicitud CLIP inválida'; end if;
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
  if exists(select 1 from public.orders where cashier_id=auth.uid() and request_id=p_request) then raise exception 'La venta ya existe; recupera su comprobante'; end if;
  if exists(select 1 from cafe_private.clip_payments where actor_id=auth.uid() and (state not in ('failed','completed') or (manual_started and result is null))) then raise exception 'Resuelve el pago CLIP pendiente'; end if;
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

create or replace function public.pos_clip_return_unpaid(p_request uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then return; end if;
  update cafe_private.clip_payments set state='failed',manual_started=false,updated_at=now()
    where request_id=p_request and actor_id=actor and state in ('prepared','failed') and result is null;
  if not found and exists(select 1 from cafe_private.clip_payments where request_id=p_request) then
    raise exception 'El pago requiere revisión';
  end if;
  perform public.pos_abandon_checkout(p_request);
end $$;


-- Keep the prior replay contract for receipts written by migration 028.
create or replace function public.pos_clip_record_manual(p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  payment cafe_private.clip_payments;
  receipt jsonb;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into payment from cafe_private.clip_payments
    where request_id=p_request and actor_id=actor and state='failed' and manual_started;
  if not found then raise exception 'CLIP no ha confirmado que el pedido quedó sin cobro'; end if;
  if payment.result is not null then return public.pos_clip_get(p_request,actor)->'result'; end if;
  perform 1 from public.cash_registers
    where id=payment.register_id and opened_by=actor and status='open' for update;
  if not found then raise exception 'Concilia el turno antes de completar el pago recibido'; end if;
  receipt:=cafe_private.write_clip_sale(payment);
  update cafe_private.clip_payments set result=receipt,updated_at=now() where request_id=p_request;
  return receipt;
end $$;

-- An in-flight handoff from 028 may already have collected money. Preserve its
-- frozen quote and hold the original items without a fresh availability check.
insert into cafe_private.inventory_reservations(request_id,product_id,quantity)
select p.request_id,(v->'product'->>'id')::uuid,sum((v->>'quantity')::int)::int
from cafe_private.clip_payments p cross join lateral jsonb_array_elements(p.quote->'items') v
where p.state='failed' and p.manual_started and p.result is null and p.payload->>'phone_order_id' is null
  and (select enabled from public.pos_inventory_settings where singleton)
group by p.request_id,(v->'product'->>'id')::uuid
on conflict (request_id,product_id) where request_id is not null do nothing;

-- The only operator override requires an external Clip confirmation for the
-- original reference. It cannot release a known or hinted provider intent.
create function public.pos_clip_resolve_no_capture(p_request uuid,p_confirmation text) returns boolean
language plpgsql security definer set search_path='' as $$
declare
  payment cafe_private.clip_payments;
  confirmation text := btrim(p_confirmation);
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  if confirmation is null or length(confirmation) not between 6 and 120 then
    raise exception 'Ingresa el folio de confirmación de soporte de Clip';
  end if;
  select * into payment from cafe_private.clip_payments where request_id=p_request for update;
  if not found or payment.state<>'dispatching' or payment.provider_id is not null
    or payment.updated_at>now()-interval '2 minutes' or exists(
      select 1 from cafe_private.clip_webhook_hints where request_id=p_request
    ) then return false; end if;
  update cafe_private.clip_payments set state='failed',updated_at=now(),evidence=jsonb_build_object(
    'resolution','clip_confirmed_no_capture','confirmation',confirmation,'resolved_by',auth.uid(),'resolved_at',now()
  ) where request_id=p_request;
  insert into cafe_private.abandoned_checkouts(cashier_id,request_id) values(payment.actor_id,p_request) on conflict do nothing;
  return true;
end $$;

revoke all on function cafe_private.hold_clip_inventory(cafe_private.clip_payments),cafe_private.write_clip_sale(cafe_private.clip_payments),
  cafe_private.clip_manual_inventory_setting_fence(),public.pos_clip_resume(),public.pos_clip_resolve_no_capture(uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_resume(),public.pos_clip_resolve_no_capture(uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
