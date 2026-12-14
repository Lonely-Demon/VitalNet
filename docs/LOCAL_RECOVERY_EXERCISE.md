# Local synthetic database recovery exercise

This repeatable rehearsal validates the local restore mechanics and referential
integrity checks in an isolated disposable PostgreSQL cluster. It creates only
fictional `CASE-SYN-*` fixtures, binds the server to a temporary Unix socket,
and removes the cluster and SQL snapshot on exit. It does not read environment
database settings or connect to Supabase, staging, production, or any other
external service.

## Run

The harness needs Node.js and `pg` plus the Linux x64 Embedded Postgres binary
package. Install those dependencies in a temporary directory (not the project
workspace), then run:

```bash
VN_PG_MODULE_ROOT=/tmp/vnpg node tools/recovery/exercise_local_restore.mjs
```

`VN_PG_MODULE_ROOT` must point to a directory containing `node_modules/pg` and
`node_modules/@embedded-postgres/linux-x64`. The exercise starts a randomly
assigned local port, creates two synthetic cases and two linked events, writes
a mode-0600 logical snapshot under a temporary directory, simulates deletion
and corruption, replays the snapshot transactionally, compares restored rows,
and checks counts and orphan references. The temporary cluster and snapshot
are removed whether the exercise passes or fails.

Expected output:

```text
Synthetic local restore passed: 2 cases, 2 events, 0 orphan events. No external connection was used.
```

## Recorded rehearsal

Run on 2026-12-13 in this workspace: **passed**. The complete synthetic
exercise took approximately 3.3 seconds. This is a local fixture restore
measurement only; it does not establish provider backup availability, a
production recovery point, measured RPO/RTO, application health, or a safe
provider restore procedure. The runbook's RTO/RPO remain planning targets.
Provider-specific restore and rollback still require an isolated staging
rehearsal with the responsible operators before an incident.
