begin;

-- A hint is never a payment decision. This queue stores only request identity,
-- revisions and retry bookkeeping; Clip/card response data is not persisted.
create table cafe_private.clip_reconcile_queue (
  request_id uuid primary key references cafe_private.clip_payments(request_id),
  kind text not null check(kind in ('late','shift','recheck')),
  observed_revision bigint not null,
  attempts integer not null default 0 check(attempts>=0),
  next_at timestamptz not null default now(),
  lease_owner uuid,
  lease_until timestamptz,
  needs_attention boolean not null default false,
  updated_at timestamptz not null default now(),
  check((lease_owner is null)=(lease_until is null))
);
revoke all on cafe_private.clip_reconcile_queue from public,anon,authenticated,service_role;
create index clip_reconcile_ready on cafe_private.clip_reconcile_queue(next_at,request_id);
create index clip_reconcile_late_candidates on cafe_private.clip_payments(request_id)
  where evidence->>'late_webhook'='true' and state in ('failed','completed');
create index clip_reconcile_parked_candidates on cafe_private.clip_payments(request_id)
  where parked_done_at is null and state in ('dispatching','pending','review','failed');

-- Distinguish a human review from an authenticated background review.
create or replace function public.pos_clip_clear_late_webhook(p_request uuid,p_provider text,p_revision bigint,p_admin uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments p set evidence=coalesce(p.evidence,'{}'::jsonb)||jsonb_build_object(
    'late_webhook',false,'provider_recheck',false,'late_reviewed_by',p_admin,'late_reviewed_at',now(),
    'late_review_source',case when p_admin is null then 'system' else 'admin' end,
    'late_review','provider_confirmed_no_charge'),updated_at=now()
  where p.request_id=p_request and p.state='failed'
    and ((p.result is null and not p.manual_started) or (p.result is not null and p.manual_started))
    and (p.evidence->>'late_webhook'='true' or p.evidence->>'provider_recheck'='true') and p.late_webhook_revision=p_revision
    and (p.provider_id=p_provider or (p.provider_id is null and exists(
      select 1 from cafe_private.clip_webhook_hints h where h.request_id=p_request and h.provider_id=p_provider)));
  return found;
end $$;
create or replace function public.pos_clip_clear_completed_update(p_request uuid,p_provider text,p_transaction text,p_revision bigint,p_admin uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cafe_private.clip_payments p set evidence=coalesce(p.evidence,'{}'::jsonb)||jsonb_build_object(
    'late_webhook',false,'late_reviewed_by',p_admin,'late_reviewed_at',now(),
    'late_review_source',case when p_admin is null then 'system' else 'admin' end,
    'late_review','provider_confirmed_same_sale'),updated_at=now()
  where p.request_id=p_request and p.state='completed' and p.result is not null and p.provider_id=p_provider
    and p.provider_transaction=p_transaction and p.evidence->>'late_webhook'='true' and p.late_webhook_revision=p_revision;
  return found;
end $$;

-- A verified approval contradicting a provisional cancellation is finalized
-- only if the original order was not already charged manually.
create function public.pos_clip_recover_failed_approval(p_request uuid,p_provider text,p_revision bigint,p_evidence jsonb,p_admin uuid) returns text
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; drawer public.cash_registers; a cafe_private.clip_shift_adjustments;
  serial text; receipt jsonb; cents bigint;
begin
  select register_id into drawer.id from cafe_private.clip_payments where request_id=p_request;
  select * into drawer from public.cash_registers where id=drawer.id for update;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  if not found or p.state<>'failed' or p_provider is null
    or (p.provider_id is not null and p.provider_id is distinct from p_provider)
    or (p.provider_id is null and not exists(select 1 from cafe_private.clip_webhook_hints h
      where h.request_id=p_request and h.provider_id=p_provider))
    or p.late_webhook_revision is distinct from p_revision
    or not (coalesce(p.evidence->>'late_webhook','false')='true' or coalesce(p.evidence->>'provider_recheck','false')='true') then return 'changed'; end if;
  if lower(p.evidence->'verified_refund'->>'transaction')=lower(p_evidence->>'transaction') then return 'refund_changed'; end if;
  cents:=((p.quote->>'total')::numeric*100)::bigint;
  if p_evidence->>'reference' is distinct from ('pos-'||p_request::text)
    or p_evidence->>'device' is distinct from p.terminal_serial or p_evidence->>'currency' is distinct from 'MXN'
    or coalesce(p_evidence->>'status','') not in ('APPROVED','COMPLETED')
    or (p_evidence->>'amount_cents')::bigint is distinct from cents or (p_evidence->>'paid_cents')::bigint is distinct from cents
    or (p_evidence->>'tip_cents')::bigint is distinct from 0
    or coalesce(p_evidence->>'transaction','') !~ '^[0-9a-fA-F-]{36}$' then raise exception 'Aprobación no verificada'; end if;
  if p.provider_id is null then
    update cafe_private.clip_payments set provider_id=p_provider where request_id=p_request;
  end if;
  if p.cash_collection_started and p.result is null then return 'review'; end if;
  if p.result is not null or p.manual_started then
    update cafe_private.clip_payments set evidence=coalesce(evidence,'{}'::jsonb)||jsonb_build_object(
      'potential_duplicate',true,'provider_approval_transaction',p_evidence->>'transaction','provider_approval_revision',p_revision,
      'provider_approval_snapshot',p_evidence-'webhook_revision',
      'duplicate_review_revision',case when evidence->'provider_approval_snapshot'=p_evidence-'webhook_revision'
        and evidence->>'duplicate_review_revision' is not null
        and evidence->>'duplicate_review_transaction'=p_evidence->>'transaction'
        then p_revision else null end,
      'provider_approval_reviewed_at',now(),'provider_approval_source','authenticated_get',
      'provider_approval_reviewer',p_admin,'provider_approval_review_source',case when p_admin is null then 'system' else 'admin' end),updated_at=now()
      where request_id=p_request;
    return 'duplicate_review';
  end if;
  if p.parked_at is null or p.parked_done_at is not null then return 'review'; end if;
  if exists(select 1 from cafe_private.clip_payments other where other.request_id<>p_request
    and other.provider_transaction=p_evidence->>'transaction') then raise exception 'Transacción ya registrada'; end if;
  if drawer.status<>'open' then
    insert into cafe_private.clip_shift_adjustments(request_id,register_id,original_actor_id,amount_cents,quote_snapshot,provider_id)
      values(p.request_id,p.register_id,p.actor_id,cents,p.quote,p_provider) on conflict(request_id) do nothing;
    select * into a from cafe_private.clip_shift_adjustments where request_id=p_request for update;
    if a.status not in ('pending','no_charge') or a.sale_id is not null then raise exception 'Ajuste ya conciliado'; end if;
  end if;
  serial:=p.terminal_serial;
  update cafe_private.clip_payments set evidence=coalesce(evidence,'{}'::jsonb)||jsonb_build_object(
    'late_webhook',false,'provider_recheck',false,'recovered_approval',true,'recovered_at',now(),
    'recovered_by',p_admin,'recovered_source',case when p_admin is null then 'system' else 'admin' end),updated_at=now()
    where request_id=p_request;
  -- Temporary null stays inside the transaction, so an unrelated active reader
  -- journal cannot prevent recording this already-confirmed historic payment.
  update cafe_private.clip_payments set state='pending',terminal_serial=null where request_id=p_request;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  receipt:=cafe_private.write_clip_sale(p);
  update cafe_private.clip_payments set state='completed',terminal_serial=serial,provider_transaction=p_evidence->>'transaction',
    evidence=coalesce(evidence,'{}'::jsonb)||p_evidence,result=receipt,updated_at=now() where request_id=p_request;
  if drawer.status<>'open' then
    update cafe_private.clip_shift_adjustments set status='approved',provider_id=p_provider,provider_transaction=p_evidence->>'transaction',
      provider_evidence=p_evidence,verified_at=now(),sale_id=(receipt->>'id')::uuid,acknowledged_at=null,acknowledged_by=null
      where request_id=p_request;
  end if;
  return 'saved';
end $$;
revoke all on function public.pos_clip_recover_failed_approval(uuid,text,bigint,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.pos_clip_recover_failed_approval(uuid,text,bigint,jsonb,uuid) to service_role;

create or replace function public.pos_clip_pending() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(row)) from (
    select p.request_id,p.actor_id,u.full_name as cashier,
      case when p.evidence->>'potential_duplicate'='true' then 'potential_duplicate'
        when p.evidence->>'late_webhook'='true' then 'late_webhook'
        when p.manual_started then 'manual_pending' else p.state end as state,
      p.quote->'total' as total,p.quote->'pager_number' as pager_number,p.provider_id,p.created_at,
      p.manual_started,(p.result is not null) as sale_recorded
    from cafe_private.clip_payments p join public.profiles u on u.id=p.actor_id
    where p.evidence->>'potential_duplicate'='true' or p.evidence->>'late_webhook'='true'
      or (p.result is null and (p.state not in ('failed','completed') or p.manual_started
        or (p.parked_at is not null and p.parked_done_at is null)))
    order by case when p.evidence->>'potential_duplicate'='true' then 0 when p.evidence->>'late_webhook'='true' then 1 else 2 end,p.created_at limit 100) row),'[]');
