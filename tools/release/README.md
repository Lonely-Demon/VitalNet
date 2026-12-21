# Edge database preflight

Run this standalone read-only check with a migration operator connection that
can assume the anonymous role (`anon`). Before running, confirm you are targeting
the intended database and that your operator role is a member of `anon`:

```sh
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, pg_has_role(current_user, 'anon', 'MEMBER') AS can_assume_anon;"
```

Then from the repository root run:

```sh
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f tools/release/edge_preflight.sql
```

(Or omit `"$DB_URL"` when selecting the database via local PostgreSQL service /
`PG*` environment configuration. Do not wrap `edge_preflight.sql` in an outer
transaction.)

The check reports missing phase 56, 57, and 58 prerequisites together (including
enabled `case_records` triggers, `SECURITY INVOKER` + `search_path=pg_catalog`
on `edge_contract_ready()`, and anonymous `EXECUTE` on `workflow_contract_ready()`),
flags stale policies or excess hosted-default `EXECUTE` grants on restricted
functions, verifies `anon` role membership, and executes the readiness probe as
the API's anonymous database role. An earlier schema should fail. Review the
migration ledger (and the full phase 58 checklist in
`backend/supabase/migrations/phase58_edge_contract.sql`) to resolve drift in
isolation before proceeding. The transaction rolls back on success.
A successful check covers database readiness only. Verify the deployed
function, real project authentication, synthetic submissions, referral
follow-up, push delivery and rollback separately before directing traffic.
