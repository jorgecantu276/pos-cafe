begin;



alter table cafe_private.clip_payments

  add column previous_attempt_id uuid unique references cafe_private.clip_payments(request_id),
  add column fulfillment_actor_id uuid references public.profiles(id);



-- An adopted order already owns a reservation. Its insert must not reserve

-- a second unit or recheck the current catalog before the hold is moved.

create or replace function cafe_private.reserve_clip_inventory() returns trigger

language plpgsql security definer set search_path='' as $$

begin

  if new.previous_attempt_id is null then

    perform cafe_private.hold_clip_inventory(new);

  end if;

  return new;

end $$;



create function cafe_private.clip_can_transfer(p cafe_private.clip_payments)

returns boolean language sql stable set search_path='' as $$

  select p.state='failed' and p.parked_at is not null and p.parked_done_at is null

    and not p.manual_started and not p.cash_collection_started and p.result is null

    and coalesce(p.evidence->>'late_webhook','false')<>'true'
    and coalesce(p.evidence->>'provider_recheck','false')<>'true'

    and (p.previous_attempt_id is not null

      or p.evidence->>'resolution'='clip_confirmed_no_capture'
      or p.evidence->>'late_review'='provider_confirmed_no_charge'
      or p.evidence->>'manager_no_auto_manual_charge'='true'

      or (p.evidence->>'status' in ('CANCELED','REJECTED')

        and coalesce(p.evidence->>'confirmation_source','') not in ('operator_confirmed_before_card','operator_confirmed_terminal_cancel'))

      or p.evidence->>'preflight_failure' in ('parked_before_dispatch','terminal_busy','terminal_not_active','terminal_status_unavailable','dispatch_deadline'))

$$;

revoke all on function cafe_private.clip_can_transfer(cafe_private.clip_payments) from public,anon,authenticated,service_role;



-- A new unpaid checkout may use the current drawer, while provider callbacks

-- still address the attempt on the original drawer. Move existing stock holds.

create function public.pos_clip_adopt_unpaid(p_request uuid) returns jsonb

language plpgsql security definer set search_path='' as $$

declare

  actor uuid:=auth.uid();

  current_drawer public.cash_registers;

  old cafe_private.clip_payments;

  successor cafe_private.clip_payments;

  next_request uuid:=gen_random_uuid();

begin

  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;

  select * into current_drawer from public.cash_registers where opened_by=actor and status='open' for update;

  if not found or current_drawer.exchange_rate is null then raise exception 'Abre tu turno antes de recuperar el pedido'; end if;

  select * into old from cafe_private.clip_payments where request_id=p_request for update;

  if not found then raise exception 'Pedido no disponible'; end if;

  select * into successor from cafe_private.clip_payments where previous_attempt_id=p_request;

  if found and successor.actor_id=actor and successor.register_id=current_drawer.id then

    return jsonb_build_object('requestId',successor.request_id);

  end if;

  if not coalesce(cafe_private.clip_can_transfer(old),false)

    or not exists(select 1 from public.cash_registers where id=old.register_id and status='closed') then

    raise exception 'El pedido aún requiere conciliación';

  end if;

  if old.payload->>'phone_order_id' is not null then

    perform 1 from public.pos_phone_orders where id=(old.payload->>'phone_order_id')::uuid and status='pending' for update;

    if not found then raise exception 'El pedido por teléfono ya cambió'; end if;

  end if;

  insert into cafe_private.clip_payments(request_id,actor_id,register_id,payload,quote,state,parked_at,previous_attempt_id)

    values (next_request,actor,current_drawer.id,old.payload||jsonb_build_object('register_id',current_drawer.id),

      old.quote||jsonb_build_object('exchange_rate',current_drawer.exchange_rate),'failed',now(),old.request_id);

  update cafe_private.inventory_reservations set request_id=next_request where request_id=old.request_id;

  update cafe_private.clip_payments set parked_done_at=now() where request_id=old.request_id;

  update cafe_private.clip_shift_adjustments set status='no_charge',verified_at=coalesce(verified_at,now())

    where request_id=old.request_id and status='pending';

  return jsonb_build_object('requestId',next_request);

