# VitalNet — Security

VitalNet handles patient health information (PHI) for a vulnerable
population (rural patients, often without independent means to verify how
their data is handled) accessed by users on shared/low-end devices over
unreliable networks. This document is the security model overview:
what protects what, why, and what to do if you find a problem.

## Reporting a vulnerability

If you find a security issue, please report it privately rather than
opening a public GitHub issue — email the maintainer (or use GitHub's
private vulnerability reporting on this repository, if enabled) with:
what you found, how to reproduce it, and its potential impact. Please
allow a reasonable window to fix the issue before any public disclosure.
Do not test against production data or a live deployment you don't
control; use a local instance with synthetic test data.

If you're responding to an incident already in progress rather than
reporting a new finding, see `docs/INCIDENT_RESPONSE.md` for the runbook
(detection through post-incident review, including the DPDP breach-
notification hook).

## Security model overview

Defense in depth, not a single boundary. Each layer below is expected to
hold even if another layer fails:

```mermaid
graph LR
    A["Network edge"] --> B["CORS + CSRF/device guard"]
    B --> C["Rate limiting<br/>(verified JWT sub)"]
    C --> D["Auth: hybrid JWT verify<br/>+ profile role resolution"]
    D --> E["Pydantic bounded validation"]
    E --> F["require_role() dependency"]
    F --> G["Row-level authorization<br/>(_authorize_case_row_access)"]
    G --> H["Postgres RLS"]
    H --> I["PHI audit log"]
```

## Authentication and authorization

- **JWT verification** varies by runtime. FastAPI uses PyJWT for local HS256
  verification when enabled and can fall back to Supabase Auth. Its rate
  limiter verifies subjects with HS256 or cached project JWKS. Edge uses
  `jose` for supported local verification, including project JWKS, and keeps
  a bounded profile cache. See the [Edge staging acceptance gate](EDGE_STAGING_ACCEPTANCE.md)
  for the outstanding deployed verification.
- **Role and facility scope are never trusted from the JWT's own
  `user_metadata`** — they're re-resolved from the `profiles` table on
  every request (cached per-user in a bounded LRU cache with short TTL).
  A successful refresh picks up account and scope changes. FastAPI can
  reuse the last known profile on a transient lookup failure. Missing or
  unresolved profiles without a cached state fail closed.
- **`require_role(*roles)`** gates authenticated routes. Service-role
  queries bypass RLS, so handlers that use them enforce the route's own
  role and resource scope. For example, PHC admins can export or erase
  cases in their own facility and super admins may act across facilities.
  Supervisors have aggregate access and cannot directly read, export or
  erase clinical case rows.
- **Row-level authorization** on top of role checks: a `doctor` is scoped
  to their own `facility_id`, an `asha_worker` to their own submissions.
  Enforced both in application code (`_authorize_case_row_access()`, `_authorize_dsr_access()`)
  and by Postgres RLS — two independent layers, not one.
- **Shared-device offline storage** (`apps/web`): new outbox payloads use
  AES-256-GCM with a non-extractable, per-owner key persisted in the IndexedDB
  device keystore. The encrypted payload binds the owner and event IDs.
  The application scopes queue access to the current owner. Reloading can
  preserve work for the same owner. Device, browser-origin and session
  security remain relevant because the keystore lives on the device.

## Data protection

- **Row Level Security (RLS)** is enabled on every table with patient data.
  Policies are version-controlled in `backend/supabase/migrations/` — never
  edit them via the Supabase dashboard UI without immediately committing an
  equivalent migration.
- **Submitter column protection** (`protect_case_records_clinical_columns` trigger) prevents
  an ASHA worker or client from mutating clinical, vital, or patient identity fields after initial creation.
- **Append-only audit and review trails**: `case_reviews` is protected by database triggers
  rejecting `UPDATE` and `DELETE` operations.
- **PHI audit logging** (`app/core/audit.py::log_phi_access`) records every
  create/read/update/export of patient data (event type, user, role,
  resource, facility, IP parsed safely via `trusted_proxy_ips`, correlation id)
  to a structured logger and attempts a synchronous write to
  `phi_audit_log`. FastAPI's audit-log route denies PHC admins access to
  the system log.
  Patient free-text and vitals are never themselves logged — only coarse identifiers.
- **Consent capture** (`IntakeForm.consent_captured`) is enforced
  server-side, not just as a UI gate — a submission without explicit
  consent is rejected regardless of what the client sends.
- **Soft delete only**: `DELETE /api/security/cases/{id}` sets
  `deleted_at`; there is no hard-delete path for patient records via the
  API.

## Input validation and injection defenses

- Every request body is a bounded Pydantic model (`app/models/schemas.py`)
  — explicit min/max lengths, numeric ranges, and enums. Add a bound to any
  new field; an unbounded field is a defect, not a convenience.
  `symptoms` is allow-listed against a fixed vocabulary, not free text.
