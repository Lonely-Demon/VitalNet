# VitalNet — Deployment and Preproduction Runbook

> **Scope:** Current repository and deployment workflow
>
> **Procedure reviewed 2026-12-13.** The verification log below records
> results for the revisions and environments actually checked.
>
> This runbook covers controlled promotion from `dev` to `test` and read-only
> preproduction verification. It does not authorize Production deployment,
> clinical use, real-patient-data testing, or activation of any governance-gated
> feature.

## Environment map

| Environment | Branch/project | Purpose | Allowed activity |
|---|---|---|---|
| Development | GitHub `dev` | Active engineering baseline | Code, documentation, synthetic tests, reviewed PRs |
| Preproduction | GitHub `test`; Vercel `vitalnet-preprod`; Render `vitalnet-preprod-api` | Controlled integration and acceptance testing | Synthetic fixtures, read-only health checks, explicitly authorized test accounts |
| Preview | Vercel `vital-net` Preview / Pre-Production | Build and preview verification | Non-production preview inspection; no Production selection |
| Production | GitHub `main`; production Vercel and Supabase, with FastAPI provider to be confirmed | Live service | Separate reviewed release process only |

See [repository status](REPOSITORY_STATUS.md) for the code baseline and
[preproduction evidence](PREPRODUCTION_EVIDENCE.md) for the inspected environment.

## Required Vercel configuration

The repository is a pnpm workspace monorepo. The tracked root `vercel.json`
contains the repository-level build, output, install, and SPA-rewrite settings.
The separate `vital-net` Vercel project must additionally have these project
settings:

| Setting | Required value |
|---|---|
| Root Directory | `apps/web` |
| Include files outside the root directory in the Build Step | Enabled |
| Build Command override | `cd ../../packages/clinical-core && pnpm run build && cd ../../apps/web && pnpm run build` |
| Output Directory | `dist` when Root Directory is `apps/web` |
| Deployment environment for verification | Preview / Pre-Production |

The first two settings prevent the stale `frontend` path failure. The
workspace-aware Build Command generates the ignored `packages/clinical-core/dist`
artifact before Vite resolves the web package’s workspace import.

Do not select Production while repairing a Preview deployment. A project-level
setting update may affect future builds in all environments, but changing the
setting does not itself redeploy Production; verify the Production deployment
has not been replaced before declaring the operation complete.

## Promotion workflow

1. Confirm the source `dev` commit and worktree are clean. Review the diff from
   `origin/test` before opening a promotion PR. Never force-push `test` and do
   not overwrite test-specific preproduction history.
2. Open a PR from the validated promotion branch into `test`. The PR body must
   identify the source `dev` commit, the preserved test-specific commits, the
   synthetic test scope, the verification evidence, and any exclusions.
   PR #116 is already in the development history at `fb9b9cb` and concerns
   the research harness. Its study results do not constitute release evidence.
3. Review checks for the exact candidate SHA. Require the applicable migration
   replay, Python dependency audit, and Deno dependency audit for the referral
   release. The failures recorded on PR #178 have local fixes and still need a
   hosted rerun. Check each Vercel project against its intended environment.
4. Squash-merge only after actionable checks pass. Do not promote to `main` as
   part of this procedure.
5. Confirm the final `test` commit and inspect the preproduction Vercel and
   Render deployment records. Record the result in the change or release note.

## Referral release prerequisites

The 13 December preproduction inspection found ten missing or inactive
prerequisites across phases 42, 43, 47, 55 and 56. The candidate FastAPI
build checks core PostgREST projections and requires the anonymous
`workflow_contract_ready()` RPC to return true at startup. Keep the
candidate out of the deploy path until reconciliation is complete.