end $$;

revoke all on function public.pos_clip_adopt_unpaid(uuid) from public,anon,authenticated,service_role;

grant execute on function public.pos_clip_adopt_unpaid(uuid) to authenticated;



-- A later webhook on any predecessor reopens only this order, before manual

-- handoff or cash settlement. An already-started manual charge can still be

-- recorded if a predecessor notification arrives during payment.

create function cafe_private.clip_predecessor_fence() returns trigger

language plpgsql security definer set search_path='' as $$

declare ancestor cafe_private.clip_payments; predecessor uuid:=new.previous_attempt_id;

begin
  if old.cash_collection_started and old.result is null and
    ((new.manual_started and not old.manual_started) or new.parked_done_at is distinct from old.parked_done_at) then
    raise exception 'Termina o cancela el registro de efectivo antes de continuar';
  end if;

  if predecessor is null or not ((new.manual_started and not old.manual_started)

    or (new.cash_collection_started and not old.cash_collection_started)
    or (new.result is not null and old.result is null and not old.manual_started and not old.cash_collection_started)) then return new; end if;

  while predecessor is not null loop

    select * into strict ancestor from cafe_private.clip_payments where request_id=predecessor for update;

    if ancestor.result is not null or coalesce(ancestor.evidence->>'late_webhook','false')='true'

      or coalesce(ancestor.evidence->>'potential_duplicate','false')='true'
      or coalesce(ancestor.evidence->>'provider_recheck','false')='true' then

      raise exception 'Clip actualizó el intento anterior. Comprueba ese pago antes de volver a cobrar';

    end if;

    predecessor:=ancestor.previous_attempt_id;

  end loop;

  return new;

end $$;

revoke all on function cafe_private.clip_predecessor_fence() from public,anon,authenticated,service_role;

create trigger clip_predecessor_fence before update of result,manual_started,cash_collection_started,parked_done_at on cafe_private.clip_payments

  for each row execute function cafe_private.clip_predecessor_fence();



create or replace function public.pos_clip_parked() returns jsonb

language plpgsql stable security definer set search_path='' as $$

begin

  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;

  return coalesce((select jsonb_agg(jsonb_build_object(

    'requestId',p.request_id,'total',p.quote->'total','pagerNumber',p.quote->'pager_number','startedAt',p.created_at,

    'state',case when p.result is not null then 'completed' when p.cash_collection_started then 'cash_pending' when p.manual_started then 'manual_pending' else p.state end,

    'blocksCard',(p.state not in ('failed','completed') and p.reader_released_at is null) or (p.manual_started and p.result is null and p.manual_reader_released_at is null),

    'closedShift',r.status='closed','readerReleased',p.reader_released_at is not null or p.manual_reader_released_at is not null,

    'canAdopt',r.status='closed' and coalesce(cafe_private.clip_can_transfer(p),false),

    'order',case when p.result is not null then public.pos_clip_get(p.request_id,p.actor_id)->'result' end

  ) order by p.parked_at) from cafe_private.clip_payments p

    join public.cash_registers r on r.id=p.register_id

    where (coalesce(p.fulfillment_actor_id,p.actor_id)=auth.uid() or (r.status='closed' and cafe_private.clip_can_transfer(p)))

      and p.parked_at is not null and p.parked_done_at is null),'[]');

end $$;

-- The original verifier owns validation and the row lock. A later charge on

-- a transferred order may already exist, even though the predecessor has no sale.

alter function public.pos_clip_recover_failed_approval(uuid,text,bigint,jsonb,uuid)

  rename to pos_clip_recover_approval_before_transfer;

