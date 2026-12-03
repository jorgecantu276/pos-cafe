begin;

-- A shift keeps a stable rate for valuing the physical drawer. For a shift
-- opened in pesos before its first commercial rate, record that first rate.
alter table public.cash_registers add column settlement_exchange_rate numeric(10,4)
  check (settlement_exchange_rate > 0 and settlement_exchange_rate <= 1000);

create or replace function public.pos_set_drawer_rate(p_request uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
  amount numeric := (p_payload->>'rate')::numeric;
  active_shift uuid;
begin
  if not cafe_private.is_admin() then raise exception 'Administrator required' using errcode='42501'; end if;
  result := cafe_private.drawer_replay(p_request,'rate',p_payload);
  if result is not null then return result; end if;
  if amount is null or amount::text in ('NaN','Infinity','-Infinity') or amount <= 0
    or amount > 1000 or amount <> round(amount,4) then raise exception 'Tipo de cambio inválido'; end if;
  if exists(select 1 from cafe_private.drawer_handoffs where accepted_at is null) then
    raise exception 'Confirma la entrega de caja antes de cambiar el tipo de cambio';
  end if;
  -- The sale takes this same row lock before checking the displayed rate.
  select id into active_shift from public.cash_registers where status='open' for update;
  if active_shift is not null and (select rate from cafe_private.drawer_settings) is null then
    update public.cash_registers set settlement_exchange_rate=amount where id=active_shift;
  end if;
  update cafe_private.drawer_settings set rate=amount,updated_by=auth.uid(),updated_at=now() where singleton;
  if not found then raise exception 'Falta la configuración de caja. Solicita revisión al administrador'; end if;
  result := jsonb_build_object('request_id',p_request,'rate',amount);
  insert into cafe_private.drawer_requests values(p_request,auth.uid(),'rate',p_payload,result,now());
  return result;
end $$;

-- Keep the current checkout's inventory, ownership and idempotency logic.
-- Match exact anchors and refuse to apply to an unexpected predecessor.
do $migration$
declare definition text;
  old_receive constant text := 'received:=round(mxn+usd*r.exchange_rate,2);';
  new_receive constant text := $receive$
  if usd > 0 then
    select rate into r.exchange_rate from cafe_private.drawer_settings;
    if r.exchange_rate is null then raise exception 'Guarda el tipo de cambio antes de recibir dólares'; end if;
    if usd <> trunc(usd) then raise exception 'Recibe dólares enteros. El cambio se entrega en pesos'; end if;
    if jsonb_typeof(p_payload->'expected_exchange_rate') is distinct from 'number'
      or (p_payload->>'expected_exchange_rate')::numeric is distinct from r.exchange_rate then
      raise exception 'El tipo de cambio cambió. Abre el cobro de nuevo y revisa el cambio en pesos';
    end if;
  end if;
  received:=round(mxn+usd*r.exchange_rate,2);
  $receive$;
  old_cash constant text := 'sum(total) filter(where lower(payment_method)';
  new_cash constant text := 'sum(total+coalesce(round(tender_usd*coalesce(r.settlement_exchange_rate,r.exchange_rate),2)-round(tender_usd*exchange_rate,2),0)) filter(where lower(payment_method)';
  old_basis constant text := '''exchange_rate'',r.exchange_rate';
  new_basis constant text := '''exchange_rate'',coalesce(r.settlement_exchange_rate,r.exchange_rate)';
  old_handoff constant text := ',r.exchange_rate);';
  new_handoff constant text := ',coalesce(r.settlement_exchange_rate,r.exchange_rate));';
begin
  select pg_get_functiondef('cafe_private.manual_checkout(uuid,jsonb)'::regprocedure) into definition;
  if length(definition)-length(replace(definition,old_receive,'')) <> length(old_receive) then
    raise exception 'No se reconoció el cálculo del cobro';
  end if;
  execute replace(definition,old_receive,new_receive);
  select pg_get_functiondef('public.pos_shift_summary(uuid)'::regprocedure) into definition;
  if length(definition)-length(replace(definition,old_cash,'')) <> length(old_cash)
    or length(definition)-length(replace(definition,old_basis,'')) <> length(old_basis) then
    raise exception 'No se reconoció el resumen de caja';
  end if;
  execute replace(replace(definition,old_cash,new_cash),old_basis,new_basis);
  select pg_get_functiondef('public.pos_begin_drawer_handoff(uuid,jsonb)'::regprocedure) into definition;
  if length(definition)-length(replace(definition,old_handoff,'')) <> length(old_handoff) then
    raise exception 'No se reconoció la entrega de caja';
  end if;
  execute replace(definition,old_handoff,new_handoff);
end $migration$;

revoke execute on function public.pos_publish_smoothies_recipe(uuid,uuid,text,numeric) from authenticated;
notify pgrst,'reload schema';
commit;
