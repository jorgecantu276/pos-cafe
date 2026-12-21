begin;

-- The authenticated provider observation is an immutable fact. Financial
-- settlement, cashier parking and reader ownership remain separate operations.
create table cafe_private.clip_provider_observations (
  request_id uuid not null references cafe_private.clip_payments(request_id),
  webhook_revision bigint not null,
  observation_index bigint not null check(observation_index>0),
  fingerprint bytea not null,
  provider_id text not null,
  terminal_serial text not null,
  provider_status text not null,
  outcome text not null check(outcome in ('approved','no_charge','reversed','pending','review')),
  reason text not null,
  facts jsonb not null,
  observed_at timestamptz not null default clock_timestamp(),
  primary key(request_id,webhook_revision,observation_index)
);
revoke all on cafe_private.clip_provider_observations from public,anon,authenticated,service_role;

create function cafe_private.clip_observation_summary(p_request uuid,p_revision bigint) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('status',o.provider_status,'outcome',o.outcome,'reason',o.reason,
    'readerEnded',o.facts->'reader_ended','paymentSeen',o.facts->'payment_seen',
    'observedRevision',o.webhook_revision,'observedAt',o.observed_at)
  from cafe_private.clip_provider_observations o where o.request_id=p_request and o.webhook_revision=p_revision
  order by o.observation_index desc limit 1;
$$;
revoke all on function cafe_private.clip_observation_summary(uuid,bigint) from public,anon,authenticated,service_role;

create function cafe_private.clip_current_reader_observation(p cafe_private.clip_payments) returns text
language sql stable security definer set search_path='' as $$
  select o.provider_status from (select latest.* from cafe_private.clip_provider_observations latest
    where latest.request_id=p.request_id and latest.webhook_revision=p.late_webhook_revision and latest.reason<>'provider_unavailable'
    order by latest.observation_index desc limit 1) o
  where o.request_id=p.request_id
    and o.provider_id=p.provider_id and o.terminal_serial=p.terminal_serial
    and o.facts->>'reader_ended'='true'
    and o.provider_status in ('APPROVED','COMPLETED','CANCELED','REJECTED')
    and not p.manual_started and not p.cash_collection_started
  limit 1;
$$;
revoke all on function cafe_private.clip_current_reader_observation(cafe_private.clip_payments) from public,anon,authenticated,service_role;

