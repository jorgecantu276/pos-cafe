begin;



-- An administrative acknowledgement is an audit of an external review, not

-- a refund or independent proof of one. Keep the duplicate fence in place.

create function public.pos_clip_resolve_duplicate(p_request uuid,p_outcome text,p_note text,p_revision bigint,p_transaction text) returns boolean

language plpgsql security definer set search_path='' as $$

declare p cafe_private.clip_payments; child cafe_private.clip_payments; entry jsonb; cursor_id uuid; sale_exists boolean;

begin

  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;

  if p_outcome not in ('refund_confirmed','no_duplicate') or p_outcome is null

    or length(trim(coalesce(p_note,''))) not between 6 and 200 then

    raise exception 'Indica el resultado y una referencia de la revisión';

  end if;

  select * into p from cafe_private.clip_payments where request_id=p_request for update;

  if not found or coalesce(p.evidence->>'potential_duplicate','false')<>'true'
    or (p.manual_started and p.result is null)
    or coalesce(p.evidence->>'provider_approval_revision'=p.late_webhook_revision::text,false)=false
    or p.late_webhook_revision is distinct from p_revision
    or p.evidence->>'provider_approval_transaction' is distinct from p_transaction then return false; end if;

  -- A later attempt may still be in flight. Do not hide the original
  -- approval until those outcomes are settled and a sale exists when the
  -- manager says there was no duplicate. Lock the same rows as the charge.
  sale_exists:=p.result is not null;
  cursor_id:=p_request;
  loop
    select * into child from cafe_private.clip_payments where previous_attempt_id=cursor_id for update nowait;
    exit when not found;
    if ((child.manual_started or child.cash_collection_started) and child.result is null) or child.state in ('dispatching','pending','review')
      or coalesce(child.evidence->>'late_webhook','false')='true'
      or coalesce(child.evidence->>'provider_recheck','false')='true' then return false; end if;
    sale_exists:=sale_exists or child.result is not null;
    cursor_id:=child.request_id;
  end loop;
  if not sale_exists and (p_outcome<>'refund_confirmed' or p.evidence->>'discarded_capture' is distinct from 'true') then
    return false;
  end if;
  if p.evidence->>'duplicate_review_revision'=p_revision::text
    and p.evidence->>'duplicate_review_transaction'=p_transaction then return true; end if;
    entry:=jsonb_build_object('outcome',p_outcome,'note',trim(p_note),'actor',auth.uid(),

    'recorded_at',now(),'revision',p.late_webhook_revision,

    'transaction',p.evidence->>'provider_approval_transaction');

  update cafe_private.clip_payments set evidence=coalesce(evidence,'{}'::jsonb)||jsonb_build_object(

    'duplicate_reviews',coalesce(evidence->'duplicate_reviews','[]'::jsonb)||jsonb_build_array(entry),

    'duplicate_review_revision',p.late_webhook_revision,

    'duplicate_review_transaction',p.evidence->>'provider_approval_transaction'),updated_at=now()

    where request_id=p_request;

  return true;

end $$;

revoke all on function public.pos_clip_resolve_duplicate(uuid,text,text,bigint,text) from public,anon,authenticated,service_role;

grant execute on function public.pos_clip_resolve_duplicate(uuid,text,text,bigint,text) to authenticated;



