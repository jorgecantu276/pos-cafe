begin;

alter table cafe_private.clip_payments
  add column parked_at timestamptz,
  add column parked_done_at timestamptz;

-- Commit the transfer before the browser releases the cart. The payment
-- journal, quote, hold and provider dispatch identity remain the same.
create function public.pos_clip_park(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid := auth.uid(); drawer uuid;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  if exists(select 1 from cafe_private.clip_payments where request_id=p_request and actor_id=actor and parked_at is not null) then
    return true;
  end if;
  select register_id into drawer from cafe_private.clip_payments where request_id=p_request and actor_id=actor;
  perform 1 from public.cash_registers where id=drawer and opened_by=actor and status='open' for update;
  if not found then return false; end if;
  update cafe_private.clip_payments set parked_at=coalesce(parked_at,now())
    where request_id=p_request and actor_id=actor and parked_done_at is null
      and (state in ('dispatching','pending','review','completed') or manual_started);
  return found;
end $$;

create function public.pos_clip_parked() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
    'requestId',p.request_id,'total',p.quote->'total','pagerNumber',p.quote->'pager_number','startedAt',p.created_at,
    'state',case when p.result is not null then 'completed' when p.manual_started then 'manual_pending' else p.state end,
    'blocksCard',p.state not in ('failed','completed') or (p.manual_started and p.result is null),
    'order',case when p.result is not null then public.pos_clip_get(p.request_id,p.actor_id)->'result' end
  ) order by p.parked_at) from cafe_private.clip_payments p
    where p.actor_id=auth.uid() and p.parked_at is not null and p.parked_done_at is null),'[]');
end $$;

create function public.pos_clip_ack_parked(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  update cafe_private.clip_payments set parked_done_at=coalesce(parked_done_at,now())
    where request_id=p_request and actor_id=auth.uid() and parked_at is not null and result is not null;
  return found;
end $$;

revoke all on function public.pos_clip_park(uuid),public.pos_clip_parked(),public.pos_clip_ack_parked(uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_park(uuid),public.pos_clip_parked(),public.pos_clip_ack_parked(uuid) to authenticated;

create or replace function public.pos_checkout(p_request uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare o public.orders; begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or jsonb_typeof(p_payload) is distinct from 'object' or octet_length(p_payload::text)>256000 then raise exception 'Venta inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text||p_request::text,0));
  perform 1 from public.cash_registers where id=(p_payload->>'register_id')::uuid for update;
  -- This endpoint never reuses a CLIP identity, even if its sale already exists.
  if exists(select 1 from cafe_private.clip_payments where request_id=p_request) then raise exception 'Recupera el pago CLIP desde el POS; no vuelvas a cobrar'; end if;
  select * into o from public.orders where cashier_id=auth.uid() and request_id=p_request;
  if found then
    if o.request_payload is distinct from p_payload then raise exception 'Este cobro corresponde a otra venta'; end if;
    return o.receipt_snapshot||jsonb_build_object('id',o.id,'ticket_number',o.ticket_number,'status',o.status);
  end if;
  if exists(select 1 from cafe_private.clip_payments where actor_id=auth.uid() and (state not in ('failed','completed') or (manual_started and result is null))
    and (parked_at is null or coalesce(p_payload->>'payment_method','') not in ('efectivo','mixto'))) then
    raise exception 'Recupera el pago CLIP desde el POS; no vuelvas a cobrar'; end if;
  if p_payload->>'phone_order_id' is not null then return cafe_private.phone_manual_checkout(p_request,p_payload); end if;
  perform cafe_private.require_order_pager(p_payload);
  return cafe_private.manual_checkout(p_request,p_payload);
end $$;

create or replace function public.pos_clip_resume() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  return (
    select jsonb_build_object('requestId',p.request_id,'startedAt',p.created_at,
      'total',p.quote->'total','payload',p.payload,'provider','clip')
    from cafe_private.clip_payments p
    where p.actor_id=auth.uid() and p.parked_at is null and (p.state in ('prepared','dispatching','pending') or (p.manual_started and p.result is null))
    order by p.updated_at desc limit 1
  );
end $$;

create or replace function cafe_private.release_clip_inventory() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.state='completed' or (new.state='failed' and (new.result is not null or (not new.manual_started and (new.parked_at is null or new.parked_done_at is not null)))) then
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
create trigger release_clip_inventory after update of state,manual_started,result,parked_done_at on cafe_private.clip_payments
for each row execute function cafe_private.release_clip_inventory();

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
    if payment.parked_at is null then
      if payment.payload->>'phone_order_id' is not null then
        payment.quote:=cafe_private.phone_payment_quote(payment.payload);
      else
        payment.quote:=cafe_private.clip_quote(p_request,payment.payload);
      end if;
      perform cafe_private.hold_clip_inventory(payment);
    end if;
  end if;
  update cafe_private.clip_payments set manual_started=p_begin,quote=payment.quote,updated_at=now() where request_id=p_request;
  return true;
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
  update cafe_private.clip_payments set state='failed',manual_started=false,updated_at=now(),parked_done_at=case when parked_at is not null then now() end
    where request_id=p_request and actor_id=actor and state in ('prepared','failed') and result is null;
  if not found and exists(select 1 from cafe_private.clip_payments where request_id=p_request) then
    raise exception 'El pago requiere revisión';
  end if;
  perform public.pos_abandon_checkout(p_request);
end $$;

create or replace function public.pos_clip_resolve_no_capture(p_request uuid,p_confirmation text) returns boolean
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
  if payment.parked_at is null then
    insert into cafe_private.abandoned_checkouts(cashier_id,request_id) values(payment.actor_id,p_request) on conflict do nothing;
  end if;
  return true;
end $$;

create or replace function cafe_private.clip_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='cash_registers' then
    if old.status='open' and new.status<>'open' and exists(
      select 1 from cafe_private.clip_payments where register_id=old.id
      and (state not in ('failed','completed') or (result is null and (manual_started or (parked_at is not null and parked_done_at is null))))
    ) then raise exception 'Resuelve el pago pendiente antes de cerrar o entregar caja'; end if;
  elsif exists(select 1 from cafe_private.clip_payments
    where actor_id=new.cashier_id and request_id=new.request_id and (state<>'failed' or manual_started
      or (parked_at is not null and parked_done_at is null)))
  then raise exception 'El pago requiere conciliación; no se puede descartar'; end if;
  return new;
end $$;

create or replace function public.pos_clip_pending() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(row)) from (
    select p.request_id,p.actor_id,u.full_name as cashier,
      case when p.manual_started then 'manual_pending' else p.state end as state,
      p.quote->'total' as total,p.quote->'pager_number' as pager_number,p.provider_id,p.created_at
    from cafe_private.clip_payments p join public.profiles u on u.id=p.actor_id
    where p.result is null and (p.state not in ('failed','completed') or p.manual_started
      or (p.parked_at is not null and p.parked_done_at is null))
    order by p.created_at limit 100) row),'[]');