create function public.pos_clip_record_observation(p_request uuid,p_actor uuid,p_provider text,p_serial text,
  p_status text,p_revision bigint,p_outcome text,p_reason text,p_observation jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; key text; new_fingerprint bytea; prior cafe_private.clip_provider_observations; status text:=coalesce(p_status,'UNKNOWN');
begin
  if p_provider is null or p_serial is null or p_revision is null
    or status !~ '^[A-Z][A-Z0-9_-]{0,31}$' or p_outcome is null
    or p_outcome not in ('approved','no_charge','reversed','pending','review')
    or p_reason is null or p_reason not in ('identity_mismatch','unknown_status','invalid_money','payment_pending',
      'verified_approval','verified_refund','verified_zero_detail','sparse_chip','sparse_before_card','sparse_support',
      'contradictory_rejection','conflicting_amounts','unsupported_detail','transport_failure','provider_unavailable','provider_http_error')
    or jsonb_typeof(p_observation) is distinct from 'object' or pg_column_size(p_observation)>2048
    or jsonb_typeof(p_observation->'identity_verified') is distinct from 'boolean'
    or (p_observation ? 'reference_matched' and jsonb_typeof(p_observation->'reference_matched') is distinct from 'boolean')
    or jsonb_typeof(p_observation->'reader_ended') is distinct from 'boolean'
    or jsonb_typeof(p_observation->'payment_seen') is distinct from 'boolean'
    or (p_reason='provider_unavailable' and (p_observation->>'identity_verified'<>'false'
      or p_observation->>'reference_matched' is distinct from 'false' or p_observation->>'reader_ended'<>'false'
      or p_observation->>'payment_seen'<>'false' or p_status is not null or p_outcome<>'review'))
    or (p_observation->>'reader_ended'='true' and (status not in ('APPROVED','COMPLETED','CANCELED','REJECTED')
      or p_observation->>'identity_verified'<>'true' or not (p_observation ? 'proof_kind')))
    or (p_observation->>'identity_verified'='false' and (p_outcome not in ('pending','review')
      or p_observation ?| array['amount_cents','paid_cents','tip_cents','currency','device','transaction','transaction_paid_cents','loyalty_cents','refunded_cents']
      or (p_observation->>'payment_seen'='true' and p_observation->>'reference_matched' is distinct from 'true')))
    or (p_observation->>'identity_verified'='true' and jsonb_typeof(p_observation->'amount_cents') is distinct from 'number')
    or (p_outcome='approved' and (status not in ('APPROVED','COMPLETED') or p_observation->>'payment_seen'<>'true'))
    or (p_outcome='no_charge' and (status not in ('CANCELED','REJECTED') or p_observation->>'payment_seen'='true'))
    or exists(select 1 from jsonb_object_keys(p_observation) k where k not in ('reference','amount_cents','paid_cents','tip_cents',
      'currency','device','transaction','transaction_paid_cents','loyalty_cents','refunded_cents','reader_ended','payment_seen','identity_verified','reference_matched','proof_kind','financial_proof','provider_reversal_code'))
    or (p_observation ? 'currency' and p_observation->>'currency' is distinct from 'MXN')
    or (p_observation ? 'device' and p_observation->>'device' is distinct from p_serial)
    or (p_observation ? 'transaction' and (jsonb_typeof(p_observation->'transaction') is distinct from 'string'
      or p_observation->>'transaction' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
    or (p_observation ? 'proof_kind' and coalesce(p_observation->>'proof_kind','') not in ('serial_verified','linked_detail','linked_sparse_end'))
    or (p_observation ? 'financial_proof' and coalesce(p_observation->>'financial_proof','') not in ('complete_zero_detail','sparse_chip','sparse_cancel','sparse_paused','sparse_support'))
    or (p_observation ? 'provider_reversal_code' and p_observation->>'provider_reversal_code' is distinct from 'RE-REF02') then return false; end if;
  foreach key in array array['amount_cents','paid_cents','tip_cents','transaction_paid_cents','loyalty_cents','refunded_cents'] loop
    if p_observation ? key and (jsonb_typeof(p_observation->key) is distinct from 'number'
      or (p_observation->>key)::numeric not between 0 and 999999999999
      or trunc((p_observation->>key)::numeric)<>(p_observation->>key)::numeric) then return false; end if;
  end loop;
  if p_outcome='approved' and (p_reason<>'verified_approval' or p_observation->>'currency' is distinct from 'MXN'
    or p_observation->>'device' is distinct from p_serial or not (p_observation ? 'transaction')
    or p_observation->'paid_cents' is distinct from p_observation->'amount_cents'
    or (p_observation->>'tip_cents')::numeric is distinct from 0
    or ((p_observation ? 'transaction_paid_cents' or p_observation ? 'loyalty_cents')
      and ((p_observation->>'transaction_paid_cents')::numeric+(p_observation->>'loyalty_cents')::numeric
          is distinct from (p_observation->>'amount_cents')::numeric))) then return false; end if;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found or (p.provider_id is distinct from p_provider and not (p.provider_id is null
      and exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p_request and h.provider_id=p_provider)
      and ((p.state='failed' and p_observation->>'identity_verified'='true'
        and (select count(*) from cafe_private.clip_webhook_hints h where h.request_id=p_request)=1)
      or (p.state in ('dispatching','pending','review') and p_observation->>'identity_verified'='false'
        and p_observation->>'reference_matched'='true')))) or p.terminal_serial is distinct from p_serial
    or p.late_webhook_revision is distinct from p_revision or p.state='prepared'
    or p_observation->>'reference' is distinct from 'pos-'||p_request::text
    or (p_observation->>'identity_verified'='true' and (p_observation->>'amount_cents')::numeric is distinct from ((p.quote->>'total')::numeric*100)) then return false; end if;

  new_fingerprint:=sha256(convert_to(jsonb_build_object('status',status,'outcome',p_outcome,'reason',p_reason,'facts',p_observation)::text,'UTF8'));
  select * into prior from cafe_private.clip_provider_observations where request_id=p_request and webhook_revision=p_revision
    order by observation_index desc limit 1;
  -- Deduplicate consecutive identical observations while retaining A/B/A
  -- chronology. The original payment row lock serializes these occurrences.
  if prior.fingerprint is distinct from new_fingerprint then
    insert into cafe_private.clip_provider_observations(request_id,webhook_revision,observation_index,fingerprint,provider_id,terminal_serial,provider_status,outcome,reason,facts)
      values(p_request,p_revision,coalesce(prior.observation_index,0)+1,new_fingerprint,p_provider,p_serial,status,p_outcome,p_reason,p_observation);
  end if;
  if p.state in ('dispatching','pending','review') then
    update cafe_private.clip_payments set
      evidence=case when p_observation->>'payment_seen'='true' or (p_observation->>'identity_verified'='true' and status in ('APPROVED','COMPLETED'))
        then coalesce(evidence,'{}'::jsonb)||'{"provider_payment_seen":true}'::jsonb else evidence end,
      reader_released_at=case when p.parked_at is not null and p.parked_done_at is null and not p.manual_started and not p.cash_collection_started
        and p_observation->>'reader_ended'='true' then coalesce(reader_released_at,clock_timestamp()) else reader_released_at end,
      reader_release_status=case when p.parked_at is not null and p.parked_done_at is null and not p.manual_started and not p.cash_collection_started
        and p_observation->>'reader_ended'='true' then coalesce(reader_release_status,status) else reader_release_status end
      where request_id=p_request;
  end if;
  return true;
end $$;
revoke all on function public.pos_clip_record_observation(uuid,uuid,text,text,text,bigint,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_record_observation(uuid,uuid,text,text,text,bigint,text,text,jsonb) to service_role;

-- Parking after a final observation never needs another network response to
-- release the same reader. A newer callback invalidates the reuse of proof.
-- Captured or possibly captured funds cannot be replaced by a failed attempt
-- while unresolved; the existing verified full-refund RPC is the exception.
create function cafe_private.clip_guard_observed_payment() returns trigger
language plpgsql security definer set search_path='' as $$
declare final_status text;
begin
  if new.evidence->'verified_refund' is null
    and ((new.result is null and ((old.state in ('dispatching','pending','review') and new.state='failed')
      or (not old.manual_started and new.manual_started) or (not old.cash_collection_started and new.cash_collection_started)
      or (old.parked_done_at is null and new.parked_done_at is not null)))
      or (new.evidence->>'late_review'='provider_confirmed_no_charge' and old.evidence->>'late_review' is distinct from 'provider_confirmed_no_charge'))
    and exists(select 1 from cafe_private.clip_provider_observations o where o.request_id=old.request_id
      and o.provider_status in ('APPROVED','COMPLETED') and (o.facts->>'identity_verified'='true' or o.facts->>'payment_seen'='true')) then
    raise exception 'Clip informó una aprobación; confirma el pago o reembolso original';
  end if;
  if new.state in ('dispatching','pending','review') and old.evidence->>'provider_payment_seen'='true' then
    new.evidence:=coalesce(new.evidence,'{}'::jsonb)||'{"provider_payment_seen":true}'::jsonb;
  end if;
  if old.parked_at is null and new.parked_at is not null and new.parked_done_at is null
    and new.state in ('dispatching','pending','review') and new.reader_released_at is null then
    final_status:=cafe_private.clip_current_reader_observation(new);
    if final_status is not null then
      new.reader_released_at:=clock_timestamp();
      new.reader_release_status:=final_status;
    end if;
  end if;
  return new;
end $$;
revoke all on function cafe_private.clip_guard_observed_payment() from public,anon,authenticated,service_role;
create trigger clip_guard_observed_payment before update on cafe_private.clip_payments
  for each row execute function cafe_private.clip_guard_observed_payment();

create function public.pos_clip_replay_approved_observation(p_request uuid,p_actor uuid,p_provider text,p_revision bigint) returns jsonb
language plpgsql security definer set search_path='' as $$
declare p cafe_private.clip_payments; drawer uuid; o cafe_private.clip_provider_observations;
begin
  select register_id into drawer from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor;
  if not found then return null; end if;
  perform 1 from public.cash_registers where id=drawer for update;
  select * into p from cafe_private.clip_payments where request_id=p_request and actor_id=p_actor for update;
  if not found or p.provider_id is distinct from p_provider or p_provider is null
    or p.late_webhook_revision is distinct from p_revision or p.manual_started or p.cash_collection_started
    or p.state not in ('dispatching','pending','review','completed') then return null; end if;
  select * into o from cafe_private.clip_provider_observations where request_id=p_request and webhook_revision=p_revision
    and reason<>'provider_unavailable'
    order by observation_index desc limit 1;
  if not found or o.outcome<>'approved' or o.reason<>'verified_approval' or o.provider_id<>p_provider or o.terminal_serial<>p.terminal_serial then return null; end if;
  return public.pos_clip_settle_checked(p_request,p_actor,p_provider,'completed',o.facts
    -'reader_ended'-'payment_seen'-'identity_verified'-'reference_matched'-'proof_kind'-'financial_proof'
    || jsonb_build_object('status',o.provider_status,'webhook_revision',p_revision));
end $$;
revoke all on function public.pos_clip_replay_approved_observation(uuid,uuid,text,bigint) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_replay_approved_observation(uuid,uuid,text,bigint) to service_role;

-- Extend the leased worker allowlist with the same revision/lease fence. Keep
-- the original implementation for all previously supported actions.
alter function public.pos_clip_reconcile_apply(uuid,uuid,bigint,text,jsonb) rename to pos_clip_reconcile_apply_before_observations;
revoke all on function public.pos_clip_reconcile_apply_before_observations(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
create function public.pos_clip_reconcile_apply(p_worker uuid,p_request uuid,p_revision bigint,p_action text,p_args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare job cafe_private.clip_reconcile_queue; result jsonb; current_revision bigint;
begin
  if p_action is null or p_action not in ('pos_clip_record_observation','pos_clip_replay_approved_observation') then
    return public.pos_clip_reconcile_apply_before_observations(p_worker,p_request,p_revision,p_action,p_args);
  end if;
  select * into job from cafe_private.clip_reconcile_queue where request_id=p_request for update;
  if not found or p_worker is null or job.lease_owner is distinct from p_worker
    or coalesce(job.lease_until<=clock_timestamp(),true) or job.observed_revision is distinct from p_revision
    or p_args->>'p_request' is distinct from p_request::text or p_args->>'p_revision' is distinct from p_revision::text then
    raise exception 'La revisión de Clip ya cambió';
  end if;
  if p_action='pos_clip_record_observation' then
    result:=to_jsonb(public.pos_clip_record_observation(p_request,(p_args->>'p_actor')::uuid,p_args->>'p_provider',p_args->>'p_serial',
      p_args->>'p_status',p_revision,p_args->>'p_outcome',p_args->>'p_reason',p_args->'p_observation'));
  else
    result:=public.pos_clip_replay_approved_observation(p_request,(p_args->>'p_actor')::uuid,p_args->>'p_provider',p_revision);
  end if;
  select late_webhook_revision into current_revision from cafe_private.clip_payments where request_id=p_request;
  if job.lease_until<=clock_timestamp() or current_revision is distinct from p_revision then
    raise exception 'La revisión de Clip cambió antes de guardarse';
  end if;
  return result;
end $$;
revoke all on function public.pos_clip_reconcile_apply(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_reconcile_apply(uuid,uuid,bigint,text,jsonb) to service_role;

create or replace function public.pos_clip_get(p_request uuid,p_actor uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select to_jsonb(p) || jsonb_build_object('provider_observation',cafe_private.clip_observation_summary(p.request_id,p.late_webhook_revision),
    'provider_settlement_evidence',(select case when o.outcome='approved' then o.facts
      -'reader_ended'-'payment_seen'-'identity_verified'-'reference_matched'-'proof_kind'-'financial_proof'
      || jsonb_build_object('status',o.provider_status,'webhook_revision',o.webhook_revision) end
      from cafe_private.clip_provider_observations o where o.request_id=p.request_id and o.webhook_revision=p.late_webhook_revision
      and o.reason<>'provider_unavailable'
      order by o.observation_index desc limit 1),
    'hints',coalesce((select jsonb_agg(h.provider_id order by h.created_at desc)
      from cafe_private.clip_webhook_hints h where h.request_id=p.request_id),'[]'))
    || case when p.result is not null then jsonb_build_object('result',p.result || jsonb_build_object('status',coalesce((
      select o.status from public.orders o where o.id=(p.result->>'id')::uuid),'review'))) else '{}'::jsonb end
    from cafe_private.clip_payments p where p.request_id=p_request and (p_actor is null or p.actor_id=p_actor);
$$;

alter function public.pos_clip_pending_page(integer,text) rename to pos_clip_pending_page_before_observations;
revoke all on function public.pos_clip_pending_page_before_observations(integer,text) from public,anon,authenticated,service_role;
create function public.pos_clip_pending_page(p_offset integer,p_reference text) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(row||jsonb_build_object('provider_observation',
    cafe_private.clip_observation_summary((row->>'request_id')::uuid,(row->>'review_revision')::bigint)) order by ordinal),'[]')
    from jsonb_array_elements(public.pos_clip_pending_page_before_observations(p_offset,p_reference)) with ordinality as x(row,ordinal);
$$;
revoke all on function public.pos_clip_pending_page(integer,text) from public,anon,authenticated,service_role;
grant execute on function public.pos_clip_pending_page(integer,text) to authenticated;

-- Verified final observations enter the existing worker queue immediately;
-- preserve foreground parking and the original lease/backoff discipline.
create or replace function public.pos_clip_reconcile_claim(p_worker uuid) returns jsonb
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
          and (p.parked_at is not null or cafe_private.clip_current_reader_observation(p) is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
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
          and (p.parked_at is not null or cafe_private.clip_current_reader_observation(p) is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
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

create or replace function public.pos_clip_reconcile_finish(p_worker uuid,p_request uuid,p_revision bigint,p_success boolean) returns boolean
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
          and (p.parked_at is not null or cafe_private.clip_current_reader_observation(p) is not null or (coalesce(p.dispatch_local_finished_at,p.dispatch_claimed_at,p.updated_at)<=now()-interval '2 minutes' and (p.provider_id is not null or exists(select 1 from cafe_private.clip_webhook_hints h where h.request_id=p.request_id)))) and not p.manual_started)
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

notify pgrst,'reload schema';
commit;

