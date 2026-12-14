begin;

-- The original cut remains immutable. The order is created only when Clip is
-- verified, with its actual reconciliation/creation timestamp and original
-- cashier/request. That timestamp is not a claim about Clip's approval time.
-- The adjustment links that order to the cut without counting it twice there.
alter table cafe_private.clip_shift_adjustments
  add column sale_id uuid unique references public.orders(id);

alter function public.pos_clip_settle(uuid,uuid,text,text,jsonb) rename to pos_clip_settle_before_late_sale;
create function public.pos_clip_settle(p_request uuid,p_actor uuid,p_provider text,p_outcome text,p_evidence jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; drawer public.cash_registers; adjustment cafe_private.clip_shift_adjustments;
  prior jsonb; receipt jsonb;
begin
  select register_id into drawer.id from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  select * into drawer from public.cash_registers where id=drawer.id for update;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found then raise exception 'Pago no disponible'; end if;
  if p.state='completed' then return public.pos_clip_get(p_request,p_actor)->'result'; end if;
  prior:=public.pos_clip_settle_before_late_sale(p_request,p_actor,p_provider,p_outcome,p_evidence);
  if drawer.status='open' or p_outcome is distinct from 'completed' then return prior; end if;
  select * into adjustment from cafe_private.clip_shift_adjustments where request_id=p_request for update;
  if not found or adjustment.status<>'approved' or adjustment.sale_id is not null
    or adjustment.provider_id is distinct from p_provider
    or adjustment.provider_transaction is distinct from p_evidence->>'transaction' then
    raise exception 'El ajuste requiere revisión';
  end if;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if p.state not in ('dispatching','pending','review') or p.result is not null then raise exception 'El intento cambió'; end if;
  receipt:=cafe_private.write_clip_sale(p);
  update cafe_private.clip_payments set state='completed',provider_transaction=p_evidence->>'transaction',
    evidence=p_evidence,result=receipt,updated_at=now() where request_id=p_request;
  update cafe_private.clip_shift_adjustments set sale_id=(receipt->>'id')::uuid where request_id=p_request;
  return receipt;
end $$;
revoke all on function public.pos_clip_settle(uuid,uuid,text,text,jsonb),public.pos_clip_settle_before_late_sale(uuid,uuid,text,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_settle(uuid,uuid,text,text,jsonb) to service_role;

-- Live and closed shift summaries use the original cut's sales; adjustments
-- are visible separately and the sale report uses the actual creation date.
create or replace function public.pos_shift_summary(p_register uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.cash_registers; sales numeric; cash numeric; expense numeric; methods jsonb; begin
  if not cafe_private.is_staff() then raise exception 'Staff required' using errcode='42501'; end if;
  select * into r from public.cash_registers where id=p_register and
    (opened_by=auth.uid() or cafe_private.is_admin()) for share;
  if not found then raise exception 'Turno no disponible' using errcode='42501'; end if;
  select coalesce(sum(o.total),0),coalesce(sum(o.total) filter(where lower(o.payment_method) in ('efectivo','mixto','cash')),0)
    into sales,cash from public.orders o where o.register_id=r.id and o.status='completed'
      and not exists(select 1 from cafe_private.clip_shift_adjustments a where a.sale_id=o.id);
  select coalesce(sum((value->>'amount')::numeric),0) into expense from jsonb_array_elements(r.expenses_detail);
  select coalesce(jsonb_object_agg(method,amount),'{}') into methods from (
    select coalesce(o.payment_method,'desconocido') method,sum(o.total) amount
    from public.orders o where o.register_id=r.id and o.status='completed'
      and not exists(select 1 from cafe_private.clip_shift_adjustments a where a.sale_id=o.id) group by o.payment_method
  ) totals;
  return jsonb_build_object('register_id',r.id,'status',r.status,'opened_at',r.opened_at,
    'starting_cash',r.initial_balance,'exchange_rate',r.exchange_rate,'total_sales',sales,'cash_sales',cash,
    'expenses',r.expenses_detail,'expenses_revision',r.expenses_revision,
    'expected_cash',r.initial_balance+cash-expense,'payments',methods);
end $$;

create or replace function public.pos_clip_shift_adjustments() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at) from (
    select a.request_id,a.register_id,a.original_actor_id,a.amount_cents,a.status,a.provider_id,a.provider_transaction,
      a.created_at,a.verified_at,a.acknowledged_at,a.acknowledged_by,a.sale_id,o.ticket_number,o.status as sale_status,o.created_at as sale_created_at
    from cafe_private.clip_shift_adjustments a left join public.orders o on o.id=a.sale_id
  ) a),'[]'::jsonb);
end $$;

-- Acknowledgement is audit, never proof of payment. In particular, a late
-- approved adjustment cannot be closed before its immutable sale exists.
create or replace function public.pos_clip_ack_shift_adjustment(p_request uuid) returns boolean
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
    update cafe_private.clip_shift_adjustments set status='no_charge',verified_at=now(),
      acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  if a.status='approved' and a.sale_id is not null and p.state='completed' and coalesce(p.evidence->>'late_webhook','false')<>'true'
    and p.result->>'id'=a.sale_id::text then
    update cafe_private.clip_shift_adjustments set acknowledged_at=now(),acknowledged_by=auth.uid() where request_id=p_request;
    return true;
  end if;
  return false;
end $$;
notify pgrst,'reload schema';
commit;
