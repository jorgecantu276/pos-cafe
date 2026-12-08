begin;

alter table cafe_private.clip_payments add column manual_started boolean not null default false;

-- Keep the existing checkout and phone contracts, extending their pending-payment predicates.
do $$
declare target record; definition text;
begin
  for target in select * from (values
    ('public.pos_checkout(uuid,jsonb)'::regprocedure, 'actor_id=auth.uid() and state not in (''failed'',''completed'')',
      'actor_id=auth.uid() and (state not in (''failed'',''completed'') or (manual_started and result is null))'),
    ('public.pos_clip_prepare(uuid,jsonb)'::regprocedure, 'actor_id=auth.uid() and state not in (''failed'',''completed'')',
      'actor_id=auth.uid() and (state not in (''failed'',''completed'') or (manual_started and result is null))'),
    ('cafe_private.phone_payment_quote(jsonb)'::regprocedure, 'and state not in (''failed'',''completed'')',
      'and (state not in (''failed'',''completed'') or (manual_started and result is null))'),
    ('public.pos_phone_cancel(uuid,uuid,integer,text,jsonb)'::regprocedure, 'and cp.state not in (''failed'',''completed'')',
      'and (cp.state not in (''failed'',''completed'') or (cp.manual_started and cp.result is null))')
  ) as t(fn,old_predicate,new_predicate)
  loop
    definition := pg_get_functiondef(target.fn);
    if position(target.old_predicate in definition)=0 then
      raise exception 'No se encontró la protección de cobro esperada para %',target.fn;
    end if;
    execute replace(definition,target.old_predicate,target.new_predicate);
  end loop;
end $$;

create function public.pos_clip_manual_handoff(p_request uuid, p_begin boolean) returns boolean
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
      perform cafe_private.phone_payment_quote(payment.payload);
    else
      perform cafe_private.clip_quote(p_request,payment.payload);
    end if;
  end if;
  update cafe_private.clip_payments set manual_started=p_begin,updated_at=now() where request_id=p_request;
  return true;
end $$;

create function public.pos_clip_record_manual(p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  payment cafe_private.clip_payments;
  manual_request uuid;
  receipt jsonb;
begin
  if not cafe_private.is_staff() then
    raise exception 'Staff required' using errcode='42501';
  end if;
  if p_request is null then raise exception 'Solicitud CLIP inválida'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request::text,0));
  select * into payment from cafe_private.clip_payments
    where request_id=p_request and actor_id=actor and state='failed' and manual_started;
  if not found then raise exception 'CLIP no ha confirmado que el pedido quedó sin cobro'; end if;
  if exists(select 1 from cafe_private.abandoned_checkouts where cashier_id=actor and request_id=p_request) then
    raise exception 'Solicitud descartada; revisa el pago con el responsable';
  end if;

  -- The existing manual checkout keeps its own identity and never reuses a Clip ID.
  -- Derive it from the original attempt so retries share one receipt and inventory write.
  manual_request := md5('pos-clip-manual:'||p_request::text)::uuid;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||manual_request::text,0));
  perform 1 from public.cash_registers where id=payment.register_id for update;
  -- Only this transaction can see its own handoff released for the existing checkout.
  -- A rejected checkout rolls it back, so other payments and drawer close stay fenced.
  update cafe_private.clip_payments set manual_started=false where request_id=p_request;
  receipt := public.pos_checkout(manual_request,payment.payload);
  update cafe_private.clip_payments set manual_started=true,result=receipt,updated_at=now() where request_id=p_request;
  return receipt;
end $$;

create or replace function cafe_private.clip_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='cash_registers' then
    if old.status='open' and new.status<>'open' and exists(
      select 1 from cafe_private.clip_payments where register_id=old.id
      and (state not in ('failed','completed') or (manual_started and result is null))
    ) then raise exception 'Resuelve el pago pendiente antes de cerrar o entregar caja'; end if;
  elsif exists(select 1 from cafe_private.clip_payments
    where actor_id=new.cashier_id and request_id=new.request_id and (state<>'failed' or manual_started))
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
    where p.state not in ('failed','completed') or (p.manual_started and p.result is null)
    order by p.created_at limit 100) row),'[]');
end $$;

create or replace function public.pos_clip_get(p_request uuid,p_actor uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select to_jsonb(p) || jsonb_build_object('hints',coalesce((
    select jsonb_agg(h.provider_id order by h.created_at desc)
    from cafe_private.clip_webhook_hints h where h.request_id=p.request_id
  ),'[]')) || case when p.manual_started and p.result is not null then jsonb_build_object(
    'result',p.result || jsonb_build_object('status',coalesce((
      select o.status from public.orders o where o.id=(p.result->>'id')::uuid
    ),'review'))
  ) else '{}'::jsonb end
  from cafe_private.clip_payments p where p.request_id=p_request and (p_actor is null or p.actor_id=p_actor)
$$;

create function public.pos_clip_resume_manual() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  return (
    select jsonb_build_object('requestId',p.request_id,'startedAt',p.created_at,
      'total',p.quote->'total','payload',p.payload,'provider','clip')
    from cafe_private.clip_payments p
    where p.actor_id=auth.uid() and p.manual_started and p.result is null
    order by p.updated_at desc limit 1
  );
end $$;

revoke all on function public.pos_clip_manual_handoff(uuid,boolean),public.pos_clip_record_manual(uuid),public.pos_clip_resume_manual() from public,anon,service_role;
grant execute on function public.pos_clip_manual_handoff(uuid,boolean),public.pos_clip_record_manual(uuid),public.pos_clip_resume_manual() to authenticated;
notify pgrst,'reload schema';
commit;