- Free-text fields are control-character-stripped server-side
  (`schemas.py`'s validators) and again before reaching the LLM prompt
  (`app/services/llm.py::_sanitize_field`) — resists both storage-layer
  smuggling and prompt injection.
- LLM patient summaries (`generate_patient_summary`) strictly interpolate curated
  tier-specific phrasings and pre-approved action items rather than concatenating
  untrusted free-text briefing fields (`docs/DECISIONS.md` §44).
- Validation errors are scrubbed before logging or returning to the client
  (`main.py::_scrub_validation_errors`) — Pydantic v2's error objects
  include the offending `input` value, which for this API is often patient
  PII; it's stripped before it ever reaches a log line or an HTTP response.
- The global exception handler never returns a raw traceback or exception
  text — `500`s return a fixed `{"detail": "Internal Server Error"}`,
  logged server-side only. The same discipline applies to the health-check
  endpoint's diagnostics path.

## Patient text and external processors

Set `EXTERNAL_PATIENT_TEXT_ENABLED=false` on **both** FastAPI and Edge to use
local briefings and patient summaries even when provider keys are present.
Restart services after changing settings. Gemini Developer API use is a
separate, stricter gate: it is disabled by default and may only be enabled
with `GEMINI_SYNTHETIC_DEV_ENABLED=true` when `ENVIRONMENT=development`, for
explicitly synthetic development data. The code forces Gemini off in
staging and production regardless of the flag or configured key. This gate
covers briefing fallback and protocol Q&A. Google's published Gemini API
terms prohibit clinical practice and medical-advice use; this development
exception is not authorization for real patient data or clinical use. Voice
transcription (Groq/Sarvam) is a separate data flow.

| Purpose | External recipient when enabled | Data required by the prompt |
|---|---|---|
| Clinical briefing | Groq; Gemini fallback only in opted-in synthetic development | Age, sex, allow-listed symptom codes, vital signs, triage tier, confidence, risk signal and structured prior-visit information |
| Patient summary | Groq | Language, urgency tier and fixed tier-specific explanation and actions |

Briefings exclude names, locations, calendar dates of prior visits, and
patient-entered narrative fields. The remaining data is still sensitive.
A fallback may disclose the same context to another processor. Before real
use, record the approved purpose, account, processing region, retention
period, deletion procedure and training-use terms for **each** provider.
Groq and Sarvam account-specific terms remain unverified; Gemini is
restricted by code to synthetic development because of its published use
restriction. Keep patient text local until the responsible organisation
approves processor terms and the applicable consent process. A local
fallback does not erase data already sent.

## Network and transport

- **CORS** is restricted to an explicit allow-list (`settings.
  allowed_origins`), not a wildcard.
- **CSRF + device guard** (`main.py::csrf_and_device_guard`) requires
  `X-CSRF-Token` and `X-Device-Id` on every mutating `/api/*` request when
  an `Authorization` header is present. The CSRF token is a shared
  constant, not a secret — the actual protection is that a browser only
  sends a custom header after a successful CORS preflight, which only
  succeeds from an allow-listed origin. See `docs/DECISIONS.md` §5 for why
  this is intentional and not "insecure because the value isn't random."
- **Security headers** on every response: `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control:
  no-store` (API responses carry PHI — never cached by any intermediary),
  `Permissions-Policy`, `Cross-Origin-Resource-Policy: same-site`,
  `Content-Security-Policy`, and `Strict-Transport-Security` outside local
  development.
- **Rate limiting** (`slowapi`) is keyed on the cryptographically *verified*
  JWT `sub` (via local HS256 or remote JWKS), not forgeable headers.
  Client IP extraction utilizes right-to-left `X-Forwarded-For` traversal with
  `trusted_proxy_ips` allowlisting. Storage is in-memory per-process by default;
  set `RATE_LIMIT_STORAGE_URI` (Redis) for horizontally-scaled deployments.
- **Response compression** (GZip) and **HSTS** are applied at the
  middleware layer; HSTS is skipped in local development so it doesn't
  break `http://localhost` workflows.

## Dependency management

- Every remote GitHub Action in `.github/workflows/` is pinned to a full commit SHA. The `action-pins` pull-request job runs `tools/ci/check_action_pins.py` and fails if a mutable tag, branch, or short SHA is introduced.
- The root `package.json` contains narrowly scoped pnpm overrides for the audited transitive versions of `brace-expansion`, `esbuild`, `fast-uri`, `nanoid`, and `postcss`; the committed lockfile is regenerated with the same pnpm major version used by CI. Remaining `pnpm audit` advisories on transitive dev/build packages (`glob`, `minimatch`, `terser`) are tracked via Dependabot until semver-safe upstream releases land.
- `.github/dependabot.yml` opens daily update PRs for pip/npm/GitHub
  Actions dependencies, targeting `dev`. The npm entry points at the repo
  root, so the single `pnpm-lock.yaml` there covers both `apps/web` and
  `packages/clinical-core`.
- `apps/api` (Deno/Hono) is monitored and audited weekly via `.github/workflows/deno-deps-audit.yml`.
- All third-party GitHub Actions are pinned to exact verified commit SHAs (`pnpm/action-setup`, `actions/checkout`, etc.).
- `scikit-learn` and `shap` are pinned to **exact** versions (not `>=`) —
  bumping either requires retraining and committing new model artifacts in
  the same change (see `AGENTS.md` and `backend/app/ml/README.md`).
- ML model loading performs SHA-256 content verification and optional HMAC deploy signature verification (`VITALNET_MODEL_SIGNING_KEY`).
- This checkout has no tracked CodeQL workflow (matching `CONTRIBUTING.md`); Python (`pip-audit`, `ruff`) and Deno (`deno audit --lock=deno.lock`, `deno lint`) security/dependency checks run in CI workflows, and GitHub Advanced Security / Dependabot settings are managed in repository settings. If GitHub's external default CodeQL setup flags a line, suppress reviewed/accepted findings with an inline `# codeql[query-id]` comment on the exact flagged line with a rationale comment — see `docs/DECISIONS.md` §13 (`lgtm[query-id]` is ignored).
- The frontend CycloneDX CLI used by the SBOM job is pinned to an exact package version rather than `latest`. The SBOM is retained as a build artifact and is not treated as clinical evidence.
- **Software Bill of Materials (SBOM):** the `sbom` CI job (push-only)
  generates a CycloneDX SBOM for both the backend (`cyclonedx-py
  requirements backend/requirements.txt`) and frontend
  (`@cyclonedx/cyclonedx-npm`), uploaded as a 90-day build artifact — supply-
  chain transparency and a machine-readable dependency inventory for
  correlating against a future CVE disclosure. It's a diagnostic artifact,
  not a merge gate: it only fails if the SBOM tooling itself breaks.

## Schema and request isolation

FastAPI opens a separate Supabase client per caller and shares the HTTP
transport for connection reuse. The caller's headers and cookies remain
request-local. Startup checks call metadata-only anonymous contract RPCs
(`workflow_contract_ready()`, `edge_contract_ready()`) without probing PHI
tables. The operator preflight (`tools/release/edge_preflight.sql`) checks the
broader schema, triggers, and least-privilege grants. See the
[preproduction evidence](PREPRODUCTION_EVIDENCE.md) for the live metadata
findings and the disposable recovery result.

## Data and artifact safety controls

- Offline queue migration is fail-closed for legacy rows without an owner identity. Such rows become aggregate-only `recovery_required` records and can never be submitted under a later worker's session.
- The web client exposes only aggregate counts for ownerless recovery rows. Authenticated workers receive explicit cleanup actions for legacy recovery rows and for their own pending rows older than seven days; neither cleanup runs automatically, and newer or other-worker rows are preserved.
- Candidate retraining verifies the SHA-256 of the frozen production model before comparing it with a candidate. A mismatch aborts the comparison, and candidate output is written to a separate artifact path.
- Externally sourced KTAS XLSX workbooks are parsed with `defusedxml` at the OpenXML boundary. This is evaluation-only tooling and is intentionally excluded from the production API dependency set.

## Known limitations (accepted, not oversights)

- **In-memory rate limiting by default** — resets on restart, not shared
  across horizontally-scaled instances unless `RATE_LIMIT_STORAGE_URI` is
  configured. Acceptable for a single-instance deployment; document this
  when scaling out.
- **CSRF token is a shared, non-random constant** — see above; the threat
  model this addresses is CORS misconfiguration, not token secrecy.
- **Committed test credentials** (`Context/test_credentials.md`,
  `backend/seed_user.py`) — placeholder/synthetic values only, explicitly
  banner-warned as never-for-production. Verify this remains true before
  ever pointing this codebase at a Supabase project that could become
  production.
- **Emergency SMS and attachments**. The SMS gateway route implements an
  authenticated ingress and limits facility assignment for user submissions.
  Carrier delivery and live gateway configuration need environment-specific
  acceptance. Attachments have a schema and erasure handling. Photo upload
  and storage remain outside the current implementation.

## Security testing history

`docs/security-audits/` contains a historical red-team audit trail (dated
folders) — a read-only historical record. Findings there reflect the state
of the code *at the time of that audit*.
- **2026-08 Recursive Security Audit** (`docs/security-audits/2026-08-recursive-audit/`):
  Comprehensive audit that identified 33 valid security, authorization, clinical safety,
  and supply chain findings. All 33 findings were systematically remediated across
  7 phases (`phase42`–`phase47` database migrations, PALS clinical safety overhaul,
  outbox AES-GCM encryption, JWKS verification, and GitHub Action SHA pinning).
  See `docs/DECISIONS.md` §44 for full architectural details.