revoke all on function public.pos_clip_recover_approval_before_transfer(uuid,text,bigint,jsonb,uuid)

  from public,anon,authenticated,service_role;

create function public.pos_clip_recover_failed_approval(p_request uuid,p_provider text,p_revision bigint,p_evidence jsonb,p_admin uuid)

returns text language plpgsql security definer set search_path='' as $$

declare outcome text; current_attempt uuid; next_attempt cafe_private.clip_payments; has_successor boolean:=false; leaf_done timestamptz;

begin

  outcome:=public.pos_clip_recover_approval_before_transfer(p_request,p_provider,p_revision,p_evidence,p_admin);

  if outcome<>'review' then return outcome; end if;
  if exists(select 1 from cafe_private.clip_payments where request_id=p_request and cash_collection_started and result is null)
    then return 'review'; end if;

  if exists(with recursive follow(payment_id,active_attempt) as (

    select p.request_id,p.result is not null or p.manual_started or p.state in ('dispatching','pending','review','completed')

      from cafe_private.clip_payments p where p.previous_attempt_id=p_request

    union all

    select p.request_id,p.result is not null or p.manual_started or p.state in ('dispatching','pending','review','completed')

      from cafe_private.clip_payments p join follow f on p.previous_attempt_id=f.payment_id

  ) select 1 from follow where active_attempt) then

    update cafe_private.clip_payments set evidence=evidence||jsonb_build_object(

      'potential_duplicate',true,'provider_approval_transaction',p_evidence->>'transaction','provider_approval_revision',p_revision,
      'provider_approval_snapshot',p_evidence-'webhook_revision',
      'duplicate_review_revision',case when evidence->'provider_approval_snapshot'=p_evidence-'webhook_revision'
        and evidence->>'duplicate_review_revision' is not null
        and evidence->>'duplicate_review_transaction'=p_evidence->>'transaction'
        then p_revision else null end,

      'provider_approval_reviewed_at',now(),'provider_approval_reviewer',p_admin),updated_at=now()

      where request_id=p_request;

    return 'duplicate_review';

  end if;

  -- The predecessor is locked by the verifier. Lock each successor before

  -- moving its stock hold; charging and adoption lock the same payment rows.

  -- Any deadlock or failed sale rolls the whole transaction back.

  current_attempt:=p_request;

  loop

    select * into next_attempt from cafe_private.clip_payments where previous_attempt_id=current_attempt for update nowait;

    exit when not found;

    has_successor:=true;

    if next_attempt.state<>'failed' or next_attempt.result is not null or next_attempt.manual_started or next_attempt.cash_collection_started

      or coalesce(next_attempt.evidence->>'late_webhook','false')='true'

      or coalesce(next_attempt.evidence->>'provider_recheck','false')='true'

      or coalesce(next_attempt.evidence->>'potential_duplicate','false')='true' then

      return 'review';

    end if;

    current_attempt:=next_attempt.request_id;
    leaf_done:=next_attempt.parked_done_at;

  end loop;

  if leaf_done is not null or (not has_successor and exists(
    select 1 from cafe_private.clip_payments p where p.request_id=p_request and
      (p.parked_done_at is not null or exists(select 1 from cafe_private.abandoned_checkouts a
        where a.cashier_id=p.actor_id and a.request_id=p.request_id)))) then
    update cafe_private.clip_payments set evidence=evidence||jsonb_build_object(
      'potential_duplicate',true,'discarded_capture',true,
      'provider_approval_transaction',p_evidence->>'transaction','provider_approval_revision',p_revision,
      'provider_approval_snapshot',p_evidence-'webhook_revision',
      'duplicate_review_revision',case when evidence->'provider_approval_snapshot'=p_evidence-'webhook_revision'
        and evidence->>'duplicate_review_revision' is not null
        and evidence->>'duplicate_review_transaction'=p_evidence->>'transaction'
        then p_revision else null end,
      'provider_approval_reviewed_at',now()),updated_at=now()
      where request_id=p_request;
    return 'duplicate_review';
  end if;
  if not has_successor then return outcome; end if;

  update cafe_private.inventory_reservations set request_id=p_request where request_id=current_attempt;

  update cafe_private.clip_payments set parked_done_at=coalesce(parked_done_at,now()) where request_id=current_attempt;

  -- Keep the verifier armed while crossing the late-notification fence.
  update cafe_private.clip_payments set evidence=evidence||jsonb_build_object('late_webhook',false,'provider_recheck',true,'potential_duplicate',false) where request_id=p_request;
  update cafe_private.clip_payments set parked_done_at=null,
    fulfillment_actor_id=(select actor_id from cafe_private.clip_payments where request_id=current_attempt)
    where request_id=p_request;

  outcome:=public.pos_clip_recover_approval_before_transfer(p_request,p_provider,p_revision,p_evidence,p_admin);

  if outcome<>'saved' then raise exception 'No se pudo completar el pago transferido'; end if;

  return outcome;

