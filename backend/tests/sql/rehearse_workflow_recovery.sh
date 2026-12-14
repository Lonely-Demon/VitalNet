#!/usr/bin/env bash
# Reproduce the 2026-12-13 catalog gaps in a throwaway local cluster.
# Requires a non-root user and PostgreSQL 16 initdb, pg_ctl and psql on PATH.
# Never accepts a connection string or uses a pre-existing cluster.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../supabase"
if (( $# != 0 || EUID == 0 )); then
  echo 'Run as a non-root user without arguments.' >&2
  exit 2
fi
for tool in initdb pg_ctl psql; do command -v "$tool" >/dev/null; done
unset PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD PGDATABASE PGUSER PGPORT
root=$(mktemp -d /tmp/vitalnet-replay.XXXXXXXX)
cleanup() {
  if [[ -f "$root/data/postmaster.pid" ]]; then
    pg_ctl -s -D "$root/data" -m fast -w stop || return 1
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
initdb -D "$root/data" --no-locale -E UTF8 -U rehearsal -A trust >"$root/init.log"
pg_ctl -s -D "$root/data" -o "-h '' -k $root" -l "$root/server.log" -w start
run_sql() {
  psql -X -h "$root" -p 5432 -U rehearsal -d postgres -v ON_ERROR_STOP=1 -qAt "$@"
}
run_sql -f ci_stubs.sql -f schema_snapshot.sql
baseline=$(sed -n 's/^-- SNAPSHOT_BASELINE_PHASE=\([0-9]*\)$/\1/p' schema_snapshot.sql)
[[ "$baseline" = 27 ]] || { echo "Revisit fixture after baseline change" >&2; exit 1; }
# Intentionally omit these five phases from the first pass. This tests the
# observed missing objects, not a complete reproduction of a hosted schema.
while IFS= read -r file; do
  phase=${file#migrations/phase}
  phase=${phase%%_*}
  (( phase > baseline && phase <= 54 )) || continue
  case "$phase" in
    42|43|47) continue ;;
    44) run_sql -c "SET request.jwt.claims = '{\"role\":\"service_role\"}'" -f "$file" ;;
    *) run_sql -f "$file" ;;
  esac
done < <(printf '%s\n' migrations/phase*.sql | sort -V)
run_sql -f workflow_preflight.sql >"$root/before"
diff -u - "$root/before" <<'GAPS'
column case_records.age_months
column case_records.muac_mm
column case_records.paediatric_advisory
column referrals.sbar_draft
column referrals.sbar_version
index idx_referrals_one_active_per_case
rpc workflow_contract_ready()
trigger trg_case_reviews_no_delete
trigger trg_case_reviews_no_update
trigger trg_schedule_referral_followup
GAPS
for n in 42 43 47 55 56 57 58; do
  run_sql -f migrations/phase"${n}"_*.sql
done
run_sql -f workflow_preflight.sql >"$root/after"
if [[ -s "$root/after" ]]; then cat "$root/after" >&2; exit 1; fi
run_sql -f ci_rls_regression_check.sql >"$root/rls.log"
run_sql -f ci_referral_check.sql >"$root/referrals.log"
run_sql -f ci_continuity_check.sql >"$root/continuity.log"
[[ "$(run_sql -c 'SET ROLE anon' -c 'SELECT public.edge_contract_ready()')" = t ]]
echo 'Reproduced ten prerequisite gaps. Zero remain. RLS and referral checks passed.'