end $$;

-- Called on every worker pass. Scanning the journal also recovers events
-- received while the POS backend was shut down, without trusting a webhook as
-- a final payment state. Revision changes re-arm an exhausted queue entry.
create function public.pos_clip_reconcile_claim(p_worker uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare job cafe_private.clip_reconcile_queue;
begin
  if p_worker is null then raise exception 'Worker inválido'; end if;
  insert into cafe_private.clip_reconcile_queue as q(request_id,kind,observed_revision)
    select p.request_id,
      case when p.evidence->>'late_webhook'='true' then 'late'
        when p.state='failed' and (p.evidence->>'confirmation_source'='operator_confirmed_before_card'
          or p.evidence->>'resolution'='operator_confirmed_terminal_cancel') then 'recheck' else 'shift' end,
      p.late_webhook_revision
    from cafe_private.clip_payments p left join cafe_private.clip_shift_adjustments a on a.request_id=p.request_id
    where (p.evidence->>'late_webhook'='true' and p.state in ('failed','completed')
        and not (p.manual_started and p.result is null))
      or (p.parked_done_at is null and p.state in ('dispatching','pending','review')
          and (p.parked_at is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
      or (a.status='pending' and p.parked_at is not null and p.parked_done_at is null and p.state='failed'
        and p.result is null and not p.manual_started and p.provider_id is not null
        and p.evidence->>'status' in ('CANCELED','REJECTED') and p.evidence->>'paid_cents'='0'
        and p.evidence->>'confirmation_source' is null)
      or (p.state='failed' and p.provider_id is not null and (not p.manual_started or p.result is not null)
        and (p.evidence->>'confirmation_source'='operator_confirmed_before_card'
          or p.evidence->>'resolution'='operator_confirmed_terminal_cancel')
        and coalesce(p.evidence->>'late_review','')<>'provider_confirmed_no_charge'
        and p.parked_at is not null)
  on conflict(request_id) do update set kind=excluded.kind,observed_revision=excluded.observed_revision,
    attempts=0,next_at=now(),lease_owner=null,lease_until=null,needs_attention=false,updated_at=now()
    where q.observed_revision<>excluded.observed_revision or q.kind<>excluded.kind;

  -- A process may die after verification committed but before acknowledging
  -- the queue. Remove only expired/unleased entries with no remaining work.
  delete from cafe_private.clip_reconcile_queue q
    where (q.lease_until is null or q.lease_until<=clock_timestamp()) and not exists(
      select 1 from cafe_private.clip_payments p left join cafe_private.clip_shift_adjustments a on a.request_id=p.request_id
      where p.request_id=q.request_id and (
        (p.evidence->>'late_webhook'='true' and p.state in ('failed','completed')
          and not (p.manual_started and p.result is null))
        or (p.parked_done_at is null and p.state in ('dispatching','pending','review')
          and (p.parked_at is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
        or (a.status='pending' and p.parked_at is not null and p.parked_done_at is null and p.state='failed'
          and p.result is null and not p.manual_started and p.provider_id is not null
          and p.evidence->>'status' in ('CANCELED','REJECTED') and p.evidence->>'paid_cents'='0'
          and p.evidence->>'confirmation_source' is null)
        or (p.state='failed' and p.provider_id is not null and (not p.manual_started or p.result is not null)
          and (p.evidence->>'confirmation_source'='operator_confirmed_before_card'
            or p.evidence->>'resolution'='operator_confirmed_terminal_cancel')
          and coalesce(p.evidence->>'late_review','')<>'provider_confirmed_no_charge'
          and p.parked_at is not null))
    );

  update cafe_private.clip_reconcile_queue set needs_attention=true,lease_owner=null,lease_until=null,updated_at=now()
    where attempts>=5 and not needs_attention and lease_until<=clock_timestamp();
  select * into job from cafe_private.clip_reconcile_queue q
    where q.next_at<=clock_timestamp()
      and (q.lease_until is null or q.lease_until<=clock_timestamp())
    order by q.next_at,q.request_id for update skip locked limit 1;
  if not found then return null; end if;
  update cafe_private.clip_reconcile_queue set lease_owner=p_worker,lease_until=clock_timestamp()+interval '60 seconds',
    attempts=least(attempts+1,5),updated_at=now() where request_id=job.request_id;
  -- Publish stale foreground payments for receipt recovery before doing provider I/O.
  if job.kind='shift' then
    update cafe_private.clip_payments p set parked_at=now()
      where p.request_id=job.request_id and p.parked_at is null and p.parked_done_at is null
        and p.state in ('dispatching','pending','review') and not p.manual_started
        and coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes'
        and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id));
  end if;
  return jsonb_build_object('requestId',job.request_id,'kind',job.kind,'revision',job.observed_revision);
end $$;

-- A prior operator observation is a reason to query Clip, not evidence of a
-- provider outcome. Enable the existing GET-based verifier under this lease.
create function public.pos_clip_reconcile_mark_recheck(p_worker uuid,p_request uuid,p_revision bigint) returns boolean
language plpgsql security definer set search_path='' as $$
declare job cafe_private.clip_reconcile_queue;
begin
  select * into job from cafe_private.clip_reconcile_queue where request_id=p_request for update;
  if not found or job.kind<>'recheck' or job.lease_owner is distinct from p_worker
    or job.lease_until<=clock_timestamp() or job.observed_revision is distinct from p_revision then return false; end if;
  update cafe_private.clip_payments p set evidence=coalesce(p.evidence,'{}'::jsonb)||'{"provider_recheck":true}'::jsonb
    where p.request_id=p_request and p.state='failed' and p.provider_id is not null
      and p.late_webhook_revision=p_revision and coalesce(p.evidence->>'late_webhook','false')<>'true'
      and (not p.manual_started or p.result is not null)
      and (p.evidence->>'confirmation_source'='operator_confirmed_before_card'
        or p.evidence->>'resolution'='operator_confirmed_terminal_cancel');
  return found;
end $$;

-- The worker can lose its lease during an authenticated GET or while waiting
-- for a SQL lock. The same transaction that applies provider evidence must
-- still own the lease. User-initiated recovery keeps its existing SQL guards.
create function public.pos_clip_reconcile_apply(
  p_worker uuid,p_request uuid,p_revision bigint,p_action text,p_args jsonb
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare job cafe_private.clip_reconcile_queue; result jsonb; current_revision bigint;
  actor uuid; provider text;
begin
  select * into job from cafe_private.clip_reconcile_queue where request_id=p_request for update;
  if not found or p_worker is null or job.lease_owner is distinct from p_worker
    or coalesce(job.lease_until<=clock_timestamp(),true) or job.observed_revision is distinct from p_revision
    or p_args->>'p_request' is distinct from p_request::text then
    raise exception 'La revisión de Clip ya cambió';
  end if;
  select late_webhook_revision into current_revision from cafe_private.clip_payments where request_id=p_request;
  if current_revision is distinct from p_revision then raise exception 'Clip actualizó el pago'; end if;
  actor:=(p_args->>'p_actor')::uuid;
  provider:=p_args->>'p_provider';
  case p_action
    when 'pos_clip_lookup' then
      result:=to_jsonb(public.pos_clip_lookup(p_request,actor,(p_args->>'p_lookup')::uuid,(p_args->>'p_begin')::boolean));
    when 'pos_clip_attach' then
      perform public.pos_clip_attach(p_request,actor,provider);
    when 'pos_clip_note_provider_payment' then
      perform public.pos_clip_note_provider_payment(p_request,actor,provider);
    when 'pos_clip_settle_active_refund' then
      result:=to_jsonb(public.pos_clip_settle_active_refund(p_request,provider,p_revision,p_args->'p_evidence'));
    when 'pos_clip_release_reader' then
      result:=to_jsonb(public.pos_clip_release_reader(p_request,actor,provider,p_args->>'p_serial',p_args->>'p_status',p_revision));
    when 'pos_clip_settle_checked' then
      if coalesce(p_args->>'p_outcome','') not in ('failed','completed') then raise exception 'Resultado inválido'; end if;
      result:=public.pos_clip_settle_checked(p_request,actor,provider,p_args->>'p_outcome',p_args->'p_evidence');
    when 'pos_clip_recover_failed_approval' then
      result:=to_jsonb(public.pos_clip_recover_failed_approval(p_request,provider,p_revision,p_args->'p_evidence',null));
    when 'pos_clip_record_verified_refund' then
      result:=to_jsonb(public.pos_clip_record_verified_refund(p_request,provider,p_revision,p_args->'p_evidence',null));
    when 'pos_clip_clear_late_webhook' then
      result:=to_jsonb(public.pos_clip_clear_late_webhook(p_request,provider,p_revision,null));
    when 'pos_clip_clear_completed_update' then
      result:=to_jsonb(public.pos_clip_clear_completed_update(p_request,provider,p_args->>'p_transaction',p_revision,null));
    else raise exception 'Operación fuera de la conciliación';
  end case;
  select late_webhook_revision into current_revision from cafe_private.clip_payments where request_id=p_request;
  if job.lease_until<=clock_timestamp() or current_revision is distinct from p_revision then
    raise exception 'La revisión de Clip cambió antes de guardarse';
  end if;
  return result;
end $$;
revoke all on function public.pos_clip_reconcile_apply(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated;
grant execute on function public.pos_clip_reconcile_apply(uuid,uuid,bigint,text,jsonb) to service_role;

-- Finishing is fenced by lease owner and current revision. A callback racing a
-- successful GET stays eligible; repeated/delayed notifications cannot be
-- converted into an extra sale by this queue.
create function public.pos_clip_reconcile_finish(p_worker uuid,p_request uuid,p_revision bigint,p_success boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare job cafe_private.clip_reconcile_queue; p cafe_private.clip_payments; still_due boolean;
begin
  select * into job from cafe_private.clip_reconcile_queue where request_id=p_request for update;
  if not found or job.lease_owner is distinct from p_worker or job.lease_until<=clock_timestamp()
    or job.observed_revision is distinct from p_revision then return false; end if;
  select * into p from cafe_private.clip_payments where request_id=p_request for update;
  if not found or job.lease_until<=clock_timestamp() then return false; end if;
  -- Only the existing authenticated complete-zero provider path has no
  -- confirmation_source. An operator statement, timeout, or support-only
  -- decision cannot be transformed into automatic no-charge evidence.
  if job.kind in ('shift','recheck','late') and p_success and p.late_webhook_revision=p_revision
    and p.state='failed' and p.result is null and not p.manual_started
    and p.parked_at is not null and p.parked_done_at is null and p.provider_id is not null
    and ((p.evidence->>'status' in ('CANCELED','REJECTED') and p.evidence->>'paid_cents'='0'
        and p.evidence->>'confirmation_source' is null)
      or p.evidence->>'late_review'='provider_confirmed_no_charge')
    and coalesce(p.evidence->>'late_webhook','false')<>'true' then
    update cafe_private.clip_shift_adjustments set status='no_charge',provider_id=p.provider_id,
      provider_evidence=jsonb_build_object('source','authenticated_complete_zero','worker',p_worker,'webhook_revision',p_revision),verified_at=now()
      where request_id=p_request and status='pending';
    -- Do not retire the unpaid order or its stock reservation. The original
    -- quote remains parked and recoverable; only the payment is known unpaid.
  end if;
  still_due:=coalesce(p.evidence->>'late_webhook'='true',false) or coalesce(p.evidence->>'provider_recheck'='true',false)
    or (p.parked_done_at is null and p.state in ('dispatching','pending','review')
          and (p.parked_at is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
    or (p.parked_at is not null and p.parked_done_at is null and p.state='failed' and p.result is null and not p.manual_started
      and p.provider_id is not null and p.evidence->>'status' in ('CANCELED','REJECTED') and p.evidence->>'paid_cents'='0'
      and p.evidence->>'confirmation_source' is null and exists(select 1 from cafe_private.clip_shift_adjustments a
        where a.request_id=p_request and a.status='pending'))
    or (p.state='failed' and p.provider_id is not null and (not p.manual_started or p.result is not null)
      and (p.evidence->>'confirmation_source'='operator_confirmed_before_card'
        or p.evidence->>'resolution'='operator_confirmed_terminal_cancel')
      and coalesce(p.evidence->>'late_review','')<>'provider_confirmed_no_charge'
      and p.parked_at is not null);
  if p.late_webhook_revision<>p_revision then
    update cafe_private.clip_reconcile_queue set observed_revision=p.late_webhook_revision,attempts=0,next_at=now(),
      lease_owner=null,lease_until=null,needs_attention=false,updated_at=now() where request_id=p_request;
  elsif not still_due then
    if p_success and job.kind='late' and p.evidence->>'late_review_source'='system' then
      update cafe_private.clip_payments set evidence=evidence||jsonb_build_object('late_review_worker',p_worker)
        where request_id=p_request and late_webhook_revision=p_revision;
    end if;
    delete from cafe_private.clip_reconcile_queue where request_id=p_request;
  else
    update cafe_private.clip_reconcile_queue set lease_owner=null,lease_until=null,
      needs_attention=(attempts>=5),next_at=clock_timestamp()+make_interval(secs=>
        case when attempts>=5 then 300 else least(60,15*(1 << least(attempts-1,2))) end),
      updated_at=now() where request_id=p_request;
  end if;
  return true;
end $$;

revoke all on function public.pos_clip_reconcile_claim(uuid),public.pos_clip_reconcile_finish(uuid,uuid,bigint,boolean)
  from public,anon,authenticated;
grant execute on function public.pos_clip_reconcile_claim(uuid),public.pos_clip_reconcile_finish(uuid,uuid,bigint,boolean) to service_role;
revoke all on function public.pos_clip_reconcile_mark_recheck(uuid,uuid,bigint) from public,anon,authenticated;
grant execute on function public.pos_clip_reconcile_mark_recheck(uuid,uuid,bigint) to service_role;

notify pgrst,'reload schema';
commit;
