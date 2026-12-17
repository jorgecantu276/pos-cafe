begin;

create or replace function public.pos_clip_claim(p_request uuid,p_actor uuid,p_terminal text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  serial text := upper(btrim(p_terminal));
  conflict_name text;
  parked_request uuid;
begin
  if serial is null or serial !~ '^[A-Z0-9-]{5,80}$' then
    raise exception 'Terminal inválida';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('clip-cafe-reader',0));
  if exists(
    select 1 from cafe_private.clip_payments p
    where p.request_id<>p_request and p.manual_started and p.result is null and p.manual_reader_released_at is null
  ) then
    return jsonb_build_object('claimed',false,'reason','terminal_busy');
  end if;

  begin
    return public.pos_clip_claim_before_manual_terminal_fence(p_request,p_actor,p_terminal);
  exception when unique_violation then
    get stacked diagnostics conflict_name=CONSTRAINT_NAME;
    if conflict_name<>'clip_one_unresolved_terminal' then raise; end if;
    -- The existing unique index identifies the one reservation for this reader.
    -- Only the service caller can inspect and reconcile a parked API payment.
    select p.request_id into parked_request
    from cafe_private.clip_payments p
    where upper(p.terminal_serial)=serial and p.request_id<>p_request
      and p.state in ('dispatching','pending','review') and p.reader_released_at is null
      and p.parked_at is not null and p.parked_done_at is null and p.provider_id is not null
      and not p.manual_started and not p.cash_collection_started;
    return jsonb_strip_nulls(jsonb_build_object('claimed',false,'reason','terminal_busy','parkedRequestId',parked_request));
  end;
end $$;

revoke all on function public.pos_clip_claim(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_claim(uuid,uuid,text) to service_role;

commit;
