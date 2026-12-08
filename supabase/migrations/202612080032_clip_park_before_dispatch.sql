begin;

create or replace function public.pos_clip_park(p_request uuid) returns boolean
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
  -- Retire an unclaimed intent in the same write as parking it. If a concurrent
  -- sender claims first, preserve that dispatch and keep the order in review.
  update cafe_private.clip_payments
    set parked_at=coalesce(parked_at,now()),
        state=case when state='prepared' then 'failed' else state end,
        evidence=case when state='prepared' then jsonb_build_object('preflight_failure','parked_before_dispatch') else evidence end,
        updated_at=case when state='prepared' then now() else updated_at end
    where request_id=p_request and actor_id=actor and parked_done_at is null
      and (state in ('prepared','dispatching','pending','review','completed') or manual_started);
  return found;
end $$;

commit;
