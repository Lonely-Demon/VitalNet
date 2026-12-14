# Edge database preflight

Run this read-only check with a migration operator connection that can
assume the anonymous role. Select the intended database using the local
PostgreSQL service configuration. From the repository root run

```sh
psql -X -v ON_ERROR_STOP=1 -f tools/release/edge_preflight.sql
```

The check reports missing phase 57 and 58 prerequisites together, flags
stale `case_records.authenticated_insert` policy or excess hosted-default
`EXECUTE` grants on restricted functions, and executes the readiness probe as
the API's anonymous database role. An earlier schema should fail. Review the
migration ledger (and the full phase 58 checklist in
`backend/supabase/migrations/phase58_edge_contract.sql`) to resolve drift in
isolation before proceeding. The transaction rolls back on success.
A successful check covers database readiness only. Verify the deployed
function, real project authentication, synthetic submissions, referral
follow-up, push delivery and rollback separately before directing traffic.
