# @vitalnet/api

The Supabase Edge Function backend (Round 6 rebuild plan, Phase 3/4) — replaces the
FastAPI backend in `backend/app/` one endpoint tranche at a time, deployed as ONE edge
function (`api`) with a Hono router inside, per the official Supabase pattern (one
function per app, not one per route — avoids multiplying cold starts).

Runtime: Deno + Hono + [`jose`](https://github.com/panva/jose) for JWT/JWKS + the
`@supabase/supabase-js` client + `@vitalnet/clinical-core` (imported directly from
`packages/clinical-core/dist/`, Deno-native, no publish step) for the rules-first triage
engine + `web-push` (VAPID) for push notifications. No `package.json`/pnpm — Deno resolves
`npm:`/`jsr:` specifiers natively via `supabase/functions/api/deno.json`'s import map, and
is deployed with `supabase functions deploy`, not this repo's pnpm workspace tooling.

## Layout

```
supabase/functions/api/
  index.ts              # Hono app entrypoint — middleware wiring + route mounting
  deno.json              # import map (hono, jose, @supabase/supabase-js, zod, web-push, @vitalnet/clinical-core, @std/assert)
  _shared/
    config.ts            # Deno.env settings, mirrors backend/app/core/config.py's field names
    database.ts           # Supabase client factories (anon/user-scoped/admin) + extractBearerToken
    auth.ts               # hybrid JWT verification + profile resolution + requireRole()
    functionPrefix.ts     # strips /functions/v1/api BEFORE Hono routes (cannot be middleware — see its header)
    correlationId.ts      # X-Request-ID propagation
    securityHeaders.ts    # hardening headers
    csrfDeviceGuard.ts     # CSRF token + X-Device-Id guard on state-changing /api requests
    rateLimit.ts           # fn_rate_limit-backed rate limiting, applied per-route with the FastAPI budgets
    audit.ts               # logPhiAccess/getClientIp (phi_audit_log, service-role, best-effort)
    queryTimeout.ts        # per-query timeout + graceful-degradation helper for analytics
    cases.ts               # case row-authorization (3-way role check) + sanitization + risk-driver formatting (Phase 4)
    model.ts               # bundles the trained advisory tree model (_shared/models/*.json) for triage() (Phase 4)
    llm.ts                 # local and provider-backed briefing, patient summary, protocol Q&A
    prompts.ts              # static system-prompt text ported from backend/prompts + protocol_knowledge.md (Phase 4)
    voice.ts                # Groq Whisper -> Sarvam AI transcription fallback (Phase 4)
    webpush.ts               # VAPID web push send (via the "web-push" npm package) — FLAGGED, see its header (Phase 4)
    idempotency.ts            # unified-outbox X-Event-Id replay via client_events + fn_client_event_record (Phase 5)
  routes/                  # health, outbreak, supervisor, referral, metrics, protocol, analytics,
                            # cases, security, dsr, admin, push, voice (Phase 4)
  test/                    # deno test — see below
```

## Why this exists (vs. the FastAPI backend)

- **Cold starts**: a Render container idles down; an edge function's cold start is
  milliseconds, removing the `backend-keepalive.yml` workaround (Phase 6).
- **Signing-key support**. Edge uses `jose` for local HS256 and asymmetric JWT
  verification with the configured project's JWKS. FastAPI uses PyJWT for
  the HS256 hot path and can verify through Supabase Auth. Both resolve
  the profile separately from the token.
- **Rate limiting that survives a recycled isolate**: `slowapi`'s in-memory store
  doesn't persist across edge isolate instances. `fn_rate_limit` (a Postgres-backed
  token bucket, `backend/supabase/migrations/phase28_security_definer_fns.sql`) does.

## Current routing and preproduction status

`VITE_API_BACKEND=edge` routes the entire web app to the Edge candidate.
The Edge URL must point to `/functions/v1/api` on the configured Supabase
origin. Explicit `legacy` routes every request to FastAPI. With the mode
unset, the previous optional Edge reads remain available.

The December 2026 preproduction inspection listed no deployed Edge
function and reported ten missing or inactive database prerequisites.
Use the [preproduction evidence](../../docs/PREPRODUCTION_EVIDENCE.md)
and the [staging acceptance gate](../../docs/EDGE_STAGING_ACCEPTANCE.md)
for migration readiness, deployed authentication and push verification.

## Ported routes