-- Record the original PinPad refund for a discarded order or a settled duplicate.
create function public.pos_clip_record_verified_refund(p_request uuid,p_provider text,p_revision bigint,p_evidence jsonb,p_admin uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; child cafe_private.clip_payments; leaf cafe_private.clip_payments; cents bigint; sale_exists boolean;
begin
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  if not found or p.state<>'failed' or ((p.manual_started or p.cash_collection_started) and p.result is null)
    or p.late_webhook_revision is distinct from p_revision
    or (p.provider_id is distinct from p_provider and (p.provider_id is not null or not exists(
      select 1 from cafe_private.clip_webhook_hints h where h.request_id=p_request and h.provider_id=p_provider))) then return false; end if;
  leaf:=p;
  sale_exists:=p.result is not null;
  loop
    select * into child from cafe_private.clip_payments where previous_attempt_id=leaf.request_id for update nowait;
    exit when not found;
    if (((child.manual_started or child.cash_collection_started) and child.result is null)
      or child.state not in ('failed','completed')
      or child.evidence->>'late_webhook'='true' or child.evidence->>'provider_recheck'='true') then return false; end if;
    sale_exists:=sale_exists or child.result is not null;
    leaf:=child;
  end loop;
  if sale_exists then
    if exists(with recursive chain as (
      select q.* from cafe_private.clip_payments q where q.request_id=p_request
      union all select q.* from cafe_private.clip_payments q join chain c on q.previous_attempt_id=c.request_id
    ) select 1 from chain where result is not null and
      (lower(provider_transaction)=lower(p_evidence->>'transaction')
        or regexp_replace(lower(btrim(manual_receipt)),'^pinpad-','')=lower(p_evidence->>'transaction')))
      then return false; end if;
  elsif leaf.parked_done_at is null and not exists(select 1 from cafe_private.abandoned_checkouts a
    where a.cashier_id=leaf.actor_id and a.request_id=leaf.request_id) then return false; end if;
  cents:=((p.quote->>'total')::numeric*100)::bigint;
  if p_evidence->>'reference' is distinct from ('pos-'||p_request::text)
    or p_evidence->>'device' is distinct from p.terminal_serial or p_evidence->>'currency' is distinct from 'MXN'
    or (p_evidence->>'refunded_cents')::bigint is distinct from cents
    or coalesce(p_evidence->>'transaction','') !~ '^[0-9a-fA-F-]{36}$'
    or (p.evidence->>'provider_approval_transaction' is not null
      and lower(p.evidence->>'provider_approval_transaction') is distinct from lower(p_evidence->>'transaction')) then return false; end if;
  update cafe_private.clip_payments set evidence=coalesce(evidence,'{}')||jsonb_build_object(
    'late_webhook',false,'provider_recheck',false,'potential_duplicate',false,'discarded_capture',false,
    'verified_refund',p_evidence,'verified_refund_at',now(),'verified_refund_actor',p_admin),updated_at=now()
    where request_id=p_request;
  return true;
end $$;
revoke all on function public.pos_clip_record_verified_refund(uuid,text,bigint,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_record_verified_refund(uuid,text,bigint,jsonb,uuid) to service_role;

create function public.pos_clip_pending_page(p_offset integer,p_reference text) returns jsonb

language plpgsql stable security definer set search_path='' as $$

begin

  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;

  return coalesce((select jsonb_agg(to_jsonb(row)) from (

    select p.request_id,p.actor_id,u.full_name as cashier,

      case when p.evidence->>'potential_duplicate'='true' and coalesce(p.evidence->>'provider_approval_revision'=p.late_webhook_revision::text,false)=false then 'late_webhook'
        when p.evidence->>'discarded_capture'='true' then 'discarded_capture'
        when p.evidence->>'potential_duplicate'='true' then 'potential_duplicate'

        when p.evidence->>'late_webhook'='true' then 'late_webhook'

        when p.cash_collection_started and p.result is null then 'cash_pending'
        when p.manual_started then 'manual_pending' else p.state end as state,

      p.quote->'total' as total,p.quote->'pager_number' as pager_number,p.provider_id,p.created_at,

      p.manual_started,p.cash_collection_started,p.manager_generation,(p.result is not null) as sale_recorded,p.late_webhook_revision as review_revision,
      p.evidence->>'provider_approval_transaction' as review_transaction,
      coalesce(q.needs_attention,false) as needs_attention,q.attempts as reconcile_attempts,q.updated_at as reconcile_updated_at,
      q.next_at as reconcile_next_at

    from cafe_private.clip_payments p join public.profiles u on u.id=p.actor_id
    left join cafe_private.clip_reconcile_queue q on q.request_id=p.request_id

    where (coalesce(p_reference,'')='' or p_reference in (p.request_id::text,'pos-'||p.request_id::text,p.provider_id))
      and not (coalesce(p.evidence->>'potential_duplicate','false')='true'

      and coalesce(p.evidence->>'duplicate_review_revision'=p.late_webhook_revision::text,false)

      and p.evidence->>'duplicate_review_transaction' is not distinct from p.evidence->>'provider_approval_transaction')

      and (p.evidence->>'potential_duplicate'='true' or p.evidence->>'late_webhook'='true' or p.evidence->>'provider_recheck'='true'

        or (p.result is null and (p.state not in ('failed','completed') or p.manual_started

          or (p.parked_at is not null and p.parked_done_at is null))))

    order by case when p.evidence->>'potential_duplicate'='true' then 0 when p.evidence->>'late_webhook'='true' then 1 else 2 end,p.created_at,p.request_id limit 101 offset greatest(0,coalesce(p_offset,0))) row),'[]');

end $$;

revoke all on function public.pos_clip_pending_page(integer,text) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_pending_page(integer,text) to authenticated;

create or replace function public.pos_clip_pending() returns jsonb
language sql stable security definer set search_path='' as $$
  select public.pos_clip_pending_page(0,null)
$$;

notify pgrst,'reload schema';

commit;
