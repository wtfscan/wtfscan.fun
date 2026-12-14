-- A privileged offline review records the mint creation and first actual swap.
-- Workers can finish membership from CoinGecko using the existing job budget.
create table public.early_buyers_evidence (
  mint text not null check (mint ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  methodology integer not null check (methodology > 0),
  launchpad text not null default 'pump-fun' check (launchpad = 'pump-fun'),
  curve text not null check (curve ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  trading_start bigint not null check (trading_start > 0),
  window_end bigint generated always as (trading_start + 300) stored,
  launch_slot bigint not null check (launch_slot > 0),
  launch_signature text not null check (launch_signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  launch_wallet text not null check (launch_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  order_slot bigint,
  order_signatures text[] not null default '{}',
  start_source text not null default 'solana_finalized_create_and_buy'
    check (start_source = 'solana_finalized_create_and_buy'),
  start_verified_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'verified', 'incomplete', 'provider_failure', 'budget_failure', 'invalidated')),
  wallets text[] not null default '{}',
  checked_at timestamptz,
  coverage text check (coverage in ('complete_indexed', 'incomplete')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  retry_after timestamptz,
  lease uuid,
  lease_until timestamptz,
  primary key (mint, methodology),
  check ((order_slot is null and cardinality(order_signatures) = 0) or
    (order_slot is not null and order_slot >= launch_slot and cardinality(order_signatures) between 1 and 2048
      and array_position(order_signatures, null) is null)),
  check (cardinality(wallets) <= 30 and array_position(wallets, null) is null),
  check ((status = 'verified' and coverage is not distinct from 'complete_indexed' and checked_at is not null
    and cardinality(wallets) > 0 and launch_wallet = any(wallets))
    or (status <> 'verified' and cardinality(wallets) = 0))
);
comment on column public.early_buyers_evidence.coverage is 'Indexed membership evidence from CoinGecko token-range trades.';

alter table public.early_buyers_evidence enable row level security;
revoke all on public.early_buyers_evidence from public, anon, authenticated, service_role;
grant select, update on public.early_buyers_evidence to service_role;

create function public.m5d1_claim(p_mint text, p_method integer, p_cutoff bigint, p_start_work boolean)
returns jsonb language plpgsql set search_path = '' as $$
declare
  proof public.early_buyers_evidence;
  claimed boolean := false;
begin
  select * into proof from public.early_buyers_evidence
    where mint = p_mint and methodology = p_method for update;
  if not found then return null; end if;
  if proof.window_end > p_cutoff then return jsonb_build_object('status', 'pending'); end if;
  if proof.status = 'invalidated' then return jsonb_build_object('status', 'incomplete'); end if;
  if proof.status = 'verified' then
    return jsonb_build_object('status', 'verified', 'wallets', proof.wallets, 'trading_start', proof.trading_start,
      'start_verified_at', proof.start_verified_at);
  end if;
  if proof.status = 'pending' and proof.attempts = 5 and proof.lease_until <= clock_timestamp() then
    return jsonb_build_object('status', 'budget_failure');
  end if;
  if p_start_work and proof.status in ('pending', 'provider_failure', 'budget_failure')
    and proof.attempts < 5 and coalesce(proof.retry_after, '-infinity') <= clock_timestamp()
    and coalesce(proof.lease_until, '-infinity') <= clock_timestamp() then
    update public.early_buyers_evidence set status = 'pending', lease = gen_random_uuid(),
      lease_until = clock_timestamp() + interval '65 seconds'
      where mint = p_mint and methodology = p_method returning * into proof;
    claimed := true;
  end if;
  return jsonb_build_object('status', proof.status, 'lease', case when claimed then proof.lease end,
    'trading_start', proof.trading_start, 'curve', proof.curve, 'launch_slot', proof.launch_slot,
    'launch_signature', proof.launch_signature, 'launch_wallet', proof.launch_wallet, 'attempts', proof.attempts,
    'order_slot', proof.order_slot, 'order_signatures', proof.order_signatures, 'start_verified_at', proof.start_verified_at);
end;
$$;

create function public.m5d1_reserve(p_mint text, p_method integer, p_lease uuid,
  p_job uuid, p_run integer, p_daily integer, p_validation integer)
returns text language plpgsql set search_path = '' as $$
declare
  used integer;
  outcome text;
begin
  perform pg_advisory_xact_lock(205005, 2);
  select attempts into used from public.early_buyers_evidence
    where mint = p_mint and methodology = p_method and lease = p_lease
      and lease_until > clock_timestamp() and status = 'pending' for update;
  if not found then return 'lease_lost'; end if;
  if used >= 5 then return 'launch_attempt_budget_exhausted'; end if;
  if not exists (select 1 from public.analysis_jobs where id = p_job and mint = p_mint) then return 'lease_lost'; end if;
  outcome := public.m2_reserve(p_job, p_run, p_daily, p_validation);
  if outcome <> 'ok' then return outcome; end if;
  update public.early_buyers_evidence set attempts = attempts + 1 where mint = p_mint and methodology = p_method;
  return 'ok';
end;
$$;

create function public.m5d1_finish(p_mint text, p_method integer, p_lease uuid, p_status text, p_wallets text[])
returns boolean language plpgsql set search_path = '' as $$
begin
  if p_status is null or p_status not in ('verified', 'incomplete', 'provider_failure', 'budget_failure')
    or p_wallets is null or exists (select 1 from unnest(p_wallets) as member
      where member is null or member !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
    or cardinality(p_wallets) <> (select count(distinct member) from unnest(p_wallets) as member)
    then return false; end if;
  update public.early_buyers_evidence set status = p_status, wallets = p_wallets, checked_at = clock_timestamp(),
    coverage = case when p_status = 'verified' then 'complete_indexed' else 'incomplete' end,
    retry_after = case when p_status in ('provider_failure', 'budget_failure') then clock_timestamp() + interval '1 hour' end,
    lease = null, lease_until = null where mint = p_mint and methodology = p_method
      and lease = p_lease and lease_until > clock_timestamp() and status = 'pending';
  return found;
end;
$$;

-- Use the same proof lock for verified publication and explicit invalidation.
create function public.m5d1_publish(p_mint text, p_method integer, p_proof timestamptz,
  p_job uuid, p_run integer, p_state text, p_snapshot jsonb, p_issue text)
returns boolean language plpgsql set search_path = '' as $$
begin
  if p_state is null or p_state not in ('complete', 'partial') or not exists (
    select 1 from public.analysis_jobs where id = p_job and mint = p_mint) then return false; end if;
  perform 1 from public.early_buyers_evidence where mint = p_mint and methodology = p_method
    and status = 'verified' and start_verified_at = p_proof for share;
  if not found then return public.m2_publish(p_job, p_run, 'partial', null, coalesce(p_issue, 'early_buyers_evidence_changed')); end if;
  return public.m2_publish(p_job, p_run, p_state, p_snapshot, p_issue);
end;
$$;

create function public.m5d1_invalidate(p_mint text, p_method integer)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.early_buyers_evidence set status = 'invalidated', wallets = '{}', coverage = null,
    lease = null, lease_until = null, retry_after = null where mint = p_mint and methodology = p_method;
  if not found then return false; end if;
  update public.analysis_jobs set enrichment = null
    where mint = p_mint and enrichment->'earlyBuyers'->>'status' = 'verified'
      and enrichment->'earlyBuyers'->>'methodology' = p_method::text;
  return true;
end;
$$;

revoke execute on function public.m5d1_claim(text, integer, bigint, boolean),
  public.m5d1_reserve(text, integer, uuid, uuid, integer, integer, integer),
  public.m5d1_finish(text, integer, uuid, text, text[]),
  public.m5d1_publish(text, integer, timestamptz, uuid, integer, text, jsonb, text)
  from public, anon, authenticated;
revoke execute on function public.m5d1_invalidate(text, integer) from public, anon, authenticated, service_role;
grant execute on function public.m5d1_claim(text, integer, bigint, boolean),
  public.m5d1_reserve(text, integer, uuid, uuid, integer, integer, integer),
  public.m5d1_finish(text, integer, uuid, text, text[]),
  public.m5d1_publish(text, integer, timestamptz, uuid, integer, text, jsonb, text) to service_role;