**Tranche A** (read-mostly): middleware stack (CORS, security headers, correlation id,
CSRF/device guard, rate limiting, hybrid JWT auth with per-isolate profile caching),
`/api/health`, `GET /api/outbreak/signals` (EARS C1 aberration signals, ported to
`_shared/ears.ts` — calls `fn_outbreak_signal_counts` via `.rpc()`, facility-scoped via
`_shared/scoping.ts`), `GET /api/supervisor/team-metrics` (`_shared/teamMetrics.ts` —
calls `fn_team_metrics`), `GET /api/facilities` (referral target picker,
`_shared/facilities.ts` — calls `fn_open_case_counts`), `GET /api/referrals` (RLS-scoped
list, no RPC needed), `GET /api/metrics` (admin-only; `_shared/prometheus.ts` hand-formats
the Prometheus text exposition format), `GET /api/protocol/questions` (genuine Postgres
RLS, no RPC — `protocol_questions` carries no PHI), and all five `analytics` endpoints
(`GET /summary`, `/emergency-rate`, `/response-times`, `/ml-agreement`, `/export`).
`/summary` runs 5 queries concurrently with a per-query timeout and graceful degradation
(`_shared/queryTimeout.ts`). `/export` streams a CSV (`_shared/csv.ts`) and writes a PHI
audit log entry. The percentile/median math (`_shared/analyticsStats.ts`) required
matching Python's round-half-to-even `round()` exactly — `Math.round()` disagrees at exact
`.5` index boundaries (caught by a test, see that file's `pythonRound` comment).

**Write routes**

- `POST /api/submit` uses the frozen clinical-core hybrid runtime with the
  same bundled tree artifact as the offline PWA. The safety net and NEWS2
  floor retain their roles. The briefing retains the calculated tier.
- The rest of `cases.ts`: `GET /api/cases` (composite-keyset cursor pagination),
  `PATCH .../review`, `PATCH .../triage-override`, `PATCH .../outcome`, `GET .../mine`,
  `GET .../by-patient-key/:key`, `GET .../:id` (detail), `POST .../:id/patient-summary`.
- `routes/security.ts`: `DELETE /api/security/cases/:id` (soft-delete, `X-Device-Id`
  required).
- `routes/dsr.ts`: the DPDP Act 2023 data-subject-request lifecycle — export/erase/
  purge-expired, admin-mediated, anonymization via a redaction marker rather than hard
  delete.
- `routes/admin.ts`: user lifecycle, bulk onboarding, facility operations,
  stats and audit log. Some internal Edge handlers and the FastAPI PHC
  administration contract differ. Require route-by-route authorization
  parity before an administration cutover.
- `routes/push.ts` + `_shared/webpush.ts`: subscribe/unsubscribe/check-emergency-
  escalations, and the VAPID send itself via the `web-push` npm package (Deno npm compat)
  — **flagged as the highest-risk port**: no live network test coverage exists (by
  design, same posture as every other network-dependent piece in this suite); run a
  send-to-self integration test against a real push subscription before cutting this over.
- `routes/voice.ts` + `_shared/voice.ts`: multipart upload -> Groq Whisper (tried first)
  -> Sarvam AI (fallback only) via `fetch`, mirroring `app/services/voice.py`'s provider
  ordering exactly.
- `routes/protocol.ts` gained `POST /ask` and `PATCH /questions/:id/curate` (deferred from
  Tranche A since they needed `_shared/llm.ts::generateProtocolAnswer` to exist first) —
  deliberately isolated from the triage-briefing LLM call path (see `_shared/llm.ts`'s
  module header) so a protocol-assistant question can never be confused with, or
  influence, a triage decision.
- **Frontend cutover map** (`apps/web/src/api/base.js`): every Tranche B endpoint now has
  an `ENDPOINT_BACKEND` key (still `'legacy'` by default) and is wired into its calling
  domain module (`cases.js`, `admin.js`, `voice.js`, `protocol.js`, `push.js`,
  `stores/syncStore.js`'s `submitCase`/`processQueue`) via `apiBase()` — cutting any one
  endpoint over to the edge function is still a one-line flip, one-line rollback.
- **Referral writes**. The Edge implementation includes capacity updates,
  referral creation and status advances. Creation validates the observed
  capacity, requires explicit confirmation when full and produces a
  deterministic SBAR draft. Use database phases 55–56 for the active
  referral constraint, completion follow-up and workflow-readiness probe.
  The browser still sends these writes to FastAPI.

The legacy FastAPI backend stays deployable and authoritative until each endpoint is
individually cut over via the base-URL resolver map.

### Phase 5 — unified offline outbox + shared clinical-core integration

`apps/web` now imports `@vitalnet/clinical-core` directly (workspace dependency)
instead of maintaining four hand-mirrored clinical-logic files. The web app’s
`useLocalTriage` calls the shared `triage()` function in `hybrid` mode, matching
the currently live FastAPI backend’s model-primary contract. This keeps offline
previews compatible with the authoritative result produced when the queued case
syncs.

Edge and the offline PWA both use the shared hybrid evaluator. Rules-first
remains a research and clinical review track. The Edge process checks the
phase 58 database contract before handling API routes.

`utils/triageClassifier.js` survives only as a thin browser-specific model loader
(fetching `/models/*.json`). The former apps/web parity suites were removed
because shared clinical-core tests now own the schema, feature, tree-evaluator,
and rules-engine contracts.

`apps/web`'s offline submission queue is now a generic outbox (IndexedDB v5,
`lib/outbox.js`): `{ event_id, owner_id, type, payload, created_at, attempts, status, last_error }`.
Legacy v2 rows without an owner are migrated to aggregate-only `recovery_required`
records and can never be submitted under a later worker's session. The authenticated
worker can explicitly clear those records after review; the UI never renders their
payloads. Pending rows owned by the current worker that remain older than seven days
are surfaced for explicit review and purge, while newer rows and other workers' rows
are preserved.
New payloads use the owner's device-keystore encryption key. The
outbox also supports a consent-revocation tombstone for a submitted case.

`event_id` is the SAME uuid as `case_records.client_id` and the new `X-Event-Id` request
header — `_shared/idempotency.ts` (wired into `POST /api/submit` after `requireRole`)
reads `client_events` (via the caller's own RLS-scoped client — `client_events`' existing
SELECT policy already scopes a read to the caller's own events or admin) and, on a repeat
event_id, replays the STORED response instead of re-running the handler. This is a strict
efficiency improvement layered on top of Phase 4's `case_records.client_id`
upsert-with-ignore-duplicates (which still runs, as a second, DB-level safety net) — a
retried drain (flaky connectivity, an app restart mid-sync) no longer re-runs triage or
burns an LLM call for a case already recorded. Recording a response goes through
`fn_client_event_record` (`backend/supabase/migrations/phase31_client_event_record_fn.sql`,
a SECURITY DEFINER function — `client_events` has no INSERT policy by design, and this
function sets `submitted_by` from the caller's own JWT, never a client-supplied value) —
verified against a real local Postgres instance (RLS scoping, the unspoofable
`submitted_by`, and the `ON CONFLICT DO NOTHING` replay-not-overwrite behavior all
confirmed empirically, not just by inspection).

A permanently-failing (4xx) outbox event is dead-lettered (`status: 'dead'`) rather than
silently dropped — `OfflineBanner.jsx` surfaces dead letters with retry/discard actions,
satisfying the plan's "4xx→dead surfaced in the UI... not silently dropped" requirement.

The Edge rate limiter fails closed with HTTP 503 when its Postgres-backed store is
unavailable; continuing without the limiter would silently remove abuse protection.
Both rate limiting and PHI audit IP attribution ignore forwarding headers by default.
Set `TRUST_PROXY_HEADERS=true` only when the ingress is documented to overwrite those
headers before Hono receives them. The Edge Function remains non-production and must
pass its security and clinical release gates before cutover.

## External processors

`EXTERNAL_PATIENT_TEXT_ENABLED` defaults to `false` (privacy-by-default) for
local briefing and patient summary output. Set
`EXTERNAL_PATIENT_TEXT_ENABLED=true` only after explicit processor review and
approval. Voice transcription and protocol Q&A are separate paths. Gemini
requires `ENVIRONMENT=development` and `GEMINI_SYNTHETIC_DEV_ENABLED=true`
for explicitly synthetic development. See
[processor evidence](../../docs/PROCESSOR_EVIDENCE.md) for the terms and
outstanding account-specific review.

## Running locally

`@vitalnet/clinical-core` is imported via a relative path straight into its build output
(`../../../../../packages/clinical-core/dist/index.js` — see `deno.json`'s import map),
not a published package, and `dist/` is gitignored like any build artifact. **Build it
first**, or every route that touches triage (`routes/cases.ts`, `_shared/model.ts`) fails
to resolve:

```sh
pnpm --filter @vitalnet/clinical-core build
```

Then:

```sh
cd supabase/functions/api
SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_JWT_SECRET=... SUPABASE_SERVICE_ROLE_KEY=... \
  deno run --allow-net --allow-env index.ts
```

Or via the Supabase CLI once installed for local serving only:
`supabase functions serve api`. Do **not** deploy directly from `apps/api/`
with raw `supabase functions deploy` — it bypasses `package_edge.py` and digest
verification. All staging/production deployments must go through the isolated
deployment package (`apps/api/package_edge.py`) and the
`.github/workflows/api-edge-function.yml` workflow.

## Testing

```sh
cd supabase/functions/api
deno test --frozen --allow-net --allow-env
deno fmt --check .
deno lint .
deno check --frozen index.ts
```

Tests are network-independent (see `test/auth.test.ts`'s header for what's deliberately
NOT covered this way — the JWKS/ES256 path requires a live Supabase project). Middleware
is tested via Hono's `app.request()` in-memory contract-test pattern (`test/middleware.test.ts`),
not a real HTTP server.


## Deployment package

From the repository root, build clinical-core and run
`python3 apps/api/package_edge.py <new-output-directory>`. The isolated
package contains the function, dependency lock, and frozen clinical artifacts.
The manual workflow selects staging on `test` or production on `main` and
requires the full revision SHA. Review target project references, environment
credentials and staging evidence before dispatch. See the
[cutover runbook](../../docs/DEPLOYMENT_RUNBOOK.md#edge-backend-cutover).
