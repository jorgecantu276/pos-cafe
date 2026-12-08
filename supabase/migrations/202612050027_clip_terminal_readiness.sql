-- Retire only an unsent request. The conditional update and pos_clip_claim
-- serialize on the same row, so a failed check cannot undo a concurrent claim.
create function public.pos_clip_fail_prepared(p_request uuid, p_actor uuid, p_reason text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if p_reason is null or p_reason not in ('terminal_not_active', 'terminal_status_unavailable') then
    raise exception 'Motivo de disponibilidad CLIP inválido' using errcode='22023';
  end if;

  update cafe_private.clip_payments
    set state='failed', evidence=jsonb_build_object('preflight_failure',p_reason), updated_at=now()
    where request_id=p_request and actor_id=p_actor and state='prepared';
  return found;
end $$;

revoke all on function public.pos_clip_fail_prepared(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.pos_clip_fail_prepared(uuid,uuid,text) to service_role;

notify pgrst, 'reload schema';
