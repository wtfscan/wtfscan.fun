-- TASK-045: Early Buyers launch support for Raydium LaunchLab and Pump.fun creates through a launcher's CPI.
-- Additive. Proof storage, evidence rules, budgets, leases and the 60-day horizon are unchanged; venue provenance is
-- versioned inside the proof (provenance.venue / route / launcher / proofVersion).

-- One reconsideration per queue row, recorded so it can never repeat.
alter table public.early_buyers_queue add column reconsidered_at timestamptz;

-- TASK-044 enqueue, plus the bounded reopening of the two newly supported terminal reasons.
create or replace function public.m5d1b_enqueue(p_method integer, p_on_demand boolean, p_items jsonb)
returns integer language plpgsql set search_path = '' as $$
declare
  changes integer;
  promoted integer := 0;
begin
  if p_method is null or p_method not in (1, 2) or p_on_demand is null
    or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 12 then return 0; end if;
  perform pg_advisory_xact_lock(205006, 35);
  perform 1 from public.early_buyers_worker_state
    where singleton and enabled and suspended_until <= clock_timestamp() for share;
  if not found then return 0; end if;
  -- Bounded queue: a mint-only candidate that never started within a day leaves the queue.
  delete from public.early_buyers_queue where hint is null and started_at is null
    and queued_at < clock_timestamp() - interval '1 day';
  if p_on_demand then
    update public.early_buyers_queue q set on_demand = true,
      next_at = case when q.next_at is null then clock_timestamp() else q.next_at end
      where q.methodology = p_method and not q.on_demand
      and (q.next_at is not null or (p_method = 2 and q.status not in ('verified', 'invalidated')))
      and q.hint > extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, true)
      and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
      and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
    get diagnostics promoted = row_count;
    -- TASK-045: a launch recorded as unsupported only because its venue (Raydium LaunchLab) or its route (a Pump create
    -- through a launcher's CPI) had no proof is reopened once, by a new search for that mint. Verified evidence, other
    -- terminal reasons and every other negative cache are untouched; per-mint and daily budgets still apply.
    if p_method = 2 then
      update public.early_buyers_queue q set status = 'pending', reason = 'reconsidered_task045',
          next_at = clock_timestamp(), reconsidered_at = clock_timestamp(), lease = null, lease_until = null
        where q.methodology = 2 and q.on_demand and q.status = 'unsupported_launch' and q.next_at is null
          and q.proof is null and q.reconsidered_at is null
          and q.reason ~ '^unsupported_launch:(raydium-launchlab:[0-9]{1,12}|pump_via_cpi:[1-9A-HJ-NP-Za-km-z]{32,44})$'
          and q.mint in (select value->>'mint' from jsonb_array_elements(p_items))
          and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint and e.methodology = q.methodology);
      get diagnostics changes = row_count;
      promoted := promoted + changes;
    end if;
  end if;
  insert into public.early_buyers_queue as q (mint, methodology, hint, curve_hint, priority, on_demand, next_at)
    select item.mint, p_method, item.hint, item.curve_hint, item.priority, p_on_demand,
      case when item.hint is null then clock_timestamp()
        else greatest(clock_timestamp(), to_timestamp(item.hint + case when p_method = 1 then 420 else 720 end)) end
    from (
      select distinct on (candidate.mint) candidate.mint,
        case when hinted then candidate.hint end as hint, case when hinted then candidate.curve_hint end as curve_hint,
        least(1000, greatest(0, coalesce(candidate.priority, case when hinted then 0 else 500 end))) as priority
      from jsonb_to_recordset(p_items) as candidate(mint text, hint bigint, curve_hint text, priority integer)
      cross join lateral (select candidate.hint is not null or candidate.curve_hint is not null as hinted) shape
      where candidate.mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
        and (case when hinted then
          candidate.hint between extract(epoch from clock_timestamp()) - public.m7_horizon(p_method, p_on_demand)
            and extract(epoch from clock_timestamp())
          and candidate.curve_hint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
          -- A mint-only candidate is accepted only from a user search under V2.
          else p_on_demand and p_method = 2 end)
        and not exists (select 1 from public.early_buyers_evidence e where e.mint = candidate.mint and e.methodology = p_method)
      order by candidate.mint, hinted desc, candidate.priority desc nulls last
    ) item
    order by item.priority desc, item.mint
    limit greatest(0, (case when p_on_demand then 240 else 180 end) -
      (select count(*) from public.early_buyers_queue
        where next_at is not null and public.m7_eligible(hint, methodology, on_demand, clock_timestamp())))
    on conflict (mint, methodology) do update set
      on_demand = q.on_demand or excluded.on_demand,
      priority = greatest(q.priority, excluded.priority),
      hint = coalesce(q.hint, excluded.hint),
      curve_hint = coalesce(q.curve_hint, excluded.curve_hint)
    -- Finished rows are a negative cache: a duplicate search never reopens them.
    where q.next_at is not null and (excluded.on_demand and not q.on_demand
      or excluded.priority > q.priority or (q.hint is null and excluded.hint is not null));
  get diagnostics changes = row_count;
  return changes + promoted;
end;
$$;