end $$;

create or replace function cafe_private.clip_manual_inventory_setting_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.enabled<>old.enabled and exists(select 1 from cafe_private.clip_payments
    where result is null and (manual_started or (parked_at is not null and parked_done_at is null))
  ) then raise exception 'Resuelve los pedidos apartados antes de cambiar el inventario'; end if;
  return new;
end $$;

create or replace function cafe_private.phone_payment_quote(p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare phone public.pos_phone_orders; r public.cash_registers; total numeric; mxn numeric; usd numeric; received numeric; method text; begin
  select * into r from public.cash_registers where id=(p_payload->>'register_id')::uuid and opened_by=auth.uid() for update;
  if not found or r.status<>'open' or r.exchange_rate is null then raise exception 'Abre o recupera tu turno antes de cobrar'; end if;
  select * into phone from public.pos_phone_orders where id=(p_payload->>'phone_order_id')::uuid for update;
  if not found or phone.status<>'pending' then raise exception 'Este pedido ya se cobró o se canceló. Actualiza la lista'; end if;
  if jsonb_typeof(p_payload->'phone_order_revision') is distinct from 'number' or (p_payload->>'phone_order_revision')::numeric<>phone.revision then raise exception 'El pedido cambió. Actualiza la lista'; end if;
  if p_payload->>'pager_number' is not null then raise exception 'Los pedidos por teléfono se identifican por su folio, sin control'; end if;
  if exists(select 1 from cafe_private.clip_payments where payload->>'phone_order_id'=phone.id::text and (state not in ('failed','completed') or (result is null and (manual_started or (parked_at is not null and parked_done_at is null))))) then raise exception 'Comprueba el pago CLIP de este pedido. No vuelvas a cobrar'; end if;
  perform 1 from public.products where id in(select (v->'product'->>'id')::uuid from jsonb_array_elements(phone.snapshot->'items') v) order by id for update;
  total:=(phone.snapshot->>'total')::numeric;
  if (p_payload->>'expected_total')::numeric is distinct from total then raise exception 'Revisa el importe guardado del pedido'; end if;
  if nullif(p_payload->>'customer_id','')::uuid is distinct from phone.customer_id then raise exception 'Conserva el cliente del pedido guardado'; end if;
  method:=p_payload->>'payment_method';
  if method is null or method not in ('efectivo','mixto','tarjeta','otro') then raise exception 'Método inválido'; end if;
  mxn:=(p_payload->>'tender_mxn')::numeric;usd:=(p_payload->>'tender_usd')::numeric;
  if mxn is null or usd is null or mxn::text in ('NaN','Infinity','-Infinity') or usd::text in ('NaN','Infinity','-Infinity') or mxn<0 or usd<0 or mxn>10000000 or usd>1000000 or mxn<>round(mxn,2) or usd<>round(usd,2) then raise exception 'Importe recibido inválido'; end if;
  received:=round(mxn+usd*r.exchange_rate,2);
  if method in ('efectivo','mixto') and received<total then raise exception 'Efectivo insuficiente'; end if;
  if method in ('tarjeta','otro') and (mxn<>0 or usd<>0) then raise exception 'No registres efectivo con este método'; end if;
  return phone.snapshot||jsonb_build_object('source','phone','phone_order_id',phone.id,'phone_folio',phone.folio,
    'phone_order_revision',phone.revision,'contact_phone',phone.contact_phone,'pager_number',null,'payment_method',method,
    'tender_mxn',mxn,'tender_usd',usd,'exchange_rate',r.exchange_rate,'change_mxn',case when method in ('efectivo','mixto') then received-total else 0 end);
end $$;

create or replace function public.pos_phone_cancel(p_request uuid,p_id uuid,p_revision integer,p_reason text,p_returns jsonb default '[]') returns jsonb
language plpgsql security definer set search_path='' as $$
declare phone public.pos_phone_orders; prior cafe_private.phone_requests; payload jsonb; result jsonb; line jsonb; decision jsonb; amount numeric;
  item record; i public.pos_inventory_items; actor_name text; waste integer; begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_request is null or p_id is null or p_revision is null or length(btrim(coalesce(p_reason,''))) not between 1 and 200
    or jsonb_typeof(p_returns) is distinct from 'array' or jsonb_array_length(p_returns)>100 then raise exception 'Revisa el motivo y las cantidades de cancelación'; end if;
  payload:=jsonb_build_object('action','cancel','id',p_id,'revision',p_revision,'reason',p_reason,'returns',p_returns);
  perform pg_advisory_xact_lock(hashtextextended('phone:'||auth.uid()::text||p_request::text,0));
  select * into prior from cafe_private.phone_requests where actor_id=auth.uid() and request_id=p_request;
  if found then
    if prior.payload is distinct from payload then raise exception 'Esta cancelación corresponde a otros datos'; end if;
    return prior.result;
  end if;
  select * into phone from public.pos_phone_orders where id=p_id for update;
  if not found or phone.status<>'pending' or phone.revision<>p_revision then raise exception 'El pedido cambió. Actualiza la lista'; end if;
  if exists(select 1 from cafe_private.clip_payments cp where cp.payload->>'phone_order_id'=p_id::text and (cp.state not in ('failed','completed') or (cp.result is null and (cp.manual_started or (cp.parked_at is not null and cp.parked_done_at is null))))) then raise exception 'Comprueba el pago CLIP antes de cancelar. No vuelvas a cobrar'; end if;
  if (phone.snapshot->>'inventory_reserved')::boolean then
    if jsonb_array_length(p_returns)<>jsonb_array_length(phone.snapshot->'items') or
      (select count(*)<>count(distinct v->>'line_id') from jsonb_array_elements(p_returns) v) then raise exception 'Indica cuántas unidades vendibles vuelven por cada artículo'; end if;
    for line in select value from jsonb_array_elements(phone.snapshot->'items') loop
      select value into decision from jsonb_array_elements(p_returns) where value->>'line_id'=line->>'id';
      amount:=(decision->>'return_quantity')::numeric;
      if jsonb_typeof(decision->'return_quantity') is distinct from 'number' or amount is null or amount<>trunc(amount) or amount<0 or amount>(line->>'quantity')::int then raise exception 'Cantidad vendible inválida'; end if;
    end loop;
    perform 1 from public.products where id in(select product_id from cafe_private.inventory_reservations where phone_order_id=p_id) order by id for update;
    select full_name into actor_name from public.profiles where id=auth.uid();
    for item in select product_id,quantity from cafe_private.inventory_reservations where phone_order_id=p_id order by product_id for update loop
      select sum((v->>'quantity')::int-(r->>'return_quantity')::int)::int into waste
        from jsonb_array_elements(phone.snapshot->'items') v join jsonb_array_elements(p_returns) r on r->>'line_id'=v->>'id' where (v->'product'->>'id')::uuid=item.product_id;
      select * into strict i from public.pos_inventory_items where product_id=item.product_id for update;
      if waste>0 then
        if i.mode='counted' and i.quantity is not null then update public.pos_inventory_items set quantity=quantity-waste,revision=revision+1 where product_id=i.product_id; end if;
        insert into public.pos_inventory_movements(product_id,code,product_name,unit,actor_id,actor_name,kind,before_quantity,after_quantity,reason,request_id,details)
          select i.product_id,i.code,p.name,i.unit,auth.uid(),actor_name,'waste',i.quantity,
            case when i.mode='counted' and i.quantity is not null then i.quantity-waste else i.quantity end,btrim(p_reason),p_request,
            jsonb_build_object('phone_order_id',p_id,'quantity',waste,'returns',p_returns) from public.products p where p.id=i.product_id;
      end if;
    end loop;
    delete from cafe_private.inventory_reservations where phone_order_id=p_id;
  elsif jsonb_array_length(p_returns)<>0 then raise exception 'Este pedido se guardó sin reserva de inventario'; end if;
  update public.pos_phone_orders set status='cancelled',revision=revision+1,cancelled_by=auth.uid(),cancelled_at=now(),cancel_reason=btrim(p_reason) where id=p_id returning to_jsonb(pos_phone_orders) into result;
  insert into cafe_private.phone_requests(actor_id,request_id,payload,result) values(auth.uid(),p_request,payload,result);
  return result;
end $$;

create or replace function cafe_private.write_clip_sale(p cafe_private.clip_payments) returns jsonb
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
    values(p.register_id,cid,p.actor_id,total,0,total,p.quote->>'payment_method','completed',p.request_id,p.payload,earned,(p.quote->>'tender_mxn')::numeric,0,(p.quote->>'exchange_rate')::numeric,0,(p.quote->>'pager_number')::integer) returning * into o;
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

-- The cashier confirms exact MXN already received. Reuse the frozen sale and
-- reservation. A different payment method cannot replay as a cash receipt.
create function public.pos_clip_record_parked_cash(p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid := auth.uid(); drawer uuid; payment cafe_private.clip_payments; amount numeric; receipt jsonb;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select register_id into drawer from cafe_private.clip_payments where request_id=p_request and actor_id=actor and parked_at is not null;
  perform 1 from public.cash_registers where id=drawer and opened_by=actor for update;
  select * into payment from cafe_private.clip_payments where request_id=p_request and actor_id=actor and parked_at is not null for update;
  if not found then raise exception 'Pedido apartado no encontrado'; end if;
  if payment.result is not null then
    if payment.result->>'payment_method' is distinct from 'efectivo' then raise exception 'Este pedido ya tiene otro pago'; end if;
    return public.pos_clip_get(p_request,actor)->'result';
  end if;
  if payment.state<>'failed' or payment.manual_started or payment.parked_done_at is not null
    or not exists(select 1 from public.cash_registers where id=drawer and opened_by=actor and status='open') then
    raise exception 'Comprueba el pago anterior y el turno antes de registrar efectivo';
  end if;
  amount:=(payment.quote->>'total')::numeric;
  payment.payload:=payment.payload||jsonb_build_object('payment_method','efectivo','tender_mxn',amount,'tender_usd',0);
  payment.quote:=payment.quote||jsonb_build_object('payment_method','efectivo','tender_mxn',amount,'tender_usd',0,'change_mxn',0);
  receipt:=cafe_private.write_clip_sale(payment);
  update cafe_private.clip_payments set result=receipt,updated_at=now()
    where request_id=p_request;
  return receipt;
end $$;

revoke all on function public.pos_clip_record_parked_cash(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_record_parked_cash(uuid) to authenticated;
notify pgrst,'reload schema';
commit;
