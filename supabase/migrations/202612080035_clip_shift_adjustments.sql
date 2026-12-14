begin;

-- A closed shift stays immutable. These records are a separate reconciliation
-- ledger, not new sales or receipts and not a mutation of the counted cut.
create table cafe_private.clip_shift_adjustments (
  request_id uuid primary key references cafe_private.clip_payments(request_id),
  register_id uuid not null references public.cash_registers(id),
  original_actor_id uuid not null references public.profiles(id),
  amount_cents bigint not null check(amount_cents>0),
  quote_snapshot jsonb not null,
  status text not null default 'pending' check(status in ('pending','approved','no_charge')),
  provider_id text,
  provider_transaction text unique,
  provider_evidence jsonb,
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  acknowledged_at timestamptz,
  acknowledged_by uuid references public.profiles(id)
);
revoke all on cafe_private.clip_shift_adjustments from public,anon,authenticated,service_role;

-- A close owns the register lock. Lock each payment in a stable order before
-- the snapshot, matching checkout's register -> payment order.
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
        if p.parked_at is null or ((p.manual_started or p.cash_collection_started) and p.result is null) then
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

-- Retain the already-existing settlement contract for open shifts. A verified
-- late approval is recognized in the separate ledger, never as a retroactive
-- order. This function is reachable only by the backend service.
alter function public.pos_clip_settle(uuid,uuid,text,text,jsonb) rename to pos_clip_settle_before_shift_adjustment;
create function public.pos_clip_settle(p_request uuid,p_actor uuid,p_provider text,p_outcome text,p_evidence jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; drawer public.cash_registers; a cafe_private.clip_shift_adjustments; cents bigint;
begin
  select register_id into drawer.id from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  select * into drawer from public.cash_registers where id=drawer.id for update;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found then raise exception 'Pago no disponible'; end if;
  if drawer.status<>'open' and p_outcome='completed' then
    select * into a from cafe_private.clip_shift_adjustments where request_id=p_request for update;
    if not found or p.parked_at is null or p.state not in ('dispatching','pending','review') or p.result is not null
      or p.provider_id is distinct from p_provider or p_provider is null then raise exception 'Pago fuera de turno requiere revisión'; end if;
    cents:=((p.quote->>'total')::numeric*100)::bigint;
    if p_evidence->>'reference' is distinct from ('pos-'||p_request::text)
      or p_evidence->>'device' is distinct from p.terminal_serial
      or (p_evidence->>'amount_cents')::bigint is distinct from cents
      or (p_evidence->>'paid_cents')::bigint is distinct from cents
      or (p_evidence->>'tip_cents')::bigint is distinct from 0
      or p_evidence->>'currency' is distinct from 'MXN'
      or coalesce(p_evidence->>'status','') not in ('COMPLETED','APPROVED')
      or coalesce(p_evidence->>'transaction','') !~ '^[0-9a-fA-F-]{36}$'
      or p_evidence->>'webhook_revision' is distinct from p.late_webhook_revision::text then
      raise exception 'Aprobación posterior al turno incompleta';
    end if;
    if exists(select 1 from cafe_private.clip_payments where provider_transaction=p_evidence->>'transaction' and request_id<>p_request) then
      raise exception 'La transacción ya pertenece a otro pago';
    end if;
    if a.status='approved' then
      if a.provider_id is distinct from p_provider or a.provider_transaction is distinct from p_evidence->>'transaction' then
        raise exception 'La aprobación no coincide con el ajuste existente';
      end if;
      return null;
    end if;
    if a.status<>'pending' then raise exception 'El ajuste ya fue conciliado'; end if;
    if p.provider_transaction is not null and p.provider_transaction is distinct from p_evidence->>'transaction' then
      raise exception 'La transacción no coincide con el intento';
    end if;
    -- Claim the same globally unique transaction identity used by ordinary
    -- Clip sales, without marking this adjustment as a completed POS order.
    update cafe_private.clip_payments set provider_transaction=p_evidence->>'transaction',updated_at=now()
      where request_id=p_request;
    update cafe_private.clip_shift_adjustments set status='approved',provider_id=p_provider,
      provider_transaction=p_evidence->>'transaction',provider_evidence=p_evidence,verified_at=now()
      where request_id=p_request;
    return null;
  end if;
  return public.pos_clip_settle_before_shift_adjustment(p_request,p_actor,p_provider,p_outcome,p_evidence);
end $$;
revoke all on function public.pos_clip_settle(uuid,uuid,text,text,jsonb),public.pos_clip_settle_before_shift_adjustment(uuid,uuid,text,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_settle(uuid,uuid,text,text,jsonb) to service_role;

-- Admin-only listing includes the original shift and cashier, with no card data.
create function public.pos_clip_shift_adjustments() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at) from (
    select request_id,register_id,original_actor_id,amount_cents,status,provider_id,provider_transaction,
      created_at,verified_at,acknowledged_at,acknowledged_by from cafe_private.clip_shift_adjustments
  ) a),'[]'::jsonb);
end $$;

-- An acknowledgement is audit only; it cannot manufacture a charge or sale.
-- A no-charge decision requires the prior terminal/provider recovery path.
create function public.pos_clip_ack_shift_adjustment(p_request uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare a cafe_private.clip_shift_adjustments; p cafe_private.clip_payments;
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  select * into a from cafe_private.clip_shift_adjustments where request_id=p_request for update;
  if not found then return false; end if;
  if a.acknowledged_at is not null then return true; end if;
  if a.status='pending' and p.state='failed' and coalesce(p.evidence->>'late_webhook','false')<>'true'
    and (p.evidence->>'status' in ('CANCELED','REJECTED') or p.evidence->>'resolution'='clip_confirmed_no_capture') then
    update cafe_private.clip_payments set parked_done_at=coalesce(parked_done_at,now()) where request_id=p_request;
    update cafe_private.clip_shift_adjustments set status='no_charge',verified_at=now(),
      acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  if a.status='approved' then
    update cafe_private.clip_shift_adjustments set acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  return false;
end $$;
revoke all on function public.pos_clip_shift_adjustments(),public.pos_clip_ack_shift_adjustment(uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_shift_adjustments(),public.pos_clip_ack_shift_adjustment(uuid) to authenticated;
notify pgrst,'reload schema';
commit;
