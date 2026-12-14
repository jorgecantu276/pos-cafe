begin;
alter table cafe_private.clip_payments add column manager_parked_at timestamptz,
  add column manager_print_ack_at timestamptz;

create function cafe_private.clip_reset_manual_takeover() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.manual_started is distinct from old.manual_started then
    new.manager_parked_at:=null;
    if new.manual_started then new.evidence:=new.evidence-'manager_no_auto_manual_charge'; end if;
  end if;
  if (new.state,new.manual_started,new.cash_collection_started,new.parked_done_at,new.reader_released_at,
      new.manual_reader_released_at,new.manager_parked_at,new.late_webhook_revision,new.result)
    is distinct from (old.state,old.manual_started,old.cash_collection_started,old.parked_done_at,old.reader_released_at,
      old.manual_reader_released_at,old.manager_parked_at,old.late_webhook_revision,old.result) then
    new.manager_generation:=old.manager_generation+1;
  end if;
  return new;
end $$;
create trigger clip_reset_manual_takeover before update on cafe_private.clip_payments
  for each row execute function cafe_private.clip_reset_manual_takeover();

create function public.pos_clip_manager_handoff(p_request uuid,p_action text,p_note text,p_generation integer) returns boolean
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; manager uuid:=auth.uid(); audit jsonb; drawer public.cash_registers; receipt jsonb; event jsonb; no_auto_attempt boolean;
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  if p_action is null or p_action not in ('retire_unsent','defer_terminal','cash_returned','cash_received','manual_receipt','manual_no_charge')
    or length(trim(coalesce(p_note,''))) not between 6 and 120 then return false; end if;
  select * into p from cafe_private.clip_payments where request_id=p_request;
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(p.actor_id::text||p_request::text,0));
  select * into drawer from public.cash_registers where id=p.register_id for update;
  perform pg_advisory_xact_lock(hashtextextended('clip-cafe-reader',0));
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  if p.result is not null or p.parked_done_at is not null or p.manager_generation is distinct from p_generation then return false; end if;
  event:=jsonb_build_object('action',p_action,'actor',manager,'note',trim(p_note),'recorded_at',now());
  audit:=jsonb_build_object('manager_handoff',event,'manager_handoff_history',
    coalesce(p.evidence->'manager_handoff_history','[]'::jsonb)||jsonb_build_array(event));
  if p_action='retire_unsent' then
    if p.state<>'prepared' or p.provider_id is not null or p.terminal_serial is not null then return false; end if;
    update cafe_private.clip_payments set state='failed',parked_done_at=now(),updated_at=now(),
      evidence=coalesce(evidence,'{}')||audit where request_id=p_request;
    insert into cafe_private.abandoned_checkouts(cashier_id,request_id) values(p.actor_id,p_request) on conflict do nothing;
    return true;
  elsif p_action='defer_terminal' then
    if p.manual_started then
      if p.state<>'failed' then return false; end if;
    elsif p.state not in ('dispatching','pending','review')
      or (p.dispatch_local_finished_at is null and coalesce(p.dispatch_claimed_at,p.updated_at)>clock_timestamp()-interval '2 minutes') then return false;
    end if;
    update cafe_private.clip_payments set parked_at=coalesce(parked_at,now()),manager_parked_at=coalesce(manager_parked_at,now()),
      reader_released_at=case when not p.manual_started then coalesce(reader_released_at,now()) else reader_released_at end,
      manual_reader_released_at=case when p.manual_started then coalesce(manual_reader_released_at,now()) else manual_reader_released_at end,
      updated_at=now(),evidence=coalesce(evidence,'{}')||audit where request_id=p_request;
    return true;
  end if;

  if p.state<>'failed' then return false; end if;
  if p_action='manual_no_charge' then
    if not p.manual_started or p.manual_receipt is not null then return false; end if;
    no_auto_attempt:=p.provider_id is null and p.terminal_serial is null
      and p.dispatch_claimed_at is null and p.evidence->>'late_webhook' is distinct from 'true';
    -- Preserve any late automatic outcome for authenticated reconciliation.
    update cafe_private.clip_payments set evidence=coalesce(evidence,'{}')-'late_webhook' where request_id=p_request;
    update cafe_private.clip_payments set manual_started=false,
      parked_at=coalesce(parked_at,now()),manual_reader_released_at=coalesce(manual_reader_released_at,now()),
      evidence=coalesce(p.evidence,'{}')||audit||jsonb_build_object('manager_no_auto_manual_charge',no_auto_attempt),
      updated_at=now() where request_id=p_request;
    if no_auto_attempt then
      update cafe_private.clip_shift_adjustments set status='no_charge',verified_at=now(),provider_evidence=audit
        where request_id=p_request and status='pending';
    end if;
    return true;
  end if;
  if p_action in ('cash_returned','cash_received') then
    if not p.cash_collection_started or p.manual_started or drawer.status<>'open' then return false; end if;
    if p_action='cash_returned' then
      update cafe_private.clip_payments set cash_collection_started=false,evidence=coalesce(evidence,'{}')||audit,updated_at=now()
        where request_id=p_request;
      return true;
    end if;
    p.payload:=p.payload||jsonb_build_object('payment_method','efectivo','tender_mxn',(p.quote->>'total')::numeric,'tender_usd',0);
    p.quote:=p.quote||jsonb_build_object('payment_method','efectivo','tender_mxn',(p.quote->>'total')::numeric,'tender_usd',0,'change_mxn',0);
  else
    if not p.manual_started or coalesce(p.manual_receipt,upper(trim(p_note)))<>upper(trim(p_note)) then return false; end if;
    update cafe_private.clip_payments set manual_receipt=upper(trim(p_note)) where request_id=p_request;
  end if;
  update cafe_private.clip_payments set evidence=coalesce(evidence,'{}')||audit
    ||jsonb_build_object('manager_inventory_xid',pg_current_xact_id()::text) where request_id=p_request;
  receipt:=cafe_private.write_clip_sale(p);
  update cafe_private.clip_payments set result=receipt,parked_at=coalesce(parked_at,now()),
    fulfillment_actor_id=case when drawer.status='open' then manager else coalesce((
      select opened_by from public.cash_registers where status='open'
    ),manager) end,
    evidence=(coalesce(evidence,'{}')-'manager_inventory_xid')||audit,updated_at=now() where request_id=p_request;
  if drawer.status<>'open' then
    update cafe_private.clip_shift_adjustments set status='approved',verified_at=now(),sale_id=(receipt->>'id')::uuid,
      provider_evidence=audit where request_id=p_request and status='pending';
    if not found then raise exception 'No se encontró el ajuste del turno'; end if;
  end if;
  return true;
