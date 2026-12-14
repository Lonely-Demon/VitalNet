# VitalNet Frontend

React 19 + Vite 8 + Tailwind CSS v4 PWA. No TypeScript (plain `.jsx`/`.js`).
For full project context, start at the repo root
[README.md](../../README.md) and [CODEBASE_MAP.md](../../CODEBASE_MAP.md) §4.

## Quick start

Use Node.js 24 and pnpm 9.15.9. Run these commands from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm --filter @vitalnet/clinical-core build
cp apps/web/.env.example apps/web/.env.local  # fill in Supabase URL/anon key + backend API URL
pnpm --filter @vitalnet/web dev
```
Visit http://localhost:5173.

## Layout

```
src/
├── main.jsx / i18n.js / App.jsx    Entry point, i18n init, role-based routing
├── locales/                        i18n translation source (en.json canonical;
│                                    hi/ta are placeholders — see locales/README.md)
├── store/authStore.jsx             Auth/session state
├── lib/                             Supabase client, unified offline outbox
│                                    (outbox.js) + its shared IndexedDB opener
│                                    (offlineDB.js), connectivity probe, Web
│                                    Push subscription helper, api.js barrel
├── stores/syncStore.js              Online/offline submit — a thin client over
│                                    lib/outbox.js (background sync drain loop)
├── api/                             Stateless per-domain fetch wrappers, incl.
│                                    base.js's per-endpoint edge-vs-legacy resolver
├── hooks/                           useLocalTriage, useDraftSave, useRealtimeCases,
│                                    useRealtimeReferrals, useVoiceInput
├── utils/triageClassifier.js       Offline model loading/warmup ONLY (fetches
│                                    /models/*.json) — the clinical logic itself
│                                    (rules, features, tree eval, contraindications)
│                                    is @vitalnet/clinical-core, not mirrored here
│                                    (see ../docs/DECISIONS.md §33)
├── pages/, panels/, components/     UI — role-specific panels are React.lazy()-loaded
public/
├── sw-push.js                       Web Push service-worker handlers
└── models/                          Offline triage model artifacts (tree JSON, ~1 MB) —
                                       the same artifact apps/api/.../_shared/models/ bundles
tests/                               Playwright E2E (offline.spec.js)
```

Full file-by-file detail: [CODEBASE_MAP.md](../../CODEBASE_MAP.md) §4.

## Common commands

```bash
pnpm --filter @vitalnet/web dev
pnpm --filter @vitalnet/web run build          # production build and import regression check
pnpm --filter @vitalnet/web preview             # preview a production build locally
pnpm --filter @vitalnet/web test:unit
pnpm --filter @vitalnet/web exec playwright install chromium
pnpm --filter @vitalnet/web exec playwright test
```

The browser suite’s offline-flow tests use the repository’s deterministic
synthetic mock backend. A live Supabase run is a separate preproduction
operation and must be explicitly authorized; never use real patient data.

## Triage logic lives in one place

`@vitalnet/clinical-core` (`packages/clinical-core`, a pnpm workspace
dependency resolved via `workspace:*`) is the single source of clinical
truth: the deterministic rules engine, 43-feature engineering, the offline
tree evaluator, contraindication checks, and the `IntakeForm` Zod schema.
The browser and the Edge submission handler both use the shared hybrid
triage path. Changes to backend routing leave the clinical mode unchanged.
The queued payload stores the submitted inputs. The server assigns the
persisted tier after sync. When the offline tree bundle cannot load, the
browser still checks deterministic overrides and otherwise displays
pending triage. See [clinical review](../../docs/CLINICAL_REVIEW.md) for
the separate rules-first approval process.

`utils/triageClassifier.js` itself owns only what's genuinely
browser-specific: fetching + caching `/models/triage_trees.json` and
`/models/features_config.json`.

This replaced four previously hand-mirrored files (`clinicalRules.js`,
`triageClassifier.js`'s own `buildFeatureMap`, `treeEvaluator.js`,
`validation.js`, `patientKey.js`) and the four apps/web-side parity test
suites that existed solely to catch drift between the JS mirror and the
Python original — see `packages/clinical-core/README.md` and
`../docs/DECISIONS.md` §33 for the full migration rationale and
conformance evidence. Clinical-rule changes now happen in
`packages/clinical-core/src/` and are verified with
`pnpm --filter @vitalnet/clinical-core test`, not an apps/web script.

## Offline: the unified outbox

The IndexedDB outbox drains `case.submit` and `case.revoke_consent`
events under a signed-in session. New payloads use owner-bound AES-GCM, and
sync reads queue metadata before decrypting actionable entries. The queue
uses a shared in-tab drain promise and browser Web Locks where available.
It backs off on HTTP 429 and retains transient failures for retry.
Permanent failures appear in the offline banner for review, retry or discard.
Case submission uses the same UUID for the event ID, `client_id` and
`X-Event-Id` header.

The intake form restores drafts for the current owner and reconciles
local visit history with a submitted case. The history cache can flag
recent deterioration offline. See the [offline delivery measurements](../../docs/SLO.md)
for the scope of the synthetic browser exercise.

## API routing and referrals

Vite resolves backend routing at build time. Rebuild the PWA after changing
the mode, then verify the updated client has activated on each test device.

| `VITE_API_BACKEND` | Routing |
|---|---|
| unset | FastAPI by default. With an Edge URL configured, health, outbreak signals and the facility list use Edge. |
| `legacy` | All calls go to `VITE_API_BASE_URL`, even if an Edge URL exists. |
| `edge` | All calls go to `VITE_EDGE_API_BASE_URL`, including queued submissions, consent revocations, referrals, voice and push. |

For Edge, set the function URL to `https://<project>.supabase.co/functions/v1/api`
on the same origin as `VITE_SUPABASE_URL`. The client appends the API route,
so the public health path is `/functions/v1/api/api/health`. Vite rejects
mismatched projects and invalid explicit modes. HTTP is allowed for local
loopback development. Review [staging acceptance](../../docs/EDGE_STAGING_ACCEPTANCE.md)
before rollout. The legacy mode provides a build-time rollback while the
FastAPI service and database remain compatible.

If facility capacity changed since selection, the referral UI refreshes
the status and prompts the clinician to confirm the current choice.
A full destination requires explicit confirmation. See the
[referral API contract](../../docs/API_REFERENCE.md).

## Deployment

The repository-root `vercel.json` contains the monorepo build/output settings,
while `apps/web/vercel.json` contains the SPA rewrite used when the Vercel
project Root Directory is `apps/web`. For the separate `vital-net` Vercel
project, Root Directory must be `apps/web`; its project-level Build Command
must build `@vitalnet/clinical-core` before this package. See
[Repository status](../../docs/REPOSITORY_STATUS.md) and the root README for the exact command and
for the distinction between Preview/Pre-Production and Production.

### Example Edge-only build environment

```dotenv
VITE_SUPABASE_URL=https://your-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your_public_anon_key
VITE_API_BACKEND=edge
VITE_EDGE_API_BASE_URL=https://your-ref.supabase.co/functions/v1/api
```

Rebuild after changing the target. Keep provider keys, the service role key,
`GEMINI_SYNTHETIC_DEV_ENABLED` and `EXTERNAL_PATIENT_TEXT_ENABLED` on the servers.
