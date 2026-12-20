# VitalNet — Testing Strategy

What's tested, at what layer, why, and how to run and extend each suite.
This is the companion to `docs/API_REFERENCE.md` (what the API does) and
`docs/DECISIONS.md` (why the system is shaped this way) — this doc is about
how we know it actually works and keeps working.

## Philosophy

Three things matter more than raw coverage percentage in this codebase:

1. **Test the shared triage contract.** The browser and Edge share
   `clinical-core`. The committed golden vectors test feature engineering
   and tree evaluation, while the [synthetic conformance replay](evaluation/CONFORMANCE_PROVENANCE.md)
   compares browser-style hybrid output against stored FastAPI labels.
2. **Safety invariants are tested as properties, not examples.** Rather than
   "given this one hardcoded vector, assert EMERGENCY," `test_classifier_
   safety.py` and `test_admin_authz.py` assert structural guarantees across
   *every* case a category can produce (every extreme-vital combination;
   every route in a router file). This catches a whole class of future
   regressions (a new admin route added without the auth guard; a new
   extreme-vital combination the safety net doesn't cover) that
   example-based tests would miss entirely.
3. **Keep routine testing isolated.** FastAPI unit tests use synthetic
   configuration and mocks. Browser tests use local mock routes or replay
   fixtures. The standalone deployed integration checks require a separate
   staging environment and synthetic test identities.

## Backend

### Layer 1 — Classifier smoke test (`tests/test_direct.py`)
Fastest possible feedback loop when iterating on the ML model: loads the
committed `.pkl`, runs a handful of representative synthetic cases, prints
the result. No server, no database, no network.
```bash
cd backend && PYTHONPATH=. python tests/test_direct.py
```
Not part of the pytest CI job (it's a standalone script, kept in its
original print-driven style rather than converted — see AGENTS.md for why
new tests shouldn't follow this pattern going forward).

### Layer 2 — pytest suite (offline, CI-enforced)
```bash
# From the repository root in the backend virtual environment
python -m pip install -r backend/requirements.txt pytest==8.3.4 pytest-asyncio==0.24.0 sqlparse==0.6.1
python -m pytest backend/tests/ --ignore=backend/tests/test_e2e.py -v
```

| File | What it guarantees |
|---|---|
| `test_classifier_safety.py` | Property tests: no extreme-vital combination is ever non-EMERGENCY; PALS-aligned age-banded vital thresholds; the NEWS2 floor never yields ROUTINE on a concerning single vital; `low_confidence` is present and boolean on every prediction. |
| `test_admin_authz.py` | Walks every route registered in `admin_routes.py`, `dsr_routes.py`, and `metrics_routes.py` and asserts it carries `require_role('admin')` — the *only* access boundary on the RLS-bypassing service-role client (`docs/DECISIONS.md` §7, §44). Validates PHC admin permission boundaries against privilege escalation. |
| `test_feature_parity.py` | Replays `tests/fixtures/golden_feature_vectors.json` through `ClinicalFeatureEngineer` and asserts an exact (1e-6 tolerance) match — the Python feature-engineering regression contract. Freezes the clock (`docs/DECISIONS.md` §12). |
| `test_bulk_user_import.py` | Row-isolation for CSV bulk onboarding — one bad row (weak password, missing facility) must not fail the batch, and a profile-provisioning failure must roll back the orphaned auth user. |
| `test_sms_parser.py` | Unit tests for the Tier-3 SMS-fallback scaffolding's fixed-format parser — pure logic, no mocking needed. |
| `test_scoping.py` | `resolve_facility_scope()` — the shared admin-global/role-owns-facility rule (`docs/DECISIONS.md` §25/§26). |
| `test_supervisor_routes.py` | `_aggregate_team_metrics()` — per-worker grouping, rate computation, sort order. |
| `test_outbreak_routes.py` | `_compute_ears_signals()` — floor enforcement, stable/noisy-baseline non-flagging, spike/zero-baseline flagging (`docs/DECISIONS.md` §26). |
| `test_phase53_security_hardening.py` | Scheduler and SMS gateway authorization, supervisor boundaries, and facility scoping. |
| `test_phase54_scale_hardening.py` | Server scale hardening without changing caller scoping or response contracts. |
| `test_jwt_verification.py`, `test_database_pool.py` | PyJWT verification paths and per-request authorization isolation with a shared HTTP transport. |
| `test_referral_routes.py`, `test_sbar.py`, `test_startup_contract.py` | Capacity conflict handling, deterministic handoff format, and required schema projections and RPC. |
| `test_voice_upload_bounds.py` | Bounded audio reads and guards before provider calls. |
| `test_protocol_answer.py` | `generate_protocol_answer()` — grounded/ungrounded contract, Groq fallback, gated synthetic-development Gemini, canned fallback, input sanitization (`docs/DECISIONS.md` §27). |

`conftest.py` sets fallback fake Supabase credentials (`setdefault` — a
real CI secret always wins) so the whole suite runs with zero network
access.

### Layer 3 — Full integration (`tests/test_e2e.py`)
```bash
cd backend && python tests/test_e2e.py
```
Needs a running `uvicorn` server and seeded Supabase test users (see
`Context/test_credentials.md`). Exercises real auth, real RLS, real
end-to-end request/response cycles. **Not** run in the unit-test CI job —
there's no live server available there. Run this locally before a release,
or in a dedicated staging-environment CI job if one gets added.

### Lint
```bash
cd backend && ruff check .
```
Zero-tolerance — CI fails on any finding.

## Frontend

### Online/offline parity (the non-negotiable guarantee)
Parity ownership now lives in `packages/clinical-core`, which is imported by
both `apps/web` and `apps/api`. The old hand-mirrored frontend parity scripts
were removed during the TypeScript migration; do not recreate them under
`apps/web`.

```bash
pnpm --filter @vitalnet/clinical-core test
```
The package tests replay the committed golden vectors through shared feature
engineering and tree evaluation, exercise the deterministic rules engine and
safety invariants, and run the CLI contract used by the Python training
pipeline. If clinical feature engineering, schema, rules, or tree evaluation
changes, this is the required first parity gate. Time-dependent behavior must
continue to use the repository’s documented reference instant (`docs/DECISIONS.md`
§12).

### Build
```bash
pnpm --filter @vitalnet/web run build
```
The Vercel monorepo build must build `@vitalnet/clinical-core` first when the
project Root Directory is `apps/web`; see `README.md` and
`docs/REPOSITORY_STATUS.md` for the workspace-aware deployment command.
Not "just a build" — it's the primary regression check for import errors,
bundle-size blowups (watch for a sudden jump in `dist/assets/*.js` sizes —
see CODEBASE_MAP.md §4's build-size notes), and PWA manifest/service-worker
generation issues.

### Playwright browser suite (`apps/web/tests/*.spec.js`)
```bash
cd apps/web && pnpm exec playwright test
```
The offline-flow tests drive login, consent capture, offline queueing,
reconnection, and sync. The suite can use the repository’s synthetic mock
backend for deterministic local/CI execution; any live Supabase or seeded-user
run must be explicitly authorized as preproduction testing. Never use real
patient data. Build `@vitalnet/clinical-core` first because its ignored `dist/`
output is imported by the web app.

### Accessibility scan (`tests/a11y.spec.js`)
```bash
cd apps/web && pnpm exec playwright test tests/a11y.spec.js
```
Runs `@axe-core/playwright`'s WCAG 2 A/AA ruleset against every role's main
screen. Unlike `offline.spec.js`, this one *is* wired into CI
(`a11y-frontend-pr`, PR-triggered) because it needs no live environment —
it uses `tests/helpers/mockBackend.js` to fake Supabase auth and the legacy
API via `page.route()` (the same mocked-auth technique documented above),
so it's safe to run on untrusted PR code with no secrets. See
`docs/ACCESSIBILITY.md` for what it's caught. Two of its tests wait a fixed
~1s before scanning to clear the login page's and intake form's CSS
entrance animations — Playwright's "visible" state doesn't wait for
`opacity: 1`, so scanning immediately catches elements mid-fade and axe
reports a false-positive contrast violation on the blended color; if you
add a new `animate-fade-up`/staggered-delay element to a scanned page and
this suite starts flaking, that's almost certainly why. It also needs
`packages/clinical-core` built first (`pnpm --filter @vitalnet/clinical-core
run build`) — `apps/web` imports its compiled `dist/`, which is gitignored
and only gets produced by an explicit build, not by `pnpm install
--ignore-scripts`; the CI job runs this as its own step since it's the only
PR-triggered job whose dev server actually needs the built package (
`build-frontend-pr` gets it for free as a side effect of its "clinical-core
tests" step's `pretest` hook).

### Ad hoc live-browser E2E in a sandbox with no direct internet access

Some agent sandboxes route outbound HTTPS through a policy proxy that
Chromium cannot use (confirmed: even a plain cross-origin navigation times
out, while server-side `httpx`/`curl` through the same proxy work fine —
see `docs/DECISIONS.md` §29). If you hit this while driving a real browser
against a live Supabase project:

1. Do a real login server-side (`POST {SUPABASE_URL}/auth/v1/token
   ?grant_type=password`) and a real profile fetch, via `httpx`/`curl` —
   these work because they go through the proxy correctly.
2. In Playwright, intercept exactly `**/auth/v1/token**` and
   `**/rest/v1/profiles**` with `page.route()` and fulfill them with that
   captured JSON. **Include explicit CORS response headers**
   (`Access-Control-Allow-Origin`/`-Methods`/`-Headers`) and handle the
   `OPTIONS` preflight — Chromium enforces CORS on `route.fulfill()`
   responses exactly like real ones; a preflight without them silently
   blocks the real request with no console error, which looks exactly
   like a hung backend and is easy to misdiagnose as one.
3. Leave every other route unmocked. Calls to your own backend (same-origin
   relative to the dev server's proxy config, or plain `localhost`) go
   over the real network — that's the part actually under test.
4. Abort `**/realtime/v1/**` (Supabase Realtime websockets) rather than
   let it hang; hooks using it are already designed to degrade without a
   live subscription.

This tests 100% of your own frontend/backend code paths for real; only the
third-party auth transport is faked, and it's faked with real captured
data, not fabricated data.

## apps/api (Supabase Edge Functions)

```bash
pnpm --filter @vitalnet/clinical-core build
cd apps/api/supabase/functions/api
deno check --frozen index.ts
deno test --frozen --allow-net --allow-env
deno lint .
deno fmt --check .
```
The Deno suite covers every `_shared/*.ts` module and route helper — auth (hybrid
JWT + JWKS), rate limiting, CSRF/device guard, scoping, the analytics
percentile math (had to match Python's round-half-to-even `round()` exactly),
team metrics, EARS outbreak signals, voice transcription fallback ordering,
idempotency, etc. All self-contained (mocked `fetch`/Supabase clients) — no
live Supabase project or secrets needed. Wired into CI via
`.github/workflows/api-edge-function.yml`'s `test` job (fmt/lint/typecheck
too), which runs on every PR/push touching `apps/api/**` or
`packages/clinical-core/**` — has since the Round 6 rebuild's Phase 3 (PR
#54). If you're adding a new `_shared/` module, add its test file under
`test/` following the existing pattern, and don't assume CI will remind you
if a route change breaks an untested one.

Not covered by this suite: `apps/api`'s deployed integration has not been
verified against the configured preproduction Supabase project. These tests
do not prove JWKS verification against that project's signing algorithm or
Deno's `web-push` npm compatibility. Those require a credentialed,
preproduction-only live smoke before expanding Edge routing. No production
traffic or patient submissions are authorized by a passing unit suite.
See [Edge staging acceptance](EDGE_STAGING_ACCEPTANCE.md) for the read-only
smoke command and the separate push delivery evidence still required.

`apps/web/src/api/base.js` currently routes `health`, `outbreak.signals`,
and `referrals.listFacilities` to Edge when `VITE_EDGE_API_BASE_URL` is set;
those entries fall back to FastAPI when it is empty. Every other mapped
endpoint targets FastAPI. The read-route configuration is not evidence of
live integration acceptance; see `docs/REPOSITORY_STATUS.md` for the gate.

An earlier deployment review found drift in phases 28–31 and recorded its
reconciliation in [decision §35](DECISIONS.md). The December preproduction
review covered a different project state and found missing referral
prerequisites. [Preproduction evidence](PREPRODUCTION_EVIDENCE.md)

## DB schema drift (`db-schema-drift.yml`)

`backend/supabase/schema_snapshot.sql` is a real capture of the live
project's `public` schema (via pg_catalog introspection — see its header),
not hand-written. Its header records `SNAPSHOT_BASELINE_PHASE` — the last
migration phase already folded into it. On any PR touching
the backend migrations, replay inputs, or the drift workflow itself,
`migration-replay` loads the snapshot into a disposable `postgres:16`
service container (after `backend/supabase/ci_stubs.sql` stubs the
Supabase-managed `auth` schema, the `authenticated`/`anon` PostgREST roles,
and two untracked helper functions — see that file's header), then applies
every tracked migration numbered higher than the baseline, in order. If a
new migration doesn't apply cleanly against the tracked baseline, this job
fails and says exactly which file broke.

The replay runs as a database owner. The phase 44 fingerprint call and the
final fingerprint query each receive a simulated service claim scoped to
their own connection. The restricted-role tests run in separate sessions.

The replay first requires zero rows from `workflow_preflight.sql` and then
runs functional, contract, and negative regression checks:

1. `backend/supabase/ci_rls_regression_check.sql` seeds synthetic profiles,
   facilities and cases, sets the authenticated role and simulates JWT claims
   to check row visibility, profile authority and aggregate access.
2. `backend/supabase/ci_referral_check.sql` reuses the fixtures. It checks the
   anonymous startup probe, duplicate rejection, the sending and receiving
   roles, immutable referral links, transition order and a 48-hour follow-up
   on the original case. It rolls back its changes.
3. `backend/supabase/ci_continuity_check.sql` verifies submitter column
   protection, clinician review preservation on SMS promotion, follow-up
   completion, and atomic DSR erasure (`fn_erase_case_pii`).
4. Anonymous `SELECT public.edge_contract_ready()` as `ROLE anon`, plus
   `tools/release/edge_preflight.sql` verifying phase 56–58 prerequisites,
   triggers, `SECURITY INVOKER` / `search_path`, and least-privilege grants.
5. `backend/tests/sql/pr*.sql` regression and negative contract checks
   (`pr192_escalation_trigger.sql`, `pr192_followup_preservation.sql`,
   `pr192_referral_dedup_and_insert_guard.sql`, `pr194_get_user_role_grant.sql`,
   `pr194_promotion_ownership.sql`, `pr194_edge_contract_negative.sql`,
   `pr193_edge_preflight_negative.sql`).

All replay checks run without live credentials. The separate weekly
`live-schema-fingerprint` job calls `fn_schema_fingerprint()` with the
configured Supabase secrets and compares the result with a reviewed
32-character lowercase hexadecimal fingerprint. Missing configuration,
HTTP errors, invalid responses or drift fail the job. Investigate mismatches
privately. The log omits response bodies and database policy definitions.
This fingerprint covers columns, constraints and policies. The replay and
startup checks separately verify the referral trigger and active-case index.
Run `bash backend/tests/sql/rehearse_workflow_recovery.sh` with PostgreSQL 16
tools in a non-root shell to replay the specific missing prerequisites
observed in staging. [Preproduction evidence](PREPRODUCTION_EVIDENCE.md#local-reconstruction-of-the-ten-gaps)

The baseline doesn't need to be bumped when you add a migration —
migrations just keep layering on top of it indefinitely. Only regenerate
`schema_snapshot.sql` (and bump `SNAPSHOT_BASELINE_PHASE`) if you want to
fold migrations in to keep the container-load step fast, or if you
discover further untracked live drift that needs recapturing the way §35
and §36 did.

## Root aggregate test command

From the repository root, `corepack pnpm test` runs workspace package tests,
the web offline/adversarial Node suite, and the training pipeline smoke test.
The latter requires Python dependencies from
`backend/requirements-train.txt`; the script builds clinical-core before
running. CI also runs it in the path-scoped `training-smoke.yml` workflow.

## What CI actually runs automatically

| Workflow | Checks |
|---|---|
| [CI](../.github/workflows/ci.yml) | PR action pins, protected paths, Python dependency manifests, and backend lint. Push and PR jobs run offline pytest, clinical-core and web unit tests, and the web build. The PR browser job covers accessibility, patient history, locale manifests, connectivity, referral capacity, and outbox recovery. |
| [Edge function](../.github/workflows/api-edge-function.yml) | Path-scoped Deno formatting, lint, frozen type check and tests. |
| [Deno dependency audit](../.github/workflows/deno-deps-audit.yml) | Frozen graph check and Deno dependency audit. |
| [Schema drift](../.github/workflows/db-schema-drift.yml) | Disposable replay on relevant PRs and a separate scheduled or manual live fingerprint comparison. |
| [Training smoke](../.github/workflows/training-smoke.yml) | Path-scoped synthetic training-pipeline checks. |

The December workspace verification and PR #178 hosted failures are
recorded separately. [Repository status](REPOSITORY_STATUS.md) ·
[Preproduction evidence](PREPRODUCTION_EVIDENCE.md)

## Adding a new test

- **A new safety/invariant property** (something that should hold for an
  entire category of inputs, not one example): add it to
  `test_classifier_safety.py` following its existing pattern — generate or
  enumerate the input space, assert the invariant over all of it.
- **A new route's authorization**: if it's under `/api/admin`, it's already
  covered generically by `test_admin_authz.py` — no new test needed unless
  you're adding a *different* authorization pattern (e.g. a new
  facility-scoping rule), in which case write a focused unit test mocking
  the relevant Supabase calls (see `test_bulk_user_import.py` for the
  `unittest.mock.patch` pattern used to test route logic without a live DB).
- **A new engineered ML feature**: add it to both `clinical_features.py`
  and `triageClassifier.js`, regenerate the golden vectors
  (`python scripts/export_golden_vectors.py`), and confirm both parity
  tests still pass. If it's time-dependent, extend the clock freeze (see
  above).
- **A new endpoint**: add it to `docs/API_REFERENCE.md` in the same change;
  a dedicated test is optional unless it introduces new authorization logic
  or a new invariant worth guarding generically.

Prefer real `pytest`-style `assert`-based tests for anything new — the
print-driven standalone-script pattern (`test_direct.py`, `test_e2e.py`)
predates the current pytest suite and is kept for its specific
fast-feedback/full-integration purposes, not as a template for new tests.
