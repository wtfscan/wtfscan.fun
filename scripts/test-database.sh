#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

for command in initdb pg_ctl psql createdb node; do
  command -v "$command" >/dev/null || { printf '%s is required\n' "$command" >&2; exit 1; }
done

# This cluster is temporary, accepts only loopback connections, and has no provider data.
cluster=$(mktemp -d "${TMPDIR:-/tmp}/wtfscan-db.XXXXXXXX")
port=${WTFSCAN_TEST_DB_PORT:-55453}
export PGHOST=127.0.0.1 PGPORT="$port" PGUSER=wtfscan_test PGTZ=UTC
unset PGDATABASE PGSERVICE PGOPTIONS PGHOSTADDR
cleanup() {
  pg_ctl -D "$cluster/data" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$cluster"
}
trap cleanup EXIT
initdb -D "$cluster/data" --username="$PGUSER" --auth=trust --locale=C >/dev/null
pg_ctl -D "$cluster/data" -l "$cluster/postgresql.log" \
  -o "-h 127.0.0.1 -k '$cluster' -p $port -c timezone=UTC" -w start >/dev/null
psql -Xq -v ON_ERROR_STOP=1 postgres <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
SQL

apply_migrations() {
  local db=$1
  local stop_before=${2:-}
  local migration
  for migration in supabase/migrations/*.sql; do
    if [[ "$migration" == "$stop_before" ]]; then break; fi
    psql -Xq -v ON_ERROR_STOP=1 -1 "$db" -f "$migration"
  done
}

run_suite() {
  WTFSCAN_LOCAL_DB_URL="postgresql://$PGUSER@127.0.0.1:$port/$1" node "scripts/$2-database-test.ts"
}

createdb release_schema
apply_migrations release_schema
psql -Xq -v ON_ERROR_STOP=1 release_schema -f scripts/task050-database-test.sql
printf '%s\n' 'On-demand usage database checks passed.'

for suite in task036 task044 task047; do
  createdb -T release_schema "$suite"
  run_suite "$suite" "$suite"
done

swap_migration=supabase/migrations/20261214090000_task046_swap_cache.sql
createdb task046
apply_migrations task046 "$swap_migration"
WTFSCAN_TASK046_MIGRATION="$swap_migration" run_suite task046 task046

createdb task048
apply_migrations task048 supabase/migrations/20261216090500_task050_on_demand_usage.sql
run_suite task048 task048
