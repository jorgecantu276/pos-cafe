begin;

alter table cafe_private.clip_payments add column cash_collection_started boolean not null default false;
alter table cafe_private.clip_payments add column late_webhook_revision bigint not null default 0;

-- A notification only means that Clip has new information. Retain it after a
-- locally failed attempt; never turn the notification itself into a sale.
create or replace function public.pos_clip_notify(p_request uuid,p_key uuid,p_provider text) returns void
language plpgsql security definer set search_path='' as $$
declare payment cafe_private.clip_payments;
begin
  if p_provider is null or p_provider !~ '^pinpad-[A-Za-z0-9-]{8,100}$' then return; end if;
  select * into payment from cafe_private.clip_payments
    where request_id=p_request and webhook_key=p_key for update;
  if not found or payment.state='prepared' then return; end if;
  if payment.provider_id is not null and payment.provider_id<>p_provider then return; end if;
  if payment.state='failed' and payment.provider_id is null
    and coalesce(payment.evidence->>'resolution','') not in ('operator_confirmed_terminal_cancel','clip_confirmed_no_capture')
    and coalesce(payment.evidence->>'code','')<>'ERR10_04' then return; end if;
  if (select count(*) from cafe_private.clip_webhook_hints where request_id=p_request)<16 then
    insert into cafe_private.clip_webhook_hints(request_id,provider_id) values(p_request,p_provider) on conflict do nothing;
  end if;
  update cafe_private.clip_payments set evidence=case when payment.state in ('failed','completed')
      then coalesce(evidence,'{}'::jsonb)||'{"late_webhook":true}'::jsonb else evidence end,
    late_webhook_revision=late_webhook_revision+1,updated_at=now() where request_id=p_request;
end $$;