end $$;
revoke all on function public.pos_clip_manager_handoff(uuid,text,text,integer) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_manager_handoff(uuid,text,text,integer) to authenticated;

create function public.pos_clip_settle_active_refund(p_request uuid,p_provider text,p_revision bigint,p_evidence jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; drawer uuid;
begin
  select register_id into drawer from cafe_private.clip_payments where request_id=p_request;
  if not found then return false; end if;
  perform 1 from public.cash_registers where id=drawer for update;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  if p.state not in ('dispatching','pending','review') or p.result is not null or p.manual_started or p.cash_collection_started
    or p.provider_id is distinct from p_provider or p_provider is null
    or p.late_webhook_revision is distinct from p_revision then return false; end if;
  if p_evidence->>'reference' is distinct from ('pos-'||p_request::text)
    or p_evidence->>'device' is distinct from p.terminal_serial or p_evidence->>'currency' is distinct from 'MXN'
    or (p_evidence->>'refunded_cents')::bigint is distinct from ((p.quote->>'total')::numeric*100)::bigint
    or coalesce(p_evidence->>'transaction','') !~ '^[0-9a-fA-F-]{36}$' then return false; end if;

  if p.evidence->>'late_webhook'='true' then
    update cafe_private.clip_payments set evidence=evidence-'late_webhook' where request_id=p_request;
  end if;
  update cafe_private.clip_payments set state='failed',parked_done_at=now(),updated_at=now(),
    reader_released_at=coalesce(reader_released_at,now()),
    evidence=coalesce(evidence,'{}')||jsonb_build_object('verified_refund',p_evidence,'verified_refund_at',now())
    where request_id=p_request;
  update cafe_private.clip_shift_adjustments set status='no_charge',provider_id=p_provider,
    provider_evidence=p_evidence,verified_at=now() where request_id=p_request and status='pending';
  return true;
end $$;
revoke all on function public.pos_clip_settle_active_refund(uuid,text,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_settle_active_refund(uuid,text,bigint,jsonb) to service_role;

create or replace function cafe_private.clip_fence() returns trigger
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments;
begin
  if tg_table_name='cash_registers' then
    if old.status='open' and new.status<>'open' then
      for p in select * from cafe_private.clip_payments where register_id=old.id
        and (state not in ('failed','completed') or (result is null and (manual_started
          or (parked_at is not null and parked_done_at is null)))) order by request_id for update
      loop
        if p.parked_at is null or ((p.cash_collection_started or (p.manual_started and p.manager_parked_at is null)) and p.result is null) then
          raise exception 'Aparta el pago pendiente antes de cerrar o entregar caja';
        end if;
        insert into cafe_private.clip_shift_adjustments(request_id,register_id,original_actor_id,amount_cents,quote_snapshot,provider_id)
          values(p.request_id,p.register_id,p.actor_id,((p.quote->>'total')::numeric*100)::bigint,p.quote,p.provider_id)
          on conflict(request_id) do nothing;
      end loop;
    end if;
  elsif exists(select 1 from cafe_private.clip_payments
    where actor_id=new.cashier_id and request_id=new.request_id and (state<>'failed' or manual_started
      or (result is null and evidence->>'late_webhook'='true') or (parked_at is not null and parked_done_at is null)))
  then raise exception 'El pago requiere conciliación; no se puede descartar'; end if;
  return new;
end $$;

create or replace function public.pos_clip_parked() returns jsonb

language plpgsql stable security definer set search_path='' as $$

begin

  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;

  return coalesce((select jsonb_agg(jsonb_build_object(

    'requestId',p.request_id,'total',p.quote->'total','pagerNumber',p.quote->'pager_number','startedAt',p.created_at,

    'state',case when p.result is not null then 'completed' when p.cash_collection_started then 'cash_pending' when p.manual_started then 'manual_pending' else p.state end,

    'blocksCard',(p.state not in ('failed','completed') and p.reader_released_at is null) or (p.manual_started and p.result is null and p.manual_reader_released_at is null),

    'handoffDeferred',p.manager_parked_at is not null,'closedShift',r.status='closed','readerReleased',p.reader_released_at is not null or p.manual_reader_released_at is not null,

    'canAdopt',r.status='closed' and coalesce(cafe_private.clip_can_transfer(p),false),

    'order',case when p.result is not null then public.pos_clip_get(p.request_id,p.actor_id)->'result' end

  ) order by p.parked_at) from cafe_private.clip_payments p

    join public.cash_registers r on r.id=p.register_id

    where (coalesce(p.fulfillment_actor_id,p.actor_id)=auth.uid() or (r.status='closed' and cafe_private.clip_can_transfer(p)))

      and not (p.result is not null and p.fulfillment_actor_id is not null
    and coalesce(p.evidence->'manager_handoff'->>'actor','')=p.fulfillment_actor_id::text
    and coalesce(p.evidence->'manager_handoff'->>'action','') in ('cash_received','manual_receipt'))
      and p.parked_at is not null and p.parked_done_at is null),'[]');

end $$;
create or replace function cafe_private.consume_product_inventory() returns trigger
language plpgsql security definer set search_path='' as $$
declare i public.pos_inventory_items; o public.orders; p public.products; actor_name text; held integer; own_held integer;
begin
  perform 1 from public.pos_inventory_settings where singleton for share;
  if not (select enabled from public.pos_inventory_settings where singleton) then return new; end if;
  select * into strict o from public.orders where id=new.order_id;
  if o.request_id is null then return new; end if; -- historical/imported rows
  if o.status<>'completed' or not ((cafe_private.is_staff() and o.cashier_id=auth.uid()) or exists(
    select 1 from cafe_private.clip_payments where request_id=o.request_id and actor_id=o.cashier_id and (state in ('dispatching','pending') or (
      cafe_private.is_admin() and state='failed' and result is null
      and evidence->>'manager_inventory_xid'=pg_current_xact_id()::text
      and evidence->'manager_handoff'->>'actor'=auth.uid()::text
      and evidence->'manager_handoff'->>'action' in ('cash_received','manual_receipt')
    ))
  )) then raise exception 'Venta de inventario inválida'; end if;
  perform 1 from public.products where id in(
    select (v->'product'->>'id')::uuid from cafe_private.clip_payments cp,
      lateral jsonb_array_elements(cp.quote->'items') v where cp.request_id=o.request_id
  ) order by id for update;
  select * into strict p from public.products where id=new.product_id for update;
  select * into strict i from public.pos_inventory_items where product_id=new.product_id for update;
  select quantity into own_held from cafe_private.inventory_reservations where (request_id=o.request_id or phone_order_id=o.phone_order_id) and product_id=new.product_id for update;
  if found then
    if own_held<new.quantity then raise exception 'Reserva del pedido insuficiente'; end if;
    if own_held=new.quantity then delete from cafe_private.inventory_reservations where (request_id=o.request_id or phone_order_id=o.phone_order_id) and product_id=new.product_id;
    else update cafe_private.inventory_reservations set quantity=quantity-new.quantity where (request_id=o.request_id or phone_order_id=o.phone_order_id) and product_id=new.product_id; end if;
  elsif o.phone_order_id is not null or exists(select 1 from cafe_private.clip_payments where request_id=o.request_id) then raise exception 'Reserva del pedido no disponible'; end if;
  select coalesce(sum(quantity),0) into held from cafe_private.inventory_reservations where product_id=new.product_id;
  if i.mode='availability' then
    if not i.available then raise exception 'Producto agotado: %',p.name; end if;
  elsif i.quantity is not null then
    if new.quantity is null or new.quantity<=0 or new.quantity<>trunc(new.quantity) or i.quantity-held<new.quantity then raise exception 'Existencias insuficientes: %',p.name; end if;
    select full_name into actor_name from public.profiles where id=o.cashier_id;
    update public.pos_inventory_items set quantity=quantity-new.quantity,revision=revision+1 where product_id=i.product_id;
    insert into public.pos_inventory_movements(product_id,code,product_name,unit,actor_id,actor_name,kind,before_quantity,after_quantity,reason,order_id,sale_item_id)
      values(i.product_id,i.code,p.name,i.unit,o.cashier_id,actor_name,'sale',i.quantity,i.quantity-new.quantity,'Venta',o.id,new.id);
  end if;
  return new;
end $$;

create or replace function public.pos_clip_ack_shift_adjustment(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare a cafe_private.clip_shift_adjustments; p cafe_private.clip_payments;
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  select * into a from cafe_private.clip_shift_adjustments where request_id=p_request for update;
  if not found then return false; end if;
  if a.acknowledged_at is not null then return true; end if;
  if a.status='pending' and p.state='failed' and not p.manual_started and not p.cash_collection_started and p.result is null and coalesce(p.evidence->>'late_webhook','false')<>'true'
    and (p.evidence->>'status' in ('CANCELED','REJECTED') or p.evidence->>'resolution'='clip_confirmed_no_capture') then
    update cafe_private.clip_shift_adjustments set status='no_charge',verified_at=now(),
      acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  if a.status='approved' and a.sale_id is not null and (p.state='completed' or (p.state='failed' and p.evidence->'manager_handoff'->>'action'='manual_receipt')) and coalesce(p.evidence->>'late_webhook','false')<>'true'
    and p.result->>'id'=a.sale_id::text then
    update cafe_private.clip_shift_adjustments set acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  return false;
end $$;

-- Keep the manager's assigned sales visible even after a reload or lost save reply.
create function public.pos_clip_manager_prints() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('requestId',p.request_id,'orderId',o.id,'ticketNumber',o.ticket_number)
    order by o.created_at,p.request_id),'[]')
  from cafe_private.clip_payments p join public.orders o on o.id=(p.result->>'id')::uuid
  where cafe_private.is_admin() and p.fulfillment_actor_id=auth.uid() and p.manager_print_ack_at is null
    and p.evidence->'manager_handoff'->>'actor'=auth.uid()::text
    and p.evidence->'manager_handoff'->>'action' in ('cash_received','manual_receipt')
    and o.status='completed'
$$;
revoke all on function public.pos_clip_manager_prints() from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_manager_prints() to authenticated;

-- Manager print assignments are acknowledged only by the local print server.
create or replace function public.pos_clip_ack_parked(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  update cafe_private.clip_payments p set parked_done_at=coalesce(p.parked_done_at,now())
    where p.request_id=p_request and coalesce(p.fulfillment_actor_id,p.actor_id)=auth.uid()
      and p.parked_at is not null and p.result is not null and not (p.result is not null and p.fulfillment_actor_id is not null
    and coalesce(p.evidence->'manager_handoff'->>'actor','')=p.fulfillment_actor_id::text
    and coalesce(p.evidence->'manager_handoff'->>'action','') in ('cash_received','manual_receipt'));
  return found;
end $$;

-- Verify the assignment and its original sale again when the print server acks.
create function public.pos_clip_ack_manager_print(p_request uuid,p_order uuid,p_actor uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments p set manager_print_ack_at=coalesce(p.manager_print_ack_at,now()),
    parked_done_at=coalesce(p.parked_done_at,now())
  where p.request_id=p_request and p.result->>'id'=p_order::text and p.fulfillment_actor_id=p_actor
    and p.evidence->'manager_handoff'->>'actor'=p_actor::text
    and p.evidence->'manager_handoff'->>'action' in ('cash_received','manual_receipt')
    and exists(select 1 from public.profiles u where u.id=p_actor and u.role='admin' and u.is_active)
    and exists(select 1 from public.orders o where o.id=p_order and o.cashier_id=p.actor_id and o.status='completed');
  return found;
end $$;
revoke all on function public.pos_clip_ack_manager_print(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_ack_manager_print(uuid,uuid,uuid) to service_role;

notify pgrst,'reload schema';
commit;
