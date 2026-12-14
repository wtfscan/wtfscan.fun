-- TASK-045A: explicitly searched tokens (V2 on-demand) may use up to 30 CoinGecko attempts per mint for Early Buyers,
-- so a dense first ten minutes can be read completely. Each attempt is still reserved one at a time against the
-- 500/day Early Buyers allowance and the shared provider limits; automatic (Scanner) candidates keep their caps.
-- The worker requests only the pages a launch needs, so the larger cap is used only by dense launches.
alter table public.early_buyers_queue
  drop constraint early_buyers_queue_coin_attempts_check,
  add constraint early_buyers_queue_coin_attempts_check check (coin_attempts between 0 and 30);
alter table public.early_buyers_evidence
  drop constraint early_buyers_evidence_attempts_check,
  add constraint early_buyers_evidence_attempts_check check (attempts between 0 and 30);
alter table public.early_buyers_worker_state
  drop constraint early_buyers_worker_state_demand_coin_check,
  add constraint early_buyers_worker_state_demand_coin_check check (demand_coin between 1 and 30);
update public.early_buyers_worker_state set demand_coin = 30 where singleton;

-- Resume MOONCAT once: its Pump-via-CPI launch proof is verified and retained; membership stopped at the old
-- 10-attempt cap. Previous attempts count toward the new cap, and the retained proof avoids repeating discovery.
-- Only this mint, only in that state, and never when evidence exists.
update public.early_buyers_queue q
set status = 'pending', reason = 'resumed_task045a', next_at = now(), lease = null, lease_until = null
where q.mint = 'HrXVHg2C2ckdaKtVL9N1Ls8BjTi5v9gkV4XhXErcETCH' and q.methodology = 2 and q.on_demand
  and q.status = 'incomplete' and q.reason = 'page_cap' and q.proof is not null and q.coin_attempts < 30
  and not exists (select 1 from public.early_buyers_evidence e where e.mint = q.mint);
