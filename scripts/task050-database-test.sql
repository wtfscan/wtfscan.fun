-- Run in a disposable PostgreSQL database with all migrations applied.
begin;
do $$
declare
  mint constant text := 'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump';
  wallet constant text := 'So11111111111111111111111111111111111111112';
  other constant text := '32CdQdBUxbCsLy5AUHWmyidfwhgGUr9N573NBUrDpump';
  utc_day date := (clock_timestamp() at time zone 'UTC')::date;
  selected_cutoff bigint := floor(extract(epoch from clock_timestamp()));
  slot bigint := floor(extract(epoch from clock_timestamp()) / 10);
  job uuid;
  holder uuid;
  fresh uuid;
  whale uuid;
  candidate jsonb;
  claim jsonb;
  scanner jsonb;
begin
  insert into public.api_budget_counters (bucket, amount, expires_at)
  select feature || ':' || utc_day, used, 'infinity'
  from (values ('coingecko', 10000), ('coingecko-on-demand', 6000), ('coingecko-holders', 1500),
    ('coingecko-operational', 1000), ('helius-holders', 100), ('helius-whales', 1000),
    ('helius-fresh', 1000), ('helius-fresh-credits', 10000), ('early-buyers-starts', 100),
    ('early-buyers-coin', 500), ('early-buyers-rpc', 500), ('early-buyers-credits', 5000)) seed(feature, used);

  insert into public.analysis_jobs (mint, "window", cutoff, fresh_until, created_at, updated_at, state, lease_until, issue, public_analysis)
  values (mint, '24H', selected_cutoff - 1, now() + interval '1 minute', now() - interval '1 second', now(), 'failed', now(),
    'global_budget_exhausted', true);
  claim := public.m6_claim_public(mint, '24H');
  assert claim->>'claimed' = 'true', 'an explicit search replaces a fresh quota failure';
  job := (claim#>>'{job,id}')::uuid;
  assert public.m6_claim_public(mint, '24H')#>>'{job,id}' = job::text, 'the mint lease joins the new job';
  assert public.m6_claim_public(mint, '24H')->>'claimed' = 'false', 'the joined job is not restarted';
  update public.analysis_jobs set attempts = 250 where id = job;
  assert public.m2_reserve(job, 2, null, 0) = 'lease_lost', 'stale run cannot reserve';
  assert public.m2_reserve(job, 1, null, 0) = 'ok', 'public Flow after 250, 6000 and 10000';
  assert public.m4_reserve_context(other, null, 0), 'context after global and public quota';
  assert not public.m4_reserve_context(other, null, 0), 'one preflight per mint per minute';
  assert (select attempts from public.analysis_jobs where id = job) = 251;
  assert (select amount from public.api_budget_counters where bucket = 'coingecko:' || utc_day) = 10002;

  insert into public.holder_intelligence (mint, result, diagnostics, expires_at, retained_until)
  values (mint, '{"status":"ready","count":30}', '{"coin":{"stop":"shared_attempt_budget_exhausted"},"probes":{"eligible":30,"investigated":27}}',
    now() + interval '1 minute', now() + interval '7 days');
  assert public.t48_read(mint)->>'stale' = 'true', 'recoverable retained Holder stays visible';
  holder := (public.t48_claim(mint, false)->>'lease')::uuid;
  assert holder is not null;
  assert public.t48_claim(mint, false)->>'working' = 'true', 'concurrent Holder joins the lease';
  update public.holder_intelligence set coin_attempts = 150, helius_attempts = 2 where lease = holder;
  assert public.t50_holder_reserve(mint, holder, 'coin') = 'ok', 'Holder after global, daily and per-analysis CoinGecko quotas';
  assert public.t50_holder_reserve(mint, holder, 'helius') = 'ok', 'Holder after daily and per-analysis Helius quotas';
  assert (select coin_attempts = 151 and helius_attempts = 3 from public.holder_intelligence where lease = holder);
  assert public.t50_holder_reserve(mint, gen_random_uuid(), 'coin') = 'lease_lost';
  assert not has_function_privilege('anon', 'public.t50_holder_reserve(text,uuid,text)', 'execute');
  assert not has_function_privilege('authenticated', 'public.t50_early_claim(text,integer,bigint,boolean)', 'execute');

  claim := public.m5d2_claim(mint, 'large-token-account-authorities-v1', selected_cutoff, true, job);
  whale := (claim->>'lease')::uuid;
  assert whale is not null, 'Whale proof can begin during Flow collection';
  assert public.m5d2_reserve_rpc(whale, mint, 'large-token-account-authorities-v1'), 'Whale after the Helius daily quota';
  update public.analysis_jobs set state = 'initial-ready' where id = job;
  update public.fresh_wallet_state set enabled = true;
  fresh := public.m8_fresh_lease(wallet, job);
  assert fresh is not null;
  assert public.m8_fresh_reserve(wallet, fresh, 'getTransactionsForAddress') = 'ok', 'Fresh after request and credit quotas';
  assert public.m8_fresh_reserve(wallet, fresh, 'getSignaturesForAddress') = 'ok', 'Fresh corroboration remains available';

  update public.early_buyers_worker_state set enabled = true;
  insert into public.early_buyers_queue (mint, methodology, on_demand, status, reason, coin_attempts, rpc_attempts, priority)
  values (mint, 2, true, 'incomplete', 'page_cap', 30, 8, 500);
  assert public.m5d1b_enqueue(2, true, jsonb_build_array(jsonb_build_object('mint', mint))) = 1;
  update public.early_buyers_queue set next_at = statement_timestamp() - interval '1 second' where on_demand;
  assert public.m5d1b_ready(), 'recovered demand candidate is ready even above old daily quotas';
  candidate := public.m5d1b_claim(2);
  assert candidate->>'usage_only' = 'true';
  assert (candidate->>'coin_attempts')::int = 30, 'previous attempts remain counted';
  assert public.m5d1b_claim(2) is null, 'active Early Buyers check holds the worker lease';
  assert public.m5d1b_reserve(mint, 2, (candidate->>'lease')::uuid, 'coin') = 'ok';
  assert public.m5d1b_reserve(mint, 2, (candidate->>'lease')::uuid, 'getTransaction') = 'ok';
  assert (select amount from public.api_budget_counters where bucket = 'early-buyers-credits:' || utc_day) = 5010;
  assert (select amount from public.api_budget_counters where bucket = 'early-buyers-starts:' || utc_day) = 101;
  assert (select amount from public.api_budget_counters where bucket = 'helius-fresh-credits:' || utc_day) = 10020;

  insert into public.api_budget_counters values ('coingecko-rpm:' || slot, 300, 'infinity')
    on conflict (bucket) do update set amount = 300;
  assert public.m2_reserve(job, 1, null, 0) = 'rate_limited', 'metered user research still observes shared RPM';
  delete from public.api_budget_counters where bucket like 'coingecko-rpm:%';
  update public.api_budget_counters set amount = 9000 where bucket = 'coingecko:' || utc_day;
  update public.scanner_state set enabled = true;
  scanner := public.m3_claim(false);
  assert scanner->>'status' = 'claimed';
  for i in 1..6 loop
    assert public.m3_reserve((scanner->>'lease')::uuid, 'market') = 'ok';
    assert public.m3_reserve((scanner->>'lease')::uuid, 'confirmation') = 'ok';
  end loop;
  assert public.m3_reserve((scanner->>'lease')::uuid, 'market') = 'tick_budget_exhausted';
  update public.scanner_state set lease_until = '-infinity';
  assert public.m3_claim(false)->>'status' = 'cadence';
  insert into public.api_budget_counters values ('early-buyers-coin-auto:' || utc_day, 50, 'infinity');
  assert not public.m5d1b_room('coin', utc_day, 500, 1, false), 'automatic Early Buyers keep their daily allowance';
  assert public.m5d1b_room('coin', utc_day, 500, 1, true), 'on-demand Early Buyers remain eligible';
end;
$$;
rollback;