end $$;

revoke all on function public.pos_clip_recover_failed_approval(uuid,text,bigint,jsonb,uuid)

  from public,anon,authenticated,service_role;

grant execute on function public.pos_clip_recover_failed_approval(uuid,text,bigint,jsonb,uuid) to service_role;



create function public.pos_clip_set_cash_collection(p_request uuid,p_begin boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); p cafe_private.clip_payments;
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  if p_begin is null then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=actor;
  if not found then return false; end if;
  perform 1 from public.cash_registers where id=p.register_id and status='open' and opened_by=actor for update;
  if not found then return false; end if;
  update cafe_private.clip_payments set cash_collection_started=p_begin,updated_at=now()
    where request_id=p_request and state='failed' and result is null and not manual_started
      and parked_at is not null and parked_done_at is null and cash_collection_started is distinct from p_begin
      and (not p_begin or (evidence->>'late_webhook' is distinct from 'true'
        and evidence->>'provider_recheck' is distinct from 'true'));
  return found;
end $$;
revoke all on function public.pos_clip_set_cash_collection(uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_set_cash_collection(uuid,boolean) to authenticated;

create or replace function public.pos_clip_record_parked_cash(p_request uuid) returns jsonb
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
  if not payment.cash_collection_started or payment.state<>'failed' or payment.manual_started or payment.parked_done_at is not null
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


create or replace function public.pos_clip_ack_parked(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  update cafe_private.clip_payments set parked_done_at=coalesce(parked_done_at,now())
    where request_id=p_request and coalesce(fulfillment_actor_id,actor_id)=auth.uid()
      and parked_at is not null and result is not null;
  return found;
end $$;

-- Only the successor assigned to fulfill this one recovered sale can print it.
create function public.pos_clip_fulfillment_receipt(p_order uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('id',o.id,'ticket_number',o.ticket_number,'status',o.status,
    'cashier_id',o.cashier_id,'receipt_snapshot',o.receipt_snapshot)
  from public.orders o join cafe_private.clip_payments p on p.request_id=o.request_id and p.actor_id=o.cashier_id
  where o.id=p_order and p.fulfillment_actor_id=auth.uid() and cafe_private.is_staff()
    and p.result->>'id'=o.id::text
$$;
revoke all on function public.pos_clip_fulfillment_receipt(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_fulfillment_receipt(uuid) to authenticated;

create function public.pos_clip_fulfillment_jobs() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('order_id',p.result->>'id','owner',p.actor_id)),'[]')
    from cafe_private.clip_payments p
    where p.fulfillment_actor_id=auth.uid() and p.result is not null and cafe_private.is_staff()
$$;
revoke all on function public.pos_clip_fulfillment_jobs() from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_fulfillment_jobs() to authenticated;
create index clip_fulfillment_actor on cafe_private.clip_payments(fulfillment_actor_id) where fulfillment_actor_id is not null;

notify pgrst,'reload schema';

commit;
