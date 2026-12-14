# VitalNet — API Reference

This reference follows the FastAPI routes in `backend/app/api/routes/` and
the health route in `backend/app/main.py`. The browser can optionally send
health, outbreak signals and the referral facility picker to Edge. See the
[Edge service README](../apps/api/README.md) for routing and acceptance status.

For architecture/data-flow context, see `CODEBASE_MAP.md`. For the *why*
behind auth/rate-limit/CSRF design choices, see `docs/DECISIONS.md`.

---

## Conventions that apply to (almost) every endpoint

**Base URL**: `VITE_API_BASE_URL` (frontend) / wherever `uvicorn app.main:app`
is running. All paths below are relative to that.

**Auth header**: `Authorization: Bearer <supabase-jwt>` — a Supabase Auth
session access token. FastAPI uses PyJWT for local HS256 verification when
enabled and falls back to Supabase Auth. Its rate-limit identity verifier
also uses cached JWKS for asymmetric tokens. Role and facility come from
`profiles`, with a bounded cache and a default 300-second refresh interval.
See [Security](SECURITY.md#authentication-and-authorization) for the two
runtimes' verification paths.

**CSRF + device headers** (required on every `POST`/`PUT`/`PATCH`/`DELETE`
under `/api/*` that also carries an `Authorization` header — enforced by
`main.py::csrf_and_device_guard`):
- `X-CSRF-Token: <settings.csrf_token>` — a shared, non-secret string (the
  protection is the CORS preflight a custom header forces, not the value's
  secrecy). Must match the backend's `CSRF_TOKEN` env var exactly.
- `X-Device-Id: <any stable per-browser string>` — just needs to be
  present; used for future abuse/anomaly detection, not itself a security
  boundary.
- Missing/wrong → `403` (CSRF) or `400` (missing device id) before the route
  handler even runs.

**Rate limiting**: per-endpoint, keyed on the cryptographically **verified**
JWT `sub` (never a forgeable claim) via `slowapi`. Exceeding the limit
returns `429`. Limits are noted per-endpoint below. Storage is in-memory by
default; set `RATE_LIMIT_STORAGE_URI` (e.g. a `redis://` URL) for
multi-instance deployments so the limit is shared across processes.

**Error shape**: every error is JSON `{"detail": ...}` —a string for most
`HTTPException`s, or a list of scrubbed Pydantic validation-error dicts
(with `input`/`url`/`ctx` stripped — those can carry patient PII, see
`main.py::_scrub_validation_errors`) for `422`s. The global exception
handler never returns a raw traceback (`500` → `{"detail": "Internal Server
Error"}`, logged server-side only).

**Standard response headers** on everything: `X-Content-Type-Options:
nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`Cache-Control: no-store` (API responses carry PHI — never cached),
`Permissions-Policy`, `Cross-Origin-Resource-Policy: same-site`,
`Content-Security-Policy`, `X-Request-ID` (echoes or generates a
correlation id), `Strict-Transport-Security` (non-development only).

**Role scoping** depends on the route and its database policies. Case and
data-subject routes distinguish PHC `admin` from `super_admin` where
indicated below. Doctors are facility-scoped and ASHA workers are
submitter-scoped for patient-level case access. Supervisors can view
authorized aggregate reports and manage PHC admins. Patient-level case
routes exclude supervisors.

---

## Cases (`app/api/routes/cases.py`)

### `POST /api/submit`
Submit a new patient case. Runs the ML classifier (safety-net → trained
model → NEWS2 floor) and the LLM briefing generator, then upserts.
- **Auth**: `asha_worker`, `admin`. **Rate limit**: 20/min.
- **Body**: `IntakeForm` — see `app/models/schemas.py`:
  - `patient_name` (1-100 chars), `patient_age` (0-120), `patient_sex`
    (`male`/`female`/`other`), `chief_complaint` (1-200), `complaint_duration`
    (1-50), `location` (1-200) — all required.
  - `bp_systolic` (30-300), `bp_diastolic` (10-200, must be < systolic if
    both given), `spo2` (50-100), `heart_rate` (10-250), `temperature`
    (25.0-45.0°C) — all optional.
  - `age_months` (0-23) is optional and valid only when `patient_age` is under
    2 years. `muac_mm` (50-300) is optional and valid only for children under
    5 years. Both are additive governance-gated capture fields and are not
    consumed by the frozen production triage path.
  - `paediatric_advisory` is persisted as versioned metadata with a
    default-off gate; when enabled for a research-only study it remains an
    advisory requiring qualified clinical interpretation and never changes
    `triage_level` or `needs_review`.
  - `is_pregnant` (bool, optional) — structured pregnancy flag; gates the
    preeclampsia-specific safety-net rule (docs/DECISIONS.md §30). Distinct
    from the free-text pregnancy keyword match `clinical_features.py`
    already does for the ML model's own features.
  - `symptoms: string[]` — must be a subset of `ALLOWED_SYMPTOMS` (an
    allow-list of ~12 stable ids, e.g. `chest_pain`, `high_fever`), max 20.
  - `observations`, `known_conditions`, `current_medications` — optional
    free text, control characters stripped server-side.
  - `client_id` (UUID, optional) — idempotency key for offline-queue
    retries; resubmitting the same `client_id` upserts the same row instead
    of creating a duplicate.
  - `client_submitted_at`, `created_offline` — offline-sync metadata.
  - `human_review_requested` (bool) + `human_review_reason` (required if
    the former is true) — lets the submitter flag a case for review
    independent of the ML tier.
  - `consent_captured` (bool, **must be true or the request is rejected**),
    `consent_captured_at`.
  - `patient_key` (optional, format `XXXX-XXXX`, unambiguous alphabet
    excluding 0/O/1/I/L) — opaque patient continuity key, generated client-side (`apps/web/src/utils/patientKey.js`); see `GET
    /api/cases/by-patient-key/{key}` below.
- **Response `200`**: the created/existing `case_records` row (includes
  `triage_level`, `triage_confidence`, `risk_driver`, `id`, `created_at`,
  `facility_id`, `created_offline`, `contraindication_flags` — a possibly-
  empty array of deterministic keyword-matched flags, see
  `app/ml/contraindications.py`; any flag forces `needs_review`;
  `deterioration_alert` + `deterioration_visit_count` — set when this
  `patient_key` has had 2+ URGENT/EMERGENCY visits, this one included,
  within a trailing 7-day window, also forcing `needs_review` — see
  `docs/DECISIONS.md` §22).
- **Side effect**: if the result is EMERGENCY, fires a Web Push notification
  to the facility's subscribed doctors as a background task (never adds
  latency to this response).

### `GET /api/cases`
Doctor dashboard feed — cursor-paginated, sorted EMERGENCY→URGENT→ROUTINE,
then cases with `needs_review=true` before unflagged cases within each tier,
then newest-first and ID-descending as stable tie-breakers.
- **Auth**: `doctor` and `admin` (assigned facility required, `400` when
  absent), `super_admin` (global). **Rate limit**: 60/min.
- **Query params**: `before_time`, `before_priority` (0/1/2),
  `before_needs_review` (`true`/`false`), `before_id` (composite keyset cursor
  from the previous page), `limit` (default 25, capped 100). The review
  component is optional for one-release compatibility with older clients.
- **Response `200`**: `{ cases: [...], hasMore, nextCursor,
  nextTriagePriority, nextNeedsReview, nextId }`.

### `PATCH /api/cases/{case_id}/review`
Mark a case reviewed.
- **Auth**: `doctor` and `admin` (own facility), `super_admin`. **Rate limit**: 60/min.
- **Response `200`**: `{ status: "reviewed", case_id, reviewed_by }`.

### `PATCH /api/cases/{case_id}/triage-override`
Records a clinician's tier override and the required reason. Any future
use of these records for evaluation or training must follow the
[evaluation boundary](EVALUATION_DATA_BOUNDARY.md).
- **Auth**: `doctor` and `admin` (own facility), `super_admin`. **Rate limit**: 30/min.
- **Body**: `TriageOverride` — `overridden_triage`
  (`ROUTINE`/`URGENT`/`EMERGENCY`), `override_reason` (1-500 chars).
- **Response `200`**: `{ status: "overridden", case_id, overridden_triage, overridden_by }`.

### `PATCH /api/cases/{case_id}/outcome`
Record what actually happened to the patient — the other real-label source.
Immutable: each call **inserts** a new `case_outcomes` row (corrections are
new rows, not edits).
- **Auth**: `doctor` and `admin` (own facility), `super_admin`. **Rate limit**: 30/min.
- **Body**: `CaseOutcomeInput` — `actual_severity`
  (`ROUTINE`/`URGENT`/`EMERGENCY`), `patient_disposition`
  (`treated_discharged`/`admitted`/`referred_higher_facility`/`deceased`/`unknown`),
  `outcome_notes` (optional, ≤1000 chars).
- **Response `200`**: the created `case_outcomes` row.

### `GET /api/cases/mine`
ASHA worker's own submission history — cursor-paginated, reduced column set
(no full `briefing` JSONB — that's doctor-facing only).
- **Auth**: `asha_worker` (own submissions only), `admin`. **Rate limit**: 60/min.
- **Query params**: `before`, `before_id`, `limit` (default 25, capped 100).
- **Response `200`**: `{ cases: [...], hasMore, nextCursor, nextId }`.

### `GET /api/cases/by-patient-key/{patient_key}`
Looks up prior visits sharing a patient continuity key, newest first — lets
a worker recognize a returning patient (`docs/DECISIONS.md` §21).
- **Auth**: `asha_worker` (own submissions via RLS), `doctor` and `admin`
  (assigned facility required), `super_admin` (global). **Rate limit**: 60/min.
- **Path param**: `patient_key` — must match `XXXX-XXXX`; `400` if not.
- **Response `200`**: `{ cases: [...] }` — up to 50 rows, reduced column set
  (`id`, `chief_complaint`, `triage_level`, `created_at`, `reviewed_at`,
  `patient_age`, `patient_sex`, `facility_id`, `bp_systolic`,
  `bp_diastolic`, `spo2`, `heart_rate`, `temperature`; no `briefing` JSONB,
  observations, medications, or unrelated free text). The five vital fields
  are included only to support display-only returning-patient trends.

### `GET /api/cases/followups/due` — 60/min

Lists non-deleted cases with a required, incomplete follow-up, ordered by
`follow_up_due_at`. Accepts optional `due_before` (ISO timestamp),
`facility_id` (subject to caller scoping and RLS), and `limit` (default 50,
bounded 1–100). Returns `{ cases, count }`. Roles are `asha_worker`,
`doctor`, `admin` and `super_admin`.

### `POST /api/cases/{case_id}/followup-complete` — 30/min

Records `follow_up_completed_at` and clears `follow_up_required` on the
case. ASHA workers may act on their own submissions, doctors and PHC
admins on their own facility's cases, and super admins across facilities.
Returns `{ status: "followup_completed", case_id, follow_up_completed_at }`.

### `GET /api/cases/{case_id}`
Full case detail (including the `briefing` JSONB) after row-level
authorization.
- **Auth**: `asha_worker` (own case), `doctor` and `admin` (own facility),
  `super_admin` (global).
  **Rate limit**: 60/min.
- **Response `200`**: the full `case_records` row. `404` if not found/deleted.

### `POST /api/cases/{case_id}/patient-summary` — 20/min
On-demand, patient-facing plain-language restatement of an already-decided
triage/briefing — never re-derives the triage itself
(`app/services/llm.py::generate_patient_summary`). Not persisted; computed
fresh on each call.
- **Auth**: `asha_worker` (own case), `doctor` and `admin` (own facility),
  `super_admin` (global).
- **Query param**: `language` (`en`/`hi`/`ta`, default `en`).
- **Response `200`**: `{ summary: str, generated: bool }`. `generated: false`
  means a safe canned fallback was used (no LLM configured, or the call
  failed) — the endpoint never errors out over this, it degrades instead.

---

## Admin (`app/api/routes/admin_routes.py`, prefix `/api/admin`)

These management routes require `admin`. They use the service-role client,
so route-level target and facility checks apply alongside the role guard.
See [Data-subject requests](#data-subject-requests-appapiroutesdsr_routespy-prefix-apiadmincases)
for the separate clinical-record administration routes.

### `GET /users` — 60/min
Paginated list of ASHA workers and doctors at the caller's PHC. Accepts
`page` and `limit` (maximum 200).

### `POST /users` — 10/min
Creates an ASHA worker or doctor at the caller's PHC. The body accepts
`email`, `password` (12–128 characters, with uppercase, lowercase, digit and
symbol), `full_name`, `role`, optional `facility_id` matching the caller's
facility, and optional `asha_id`. Auth provisioning is rolled back if
creating the profile fails.

### `POST /users/bulk` — 3/min
Accepts `{ users: CreateUserRequest[] }` (1–100 rows), with the same staff
and facility scope as single-user creation. Returns per-row results and
`succeeded` / `failed` counts.

### `PATCH /users/{user_id}` — 30/min
Supports `full_name`, `is_active` and `asha_id` for an ASHA worker. The
caller can update local staff only. Role changes, self-management and
cross-facility reassignment are rejected.

### `DELETE /users/{user_id}` — 30/min
Sets an eligible local staff profile inactive while preserving the
account and its cases.

### `POST /users/{user_id}/reactivate` — 30/min
Reactivates local staff if their facility is active.

### `GET /facilities` — 60/min
Returns the caller's PHC record.

### Restricted governance routes
FastAPI returns `403` to PHC admins for `POST /facilities`,
`PATCH /facilities/{facility_id}/toggle`, `GET /stats` and
`GET /audit-log`.

---

## Analytics (`app/api/routes/analytics_routes.py`, prefix `/api/analytics`)

Analytics routes admit `doctor`, `admin`, `supervisor` and `super_admin`.
Doctors and PHC admins are pinned to their assigned facility. Supervisors
and super admins can scope aggregate queries across facilities. The CSV
route queries through the caller's RLS policy. The supervisor role has
aggregate access and no patient-level case rows under that policy.
Summary query failures can set `_degraded: true`.

### `GET /summary` — 60/min
Total cases, triage distribution, last-7-days daily volume, reviewed/
unreviewed counts, top-5 ASHA submitters (last 30 days).

### `GET /emergency-rate` — 60/min
EMERGENCY rate over the last 30 days, grouped by ISO week.

### `GET /response-times` — 60/min
Per-tier median/p90 review latency (last 30 days) + an overdue count
(EMERGENCY >15min, URGENT >2h, ROUTINE >24h, still unreviewed).

### `GET /ml-agreement` — 60/min
% of recorded `case_outcomes` where `actual_severity` matches the original
ML `triage_level`, overall and per-tier — the signal for "is it time to
retrain" (see `docs/DECISIONS.md` §Retraining loop).

### `GET /export` — 10/min
Streams a CSV of case records for a date range.
- **Query params** (required): `date_from`, `date_to` (ISO 8601; range
  capped at 366 days).
- **Response**: `text/csv`, `Content-Disposition: attachment`. Columns:
  `id, created_at, reviewed_at, triage_level, triage_confidence,
  overridden_triage, override_reason, risk_driver, chief_complaint,
  patient_age, patient_sex, patient_location, facility_id, submitted_by,
  reviewed_by, needs_review, triage_model_version`.
- Every export is PHI-audit-logged (bulk egress) with the row count and
  date range.

---

## Supervisor (`app/api/routes/supervisor_routes.py`, prefix `/api/supervisor`)

The route admits supervisors and PHC admins. It calls the
`fn_team_metrics` RPC under the caller's identity and returns aggregate
workforce metrics.
### `GET /team-metrics` — 60/min
Per-ASHA-worker aggregate metrics over a trailing window: submission count,
`needs_review` rate, contraindication-flag rate, deterioration-alert rate,
and triage-tier distribution.
- **Query params**: `days` (default 30, 1–366), `facility_id` (optional —
  `supervisor` defaults to organisation-wide but may pass `facility_id` to narrow to a specific PHC;
  `admin` is strictly pinned to their resolved own facility).
- **Scope**: `supervisor` is organisation-wide by default, or narrows via `facility_id`;
  `admin` (PHC Administrator) is restricted to their own facility.
- **Response**: `{ facility_id, window_days, worker_count, workers: [{
  user_id, full_name, submission_count, needs_review_count,
  needs_review_rate, contraindication_flag_count,
  contraindication_flag_rate, deterioration_alert_count,
  deterioration_alert_rate, tier_distribution: { ROUTINE, URGENT, EMERGENCY }
  }] }`, sorted by `submission_count` descending.

### PHC admin management

Routes under `/api/supervisor/management` require `supervisor` and act on
PHC admin accounts. The patient-record APIs use separate authorization.

| Route | Limit | Operation |
|---|---:|---|
| `GET /admins` | 60/min | Paginated list, with `page` and `limit` |
| `POST /admins` | 10/min | Create a PHC admin at an active facility |
| `PATCH /admins/{user_id}` | 30/min | Update name, assigned facility or active state |
| `POST /admins/{user_id}/deactivate` or `DELETE /admins/{user_id}` | 30/min | Deactivate the account |
| `POST /admins/{user_id}/reactivate` | 30/min | Reactivate after checking the facility is active |

---

## Outbreak signals (`app/api/routes/outbreak_routes.py`, prefix `/api/outbreak`)

`require_role('doctor', 'supervisor', 'admin')`. Implements the CDC Early
Aberration Reporting System (EARS) C1 method (`docs/DECISIONS.md` §26) over
`case_records.symptoms` (the allow-listed symptom IDs, not free-text
`chief_complaint`). Informational only — surfaced for a human to review, not
an automated alert or a validated public-health surveillance system. Uses
`supabase_admin` for exactly one aggregate query, the same narrow exception
as §20/§22/§25.

### `GET /signals` — 60/min
Today's aberration signals: `(facility, symptom)` pairs whose case count
today exceeds the 7-day trailing baseline mean + 3 standard deviations, with
a minimum floor of 3 cases before a day is even eligible to be flagged.
- **Query params**: `facility_id` (optional — `supervisor` defaults to organisation-wide
  but may pass `facility_id` to narrow to a specific PHC; `doctor` and `admin` are
  strictly pinned to their resolved own facility).
- **Scope**: `supervisor` is organisation-wide by default, or narrows via `facility_id`;
  `doctor` and `admin` (PHC Administrator) are restricted to their own facility.
- **Response**: `{ facility_id, date, baseline_days, signal_count, signals:
  [{ facility_id, symptom, today_count, baseline_mean, baseline_stddev,
  threshold }] }`, sorted by `today_count` descending.

---

## Protocol assistant (`app/api/routes/protocol_routes.py`, prefix `/api/protocol`)

A grounded, non-clinical guideline lookup assistant (`docs/DECISIONS.md` §27, §40),
informed by ASHABot's own published design (Khushi Baby + Microsoft Research
India, CHI 2025). Structurally separate from the triage pipeline: the LLM
call (`app/services/llm.py::generate_protocol_answer`) never takes patient
vitals/symptoms as input and refuses patient-specific questions. The protocol-question routes use caller-scoped Postgres RLS. Submit
general guideline questions and keep patient identifiers and histories
out of this flow.

### `POST /ask` — 20/min — `asha_worker`, `doctor`, `supervisor`, `admin`
Asks a general protocol/guideline question, answered against a small curated
reference document (ANC schedule, immunisation schedule, danger signs,
referral criteria) stuffed directly into the LLM's system prompt.
- **Body**: `{ question_text (1-500 chars), language: "en"|"hi"|"ta" }`.
- Requires the caller to have a resolved `facility_id` unless the caller is a
  `supervisor` (an unassigned supervisor persists `facility_id = null`, representing
  an organisation-wide general question; 400 for other roles missing a facility).
- **Response**: the created row — `{ id, asked_by, facility_id,
  question_text, language, llm_answer_text, llm_grounded, status, ... }`.
  `status` is `"answered"` when the LLM found it in the reference material,
  or `"pending_curation"` when it didn't (never fabricated) and the
  question needs a human answer.

### `GET /questions` — 60/min — `asha_worker`, `doctor`, `supervisor`, `admin`
Lists protocol questions visible to the caller — the shared, growing
FAQ. RLS is the real access boundary (facility-wide for local roles:
`asha_worker`, `doctor`, `admin`; global across all facilities and unassigned
questions for `supervisor`); `status`/`facility_id` query params only narrow
the result, they don't grant access.

### `PATCH /questions/{question_id}/curate` — 30/min — `doctor`, `supervisor`, `admin`
Records a human curator's answer for a `pending_curation` question —
asynchronous curation, not ASHABot's synchronous multi-reviewer consensus
(that mechanism's own published data showed it averaged ~60h, too slow to
be useful). Sets `status` to `"curated"`. Doctors and PHC Admins curate their
own facility's questions; Supervisors curate organisation-wide (including
global questions).
- **Body**: `{ curator_answer_text (1-2000 chars) }`.

---

## Push notifications (`app/api/routes/push_routes.py`, prefix `/api/push`)

Returns `503` on the subscribe endpoint if `VAPID_PUBLIC_KEY`/
`VAPID_PRIVATE_KEY` aren't configured — Realtime-while-open remains the
primary channel regardless.

### `POST /subscribe` — 10/min — `doctor`, `admin`
**Body** (`PushSubscriptionInput`): `endpoint` (≤2000 chars), `p256dh_key`,
`auth_key` (≤500 chars each) — the three fields from a browser
`PushSubscription.toJSON()`.

### `DELETE /subscribe` — 10/min — `doctor`, `admin`
**Query param**: `endpoint`. Removes the caller's own subscription for that endpoint.

### `POST /check-emergency-escalations` — 6/min — `admin`, `supervisor`, `super_admin`
Idempotent, meant to be invoked on a schedule by an **external** scheduler
(cron / Supabase `pg_cron` / a Railway cron add-on — there is no in-process
scheduler in this backend). Requires `X-Internal-Scheduler-Token` header matching
`INTERNAL_SCHEDULER_TOKEN` (`503` if token is unconfigured, `403` if invalid).
The scan is facility-scoped for PHC admins and global for supervisors
and super admins. The response contains counts only.
Re-alerts a facility's doctors for any EMERGENCY case still unreviewed past 15 minutes,
tracking `last_escalated_at` so a case is escalated at most once per threshold window.
**Response**: `{ checked, escalated }`.

---

## Referrals (`app/api/routes/referral_routes.py`)

### `GET /api/facilities` — 60/min — `doctor`, `admin`
Lists active referral destinations and excludes the caller's own facility.
Returns self-reported `capacity_status` and aggregate `open_case_count`.
The list ranks recognized facility tiers first, then same district,
capacity, ascending open-case count and name. Ranking leaves the caller
free to select an eligible destination.

### `PATCH /api/facilities/{facility_id}/capacity` — 30/min — `doctor` (own facility only), `admin`
**Body**: `{ capacity_status }` — one of `available`/`limited`/`full`.
Self-reported, not derived from a real bed-management system
(`docs/DECISIONS.md` §19). A doctor may only update their own facility;
admin may update any. `403` otherwise.

### `POST /api/cases/{case_id}/refer` — 20/min — `doctor` (own facility), `admin`
**Body** (`CreateReferralRequest`): `receiving_facility_id`, `reason`
(1-1000 chars), `urgency` (`ROUTINE`/`URGENT`/`EMERGENCY`), optional
`capacity_status_seen` (`available`/`limited`/`full`) and
`confirm_full_capacity` (boolean, defaults false). Referral remains possible
to a facility reporting `full`, but only when the caller explicitly confirms
after seeing that status (`capacity_status_seen: "full"`,
`confirm_full_capacity: true`). A `409` is returned when a facility is full
without that confirmation or when its capacity changed since the picker was
loaded; refresh the facility list and confirm again. The check is repeated
at creation time to handle stale picker data. Capacity remains self-reported,
not a bed-management or availability guarantee. `400` if referring a case to
its own facility. The response includes a deterministic,
versioned `sbar_draft` and `sbar_version` generated from recorded case and
referral fields. The draft is a communication aid, not a diagnosis or
autonomous recommendation; the clinician must review it before sending.
SBAR formatter version `sbar.v2` preserves a complete blood-pressure pair as
`BP systolic/diastolic mmHg`; when only one component is recorded, it labels
that component explicitly (`BP systolic N mmHg` or `BP diastolic N mmHg`).
This formatting change does not infer the missing component or alter other
draft fields.

### `GET /api/referrals` — 60/min — `doctor`, `admin`
**Query param**: `direction` (`outgoing`/`incoming`/`all`, default `all`) —
ignored for `admin` (sees everything). **Response**: `{ referrals: [...] }`,
each row embedding `case_records` (chief complaint/age/sex/triage),
`referring_facility`/`receiving_facility` names, and the persisted
`sbar_draft`/`sbar_version` when present. Referral RLS remains the sole
visibility boundary.

### `PATCH /api/referrals/{referral_id}/status` — 30/min — `doctor` (receiving facility only), `admin`
**Body**: `{ status }` — one of `acknowledged`/`patient_arrived`/
`completed`/`cancelled`. Enforces a forward-only state machine
(`pending → acknowledged → patient_arrived → completed`, `cancelled`
reachable from any active state); `409` on an invalid transition or a
concurrent-update race.

---

## Data-subject requests (`app/api/routes/dsr_routes.py`, prefix `/api/admin/cases`)

See [Consent and rights operations](CONSENT_REQUEST_OPERATIONS.md) for
case discovery and validation. Export and erasure operate on one
`case_id` at a time. PHC admins are confined to their own facility.
Super admins have global scope, and supervisors are excluded.

### `GET /{case_id}/export` — 10/min — `admin`, `super_admin`
Right to access. The facility boundary above applies.
Returns `{ case_id, exported_at, case, outcomes, attachments, referrals }`
— every row across `case_records`, `case_outcomes`, `case_attachments`,
and `referrals` tied to that case. Not filtered on `deleted_at` — applies
regardless of soft-delete state. Audit-logged as `PHI_EXPORT`.

### `POST /{case_id}/erase` — 10/min — `admin`, `super_admin`
Right to erasure. The facility boundary above applies. The API invokes
`fn_erase_case_pii` to redact case and referral narratives, soft-delete
the case and remove related attachment metadata and event replay data.
The FastAPI admin implementation also has a compatibility fallback for
RPC failure. The retained case includes structured clinical fields and
timestamps, so it still requires privacy controls.
**Response**: `{ status: "erased", case_id, redacted_fields }`.
Audit-logged as `PHI_ERASURE`.

### `POST /purge-expired` — 6/min — `admin`, `super_admin`
Retention-policy sweep, meant to be invoked on a schedule by an external
scheduler — same pattern as `POST /api/push/check-emergency-escalations`.
When called by a PHC admin, only purges expired cases belonging to the caller's
facility. Applies the same redaction as `/erase` to every not-yet-redacted case
older than `settings.data_retention_days`. No-op (`{ enabled: false, purged: 0 }`)
when `data_retention_days` is `0`, the default. **Response**: `{ enabled,
checked, purged }`.

---

## Voice transcription (`app/api/routes/voice_routes.py`, prefix `/api/voice`)

### `POST /transcribe` — 20/min — `asha_worker`, `doctor`, `admin`
Server-side transcription — the accuracy layer behind `useVoiceInput.js`'s
primary voice path, with the browser's own `SpeechRecognition` as fallback
(`docs/DECISIONS.md` §15). Two providers, Groq tried first: Groq Whisper
(`whisper-large-v3-turbo`) is tried first for every language (unmetered for
this app's volume); Sarvam AI (`saaras:v3`, specialised Indian-language STT)
is used only as the fallback if Groq isn't configured or a request to it
fails — Sarvam's free tier is a fixed signup credit, reserved rather than
spent on requests Groq already handles (`docs/DECISIONS.md` §24).
**Multipart body**: `file` (audio, ≤10 MB, one of
`audio/webm|wav|wave|x-wav|mp4|mpeg|ogg|m4a|x-m4a` — codec suffixes like
`;codecs=opus` are stripped before matching). **Query param**: `language`
(optional, `en`/`hi`/`ta` — anything else is ignored, letting the provider
auto-detect). **Response**: `{ transcript }`. `415` on an unsupported
content type, `400` for empty audio, `413` over the size cap, and `503`
if neither `GROQ_API_KEY` nor
`SARVAM_API_KEY` is configured, or every configured provider's request
fails. No audio is persisted — transcribed and discarded within the
request.

---

## Security (`app/api/routes/security.py`, prefix `/api/security`)

### `DELETE /cases/{case_id}` — 30/min
Soft-delete (`deleted_at`) — reuses `cases.py`'s row-level authorization
(admin and doctor own-facility, ASHA worker own submissions).
- **Auth**: `admin`, `doctor`, `asha_worker` (all three — authorization is
  enforced by row ownership, not just role).
- **Requires** `X-Device-Id` (part of the general CSRF/device-guard rule
  above, called out here since it's easy to miss on a DELETE).

### `POST /api/security/cases/{client_id}/revoke-consent` — 30/min

Accepts a UUID and looks up the case by `client_id`, with fallback to
the case ID. The caller can be the ASHA submitter within their authorized
scope, a doctor or PHC admin in the same facility, or a super admin.
The endpoint applies the erasure RPC and returns
`{ status, client_id, case_id }` with `consent_revoked` or
`already_revoked`. See [Consent and rights operations](CONSENT_REQUEST_OPERATIONS.md)
for the offline tombstone and operator workflow.

---

## Health (`app/main.py`)

### `GET /api/health` — 120/min — public
- **Unauthenticated response**: `{ status: "ok"|"degraded", version }`.
- **Authenticated as `doctor`/`admin`**: adds `database` and `classifier`
  diagnostic fields (loaded/not, model version). Exception details are
  **never** included even for authenticated callers — logged server-side
  only.
- A missing database contract fails FastAPI startup. Once the service is
  running, health returns `503` if the database is unreachable or the
  classifier could not load. A classifier load failure permits degraded boot.

### `GET /api/metrics` — 60/min — `admin`
Prometheus text-format metrics (`app/core/metrics.py`): HTTP request
count/latency/status by route, and a triage-classification counter by
level. See `docs/SLO.md` for the SLO targets these back and an example
Prometheus scrape config with a bearer token.

---

## Emergency SMS gateway

FastAPI and Edge implement `POST /api/cases/sms-gateway` for authenticated
gateway ingestion or an authorized caller. An accepted message creates or
resolves an emergency stub for clinician review. Gateway configuration,
live carrier delivery and operational acceptance depend on the environment.
See [Security](SECURITY.md) and the [deployment runbook](DEPLOYMENT_RUNBOOK.md).

Photo attachments have a database schema. A patient-photo upload endpoint
and storage workflow still require implementation.
