begin;

alter table cafe_private.clip_payments
  add column lookup_id uuid,
  add column lookup_until timestamptz;

create function public.pos_clip_lookup(p_request uuid,p_actor uuid,p_lookup uuid,p_begin boolean)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if p_begin then
    update cafe_private.clip_payments
    set lookup_id=p_lookup,lookup_until=clock_timestamp()+interval '60 seconds',
      evidence=case when lookup_id is not null
        then coalesce(evidence,'{}'::jsonb)||'{"interrupted_lookup":true}'::jsonb else evidence end
    where request_id=p_request and actor_id=p_actor and state in ('dispatching','pending','review') and result is null
      and (lookup_until is null or lookup_until<=clock_timestamp());
  else
    update cafe_private.clip_payments set lookup_id=null,lookup_until=null
    where request_id=p_request and actor_id=p_actor and lookup_id=p_lookup;
  end if;
  return found;
end $$;

-- A seen terminal cancellation only replaces missing provider evidence for the
-- exact original intent. Never use staff testimony to override captured funds.
create function public.pos_clip_confirm_terminal_cancel(p_request uuid,p_actor uuid,p_provider text,p_lookup uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare payment cafe_private.clip_payments;
begin
  select * into payment from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  if not found then return false; end if;
  perform 1 from public.cash_registers where id=payment.register_id and status='open' and opened_by=p_actor for update;
  if not found then return false; end if;
  select * into payment from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found or payment.state not in ('dispatching','pending') or payment.result is not null
    or payment.manual_started or payment.provider_id is distinct from p_provider
    or payment.lookup_id is distinct from p_lookup or coalesce(payment.lookup_until<=clock_timestamp(),true)
    or payment.evidence->>'provider_payment_seen'='true' or payment.evidence->>'interrupted_lookup'='true' then return false; end if;
  if p_provider is null and (payment.updated_at>now()-interval '12 seconds'
    or exists(select 1 from cafe_private.clip_webhook_hints where request_id=p_request)) then return false; end if;
  update cafe_private.clip_payments set state='failed',updated_at=now(),
    evidence=jsonb_build_object('resolution','operator_confirmed_terminal_cancel',
      'resolved_by',p_actor,'resolved_at',now(),'card_presented',false,'terminal_canceled',true)
    where request_id=p_request;
  return true;
end $$;

create function public.pos_clip_note_provider_payment(p_request uuid,p_actor uuid,p_provider text)
returns void language sql security definer set search_path='' as $$
  update cafe_private.clip_payments set evidence=coalesce(evidence,'{}'::jsonb)||'{"provider_payment_seen":true}'::jsonb
  where request_id=p_request and actor_id=p_actor and state in ('dispatching','pending')
    and (provider_id=p_provider or (provider_id is null and exists(
      select 1 from cafe_private.clip_webhook_hints h where h.request_id=p_request and h.provider_id=p_provider
    )));
$$;

revoke all on function public.pos_clip_lookup(uuid,uuid,uuid,boolean),public.pos_clip_confirm_terminal_cancel(uuid,uuid,text,uuid),
  public.pos_clip_note_provider_payment(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.pos_clip_lookup(uuid,uuid,uuid,boolean),public.pos_clip_confirm_terminal_cancel(uuid,uuid,text,uuid),
  public.pos_clip_note_provider_payment(uuid,uuid,text) to service_role;

commit;
