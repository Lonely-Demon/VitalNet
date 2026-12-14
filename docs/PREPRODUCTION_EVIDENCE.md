# Preproduction readiness review · 13 December 2026

**Decision: hold the release.** The web and database checks below concern
different versions of the system. A green health response cannot establish
that this working tree will start or that a referral can complete.

## Read-only observations

| Evidence | Observation | Consequence |
|---|---|---|
| Supabase project inventory | `vitalnet-preprod` reported ACTIVE_HEALTHY in ap-south-1. The separate `VitalNet` project reported INACTIVE. | Project names alone cannot establish which backend serves any particular user. Only the named preproduction project's schema metadata was checked. |
| Supabase Edge inventory | No functions listed in preproduction. | No deployed `api` function was available to exercise. Keep Edge routing unset there until the [staging acceptance procedure](EDGE_STAGING_ACCEPTANCE.md) passes. |
| Supabase migration history | 18 entries, including phases 53 and 54, with no named entries for 42–52. | A ledger gap is not proof every change in that range is absent. For example, the trajectory and legacy follow-up functions are present. Inspect actual objects. |
| Render preproduction `GET /api/health` | First request timed out after 60 seconds. A later request returned HTTP 200, status `ok`, version `0.3.0` in about 0.54 seconds. | Two samples cannot establish uptime or explain the timeout. This was an anonymous read. No submission or login was attempted. |
| [GitHub base commit](https://github.com/Lonely-Demon/VitalNet/commit/983b93671c29340165e15f92ea01ade15eb96477) | Both Vercel checks (`vitalnet-preprod`, `vital-net`) reported success for that SHA. | Deployment aliases, configured API origins, and the uncommitted checkpoint remain unverified. Direct Render and Vercel management access required reconnection. |

## What the database is missing

Run [workflow_preflight.sql](../backend/supabase/workflow_preflight.sql)
as a migration operator. It only queries PostgreSQL catalogs. A separate
column-name comparison covered 12 application tables from the local replay.
No patient, user or referral rows were read. Ten prerequisites were absent
or inactive on preproduction, compared with zero on the disposable replay.

| Tracked phase | Missing prerequisites |
|---|---|
| 42 | `referrals.sbar_version`, `referrals.sbar_draft` |
| 43 | `case_records.age_months`, `case_records.muac_mm`, `case_records.paediatric_advisory` |
| 47 | `trg_case_reviews_no_update`, `trg_case_reviews_no_delete` |
| 55 | `idx_referrals_one_active_per_case`, `trg_schedule_referral_followup` |
| 56 | `workflow_contract_ready()` |

Case submission already sends the three phase 43 fields. The new startup
probe also projects them. Applying just phases 55 and 56 would leave the
build unable to satisfy its startup contract. The coarse schema fingerprint
does not cover every trigger, index or function.

Reconcile the missing definitions against later migrations in an isolated
copy first. Do not blindly replay historical migrations over newer policies.
Review data conflicts and rollback with the database owner, run the
[duplicate check](REPOSITORY_STATUS.md#pending-referral-rollout), then verify
the catalog check returns zero rows, the anonymous workflow RPC returns true,
and a synthetic cross-facility transfer and follow-up pass. A zero-row catalog
result alone does not test definitions, grants or behavior.

## Hosted checks on the parent pull request

The following jobs are from [PR 178](https://github.com/Lonely-Demon/VitalNet/pull/178)
at `14b44b1a3e5ec5049df26c2e50b07955eac9ebc8`, merged on 20 November 2026.
They do not include this checkpoint.

- [Migration replay](https://github.com/Lonely-Demon/VitalNet/actions/runs/44668467218/job/136063441662)
  stopped on phase 44 with insufficient privilege. Local replay now supplies
  a simulated service claim only to the fingerprint sessions.
- [Deno audit setup](https://github.com/Lonely-Demon/VitalNet/actions/runs/44668467285/job/136063441858)
  could not resolve the action revision. The audit now uses the setup revision
  from the [successful Edge test job](https://github.com/Lonely-Demon/VitalNet/actions/runs/44668467249/job/136063442100).
  Deployment was skipped.
- [Python manifest audit](https://github.com/Lonely-Demon/VitalNet/actions/runs/44668467228/job/136063441973)
  reported PYSEC-2026-4298 on python-jose 3.5.0. The same finding reproduced
  locally before the JWT dependency change. The backend, web build, lint
  and accessibility jobs on that PR passed.

Recheck all three hosted jobs on a reviewed candidate. No hosted workflow,
deployment, project activation or remote migration was triggered in this review.

## Local reconstruction of the ten gaps

Run `bash backend/tests/sql/rehearse_workflow_recovery.sh` as a non-root
Linux user with PostgreSQL 16 server and client tools on PATH. The script
uses a disposable local cluster. It reproduced all ten catalog gaps and
the preflight reported zero after applying phases 42, 43, 47, 55 and 56.
Row-level security and referral follow-up checks passed.

This exercise models only the observed prerequisites. It cannot establish
the migration history, data integrity or rollback safety of staging.
Reconcile the actual migration ledger and test a restored copy before rollout.