-- Serialize a failed outcome with callbacks that arrived while Clip was queried.
create function public.pos_clip_settle_checked(p_request uuid,p_actor uuid,p_provider text,p_outcome text,p_evidence jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare revision bigint; drawer uuid;
begin
  if p_outcome in ('failed','unavailable','completed') then
    select register_id into drawer from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
    perform 1 from public.cash_registers where id=drawer for update;
    select late_webhook_revision into revision from cafe_private.clip_payments
      where request_id=p_request and actor_id=p_actor for update;
    if not found or (p_outcome in ('failed','completed') and p_evidence->>'webhook_revision' is distinct from revision::text)
      or (p_outcome='unavailable' and (revision<>0 or exists(
        select 1 from cafe_private.clip_webhook_hints where request_id=p_request))) then
      raise exception 'Clip actualizó el pago mientras se revisaba';
    end if;
  end if;
  return public.pos_clip_settle(p_request,p_actor,p_provider,p_outcome,p_evidence);
end $$;
revoke all on function public.pos_clip_settle_checked(uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.pos_clip_settle_checked(uuid,uuid,text,text,jsonb) to service_role;

create function public.pos_clip_confirm_terminal_cancel_checked(p_request uuid,p_actor uuid,p_provider text,p_lookup uuid,p_revision bigint)
returns boolean language plpgsql security definer set search_path='' as $$
declare drawer uuid; revision bigint;
begin
  select register_id into drawer from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  perform 1 from public.cash_registers where id=drawer for update;
  select late_webhook_revision into revision from cafe_private.clip_payments
    where request_id=p_request and actor_id=p_actor for update;
  if not found or revision is distinct from p_revision then return false; end if;
  return public.pos_clip_confirm_terminal_cancel(p_request,p_actor,p_provider,p_lookup);
end $$;
revoke all on function public.pos_clip_confirm_terminal_cancel_checked(uuid,uuid,text,uuid,bigint) from public,anon,authenticated;
grant execute on function public.pos_clip_confirm_terminal_cancel_checked(uuid,uuid,text,uuid,bigint) to service_role;

-- Called only after the server has verified an authenticated, complete no-charge
-- result from Clip. A newer notification or an existing sale keeps the alert.
create function public.pos_clip_clear_late_webhook(p_request uuid,p_provider text,p_revision bigint,p_admin uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments p set evidence=coalesce(p.evidence,'{}'::jsonb)||jsonb_build_object(
    'late_webhook',false,'late_reviewed_by',p_admin,'late_reviewed_at',now(),'late_review','provider_confirmed_no_charge'),updated_at=now()
  where p.request_id=p_request and p.state='failed'
    and ((p.result is null and not p.manual_started) or (p.result is not null and p.manual_started))
    and p.evidence->>'late_webhook'='true' and p.late_webhook_revision=p_revision
    and (p.provider_id=p_provider or (p.provider_id is null and exists(
      select 1 from cafe_private.clip_webhook_hints h where h.request_id=p_request and h.provider_id=p_provider)));
  return found;
end $$;
revoke all on function public.pos_clip_clear_late_webhook(uuid,text,bigint,uuid) from public,anon,authenticated;
grant execute on function public.pos_clip_clear_late_webhook(uuid,text,bigint,uuid) to service_role;

create function public.pos_clip_clear_completed_update(p_request uuid,p_provider text,p_transaction text,p_revision bigint,p_admin uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments p set evidence=coalesce(p.evidence,'{}'::jsonb)||jsonb_build_object(
    'late_webhook',false,'late_reviewed_by',p_admin,'late_reviewed_at',now(),'late_review','provider_confirmed_same_sale'),updated_at=now()
  where p.request_id=p_request and p.state='completed' and p.result is not null and p.provider_id=p_provider
    and p.provider_transaction=p_transaction and p.evidence->>'late_webhook'='true' and p.late_webhook_revision=p_revision;
  return found;
end $$;
revoke all on function public.pos_clip_clear_completed_update(uuid,text,text,bigint,uuid) from public,anon,authenticated;
grant execute on function public.pos_clip_clear_completed_update(uuid,text,text,bigint,uuid) to service_role;

-- Do not record another manual settlement for an attempt that Clip updated
-- after it was closed. Already recorded sales remain immutable.
create function cafe_private.clip_late_webhook_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.evidence->>'late_webhook'='true' and old.result is null
    and (new.manual_started is distinct from old.manual_started or (new.result is not null and not old.manual_started
        and not (old.cash_collection_started and new.result->>'payment_method'='efectivo'))
      or new.state is distinct from old.state or new.parked_done_at is distinct from old.parked_done_at) then
    raise exception 'Clip actualizó este pago. No vuelvas a cobrar; pide conciliación al responsable';
  end if;
  return new;
end $$;
create trigger clip_late_webhook_fence before update on cafe_private.clip_payments
for each row execute function cafe_private.clip_late_webhook_fence();
revoke all on function cafe_private.clip_late_webhook_fence() from public,anon,authenticated,service_role;

-- Fence abandonment of the affected request only; unrelated sales retain their
-- existing behaviour. A late update must not be replaced with a fresh identity.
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
      or (result is null and evidence->>'late_webhook'='true') or (parked_at is not null and parked_done_at is null)))
  then raise exception 'El pago requiere conciliación; no se puede descartar'; end if;
  return new;
end $$;

create or replace function public.pos_clip_pending() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(row)) from (
    select p.request_id,p.actor_id,u.full_name as cashier,
      case when p.evidence->>'late_webhook'='true' then 'late_webhook'
        when p.manual_started then 'manual_pending' else p.state end as state,
      p.quote->'total' as total,p.quote->'pager_number' as pager_number,p.provider_id,p.created_at,
      p.manual_started, (p.result is not null) as sale_recorded
    from cafe_private.clip_payments p join public.profiles u on u.id=p.actor_id
    where (p.evidence->>'late_webhook'='true') or (p.result is null and (p.state not in ('failed','completed') or p.manual_started
      or (p.parked_at is not null and p.parked_done_at is null)))
    order by case when p.evidence->>'late_webhook'='true' then 0 else 1 end,p.created_at limit 100) row),'[]');
end $$;

notify pgrst,'reload schema';
commit;