1. Review the target migration history and object definitions with the
   database operator. Reconcile existing drift in an isolated copy first.
   Check for [duplicate active referrals](REPOSITORY_STATUS.md#pending-referral-rollout)
   before phase 55 attempts to create the unique index.
2. Rehearse retrieval of the known-good application build against the
   reconciled database. Phase 55 revokes the legacy follow-up scheduling RPC,
   so verify the old API's behavior as part of rollback planning.
3. Apply the reviewed migration sequence in the approved window, with phase
   55 before phase 56. Require zero rows from
   [workflow_preflight.sql](../backend/supabase/workflow_preflight.sql) and a
   true anonymous workflow probe. Use synthetic sender and receiver accounts
   to verify one referral lifecycle and one follow-up on the originating case.
4. Keep `EXTERNAL_PATIENT_TEXT_ENABLED=false` on FastAPI and Edge for the
   synthetic run. Configure voice and protocol Q&A separately. In the
   inspected environment, leave `VITE_EDGE_API_BASE_URL` unset until the
   [Edge staging acceptance](EDGE_STAGING_ACCEPTANCE.md) checks pass.

The [local reconstruction](PREPRODUCTION_EVIDENCE.md#local-reconstruction-of-the-ten-gaps)
replayed the observed gaps and exercised restricted roles. The
[recovery runbook](DISASTER_RECOVERY.md) covers provider backup and rollback.

## Edge backend cutover

The whole-app candidate uses the frozen hybrid triage path. Reconcile the
recorded database drift (including removing stale `case_records.authenticated_insert`
and enforcing explicit least-privilege function grants beyond `PUBLIC`, since
hosted Supabase grants `EXECUTE` to `anon` and `authenticated` by default) and
apply reviewed migrations through phase 58.
Run the read-only preflight [edge_preflight.sql](../tools/release/edge_preflight.sql)
(which verifies phases 57–58, policy/grant hygiene, and `edge_contract_ready()`
as `anon`, alongside [workflow_preflight.sql](../backend/supabase/workflow_preflight.sql)
for phase 55–56 referral/workflow prerequisites). Before dispatching
`.github/workflows/api-edge-function.yml`, confirm GitHub Actions has dedicated
`staging` and `production` environments plus `EDGE_STAGING_PROJECT_REF`,
`EDGE_PRODUCTION_PROJECT_REF`, `EDGE_STAGING_ACCESS_TOKEN`,
`EDGE_PRODUCTION_ACCESS_TOKEN` (and `EDGE_APPROVED_PRODUCTION_SHA` for
production), then run the staging workflow on `test` with the exact revision SHA.
Deploy the Edge function and validate it before rebuilding the web frontend in
Edge mode.

1. On isolated staging, verify real project JWTs, CORS, synthetic submission
   and offline retries, review and referrals, consent handling, and the
   supervisor and facility-admin boundaries. Verify a synthetic Web Push
   subscription and delivery. Record the configuration and revision.
   [Staging acceptance](EDGE_STAGING_ACCEPTANCE.md)
2. Set `VITE_API_BACKEND=edge` and
   `VITE_EDGE_API_BASE_URL=https://<project-ref>.supabase.co/functions/v1/api`
   for the web build. The Supabase Auth project must match the API project.
   Point scheduler and monitoring callers that use the legacy origin to
   the corresponding Edge route once acceptance passes.
3. Rehearse rollback by rebuilding the web app with
   `VITE_API_BACKEND=legacy` and its FastAPI URL. Verify the rollback build
   works against the migrated database, including referral follow-up and
   queued submissions. Keep both builds available during promotion.
4. Record production authorization and staging results before dispatching
   the workflow on `main`. Keep external patient text disabled until the
   account-specific processor controls are verified.

## Read-only smoke checks

These checks do not authenticate, submit a case, write to a database, or send a
patient payload:

```bash
# Preproduction frontend
curl -I --max-time 45 https://vitalnet-preprod.vercel.app/

# Preproduction API liveness
curl -sS --max-time 120 https://vitalnet-preprod-api.onrender.com/api/health

# Synthetic CORS preflight only
curl -i -X OPTIONS \
  -H 'Origin: https://vitalnet-preprod.vercel.app' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-event-id,x-csrf-token,x-device-id' \
  --max-time 45 \
  https://vitalnet-preprod-api.onrender.com/api/submit
```

A successful health response demonstrates liveness only. It does not verify
authentication, RLS, migrations, triage correctness, LLM behavior, push
notifications, or clinical safety.

For a non-production preview, Vercel may require an authenticated browser
session and return a Vercel login page to unauthenticated `curl` requests. The
provider deployment status and authenticated preview view are the authoritative
checks for that protected preview.

## Keep-alive operations

The selected keep-alive scope is Supabase production and preproduction plus Render preproduction. Production Render is intentionally excluded. The version-controlled workflows are `.github/workflows/supabase-keepalive.yml` and `.github/workflows/backend-keepalive.yml`; scheduled execution uses the repository default branch.

The Supabase workflow runs every two days and performs one read-only request against `facilities` for each project. It uses `SUPABASE_URL`/`SUPABASE_ANON_KEY` for production and `TEST_SUPABASE_URL`/`TEST_SUPABASE_ANON_KEY` for preproduction. The response body is discarded. The Render workflow runs every ten minutes against `https://vitalnet-preprod-api.onrender.com/api/health` and sends no patient payload.

Required repository secret names must exist before scheduled Supabase runs perform activity. Use anonymous/publishable keys only; never substitute `SUPABASE_SERVICE_ROLE_KEY`. A missing secret causes the corresponding Supabase matrix entry to skip rather than exposing a credential or making an unsafe request.

The Render workflow is a best-effort cold-start mitigation, not a guaranteed uptime monitor. GitHub schedule delivery may be delayed beyond Render’s 15-minute Free-service idle window. Render’s Free workspace budget is shared across services, so the workflow deliberately does not target production Render. If preproduction cold-start latency becomes an acceptance requirement, use a paid Render instance or an independently managed uptime monitor after reviewing cost and access implications.

## What is not allowed in this runbook

Do not use real patient data, raw external clinical records, production
credentials, or live clinical workflows. Do not run evaluation scoring against
real data without a separate explicit authorization and gate. Do not change the
production model, rules, thresholds, API routing, database schema, or endpoint
cutover map as part of deployment troubleshooting. Do not activate the
paediatric advisory, rules-first Edge Function traffic, or unreviewed
Hindi/Tamil translations.

## Rollback and incident handling

If a preproduction build fails, first inspect the provider build logs and the
exact source commit. Correct only the configuration or code responsible for the
failure in a dev-targeted PR. If a successful preproduction deployment later
shows a regression, redeploy the last known-good `test` revision or revert via
a reviewed PR; never force-push a branch to hide the failure.

If a production deployment is ever affected unexpectedly, stop all further
promotion and follow `docs/INCIDENT_RESPONSE.md` and
`docs/DISASTER_RECOVERY.md`. A deployment that is Ready is not automatically
safe for clinical use; consult `docs/CLINICAL_GOVERNANCE.md`,
`docs/CLINICAL_REVIEW.md`, and the relevant evaluation boundary documents.

## Recorded verification

The August 2026 recorded test promotion used `test` commit `4fdeda6`. The corrected
`vital-net` Preview deployment `dpl_Ck13YQihn3c8piy1Ki9CBby78ckg` reached
`READY` after building `@vitalnet/clinical-core` and `@vitalnet/web`. The active
preproduction frontend returned HTTP 200, and the Render health endpoint
returned HTTP 200 with `status: ok` and version `0.3.0`.

On 13 December 2026, Render preproduction health timed out once and later
returned HTTP 200. The Supabase metadata inspection found the ten database
gaps above and no listed Edge function. The review did not establish which
revision served the active frontend alias. Record the exact SHA, provider
status, environment, and coverage for each future promotion.
[December preproduction evidence](PREPRODUCTION_EVIDENCE.md)
