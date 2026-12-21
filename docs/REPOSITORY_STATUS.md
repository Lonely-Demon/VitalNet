# VitalNet — Repository Status and Maintenance Guide

> **Repository review:** 2026-12-20 (PR #194 remediation baseline). Local
> suite counts below were verified on the remediation candidate; Chromium E2E,
> Python/Deno dependency audits, and PostgreSQL 16 migration replay remain
> pending or deferred to CI as noted.
>
> This document describes the current repository and deployment posture. It is
> the short operational companion to `CODEBASE_MAP.md`, not a replacement for
> the detailed architecture, API, clinical-governance, security, or evaluation
> documents. Historical audit and rebuild documents remain historical records;
> always prefer the current-state documents listed below when making decisions.

## Pending referral rollout

**Hold the rollout.** The 13 December 2026 [preproduction inspection](PREPRODUCTION_EVIDENCE.md)
found missing prerequisites from phases 42, 43 and 47 as well as the new
55–56 changes. Resolve earlier drift first. Run
`backend/supabase/workflow_preflight.sql` with a migration operator account
after reconciliation. A ready environment returns zero rows.

Before deploying the API changes, review the count of cases with multiple
active referrals in the target environment. This read-only query returns
only an aggregate.

```sql
SELECT count(*) AS conflicting_cases FROM (
  SELECT case_id FROM public.referrals
  WHERE status IN ('pending', 'acknowledged', 'patient_arrived')
  GROUP BY case_id HAVING count(*) > 1
) AS conflicts;
```

If the count is nonzero, stop and have the responsible team reconcile the
transfers. Phase 55 creates a unique index and will fail on duplicates.
Apply phase 55 followed by phase 56 in a reviewed migration window before
starting the new FastAPI build. Verify `public.workflow_contract_ready()`
returns true under the anonymous role. Exercise a synthetic transfer on
staging and verify one follow-up on the originating case. Phase 55 revokes
the old scheduling RPC, so rehearse rollback with the prior API before
promotion. The disposable PostgreSQL replay does not establish live status.

## Current status

VitalNet is an offline-first clinical triage decision-support prototype for ASHA community health workers and PHC clinicians in rural India. It is **not clinically validated software** and must not be presented as such.

Remote `dev` was checked at commit `983b936` (PR #178).
It includes the earlier feature refinements, Phase 53 authorization and
database hardening, and Phase 54 indexing and synchronization changes. The
referral reliability, workflow startup contract, provider restrictions and
evidence work described here are local changes based on that commit. They
have local verification and are pending hosted acceptance.

The 13 December metadata inspection found ten missing or inactive
prerequisites in preproduction. A disposable PostgreSQL 16 reconstruction
reproduced all ten, then cleared them by applying phases 42, 43, 47, 55 and
56. See the [preproduction evidence](PREPRODUCTION_EVIDENCE.md) for the inspection
and [recovery rehearsal](../backend/tests/sql/rehearse_workflow_recovery.sh)
for the reconstruction. The synthetic evaluation fix from PR #116 is in
`dev` at `fb9b9cb`. It updates the research harness and reference labels.

## Architecture and ownership map

| Area | Current source of truth | Current posture |
|---|---|---|
| Live backend | `backend/app/` | Legacy FastAPI backend; remains the live/runtime authority until an explicitly governed cutover |
| Shared clinical logic | `packages/clinical-core/src/` | TypeScript rules, schema, feature engineering, tree evaluator, and citations; consumed by the web app and Edge Function backend |
| Web application | `apps/web/` | React/Vite PWA with offline outbox, role panels, localization, and browser tests |
| Edge Function backend | `apps/api/supabase/functions/api/` | Implemented and unit-tested; preproduction live integration acceptance is not recorded; no production cutover |
| Model training/evaluation | `tools/training/` | Research and engineering tooling; real datasets and reports remain local-only and gitignored |
| Database schema | `backend/supabase/migrations/` | Version-controlled SQL migration source; changes require migration review and drift checks |
| Historical evidence | `docs/security-audits/`, `docs/REBUILD_INSTRUCTIONS.md`, `docs/IMPROVEMENTS.md` | Read-only archaeology; findings require cross-checking against current code |

The production model remains frozen. Do not retrain, tune, alter thresholds, change feature engineering, or hand-edit model artifacts as part of routine repository maintenance.

## Branch and deployment map

| Branch/project | Purpose | Safety boundary |
|---|---|---|
| `dev` | Active engineering and documentation work | Normal development target; current merged refinement baseline |
| `test` | Preproduction staging | Controlled synthetic/non-production testing only; do not use real patient data |
| `main` | Production branch | Do not modify as part of routine development or evaluation work |
| Vercel `vitalnet-preprod` | Preproduction frontend | Associated with the `test` deployment path |
| Vercel `vital-net` | Separate frontend project used for preview/production aliases | Project Root Directory is `apps/web`; its workspace-aware Build Command must build `clinical-core` before the web bundle |
| Render preproduction API | `vitalnet-preprod-api.onrender.com` | Read-only health checks are allowed; no patient submissions without a separately authorized test protocol |

`VITE_API_BACKEND=edge` enables whole-app routing in the local candidate.
Explicit `legacy` routes the whole app to FastAPI. With the mode unset,
the previous health, outbreak and facility-list reads continue to use Edge
only when its base URL is configured. The candidate uses the shared frozen
hybrid evaluator for Edge intake and requires the phase 58 database contract.
Hosted staging acceptance and rollback rehearsal are pending.
[Edge backend cutover](DEPLOYMENT_RUNBOOK.md#edge-backend-cutover)

The Vercel project setting and the tracked root `vercel.json` are related but not identical configuration surfaces. If either changes, update the deployment documentation and verify both `vitalnet-preprod` and the relevant preview project. Do not select or trigger Production while repairing Preview/Pre-Production deployments.

The last recorded read-only preproduction checks returned HTTP 200 for the frontend, HTTP 200 with `status: ok` from `/api/health`, and HTTP 200 for the synthetic ASHA CORS preflight. These are historical verification results, not a guarantee of continuous availability.

The selected keep-alive scope is documented in `docs/KEEPALIVE_OPERATIONS.md`: read-only database activity for both production and preproduction Supabase projects, plus a best-effort `/api/health` check for the preproduction Render backend. Production Render is intentionally excluded because both services use the shared Free instance-hour budget and continuous warming would exceed it.

The production FastAPI deployment is documented as Railway in `README.md`;
Render is the preproduction API host. The disaster-recovery runbook still
needs an isolated synthetic restore and rollback rehearsal. Its RTO/RPO
figures are targets only, not measured recovery results; confirm provider,
backup access, and the target environment with the operator before using
the procedural commands.

## Verified engineering baseline

| Verification area | Recorded candidate result |
|---|---:|
| Python backend tests, excluding live E2E (`backend/venv` Python 3.13.7) | 404 passed |
| Edge function tests (Deno 2.9.8) | 265 passed |
| Edge packager tests (`apps/api/test_package_edge.py`) | 3 passed |
| Clinical-core tests | 250 passed |
| Web unit tests (Node v26.10.0, pnpm 9.15.9) | 69 passed (node:test) + 2 challenger_m4_node checks |
| Chromium tests selected by CI | Pending CI run (Chromium headless shell not installed locally; 20 historical) |
| Dependency audits | pnpm audit has 6 transitive dev/build advisories (see docs/SECURITY.md); Python/Deno audits run in CI |
| PostgreSQL 16 migration replay, RLS, referral and continuity checks | Deferred to CI db-schema-drift.yml (phase 58 + SQL regression scripts; no local psql) |
| Vite build and training smoke | Passed locally |

These results cover the local PR #194 remediation candidate and synthetic
fixtures. The [preproduction report](PREPRODUCTION_EVIDENCE.md) records the
observed provider state and hosted checks to rerun.

## Evaluation and data boundary

No real patient records, credentials, or raw external datasets belong in GitHub, CI logs, issue comments, browser traces, deployment artifacts, or chat. Evaluation datasets and generated reports under `tools/training/data/` and `tools/training/outputs/` are local-only and must remain ignored. Tracked fixtures must be synthetic and must not contain patient-level clinical records.

Public-data source cards, inspection gates, the shadow-evaluation protocol, and safety-remediation studies describe research controls; they do not establish clinical validity. Any future real-data operation requires its own authorization, provenance record, aggregate-only output contract, and explicit stop conditions.

## Governance gates that remain open

The paediatric advisory is disabled by default and requires a qualified clinical-governance decision before activation. Hindi and Tamil resources remain English placeholders marked as not pilot-approved until qualified medical-language review is complete. Any future shadow evaluation requires a named clinical owner, ethics/data-use route, data custodian, rollback plan, incident pathway, and human-escalation capacity decision.

The new Edge Function backend and rules-first mode must not receive production traffic until the clinical review and release gates in `docs/CLINICAL_REVIEW.md`, `docs/CLINICAL_GOVERNANCE.md`, and `docs/evaluation/CLINICAL_GOVERNANCE_PARTNERSHIP_PATHWAY.md` are satisfied.

Reliability targets in `docs/SLO.md` remain unmeasured. Metrics are exposed
by the backend, but this repository does not provision a Prometheus
scraper, alert receiver, or on-call owner. Before a pilot, capture an
aggregate-only synthetic baseline for request latency/errors, offline
queue age and delivery, and degraded-service duration; exercise one alert
to a named owner and record the evidence without patient identifiers.

## Documentation source-of-truth hierarchy

| Question | Use first |
|---|---|
| What exists today? | `CODEBASE_MAP.md` and this document |
| Why was a design chosen? | `docs/DECISIONS.md` |
| What does an endpoint accept/return? | `docs/API_REFERENCE.md` |
| How do I build or test it? | `README.md`, package README, `docs/TESTING_STRATEGY.md` |
| What is safe to change clinically? | `docs/CLINICAL_REVIEW.md`, `docs/CLINICAL_GOVERNANCE.md`, `backend/app/ml/MODEL_CARD.md` |
| What supports the handoff claim? | [Evidence review](EVIDENCE_REVIEW.md) and [referral evidence](REFERRAL_EVIDENCE.md) |
| What data may be used for evaluation? | `docs/EVALUATION_DATA_BOUNDARY.md` and the relevant source card |
| What happened historically? | `docs/security-audits/`, `docs/REBUILD_INSTRUCTIONS.md`, `docs/IMPROVEMENTS.md` |

When a structural, endpoint, build, test, or deployment change is made, update the relevant current-state documentation in the same change. Do not bulk-rewrite historical audit records merely to make old paths look current.

## Repository hygiene rules

Generated artifacts such as `node_modules/`, package `dist/` directories, Vite output, Playwright reports, pytest caches, local `.env` files, and evaluation outputs are ignored and should be removed from a working checkout when no longer needed. Never remove local real-data files solely to make Git status look clean unless the data owner explicitly requests destruction; the required condition is that they remain outside Git and outside logs.

Before publishing a cleanup change, verify that the worktree is clean except for intended files, no secret-bearing files are tracked, no real-data paths are staged, model artifacts are unchanged, and the change targets `dev` only. Use a short-lived branch and a squash merge for non-trivial cleanup work.
