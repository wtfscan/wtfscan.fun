-- Keep the existing lease and budget checks. Only expire the requested mint's
-- finished, incompatible holder result while holding the same claim lock.
create function public.t48a_claim(p_mint text, p_validation boolean, p_methodology integer) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if p_mint is null or p_mint !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then return null; end if;
  perform pg_advisory_xact_lock(205048, 1);
  update public.holder_intelligence
    set expires_at = '-infinity'::timestamptz
    where mint = p_mint and lease_until <= statement_timestamp()
      and expires_at > statement_timestamp() and result->>'status' = 'ready'
      and result->>'methodology' is distinct from p_methodology::text;
  return public.t48_claim(p_mint, p_validation);
end;
$$;
revoke execute on function public.t48a_claim(text, boolean, integer) from public, anon, authenticated;
grant execute on function public.t48a_claim(text, boolean, integer) to service_role;
