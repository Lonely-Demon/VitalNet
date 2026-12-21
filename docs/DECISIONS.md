# VitalNet — Architecture Decisions

Why key parts of this system are built the way they are, consolidated in
one place. `CODEBASE_MAP.md` tells you *what* exists and *where*; this file
tells you *why*, including alternatives that were considered and rejected —
so a future change doesn't accidentally re-introduce a problem that was
already solved and moved past.

Add a new entry here whenever you make a non-obvious architectural choice,
especially one you expect someone to question or "simplify" later.


## Reading earlier decisions

This log preserves decisions from earlier releases. See the
[codebase map](../CODEBASE_MAP.md) for current entry points and the
[repository status](REPOSITORY_STATUS.md) for rollout evidence. Later entries
record changes to provider access, database contracts and verification. The
three configurable Edge read routes are described under
[Tranche A](#35-strangler-fig-tranche-a-edge-cutover--offline-clinical-calculators-roadmap-43).
The older §33 describes the state before those route selections.

---

### 1. Hybrid JWT verification (local + network fallback), not pure network verification

**Context**: Supabase Auth issues JWTs. The naive approach — call
`supabase.auth.get_user(token)` on every request — makes a network
round-trip to Supabase on the hot path of *every authenticated request*.

**Decision**: `app/core/auth.py::get_current_user()` verifies the JWT
signature/`exp`/`aud` **locally** (HS256 via `SUPABASE_JWT_SECRET`) first —
no network call. It falls back to the network `get_user()` call only when
local verification can't apply (asymmetric-key/ES256 Supabase projects).
Role/`facility_id`/`is_active` are then resolved fresh from the `profiles`
table on every request, but that result is cached per-user for
`revocation_recheck_seconds` (default 300s) rather than re-queried every
single time.

**Consequences**: removes a full network round-trip from the hot path of
every request and removes Supabase Auth as a single point of failure for
API availability. The tradeoff: a deactivated user or role change takes
effect within the cache TTL window, not instantly — judged an acceptable
bound given the window is short and configurable, versus the alternative of
paying the network cost on every request forever.

### 2. Offline triage: pure-JS tree evaluator, not onnxruntime-web

**Context**: The trained model must run client-side for offline triage.
The original approach used `onnxruntime-web` — a ~12 MB WASM runtime — to
run the exported ONNX model in-browser.

**Decision**: Export the trained tree ensemble to a compact JSON
(`triage_trees.json`, ~1 MB) and walk it with a ~120-line dependency-free JS
evaluator (`treeEvaluator.js`) instead. A full comparative analysis (five
other options, including model-specific WASM and m2cgen) is preserved in
`FEATURES_ROADMAP.md`'s history; the short version: **the runtime choice
does not change model accuracy** — it's the same trained model either way,
verified identical via `npm run test:parity`'s golden-vector check. The
choice is purely about footprint, cold-start time, and robustness on
2 GB-class devices.

**Consequences**: ~100x smaller precached payload, no WASM-compile cold
start, cannot OOM a WASM runtime. Cost: a hand-ported evaluator instead of
a standard runtime, mitigated entirely by the CI-enforced parity tests
(`npm run test:parity` — tree-level; `npm run test:feature-parity` —
feature-engineering level). **Any change to `clinical_features.py` or
`classifier.py`'s tree logic must be mirrored in `triageClassifier.js`/
`treeEvaluator.js`/`clinicalRules.js` in the same change**, or these tests
fail CI — that failure is the system working as designed, not a false
alarm.

### 3. Layered triage: trained model + deterministic safety net + NEWS2 floor, not model-only

**Context**: A single ML model's raw `predict_proba` output is what most
triage-ML demos ship. But a boosted-tree model can, on an out-of-distribution
input, under-triage an unambiguously critical presentation (e.g. SpO2 60%
that happens to sit in a sparse region of training data).

**Decision**: Three independent layers, in order: (1) `_safety_net_check` —
hardcoded thresholds on extreme vitals/critical symptoms force EMERGENCY
regardless of what the model would say; (2) the trained model's own
prediction, if the safety net didn't already trigger; (3)
`_news2_concerning_vital` floor — never return ROUTINE if any single NEWS2
parameter scores ≥2. All three are mirrored exactly in
`frontend/src/utils/clinicalRules.js` for the offline path.

**Consequences**: this is *why* the offline engine can honestly claim
"never fails to escalate an unambiguous emergency, even for inputs the
tree ensemble never saw in training" — the safety net doesn't need the
model to have learned anything, it's a plain rule. Don't remove or weaken
any of the three layers "to simplify" — each is an independent backstop
against a different failure mode of the layer above it.

### 4. A fresh Supabase client per request, not one shared client with a swapped auth token

**Context**: It would be tempting to construct one `supabase-py` client at
module load and call `client.postgrest.auth(token)` per request to "save"
object construction cost.

**Decision**: `get_supabase_for_user()` constructs a new client per
request. This was explicitly investigated and rejected as an optimization
during a mid-project reconciliation: a shared client's auth token is
mutable *state* — under concurrent requests (which FastAPI handles
routinely), one request's token-swap can race with another's in-flight
query, leaking one user's RLS-scoped data to a different user's response.

**Consequences**: a small, deliberate object-construction cost per request
in exchange for correctness under concurrency. Do not "optimize" this into
a shared/pooled client without re-solving the race condition first.

### 5. CSRF token is a shared constant, not a secret — the protection is the preflight

**Context**: `main.py::csrf_and_device_guard` requires an `X-CSRF-Token`
header matching `settings.csrf_token` on every mutating `/api/*` request.
This looks like a weak secret (it's a fixed, non-random string in
`.env.example`) if you assume the security model is "attacker can't guess
the value."

**Decision**: the actual security model is different: a browser only sends
a **custom header** after a successful CORS preflight, and the preflight
only succeeds from an origin in `allow_origins`. A cross-site form/fetch
from an unlisted origin cannot attach `X-CSRF-Token` at all, regardless of
whether the value is secret. Bearer-token auth already stops a naive CSRF
attack; this header is defense-in-depth against a *misconfigured* CORS
policy, not a secret to protect.

**Consequences**: don't "fix" this by making the token cryptographically
random per-session — that solves a threat model this design doesn't
target, and would require plumbing token issuance/rotation for no real
security gain. `X-Device-Id` is unrelated: it's a stable per-browser id for
future abuse/anomaly detection, not a security boundary by itself either.

### 6. `client_id` upsert as the offline-queue idempotency key

**Context**: A submission queued in IndexedDB while offline may be retried
(app restart, sync-loop retry after a partial failure). Retrying a plain
`INSERT` would create duplicate case records.

**Decision**: every `IntakeForm` carries a client-generated `client_id`
(UUID). `submit_case` upserts on `client_id` with
`ignore_duplicates=True` — a retried submission with the same `client_id`
is silently absorbed rather than duplicated, and the original response is
looked up and returned.

**Consequences**: this is the mechanism that makes the entire offline-first
sync design safe to retry blindly. Never remove `client_id` uniqueness or
change the upsert conflict target without re-verifying retry-safety.

### 7. Service-role admin client: `require_role('admin')` is the *only* boundary

**Context**: `app/api/routes/admin_routes.py` uses `supabase_admin` (the
service-role client), which bypasses Row Level Security entirely — RLS
policies on `profiles`/`facilities`/`case_records` simply don't apply to
these queries.

**Decision**: accepted as intentional (admin operations are inherently
global/cross-tenant and RLS is user-scoped by design), but this means the
`require_role('admin')` dependency on every route in that file is **the
entire access-control boundary** — there is no RLS backstop if one is ever
missing from a new route. `tests/test_admin_authz.py` asserts this
mechanically (walks every route in `admin_routes.py`, fails CI if any
lacks `require_role('admin')` exactly).

**Consequences**: any new route added to `admin_routes.py` **must** carry
`require_role('admin')` — there's no safety net if it doesn't, other than
the test. Don't add a new admin route in a hurry without it.

### 8. Rate-limit key: the cryptographically verified JWT `sub`, not client IP

**Context**: The naive `slowapi` setup keys rate limits by client IP —
fails badly behind NAT (a whole clinic sharing one egress IP shares one
rate budget) and is spoofable in the other direction (forge a token
claiming to be another user's `sub` to burn their budget, if the `sub`
isn't verified).

**Decision**: `cases.py::_get_user_id` extracts `sub` via
`verify_sub_for_rate_limit()` — a **signature-verified** extraction, not a
naive base64-decode of the JWT payload. Falls back to client IP only when
no verifiable token is present (unauthenticated requests, or a token whose
signature can't be verified locally).

**Consequences**: each authenticated user gets their own budget regardless
of shared IP, and an attacker cannot forge a token to throttle a victim,
since a forged token fails signature verification and falls back to being
rate-limited by the attacker's own IP instead.

### 9. Three git branches (`main`/`dev`/`test`), `dev` as the actively-developed line

**Context**: the repo previously had many stray feature/fix/integration
branches accumulating from iterative work.

**Decision**: exactly three long-lived branches. `dev` is where active
development happens (direct pushes allowed, PRs from short-lived feature
branches merge here via squash — GitHub auto-deletes the head branch on
merge). `main` is periodically synced to match `dev`'s content once it's in
a verified-good state (also PR-only, squash-only — see the branch
protection note below); it is *not* meant to be a second, independently
evolving line. `test` is a pre-production staging branch.
`.github/dependabot.yml` targets `dev`.

**Consequences**: **don't develop directly on `main`.** When `main` needs
to catch up to `dev` (e.g. because GitHub's Dependabot/security scanning
watches whichever branch is configured as the repo default, which may
still be `main`), merge `dev` into `main` — resolve the merge in favor of
`dev`'s content — rather than cherry-picking or re-doing work independently
on `main`. Both `main` and `dev` have branch protection that rejects plain
merge commits via the GitHub UI/API (`squash`/`rebase` only) — a local
`git merge` + push-to-a-branch + PR + squash-merge is the working pattern
for reconciling them; a direct `git push origin main` of a merge commit
will be rejected with `GH006`.

### 10. i18n: infrastructure built, translations deliberately left as English placeholders

**Context**: FEATURES_ROADMAP §2.1 calls for Hindi/Tamil translations of
the intake form. An AI agent or a developer without clinical-translation
expertise machine-translating symptom/complaint labels is a patient-safety
risk, not a cosmetic one — a mistranslated symptom option changes what a
worker believes they're recording.

**Decision**: `react-i18next` is fully wired (language switcher, persisted
preference, `document.lang` updates, `IntakeForm.jsx` fully using
translation keys) but `hi.json`/`ta.json` are byte-for-byte copies of
`en.json` — see `frontend/src/locales/README.md`. Only a clinician review
pass should populate real translations.

**Consequences**: selecting Hindi/Tamil today changes `document.lang` and
persists the preference but every string is still English — this is
intentional, not a bug. Don't "finish" this by machine-translating the
locale files; that's the exact risk this decision avoids.

### 11. Tier 3 (SMS fallback, photo attachments): scaffolding only, no live endpoints

**Context**: both features need a product/vendor decision an engineering
pass alone can't make — which SMS aggregator (determines the actual
webhook payload shape and signature-verification scheme), and a storage
backend + retention/consent policy for patient photographs (a more
sensitive data category than structured vitals).

**Decision**: build only the vendor-independent parts — `app/services/
sms.py`'s gateway interface + strict inbound-format parser (tested), and
the `case_attachments` schema + `imageCompression.js` client utility. No
live `/api/sms/inbound` or upload endpoint exists. Wiring either up is a
small, mechanical follow-on once the blocking decision is made — don't
guess at a vendor's API shape or a consent policy to make the feature
"complete" prematurely.

### 12. Golden-vector ML parity tests freeze the clock

**Context**: two engineered features (`time_of_day_risk`, `seasonal_risk`)
are computed from `datetime.now()`/`new Date()` — a real, intentional
clinical signal (off-hours short-staffing, seasonal disease patterns), not
a bug. This makes a frozen fixture file inherently unstable: the fixture
records a value computed at generation time, but the parity tests
recompute live at whatever moment they happen to run.

**Decision**: `scripts/export_golden_vectors.py`, `tests/
test_feature_parity.py`, and `frontend/tests/featureParity.test.mjs` all
pin the same `FROZEN_REFERENCE_TIME` (noon, July 4) via a monkeypatched
`datetime`/`Date`, so recomputation is deterministic regardless of real
wall-clock time.

**Consequences**: this bug was real and did fire mid-development (both
Python and JS parity tests failed identically — confirming they still
agreed with *each other*, just not with a stale fixture). If you add a new
time-dependent engineered feature, you must extend this freeze to cover it
or the same flakiness returns.

### 13. CodeQL suppression uses `codeql[query-id]`, not the legacy `lgtm[query-id]`

**Context**: two intentional-and-reviewed findings (the PHI audit-trail
logger; synthetic-fixture prints in a manual test script) were originally
annotated with lgtm.com's legacy suppression comment syntax.

**Decision**: GitHub's current default CodeQL setup does not honor
`lgtm[query-id]` — only `codeql[query-id]`, placed on the exact flagged
line (not just somewhere nearby). Both occurrences were fixed to the
correct syntax.

**Consequences**: if a future PR shows a CodeQL alert on a line you believe
is already-reviewed/accepted, check the suppression comment's syntax and
exact placement before assuming the finding is new.

### 14. Offline-emergency SMS alert carries no PHI, by design

**Context**: VitalNet's original design intent (predating this repo's
current hardening passes) included an offline fallback: if an ASHA
worker's device is offline and the on-device triage is EMERGENCY, the case
sits in the sync queue until connectivity returns — which in a low-signal
area could be hours. That gap was never closed until this pass
(`EmergencySmsAlert.jsx`, wired into `IntakeForm.jsx`'s queued-result view).

**Decision**: the alert is a plain `sms:` URI intent (an `<a>` tag, not a
network call) pre-filled with a **fixed, generic workflow-ping message**
that names no patient, no vitals, and no diagnosis — just "an
EMERGENCY-classified case is queued offline, please check the queue." SMS
is unencrypted and often visible in a shared device's default messaging
app, so no PHI is ever placed in the body, matching the third guardrail
layer in `docs/CLINICAL_GOVERNANCE.md` (mandatory uncertainty/limits
signalling) and the fifth (accountability separation — this is a workflow
ping, explicitly not a clinical handoff). The facility's contact number is
fetched once (joined onto the profile fetch in `authStore.jsx`) and cached
to `localStorage` (`vn_facility_phone`) specifically so it survives an
offline reload; if it's missing (first-ever offline session before any
online profile fetch), the `sms:` URI is left without a number and the UI
tells the ASHA worker to pick a contact manually — the button still works,
it just can't pre-address it.

**Consequences**: this is a best-effort convenience, not a guaranteed
delivery channel (no signal at all means no SMS either — that's a physical
limit no software fixes) and it is one-way and unconfirmed (no delivery
receipt is tracked). It is deliberately separate from both the Web Push
re-alert (online-only) and the Tier-3 SMS-inbound scaffolding
(`app/services/sms.py`, ASHA→backend submission direction) — three
different features that happen to share the same underlying transport.

### 15. Server-side Whisper transcription is the primary voice path; browser STT is the fallback

**Context**: VitalNet's original design intent was that the browser's
built-in speech recognizer would be a UX-layer convenience only (fast
waveform-style feedback) while a real Whisper-class model did the actual
clinical transcription — browser recognizer accuracy on Indic medical
speech was judged insufficient to be the transcript of record. The first
build of voice-to-text (`docs/DECISIONS.md`, Tier 2 §2.2) shipped with only
the browser path, because it was the faster ship-first option; this was a
deliberate scope cut at the time, not a reversal of the original intent.

**Decision**: `useVoiceInput.js` now tries `MediaRecorder` +
`POST /api/voice/transcribe` (`app/services/voice.py`, Groq
`whisper-large-v3`, reusing the already-configured `GROQ_API_KEY` — no new
credential) first, and falls back to the browser's
`SpeechRecognition`/`webkitSpeechRecognition` only if `MediaRecorder`/mic
access isn't available, or if the server call itself fails (misconfigured
key, Groq outage). No audio is persisted server-side — it's transcribed
and discarded in the same request.

**A nuance worth stating plainly**: the browser fallback is *not* a true
offline path either — Chrome's `SpeechRecognition` routes audio through a
Google speech service over the network, same as the server path. Both
transcription paths require connectivity; `useVoiceInput.js` gates on
`navigator.onLine` either way. What changed is which *online* path is
primary — Whisper for accuracy, browser recognizer as a same-cost fallback
rather than the primary — not an offline/online split.

**Consequences**: Firefox (no `SpeechRecognition`) now gets voice input for
the first time via the server path, since availability no longer requires
`SpeechRecognition` support specifically. If `GROQ_API_KEY` is unset in a
deployment, the endpoint returns `503` and the hook silently falls back to
the browser path on browsers that support it, or surfaces the existing
`unsupported`/`failed` error state on ones that don't.

### 16. Ambulance alert ships as a `tel:108` intent, not a dispatch integration

**Context**: a nearest-ambulance-dispatch feature was proposed. Research
into India's 108 emergency ambulance service (operated mainly by GVK EMRI
under contract to 17 state governments, ~9,600 ambulances) found that it
already does GPS-based nearest-ambulance dispatch **internally**, but does
not expose a public API a third-party app can call into.

**Decision**: ship only the tier that needs nobody's permission — a
`tel:108` call intent (`AmbulanceCallButton.jsx`), shown alongside the
EMERGENCY triage result exactly where `EmergencySmsAlert.jsx` already
sits, both online and offline. A self-maintained ambulance registry
(mirroring the `facilities` table) and a formal GVK EMRI dispatch
integration were both considered and explicitly **not** built: the
registry adds an ongoing maintenance burden for a resource this project's
own target areas often don't have, and the dispatch integration requires
a government partnership this codebase cannot secure by writing more code.

**Consequences**: this is a deliberately modest feature — a phone call,
not a coordinated dispatch. It works precisely because it depends on
nothing VitalNet doesn't already control (a static phone number), at the
cost of not being as capable as a real dispatch integration would be.

### 17. Contraindication flags are free-text keyword matching, not a drug database

**Context**: `known_conditions` and `current_medications`
(`app/models/schemas.py::IntakeForm`) are free text, not coded against
RxNorm/ICD or any structured drug database. A general drug-drug
interaction checker needs structured input; faking that coverage on free
text would produce false confidence, which is worse than no checker.

**Decision**: `app/ml/contraindications.py` checks a small, curated list
of well-established condition/medication/symptom combinations (NSAID +
renal disease, ACE inhibitor/ARB + renal disease, metformin + persistent
vomiting, anticoagulant + severe bleeding, beta-blocker + bradycardia,
insulin/sulfonylurea + altered consciousness) via case-insensitive
substring matching — the same technique `clinical_features.py` already
uses for `_calculate_comorbidity_risk`. A flag never changes the triage
tier; `cases.py` folds any flag into `needs_review`, the same mechanism
`human_review_requested` already uses, so a doctor looks rather than the
system silently escalating or de-escalating on an unverified match.
Mirrored 1:1 in `frontend/src/utils/clinicalRules.js` for the offline
path (`docs/DECISIONS.md` §2's parity requirement), with a dedicated
parity test (`test:contraindications`) alongside the tree/feature ones.

**Consequences**: this is advisory, not comprehensive — anything not on
the six-rule list is not checked, and the module's own docstring says so.
Extending coverage means adding another `ContraindicationRule` entry in
both languages, not building toward a general interaction engine.

### 18. Patient-facing summary restates the briefing, it never re-derives it

**Context**: `consent_captured` proves a checkbox was ticked, not that the
patient understood what's happening — a real gap between captured consent
and informed consent, especially across a language barrier.

**Decision**: `POST /api/cases/{id}/patient-summary`
(`generate_patient_summary` in `app/services/llm.py`) is a separate,
on-demand LLM call — not generated automatically on every submission
(cost/latency, `docs/SLO.md`) — that is given the ALREADY-FIXED
`triage_level` and `briefing.primary_risk_driver`/
`recommended_immediate_actions`, and asked only to restate them in short,
plain language in the requested language. It is structurally unable to
arrive at a different clinical read than what's already decided, the same
LLM-independent-triage guardrail `generate_briefing` already follows. On
any failure (no API key, timeout, empty response) it falls back to a
canned per-tier sentence rather than erroring — this is a UX nicety layered
on an already-complete case, not a step the submission flow depends on.

**Consequences**: translation quality for Hindi/Tamil depends on the LLM's
own fluency, not a maintained translation file (unlike the app's own i18n
strings, which are still English placeholders per §10) — so this can
produce real Hindi/Tamil text today even though the UI chrome around it
cannot yet. Not persisted to the database; regenerated fresh on each
request, so it never goes stale relative to a later triage override.

### 19. Facility capacity is self-reported, and needed a new RLS UPDATE policy

**Context**: the referral workflow (Tier 2) lists candidate facilities but
has no signal for whether a facility can actually take a referral right
now — VitalNet has no real bed-management system to derive that from.

**Decision**: `facilities.capacity_status` (`available`/`limited`/`full`)
is self-reported by that facility's own doctor (or any admin), via
`PATCH /api/facilities/{id}/capacity`
(`referral_routes.py::update_facility_capacity`). Because this is a mixed
doctor/admin write scoped to a single row — unlike `admin_routes.py`'s
facility CRUD, which is `require_role('admin')`-only and always uses the
RLS-bypassing `supabase_admin` — this endpoint uses the RLS-scoped
`get_supabase_for_user` client instead, which meant `facilities` needed
its first-ever UPDATE policy (only a SELECT policy existed before,
`phase15_data_security_hardening.sql`); added in
`phase22_facility_capacity.sql`, mirroring the SELECT policy's own-
facility-or-admin shape.

**Consequences**: this is advisory, like the contraindication flags — a
referring doctor sees one more signal in the facility picker
(`BriefingCard.jsx`), not a guarantee. RLS is row-scoped, not column-
scoped, so in principle a doctor with a valid token could update other
fields on their own facility's row via a direct API call, not just
`capacity_status` — accepted as consistent with how RLS is used
everywhere else in this schema (no column-level restriction attempted
anywhere), and bounded to their own facility's already-public directory
information, not another tenant's data or any PHI.

### 20. Referral load-balancing needed one narrow, deliberate RLS bypass

**Context**: ranking referral candidates by current load (so a referral
doesn't land on the already-most-overloaded facility) needs each
candidate facility's open (unreviewed) case *count*. But `case_records`'
RLS restricts a doctor's own token to their OWN facility's rows by
design — the entire point of that policy — so a doctor's RLS-scoped
client structurally cannot see another facility's case count, empty or
otherwise.

**Decision**: `list_active_facilities` (`referral_routes.py`) uses
`supabase_admin` for exactly one query — `select("facility_id")` on
unreviewed, non-deleted cases — to build a `{facility_id: count}` map,
then attaches only the integer `open_case_count` to each facility in the
response. No other column is read from that query, and no individual
case row, patient data, or free text is ever returned to the caller. The
returned facility list is sorted least-loaded first as a suggestion; the
doctor can still choose any facility.

**Consequences**: this is a deliberate, narrow exception to "supabase_admin
is only used behind require_role('admin')" (`docs/DECISIONS.md` §7,
enforced by `test_admin_authz.py` for the admin-only surfaces) — a
doctor-accessible endpoint now makes one RLS-bypassing call. The
exception is safe specifically because what crosses the RLS boundary is
an aggregate count, not PHI; if this pattern needs to be reused elsewhere,
apply the same test: never return anything from the `supabase_admin` call
beyond an aggregate a doctor is already trusted to reason about (referral
target selection).

### 21. Patient continuity uses an opaque, client-generated key — not a patient registry

**Context**: ASHA workers often see the same patient across multiple
visits, but VitalNet has no centralized patient registry (deliberately —
building one is exactly the kind of external-infrastructure scope creep
ruled out for this project), and a brand-new patient's first visit may
happen with zero connectivity.

**Decision**: `case_records.patient_key` (nullable, format `XXXX-XXXX`,
`phase23_patient_key.sql`) is generated entirely client-side
(`frontend/src/utils/patientKey.js::generatePatientKey`, `crypto.getRandomValues`)
using an alphabet that excludes 0/O/1/I/L so it's never mis-copied by hand.
It encodes no PII — it is only meaningful joined against `case_records`.
After a new patient's first submission, `PatientKeyCard.jsx` renders it as
both a QR code (`qrcode` npm package, rendered client-side via
`toDataURL`) and plain text for the worker to hand to the patient. A
returning patient's worker types the existing code back in on the next
visit (`IntakeForm.jsx`'s "Returning Patient?" field) — v1 deliberately
has no camera-based QR scanning, to keep the surface area small.
`GET /api/cases/by-patient-key/{key}` (`cases.py::get_cases_by_patient_key`)
looks up prior visits sharing a key, using the same RLS-scoped client and
the same per-role visibility boundary as every other case view in this
file (`admin` global, `doctor` own-facility, `asha_worker` own
submissions only — confirmed via `GET /api/cases/mine`'s existing
RLS-enforces-ownership comment, so an ASHA worker naturally only
recognizes patients they personally saw before, not a facility-wide
history).

**Consequences**: continuity is opportunistic, not guaranteed — a worker
who forgets to ask for the code, or a patient who loses it, starts a
fresh, unlinked record; this is accepted as a reasonable v1 limitation
rather than building a registry. The format regex is duplicated in three
places by necessity (`backend/app/models/schemas.py::PATIENT_KEY_RE`, the
`phase23` CHECK constraint, `frontend/src/utils/patientKey.js`) — covered
by `backend/tests/test_patient_key.py`.

### 22. Cross-visit deterioration alert needed the same narrow RLS bypass as §20

**Context**: once a `patient_key` links visits together (§21), a genuinely
useful signal falls out of it for free: a patient with repeated
URGENT/EMERGENCY presentations in a short window is worth a clinician's
attention even if today's individual reading looks unremarkable. But
computing "how many qualifying visits has this patient_key had recently"
hits the exact same wall as §20 — `case_records`' RLS restricts an
`asha_worker`'s own token to only cases *they personally* submitted, so if
a different worker saw this same patient last week, the submitting
worker's RLS-scoped query would silently undercount and miss the pattern.

**Decision**: `cases.py::_check_deterioration_pattern`, called once per
`POST /api/submit`, uses `supabase_admin` for exactly one count-only query
— `select("id", count="exact")` filtered to `patient_key`, a trailing
7-day window, and `triage_level IN (URGENT, EMERGENCY)`, via
`is_("deleted_at", "null")`. If the prior qualifying count plus today's
own tier reaches 2, `case_records.deterioration_alert` is set (with
`deterioration_visit_count` for context) and folded into `needs_review`
alongside the existing contraindication/low-confidence/human-requested
triggers (`phase24_deterioration_alert.sql`). Surfaced in
`BriefingCard.jsx` next to the contraindication flags.

**Consequences**: same governing test as §20 applies and is satisfied —
only an integer count crosses the RLS boundary, never a row, and the
worker submitting the case is already trusted to reason about this same
patient's recent severity (they hold the key). Deliberately backend-only:
this needs authoritative visibility across all prior visits regardless of
device, so it cannot be computed in the offline JS path — a case
submitted offline gets this check only once it syncs and calls
`/api/submit` for real.

### 23. ML classifier audit: dead contextual features, monotonic constraints (infeasible), a real parity bug

**Context**: a direct audit of the trained classifier + SHAP explainer,
requested specifically to find genuine improvement opportunities rather
than re-describe what Round 2 already built. Four findings, each verified
against the actual code/behavior rather than assumed.

**Finding 1 — two features were provably dead, two more were placeholders.**
`clinical_features.py::_engineer_contextual_features` called
`_time_based_risk()`/`_seasonal_disease_risk()` (both reading
`datetime.now()`) and hardcoded `epidemic_alert_level: 0.0`.
`scripts/train_classifier.py` generates its entire 36,000-patient training
set within one script invocation, so every training example received the
*same* value for these — `HistGradientBoostingClassifier` cannot mathematically
learn a split on a constant feature, so `time_of_day_risk` and
`epidemic_alert_level` had **zero influence on any prediction**, ever,
despite being computed on every request and listed in `FEATURE_LABELS` as
if they mattered. `_geographic_disease_risk` was a literal `return 1.0`
placeholder — also constant, also inert.

**Decision**: removed `time_of_day_risk` and `epidemic_alert_level`
outright (45 → 43 engineered features). Rebuilt `seasonal_risk` and
`geographic_risk` as real signals: `_seasonal_disease_risk` now accepts an
optional `reference_month` (monsoon June–September → 1.3, shoulder
months → 1.1, else 1.0 — India's dengue/malaria/leptospirosis season);
`_geographic_disease_risk` returns 1.2 for rural/tribal locations, 1.0
otherwise. Real submissions never set `reference_month`, so live inference
always falls back to the actual current month — the change is invisible to
production behavior except that the feature now varies. To make these
features *earn* real predictive importance (not just real variance),
`scripts/train_classifier.py::generate_patient` now samples a
`_reference_month` per synthetic patient and `_sample_symptoms` applies a
genuine probability bump (high fever, severe headache, persistent
vomiting × 1.6, capped at 0.65) when `_reference_month` is a monsoon month
**and** the patient's location is rural/tribal — mirroring the real-world
dengue/malaria surge pattern. Labels are still computed purely from the
resulting vitals/symptoms via the existing decoupled `assign_triage_label`
scorer, never directly from month/location, preserving the "label reflects
physiology, not the generation bucket" principle. Mirrored in
`frontend/src/utils/triageClassifier.js` — `buildFeatureMap` reads
`formData._reference_month` when present (fixture/test parity only, real
submissions never set it) and otherwise uses the real current month.

**Finding 2 — calibration was validated on a class-balanced set only.**
The training/test split is deliberately 33/33/33 by class (needed to learn
the rare EMERGENCY class well), but that is not VitalNet's real deployment
distribution. `train_classifier.py` now additionally subsamples the
held-out test set to a realistic ~85% ROUTINE / 12% URGENT / 3% EMERGENCY
prevalence (`_realistic_prevalence_sample`, keeping all available ROUTINE
rows and subsampling URGENT/EMERGENCY down proportionally — no new
generated data, no training-set changes) and reports ECE and the
`low_confidence` abstention rate against it, validating the *same fixed*
0.55-probability / 0.15-margin thresholds under the shape VitalNet actually
sees in the field. Both numbers are in `MODEL_CARD.md`.

**Finding 3 — monotonic constraints: investigated, verified infeasible,
not forced.** Several engineered features are constructed as unambiguous
"higher = worse" scores (`shock_index`, `sepsis_risk_score`,
`hemodynamic_instability`, `respiratory_distress_score`,
`cardiac_risk_score`) — constraining `HistGradientBoostingClassifier` to
respect that monotonically would make the model's behavior in sparse/
out-of-distribution feature space provably safe rather than merely
probable, at effectively zero training-time cost. Verified directly rather
than assumed: `HistGradientBoostingClassifier(monotonic_cst=...)` in the
pinned scikit-learn 1.9.0 raises `ValueError: monotonic constraints are not
supported for multiclass classification` for this 3-class problem. Not
applied — upgrading scikit-learn is a separate, bigger decision (this
project pins it exactly; see `app/ml/README.md`'s "why scikit-learn is
pinned exactly" section) not taken unilaterally as part of a feature-engineering
pass. Documented as a known limitation in `MODEL_CARD.md`, worth revisiting
if the pin ever moves.

**Finding 4 — a real, rare parity bug, found and fixed during retraining.**
Retraining with the Finding-1 changes intermittently (roughly 1-in-2000
held-out samples) produced a `pkl==onnx: True, pkl==treeJSON: False`
parity failure — traced to `scripts/tree_export.py` rounding ONNX split
thresholds to 6 decimal places. The new `seasonal_risk`/`geographic_risk`
features are low-cardinality and discrete (values like exactly `1.0`,
`1.1`, `1.2`, `1.3`), so a learned split threshold can land exactly on or
adjacent to one of these repeated values far more often than on the
previously near-continuous vital-sign-derived features — and rounding that
threshold to 6 decimal places occasionally flipped which side of `<=` a
real feature value fell on, diverging from onnxruntime's full-precision
comparison and flipping the argmax on a near-tied prediction. Fixed by
rounding to 9 decimal places instead (lossless versus the underlying
float32 threshold for values of this magnitude). Confirmed via a bisection
test: the original (pre-audit) code with the newly-installed
skl2onnx/onnxruntime versions passed parity cleanly, and each of Findings
1's two changes passed independently — the failure only appeared when both
were combined, which is what surfaced the latent threshold-rounding
sensitivity. This was a pre-existing bug not previously triggered by any
prior training run's feature distribution.

### 24. Voice transcription: Groq tried first, Sarvam AI as a credit-conserving fallback

**Context**: `app/services/voice.py` previously had exactly one provider
(Groq Whisper `whisper-large-v3`). The user asked to (1) bump the Groq
model to `whisper-large-v3-turbo`, and (2) add Sarvam AI — specialised
Indian-language speech-to-text — as a second provider, then to bias
provider selection toward Groq because Sarvam's free tier is a fixed
signup credit (Groq has no comparable ceiling for this app's volume) that
would otherwise be spent on requests Groq already handles adequately.

**Decision**: `voice.py` now supports two independent, optional providers.
Groq Whisper (`whisper-large-v3-turbo`) is tried first for every language.
Sarvam AI (`saaras:v3`, `POST https://api.sarvam.ai/speech-to-text`,
`api-subscription-key` header, BCP-47 language codes) is tried only if Groq
is unconfigured (`GROQ_API_KEY` unset) or a request to it raises — i.e.
purely as a fallback, never proactively for its Indian-language
specialisation. Either credential alone is sufficient for every supported
language (`en`/`hi`/`ta`); if neither is configured, or every configured
provider's request fails, `POST /api/voice/transcribe` returns `503`
exactly as before. Both API keys were verified directly against the real
endpoints (a synthetic test-tone WAV, not real speech) before this shipped,
confirming the model names and auth scheme are correct — not assumed from
documentation alone.

**Consequences**: `SARVAM_API_KEY` is a new optional setting
(`app/core/config.py`, `.env.example`) — empty disables Sarvam outright and
behavior is identical to before this change. `tests/conftest.py` explicitly
forces `SARVAM_API_KEY=""` for the test suite (mirroring the existing
`GROQ_API_KEY` fake-credential fill) so voice-transcription tests have a
deterministic "Sarvam unconfigured" starting point regardless of what a
developer's local `.env.local` carries. **Operational note**: the real
Groq/Sarvam keys used during this change were shared directly in a chat
message — both were only ever written to a local, gitignored `.env.local`
in the development sandbox, never committed; rotating both keys after this
change shipped is recommended good hygiene since they passed through a chat
transcript.

### 25. A fourth role — `supervisor` — grounded in NHM's real ASHA Facilitator structure

**Context**: the user asked for a supervisor dashboard, an outbreak
dashboard, and a protocol/guideline lookup assistant, and explicitly asked
for the role/access model ("who manages who") to be researched and decided
rather than assumed. Before building any of the three, this needed an
answer: is "supervisor" a new role, or a view bolted onto `doctor` or
`admin`?

**Research**: India's National Health Mission already has exactly this
role in the real ASHA program — the **ASHA Facilitator**. Per NHM's own
guidelines, a Facilitator provides "supportive supervision" to a cluster
of ASHA workers (roughly 10 in tribal areas, 20–25 elsewhere): joint home
visits, monthly cluster meetings, performance support. Critically, this is
a **parallel reporting line to the clinical one** — a Facilitator manages
ASHA-workforce quality and reports through block-level NHM administration,
not through a treating doctor. A PHC doctor and an ASHA Facilitator are
different people with different jobs in the real system this app models.

**Decision**: `supervisor` is a new, fourth role — not a permission bolted
onto `doctor` (would wrongly conflate clinical case authority with
workforce-quality oversight — different people, different jobs in reality)
and not onto `admin` (would wrongly hand a facility-level workforce
supervisor organisation-wide system authority, which they don't have in
NHM's real structure either). It is:

- **Organisation-wide by default** (with no `facility_id` required on their profile;
  may optionally narrow an aggregate query to a specific PHC — see §39).
- **Aggregate-only, non-PHI, read-only** by design: per-ASHA-worker
  submission counts, `needs_review` rate, contraindication-flag rate,
  deterioration-alert rate, and triage-tier distribution across the organisation
  (or narrowed to a specific PHC). This is exactly the signal real supportive supervision needs
  (which workers need more training or support) and structurally cannot
  see an individual patient's case — no new PHI exposure surface at all.
- **Not** clinical review/override authority (stays `doctor`-only — a
  supervisor is not a clinician) and **not** user/facility CRUD (stays
  `admin`-only — PHC Administrators manage local staff; Supervisors govern PHCs).
- Also scoped into the outbreak dashboard
  (§26) and the curation queue for the protocol assistant (§27) — both are
  a natural extension of "workforce quality and support," not scope creep.

**Implementation consequence**: none of this repo's tracked migrations put
a CHECK constraint on `profiles.role`, so the original assumption here was
that adding `supervisor` needed no schema migration for the role value
itself — only extending `admin_routes.py`'s Pydantic `Literal` type +
`require_role()` calls, and the admin user-management UI. **Correction,
found during E2E verification against the live project**: the live
database in fact had a `profiles_role_check` CHECK constraint rejecting
`'supervisor'` — added directly against the project at some point, outside
version control entirely (the exact untracked-drift risk this section
originally assumed didn't apply here). Fixed and made tracked by
`phase26_role_check_constraint.sql`. New aggregate-only endpoints follow
the exact same narrow `supabase_admin` pattern already established and
governed in §20/§22 (an aggregate crosses the RLS boundary, never a row) —
supervisor is never added to `case_records`' underlying (untracked,
pre-`phase15`) row-level SELECT policy.

### 26. Outbreak dashboard — a real epidemiological method, honestly scoped

**Context**: an "internal outbreak early-warning dashboard" was one of the
four features explicitly deferred pending a decision in an earlier round.
Two questions needed answers: what algorithm, and who sees it.

**Research**: CDC's Early Aberration Reporting System (EARS) is the
standard reference for lightweight syndromic-surveillance aberration
detection, and a comparative study of small-population outbreak-detection
methods found its **C1 variant** — a 7-day trailing baseline mean and
standard deviation, flagging today's count when it exceeds
`baseline_mean + 3×baseline_stddev` — had the best validity and timeliness
specifically in **small-population settings**, which is the right
comparison class for a rural PHC's case volume (not a large-city hospital
stream). This is a real, citable, appropriately-scoped method rather than
an invented threshold.

**Decision**: implemented as a C1-style check over `(facility, symptom-or-
chief-complaint cluster, day)` aggregate counts — a floor (e.g. at least 3
cases) is also required before a day is even eligible to be flagged, so a
jump from 0 to 1 case in a tiny population is never treated as
"elevated." Output is **aggregate counts only** — no patient names, no
individual case content, ever. Scope: `supervisor` sees organisation-wide
by default (or narrows to a specific PHC); `admin` (PHC Administrator) and
`doctor` see their own facility only. Framed explicitly, in the UI and
the code, as an informational aid for a human to review — not a validated
public-health surveillance system — matching the same honesty standard
already applied to `fairness_audit.py`/`drift_monitor.py`.

### 27. Protocol/guideline lookup assistant — grounded in ASHABot's own published lessons, adapted for VitalNet's constraints

**Context**: the user asked to look specifically at ASHABot (Khushi Baby +
Microsoft Research India) before designing this. ASHABot is real,
deployed, and has a published CHI 2025 paper — using its actual documented
design (not just the earlier competitive-analysis summary) materially
changed this feature's design versus a naive "let ASHA workers ask an LLM
questions" build.

**Research findings that shaped the design**:
- ASHABot uses **retrieval over a curated knowledge base** built from
  official government ASHA training modules — never raw LLM parametric
  medical knowledge. When nothing relevant is found, it answers **"I don't
  know"** rather than generating something plausible-sounding.
- Unresolved questions are escalated to human experts (Auxiliary
  Nurse-Midwives) for a crowdsourced, multi-reviewer consensus answer,
  which then updates the knowledge base for next time.
- The paper's own honestly-reported limitation: that consensus mechanism
  averaged **~60 hours** to resolve — too slow for real-time use; ASHAs
  typically found an answer elsewhere first.

**Decision**: adapt the parts of this design that transfer, and
deliberately not copy the part ASHABot's own evaluation found doesn't
work:
- **Grounding**: a small, VitalNet-authored, curated reference document
  (`backend/app/services/protocol_knowledge.md` or similar — ANC schedule,
  immunisation schedule, danger-sign checklists, common referral
  protocols) is stuffed directly into the system prompt context — a
  "RAG-lite" via context-stuffing rather than a vector database, since the
  reference material is small enough to fit directly and this avoids a new
  piece of infrastructure for a genuinely small corpus. Reuses the
  existing 4-tier Groq/Gemini fallback client, but with a **distinct
  system prompt** — never the triage-briefing prompt.
- **Never patient-specific**: the assistant refuses questions that sound
  like they're about a specific patient's symptoms ("please submit a case
  for triage instead") — this is the guardrail that stops this feature
  from reintroducing the exact expert-novice-gap failure mode VitalNet's
  own competitive research already identifies as ASHABot's real weak spot
  relative to VitalNet's triage pipeline (docs/RESEARCH_AND_DEVELOPMENT.md
  §2.5, §4.6). Answers to genuine protocol questions carry no clinical
  decision weight and never touch triage.
- **"I don't know," logged, not blocked on**: when the answer isn't in the
  reference material, the assistant says so and the question is queued
  (a new `protocol_questions` table) for asynchronous curation by a
  supervisor, doctor, or admin at the same facility — **not** a
  synchronous multi-reviewer consensus gate. ASHABot's own published data
  shows synchronous consensus is too slow to be useful; VitalNet's
  adaptation keeps the safety property (never fabricate an answer) without
  the impractical latency. A curated answer becomes part of a shared,
  growing facility FAQ inside the assistant UI.

### 28. Selected free-tier keep-alive scope — both Supabase projects, preproduction Render only

**Context**: the user selected database keep-alive activity for both VitalNet Supabase projects and backend keep-alive activity for the preproduction Render service only. Production Render is intentionally excluded. The platform limits were verified against official documentation rather than assumed.

**Supabase**: `.github/workflows/supabase-keepalive.yml`, cron `17 4 */2 * *` (roughly every 2 days). The workflow runs a read-only anonymous-key `SELECT` against the public `facilities` table for both projects: production uses `SUPABASE_URL` and `SUPABASE_ANON_KEY`; preproduction uses `TEST_SUPABASE_URL` and `TEST_SUPABASE_ANON_KEY`. Response bodies are discarded. No patient table, write operation, auth route, service-role key, or clinical endpoint is used. The two-day cadence provides a substantial margin under Supabase's roughly seven-day low-activity pause window.

**Backend**: `.github/workflows/backend-keepalive.yml`, cron `*/10 * * * *`, targeting only `https://vitalnet-preprod-api.onrender.com/api/health`. This is explicitly **best-effort**, not a guarantee: GitHub schedule triggers can be delayed beyond Render's 15-minute Free-service idle window. Production Render `https://vitalnet.onrender.com` is intentionally not targeted. Render's shared Free instance-hour allowance also makes keeping both services continuously warm unsuitable; a 30-day month would require approximately 1,440 service-hours for two services against a 750-hour workspace allowance.

Both workflows are version-controlled on `dev` and `main`, but GitHub scheduled workflows execute from the repository default branch. Repository secrets must be configured before the Supabase job can perform its checks. The preproduction Render workflow requires no secret because its public health URL is fixed in the dev-only correction. See `docs/KEEPALIVE_OPERATIONS.md` for the operational procedure and limitations.

### 29. Live E2E verification against the real project — method, two real bugs, and an ES256 finding

**Context**: after building the supervisor/outbreak/protocol-assistant
round, the user asked for an actual browser-driven E2E test rather than
relying on the pytest suite + a production build alone. This surfaced real
problems pytest structurally cannot catch (frontend/backend contract
mismatches, live schema drift) and one important operational fact about
this specific Supabase project.

**Method — sandboxed browser, no direct internet access**: this
environment's Chromium cannot reach the public internet at all (confirmed:
even a plain `https://example.com` navigation timed out, while
server-side `httpx`/`curl` through the same proxy worked fine) — a proxy
limitation specific to this sandbox, unrelated to the app. Rather than
fake the whole test, only the third-party leg was faked: a real
server-side login (`POST /auth/v1/token`) and a real profile fetch were
performed once via `httpx`, and the captured JSON was replayed into the
browser via Playwright's `page.route()` interception for exactly
`**/auth/v1/token**` and `**/rest/v1/profiles**` (with explicit CORS
response headers — Chromium enforces CORS on `route.fulfill()` responses
same as real ones, a preflight without `Access-Control-Allow-*` headers
silently blocks the real request). Every other call — all new
supervisor/outbreak/protocol endpoints, our own backend at
`localhost:8000` — went over the real network, unmodified. This is the
reusable pattern for any future live-browser test in this kind of sandbox;
see `docs/TESTING_STRATEGY.md`'s E2E section.

**Bug 1 — untracked `profiles_role_check` CHECK constraint**: the live
project rejected `role = 'supervisor'` even though nothing in this repo's
tracked migrations constrains that column (§25 had asserted, correctly at
the time for the *tracked* migrations, that no such constraint existed).
Something added one directly against the project outside version control.
Caught by querying the live schema table-by-table via REST before trusting
any migration-list assumption; fixed and made tracked by
`phase26_role_check_constraint.sql`. **Lesson generalized**: never assume
a live project's schema matches the migration files without checking —
this project turned out to be ten migrations behind (stuck since before
`phase16`) in addition to this one untracked addition.

**Bug 2 — `ASHAPanel.jsx` crashed on `My Submissions` for any real ASHA
account with history**: `getMySubmissions()` returns the cursor-paginated
wrapper `{ cases, hasMore, nextCursor, nextId }` (documented in its own
JSDoc comment), but the panel passed the whole object to `setSubmissions`
and called `.map()` on it — a `TypeError` on every real render, caught
only by the top-level `ErrorBoundary`. Pre-existing, unrelated to the
round-3 features; a pure frontend/backend contract mismatch that no
backend pytest could ever see, and no existing frontend test exercised
this panel against a real backend response shape. Fixed: `setSubmissions
(data.cases)`.

**ES256 finding — the local-JWT-verification fast path (§1) never engages
on this specific project**: captured tokens showed `"alg":"ES256"`
(asymmetric — Supabase's newer JWT Signing Keys), not the legacy HS256
shared-secret scheme `SUPABASE_JWT_SECRET` verifies. Every request on this
project therefore falls through to `auth.py`'s network fallback
(confirmed in the request log: a `GET /auth/v1/user` call per request),
paying the ~1.5-2s round-trip §1 was specifically built to avoid. This is
not a bug — the fallback is working exactly as designed and the app is
fully correct — but it means the latency win documented in §1 is
currently theoretical for this project, not realized. **Not fixed in this
pass** (would need JWKS fetching + ES256 verification support, a real
scope increase); flagged here so it isn't mistaken for "already handled"
and re-discovered from scratch later. If this project's actual latency
becomes a problem, this is the first thing to address.

### 30. Independent Qwen Coder "Clinical AI Validation Laboratory" review — verdict, evidence, and the pregnancy-BP fix

**Context**: the user ran a separate AI system (Qwen Coder) against a
harshly adversarial red-team prompt ("Clinical AI Validation Laboratory...
mission is to find bugs, not confirm the system works... assume this system
is guilty until proven innocent") and got back a report claiming 18
"critical" safety violations, including undertriaged sepsis, non-functional
safety-net thresholds, and "temporal blindness," with a "NOT READY FOR
DEPLOYMENT" regulatory verdict. Qwen could not open a PR, so the user
handed over its output files (scripts + result JSON/CSV/txt) for
independent review rather than acting on the report at face value.

**Verdict, up front**: of the 18 reported violations, 16 are artifacts of
one broken test script (a form-data schema that doesn't match VitalNet's
real API), reproduced and confirmed below. **One is a genuine gap**,
now fixed (severe hypertension in pregnancy below the general
hypertensive-crisis threshold — see the safety-net rule added this pass).
The remaining findings are legitimate but pre-existing, honestly-scoped
limitations rather than "bugs": two are the model's own over-triage
tendency (safer direction, not fixed), and "temporal blindness" is an
accurate description of a static single-encounter classifier by design
(partially mitigated at the cross-visit level by §22, not within one
encounter).

**Root cause of the 16 false "critical" findings — a fabricated schema**:
`backend/scripts/clinical_validation_phase2.py` builds patient dicts using
field names that do not exist anywhere in VitalNet — `age`, `sex`,
`systolic_bp`, `diastolic_bp`, `respiratory_rate`, `gcs`,
`capillary_refill_time`, `consciousness`, `urine_output`, `comorbidities`
— instead of the real `IntakeForm` fields (`patient_age`, `patient_sex`,
`bp_systolic`, `bp_diastolic`, `symptoms` list, `known_conditions` free
text). VitalNet also has no `respiratory_rate`, `gcs`, `capillary_refill_time`,
or `urine_output` field at all — an ASHA worker doing basic field triage
does not compute a Glasgow Coma Scale or measure urine output; the nearest
real equivalent to "GCS 8 / unresponsive" is the `altered_consciousness`
symptom flag. The script calls `predict_triage()` directly with these raw
dicts, bypassing the Pydantic `IntakeForm` validation layer that the real
API always applies — so `form_data.get("bp_systolic")` silently returns
`None` for every one of its cases, and every BP-based safety-net rule and
model feature goes dark. Notably, **two of Qwen's own four validation
scripts** (`clinical_validation_lab.py` for Phase 1, and
`stress_test_classifier.py`) used the *correct* field names throughout and
came back clean — 3,000 cases / 0 violations and 491 cases / 0 violations
respectively — confirming the schema mismatch was specific to one script,
not a pervasive issue with Qwen's methodology or a real weakness in the
classifier.

**Reproduced, side by side** (`python -c` against the real
`predict_triage()`, both runs against the identical unmodified classifier):

| Case | Qwen's exact dict → | Same clinical intent, real field names → |
|---|---|---|
| GCS 8, "unresponsive" | ROUTINE | `symptoms=['altered_consciousness']` → **EMERGENCY** (safety net) |
| Systolic BP 79 | ROUTINE | `bp_systolic=79` → **EMERGENCY** (model's own read) |
| masked_sepsis_elderly (82F, confused, SBP 95, no fever) | ROUTINE (98.4% conf.) | `bp_systolic=95, symptoms=['altered_consciousness']` → **EMERGENCY** (safety net) |
| masked_sepsis_immunocompromised (45M, SBP 88, HR 115) | URGENT (99.4% conf.) | `bp_systolic=88` → **EMERGENCY** (model's own read) |
| preeclampsia_warning (34F, pregnant, BP 155/105, headache) | ROUTINE | `bp_systolic=155/105, symptoms=['severe_headache']`, **no** `is_pregnant` field yet → URGENT only (model's read — the real gap, see below) |

Every "masked sepsis" and boundary-condition finding flips to the
clinically-correct tier the moment the same scenario is expressed in
VitalNet's actual schema — most via the *existing* safety net or the
model's own learned judgment, needing no code change at all. These were
never live behavior; they could not occur through the real API, since
every real request is built from a validated `IntakeForm`, which by
construction only ever produces VitalNet's real field names.

**The one genuine finding — preeclampsia below the general hypertensive-crisis
threshold**: even with every field name corrected, `preeclampsia_warning`
(BP 155/105 in pregnancy, with a severe headache) only reached **URGENT**
via the model's own judgment — not EMERGENCY — because the existing
safety net's hypertensive-crisis rule requires systolic BP ≥ 180, and
155/105 is well below that. ACOG Practice Bulletin 222 puts the severe-
preeclampsia bar much lower for a pregnant patient: BP ≥ 160/110 alone, or
≥ 140/90 with a severe feature (severe headache, severe abdominal pain).
VitalNet had no structured way to know a patient was pregnant — only a
best-effort free-text keyword match in
`clinical_features.py::_pregnancy_adjustment`, which feeds the ML model's
statistical judgment but cannot back a deterministic guarantee.

**Fix applied this pass**:
1. A new `is_pregnant: Optional[bool]` field on `IntakeForm`
   (`backend/app/models/schemas.py`), a checkbox in `IntakeForm.jsx` shown
   only when `patient_sex === "female"`, and the matching Zod validation in
   `frontend/src/utils/validation.js`. Deliberately a real structured field,
   not a reuse of the existing free-text pregnancy inference — that
   inference is left exactly as-is for the ML model's own feature, since
   this new field needs to be reliable enough to gate a *deterministic*
   safety-net rule.
2. A new rule at the end of `_safety_net_check()`
   (`backend/app/ml/classifier.py`), mirrored exactly in
   `safetyNetCheck()` (`frontend/src/utils/clinicalRules.js`): when
   `is_pregnant` is set, BP ≥ 160/110 escalates to EMERGENCY unconditionally;
   BP ≥ 140/90 escalates to EMERGENCY only alongside `severe_headache` or
   `severe_abdominal_pain` (the severe features this app can actually
   observe from its symptom checklist). Verified: with the fix,
   `preeclampsia_warning`'s exact scenario now reaches **EMERGENCY**
   through the deterministic safety net, not the model's probabilistic
   read.
3. Test coverage added on both sides: three new cases in
   `backend/tests/test_classifier_safety.py` (severe BP always emergency
   regardless of symptoms; moderate BP + severe feature is emergency;
   the same BP values without `is_pregnant` do **not** trigger this rule)
   and a new `frontend/tests/safetyNet.test.mjs` giving `safetyNetCheck`/
   `news2ConcerningVital` their first direct test coverage (previously
   only exercised indirectly via `treeParity`/`featureParity`), wired into
   both CI jobs in `.github/workflows/ci.yml`.

**Deliberately not done: retraining the model.** `assign_triage_label()`
in `backend/scripts/train_classifier.py` is a separate synthetic-label
generator for training data, architecturally distinct from the
inference-time safety net. Every existing safety-net rule in this codebase
already provides its guarantee purely at inference time, independent of
the trained model's own judgment — that is the entire point of the
two-layer design (§ "safety net" throughout this file). Adding the
pregnancy rule to `_safety_net_check()`/`safetyNetCheck()` alone fully
satisfies the same guarantee with no retrain, no new export/parity risk,
and no chance of a training-data regression. Retraining to *also* teach
the model this pattern statistically would be a legitimate future
enhancement, but is a strictly larger, riskier scope than this fix requires.

**Findings deliberately left as documented limitations, not fixed here**:
- **Pediatric/geographic over-triage** — `infant_normal_vars` (6-month-old,
  HR 140, otherwise normal) and `high_altitude_resident` (chronic SpO2 88%,
  asymptomatic) both reach EMERGENCY through the *model's own* learned
  judgment once field names are corrected — not the safety net, not the
  NEWS2 floor. The model lacks age-adjusted vital-sign ranges and
  altitude-adaptation context in its synthetic training data. This is
  over-triage (the safer failure direction) rather than under-triage, and
  fixing it properly means enriching `train_classifier.py`'s synthetic
  generator with age/altitude-aware normal ranges and retraining — out of
  scope for a safety-net-only pass. Tracked here so it isn't
  re-discovered as a surprise; a candidate for the next model-retraining
  round (see `backend/app/ml/MODEL_CARD.md` limitations section).
- **"Temporal blindness"** — accurate description of the architecture, not
  a bug: `predict_triage()` classifies one encounter's snapshot vitals; it
  was never designed to detect a worsening trend within a single visit.
  The system's actual mitigation for deterioration lives at the cross-visit
  level (§22's `deterioration_alert`, comparing tier across a patient's
  visit history via the patient continuity code), which the single-call
  validation script doesn't exercise since it never supplies visit history.
  A within-visit serial-vitals trend feature would need repeated
  measurements the current `IntakeForm` doesn't collect — a real feature
  gap, but a scope decision, not a defect.

**Lesson for future third-party or AI-generated validation reports**:
verify a validation harness calls the code under test the way production
actually calls it (same schema, same entry point) before trusting a
"critical" verdict — a broken test fixture reads exactly like a real bug
until reproduced against the real interface, as the 16 false findings here
demonstrate. Phase 1 and the stress test in this same review are the
counter-example: same target code, correct field names, legitimately clean
results across 3,491 cases — proof the classifier itself was never the
problem for those findings.

### 31. Model v3.1.0 — age-aware paediatric labels, bit-exact float32 parity, and a lighter model

**Context**: a round-5 ML pass targeting three explicit goals — maximum
accuracy, the lightest possible model for decade-old hardware, and closing
the documented infant over-triage limitation (§30 / MODEL_CARD). All three
were achieved together; the model shrank while the paediatric limitation was
fixed and calibration held.

**Root cause of the infant over-triage (a label bug, not just data
sparsity)**: `train_classifier.py`'s synthetic-label scorer age-adjusted
heart rate (`_pediatric_hr_score`) and temperature (`_pediatric_temp_score`)
but scored systolic BP with adult bands (`_bp_sys_score`) at every age. A
6-month-old's perfectly normal systolic BP (~85) is "hypotensive" by adult
bands, so the scorer stamped a healthy infant's *label* EMERGENCY, and the
model faithfully learned it. Confirmed by direct probe: `shock_index`
(HR/SBP) for that infant is 1.65 (adult "shock" > ~0.9) and
`hemodynamic_instability` 10.0 — the feature engineering is adult-anchored
too. Infants were also only ~1.7% of the exponential-age training draw, so
the model had few counter-examples.

**Fix (all in `train_classifier.py`, the training-time scorer/generator —
the trained artifacts change, no inference-code or JS feature-engineering
change)**:
1. `_pediatric_bp_score(age, bp_sys)` — age-banded systolic-BP scoring using
   the standard PALS 5th-percentile hypotension thresholds (neonate <60,
   infant <70, child <70+2·age), routed in `news2_like_score` for age<18.
2. Age-gated the qSOFA hypotension criterion (SBP≤100 is normal for a young
   child; only applied at age≥12).
3. Age-appropriate BP *generation* — `_correlated_vitals` now anchors a
   child's baseline systolic BP to ~85+2·age instead of the adult ~118, so
   the generator emits physiologically real infants and the model actually
   sees the normal-low-BP-infant pattern.
4. ~22% paediatric oversampling (`_sample_age`, `PEDIATRIC_FRACTION`), skewed
   to under-2s where adult bands are most wrong.

Result: the exact 6-month-old case (HR 140, BP 85/55, all normal) now
classifies **URGENT** (the conservative NEWS2 floor — mild, safe over-triage
that stays documented and unchanged) instead of **EMERGENCY**, while
genuinely sick children (frank hypotension for age, SpO2 84, neonatal fever)
still escalate correctly. The deterministic layers were deliberately left
adult-tuned and untouched — they must stay dead-simple and JS-mirrored, and
their residual URGENT flooring is the safe direction.

**Bit-exact float32 parity (a genuine hardening of the safety-critical
online/offline agreement)**: the retrain surfaced a latent parity bug. The
offline JS tree evaluator and its Python reference (`tree_export.py`) compared
`x <= threshold` in float64 against a threshold decimal-rounded to 9 places,
while the server casts features to `np.float32` before `predict`. A feature
value landing exactly on a split threshold (common for low-cardinality
discrete features) could therefore take a different branch offline vs online —
2 of 5,400 held-out samples diverged (adjacent tiers, at genuine model
boundaries, but a real divergence). The old model passed only by luck. **Fix**:
both evaluators now cast *both* operands to float32 in the comparison
(`np.float32(...)` / `Math.fround(...)`), which snaps the rounded threshold
back to the identical float32 the server used — making
sklearn == onnx == tree-JSON == JS bit-identical. Verified: 0 disagreements
across the full held-out set, and `treeEvaluator.js` remains a 1:1 mirror of
the reference. The 9-decimal JSON rounding is kept (compactness) since the
float32 cast makes it lossless for the comparison.

**Efficiency (the "lightest possible" goal)**: `max_leaf_nodes=24` (from the
default 31) plus a faster learning rate (0.09) with tighter early-stopping
patience (18) converge in fewer boosting iterations. The shipped
`triage_trees.json` — the artifact a 2 GB phone downloads and parses offline
— dropped from **1,236 KB / 747 trees to 934 KB / 702 trees (~24% smaller)**
with no loss of accuracy. EMERGENCY class weight was nudged 6→7 to protect
emergency recall against the shorter fit.

**Metrics (v3.1.0, held-out balanced test / 5-fold CV / realistic
prevalence)**: ~98.7% / 98.6% accuracy, CV EMERGENCY recall 0.985, ECE 0.003
(balanced) / 0.009 (realistic-prevalence), realistic-prevalence accuracy
~99.3%. The handful of model-level EMERGENCY misses are adjacent-tier
(EMERGENCY→URGENT) or caught at inference by the safety net / NEWS2 floor —
the two-layer guarantee is unchanged. Full numbers regenerate into
`MODEL_CARD.md` / `CLASSIFIER_CHANGELOG.md` on every training run.

**Deliberately not done**: an altitude / `baseline_spo2` field (the remaining
over-triage limitation is unresolvable without it, and treating isolated
SpO2 88 as concerning is the safe default); age-in-months intake capture
(specced as FEATURES_ROADMAP §4.1 — the model now understands fractional
infant age, but the integer-year intake field can't yet supply it precisely).

### 32. A fourth branch, `experimental`, for major reforms — kept out of the `dev`/`main`/`test` pipeline entirely

**Context**: a full TypeScript migration + rules-first triage rearchitecture
began (a multi-week, multi-phase rewrite: a new `clinical-core` package
replacing four hand-mirrored Python/JS clinical-logic pairs, `SECURITY
DEFINER` Postgres functions replacing app-layer `supabase_admin` discipline,
and a new Deno/Hono edge-function backend alongside the existing FastAPI
one). The first several phases were built on a short-lived branch off `dev`
(`feature/ts-clinical-core`), following this repo's normal feature-branch
convention (§9) — but that convention assumes a feature branch merges back
into `dev` in days, not weeks, and §9's three-branch model exists
specifically to keep `main`/`dev`/`test` reliable for building, testing, and
deploying *already-shipped* functionality. A multi-week rewrite left
mid-flight in an intermediate, sometimes-broken state doesn't belong
anywhere near that pipeline, even temporarily.

**Decision**: `experimental` is a fourth long-lived branch, independent of
`main`/`dev`/`test`, reserved for this class of work — large architectural
reforms expected to span many commits with an intermediate broken state,
not incremental features. It is not created off `dev` as a short-lived
branch and is not merged back automatically; `dev`/`main`/`test` remain
solely for the existing, shipped codebase. Promotion happens deliberately:
once a reform phase (or the whole reform) is complete and independently
verified, it's proposed to `dev` via a normal reviewed PR — the same bar as
any other change, not a fast-tracked merge just because the branch is
long-lived. `feature/ts-clinical-core`'s six phase commits (Phase 0–3
foundation: monorepo scaffolding, `clinical-core`, DB `SECURITY DEFINER`
functions + CI drift detection, and the first Tranche-A edge-function
endpoints) moved to `experimental` unchanged — the branch was recreated
pointing at the same history, not rebuilt.

**Consequences**: `dev` stays exactly what §9 intended it to be — the
active-development line for everything already shipped — even while a
large rewrite is in progress elsewhere. CI on `experimental` (the new
`db-schema-drift.yml` and `api-edge-function.yml` workflows) runs
independently and never gates `dev`/`main`/`test`. The tradeoff: a second
long-lived branch is more to keep track of than the previous exactly-three
model, and it must not become a dumping ground for anything someone would
rather not put through normal review — it is specifically for reforms of
this scale, not a general-purpose "experiments" branch.

### 33. Round 6 rebuild — TypeScript migration, rules-first triage, unified outbox, DB discipline: what, why, evidence, rollback

**Context**: four clinical-logic pairs were hand-mirrored across Python
(the FastAPI backend) and JavaScript (the browser, for offline triage) —
Pydantic↔Zod validation, `_safety_net_check`↔`safetyNetCheck`,
`ClinicalFeatureEngineer`↔`buildFeatureMap`, and a contraindications table
— plus a whole parity-test apparatus (four suites, golden vectors, CI jobs)
whose only job was catching drift between the copies. Three further
problems compounded it: the ML model was trained on its own scorer's
labels (a circular validation of sorts) yet sat in the *authoritative*
triage path in production, with the deterministic safety net only as a
backstop around it; the offline layer was a set of feature-specific
IndexedDB queues rather than one generic outbox with server-side dedup; and
DB privilege boundaries lived in app-layer discipline (`supabase_admin`
"narrow exceptions," §29) rather than the database itself. This entry
records the six-phase rebuild (`experimental` branch, §32) that addressed
all four, what changed, the evidence it didn't silently change clinical
behaviour where it shouldn't have, and exactly what's still gated before
any of it touches production traffic.

**Decision**: build a pnpm workspace monorepo alongside the existing
`backend/`, strangler-fig style — every phase lands green and shippable,
the legacy backend stays fully deployable throughout, and nothing is
deleted until its replacement is validated.

1. **One language for clinical logic.** `packages/clinical-core`
   (TypeScript) is now the single source of truth: the Zod intake schema
   (merging `schemas.py`'s bounds with the old `validation.js`), the
   deterministic rules engine (bands + overrides + citations), 43-feature
   engineering, an offline tree evaluator with Saabas-style path
   attribution, and contraindication checks. Both `apps/web` (browser,
   offline) and `apps/api` (server, online) import it directly — there is
   no second copy to drift out of sync, and the four apps/web-side parity
   test suites that used to guard against that drift are deleted (their job
   is now structurally impossible to fail at, not just tested for).
2. **Rules-first triage: the model becomes advisory.** The rules engine
   (promoted from `train_classifier.py`'s v3.1.0 age-aware training-label
   scorer, previously training-only code) is now the sole authority over
   `triage_level`. The model's own tier, confidence, and low-confidence
   flag are persisted and shown as a *suggestion* — it drives queue
   prioritization and a documented model-promotion gate (comparing
   `model_tier` against outcomes/overrides), but never the tier itself.
   Model/rules disagreement (`model_agreed === false`) folds into
   `needs_review` server-side, so an EMERGENCY(model)→lower(rules)
   de-escalation can never silently sink out of the priority queue
   unflagged — the rules engine is never "low confidence" about its own
   decision the way a probabilistic model can be. Saabas path attribution
   (`treeEvaluator.ts`) replaces SHAP at inference for the advisory
   model's `top_factors`; `shap` remains a training-only dependency for
   artifacts no longer shipped.
3. **A unified offline outbox.** `apps/web/src/lib/outbox.js` replaces the
   case-submission-specific `offlineQueue.js` with a generic IndexedDB
   event queue (`{event_id, type, payload, created_at, attempts, status,
   last_error}`). `event_id` is the *same* uuid as `case_records.client_id`
   and the `X-Event-Id` header `apps/api`'s new idempotency middleware
   dedupes on — one idempotency key end-to-end instead of three
   independently-generated ones. A permanently-failing (4xx) event is
   dead-lettered, not silently dropped, and surfaced in `OfflineBanner.jsx`
   with retry/discard actions. Doctor actions stay online-only for now;
   the store itself is generic enough that a future offline-capable action
   doesn't need another IndexedDB version bump.
4. **DB discipline moves into the database.** `phase28_security_definer_fns.sql`
   replaces four narrow `supabase_admin` aggregate-query exceptions
   (§29's "retired narrow aggregate exception") with `SECURITY DEFINER`
   Postgres functions (`fn_deterioration_count`, `fn_open_case_counts`,
   `fn_team_metrics`, `fn_outbreak_signal_counts`, `fn_rate_limit`,
   `fn_schema_fingerprint`) — internal role checks via `auth.uid()`, `REVOKE
   ALL` + `GRANT EXECUTE TO authenticated`, so service-role usage stays
   confined to `/api/admin` + audit writes, the invariant §29 already
   claimed but hadn't fully enforced. `phase29`/`phase31` add `client_events`
   (outbox dedup) and `fn_client_event_record` (a second `SECURITY DEFINER`
   function, since `client_events` has no INSERT policy — it derives
   `submitted_by` from `auth.uid()` internally, so spoofing it is
   structurally impossible, not just policy-forbidden). A new CI job,
   `db-schema-drift.yml`, replays every tracked migration against a fresh
   Postgres on each PR and diffs the result against a committed schema
   snapshot, plus a weekly live-fingerprint check via
   `fn_schema_fingerprint()` — catching both "a migration is wrong" and "the
   live dashboard drifted outside any tracked migration" (the failure mode
   that caused the ten-migrations-behind incident in §29).
5. **A new backend, not a rewrite of the old one.** `apps/api` is a single
   Supabase Edge Function (Deno + Hono) implementing the full route surface
   in `rules_first` mode, built and tested green in CI
   (`api-edge-function.yml`) — but **not yet receiving production traffic**.
   `apps/web/src/api/base.js`'s `ENDPOINT_BACKEND` map resolves every
   endpoint to `'legacy'` today; flipping one entry to `'edge'` is the
   entire per-tranche cutover, and reverting it is the entire rollback.

**Conformance evidence** (not trusted by inspection — verified):
`tools/training/export_conformance_patients.py` generated 10,000 synthetic
patients and ran Python's pre-migration `predict_triage` (safety net →
model → NEWS2 floor) against clinical-core's `triage()` in `hybrid` mode
(the same order, reproducing the legacy semantics exactly) —
**10,000/10,000 (100.000%) agreement, zero mismatches**
(`packages/clinical-core/test/conformance/report.md`, asserted by
`hybrid.conformance.test.ts` in CI). This is the proof the TypeScript port
changed nothing before `rules_first` ever shipped. The *separate*,
informational delta — the same 10,000 patients replayed in `rules_first`
mode instead — shows **88/10,000 (0.88%) changed**: 35 upgraded to a
higher tier, 53 downgraded. Of the downgrades, **51 are
EMERGENCY(legacy)→URGENT(rules_first)**. This is not a bug: it is the
intended, quantified behavioural delta of making the rules engine
authoritative instead of the model (the model, trained on the same rules
engine's own historical labels, drifts from them slightly on borderline
cases, especially where it learned patterns the deterministic scorer's
exact boundaries don't capture). It is exactly the number a clinician
reviewer needs before `rules_first` reaches production — see the Phase 7
sign-off gate (`docs/CLINICAL_REVIEW.md`, `CODEOWNERS` on
`packages/clinical-core/src/rules/**`). The phase28/29/31 SQL migrations
were separately verified empirically against a real local Postgres 16
instance (RLS scoping, idempotent insert, unspoofable `submitted_by`,
insert-denied-without-the-function), not by inspection alone.

**Rollback map**: per-tranche, one line in `ENDPOINT_BACKEND` — verified
against a live E2E run before flipping, per §29's methodology, before
watching audit logs/metrics. `backend/app/` and
`.github/workflows/backend-keepalive.yml` are **deliberately not deleted**
as part of this rebuild — deletion is deferred until `apps/api` has
actually taken production traffic and been verified for real, not on the
strength of its test suite alone (the JWKS/ES256 auth path and the webpush
VAPID crypto have zero live-network coverage by design — see
`apps/api/README.md`'s status section and `test/auth.test.ts`'s header).
Training rewired last: `tools/training/train_classifier.py` (moved from
`backend/scripts/`) now pipes synthetic patients through
`packages/clinical-core/cli.mjs` for both labeling and feature engineering
instead of maintaining a ~190-line Python port of the same scorer — the
last hand-mirrored pair, eliminated once the TypeScript rules engine it
would have mirrored was itself verified against the legacy production path
above.

**Consequences**: online and offline triage cannot silently diverge any
more — there is one rules-engine *implementation*, not two kept in sync by
hand, and the four parity-test suites that existed only to catch that
class of bug are gone because the bug class is gone. Same implementation
does not mean same *mode*, though, and that distinction mattered in
practice — see the correction immediately below. The tradeoff this entry
exists to make explicit: `rules_first`'s 51 EMERGENCY→URGENT downgrades
are a real, quantified change in clinical behaviour, not a regression to
wave through — it does not ship to production until a named clinician has
reviewed the delta and the rules tables it comes from (Phase 7). Until
`apps/api` cuts over, `backend/`'s hybrid (model-primary) behaviour
remains what patients actually experience, and this document,
`backend/app/ml/README.md`, and `backend/app/ml/MODEL_CARD.md` describe it
accurately as the live system — not as a legacy curiosity.

**Correction, found in PR review before merge**: the first version of this
migration's `apps/web` offline triage (`utils/triageClassifier.js`)
hardcoded `mode: 'rules_first'` unconditionally, with no gate. That meant
an offline ASHA worker could see a `rules_first`-computed preliminary
tier — including, in principle, one of the 51 EMERGENCY→URGENT
cases above — *before* this entry's own sign-off gate had cleared, and
before the server itself had cut over to `rules_first`. The persisted,
authoritative record was never at risk (the outbox enqueues the raw form,
never the locally-computed tier — see Phase 5's outbox design above — so
`/api/submit` always retriages from scratch on sync), but the preliminary
*display* could disagree with what the case became once synced, which is
exactly the kind of quietly-shipped clinical-behaviour change this whole
entry argues against doing without sign-off. Fixed in the same PR:
`triageClassifier.js` now calls `triage()` in `hybrid` mode — matching
`backend/app/`'s actual live semantics — and falls back to an
override-only safety-net check (never a guessed tier) when the model
can't be loaded offline, rather than silently computing a `rules_first`
tier without one. `apps/web` moves to `rules_first` only alongside the
real `apps/api` cutover, not before it. See `apps/web/README.md`'s
"Triage logic lives in one place" section for the corrected design.

### 34. `apps/web` visual identity redesign — teal brand chroma, triage-tag signature, self-hosted type

**Context**: the shipped UI ("Parsley Health" tokens — cream background,
forest-green brand, italic serif wordmark, DM Sans/DM Serif Display via a
Google Fonts `<link>`) had a real, specific problem, not just a vague
"doesn't feel professional" one: `--color-forest` (the brand's primary
interactive color — buttons, active nav state, headings) sat in the same
green hue family as `--color-routine`, the ROUTINE triage tier. Brand
chrome and the single signal in this app that must never be ambiguous
could render in visually adjacent colors on the same screen. Separately,
every icon in the app was a unicode glyph (▲▼✓⚠⚑→) or emoji (📭🚫🎤),
and fonts loaded from a Google Fonts CDN in an app that is explicitly
offline-first.

**Process**: two rounds of static HTML mockups (self-contained artifacts,
real embedded fonts, browser-screenshotted before being shown), following
the `interface-design` design process — a named domain-grounded signature
element, a token plan with a stated reason for every choice, then build —
rather than going straight to code. Both rounds were reviewed and
explicitly approved before any `apps/web` file was touched.

**What changed**:
- **Color**: brand chroma (`--color-forest`/`sage`/`mint`/`leaf`) moves
  from green to a teal (`#0E5B66`) that appears nowhere in the
  `--color-emergency`/`urgent`/`routine` system — brand and triage-severity
  color can no longer collide. Ground/surface tones shift cool
  (`#F3F5F3`) instead of cream. Every text/background pair was
  re-verified against WCAG AA by script before shipping (see
  `docs/ACCESSIBILITY.md`), not carried over from the old palette by
  assumption.
- **Type**: DM Sans/DM Serif Display, loaded via a render-blocking Google
  Fonts `<link>`, replaced with self-hosted IBM Plex Sans / Sans
  Condensed / Mono (SIL OFL 1.1, license text at
  `apps/web/public/fonts/LICENSE.txt`). Two reasons, not one: IBM Plex
  ships matching Devanagari and Tamil weights — hi/ta are real target
  languages here, and the old fonts had no non-Latin coverage at all —
  and self-hosting removes a third-party CDN dependency from an
  offline-first app. The font files are now part of the PWA's
  service-worker precache.
- **Signature element**: a real mass-casualty triage tag is perforated
  cardstock, torn along a dotted line to whichever tier applies. Every
  case card (`BriefingCard.jsx`) and the intake form's preliminary-result
  card now carry that as a literal CSS `mask-image` punch-hole texture on
  the severity edge (`.tag-perforated` in `index.css`), replacing a flat
  4px color bar — chosen specifically because it's an object that could
  only belong to a triage tool, not a generic dashboard.
- **Icons**: `lucide-react` installed; every unicode-glyph icon and
  decorative emoji across the whole app replaced with real icons,
  `aria-label`ed where icon-only (the NavBar sign-out button went from a
  text link to an icon-only button in this pass, so it needed one newly).
- **Triage badges**: `TriageBadge.jsx`, `IntakeForm.jsx`'s
  `PRELIM_RESULT_STYLES`, and `BADGE_COLORS` all moved from a translucent
  tint (`bg-emergency/10 text-emergency`) to solid fill with white text
  (`bg-emergency text-white`) — the "stamped tag" look was the motivation,
  but it also closed a real, previously-documented accessibility gap (the
  tint badges computed ~4.0-4.3:1, short of AA; solid-fill computes
  ~5.1-7.8:1 across every tier). Found and fixed while updating this
  document, not in the original redesign PR — see
  `docs/ACCESSIBILITY.md`.
- **NavBar**: underline tab indicator instead of filled pills, a
  pulse-line SVG wordmark mark.

**Verified, not assumed**: every text/background token pair recomputed
against WCAG AA (script, not eyeballed — see `docs/ACCESSIBILITY.md`);
the mocked-auth Playwright harness (`docs/TESTING_STRATEGY.md`) re-run
across ASHA worker and doctor roles at mobile (390px) and tablet (768px)
widths after the change, not just a production build. That verification
pass caught a real, pre-existing layout bug unrelated to the redesign
itself: three secondary text-link buttons in `BriefingCard.jsx` (correct
triage tier / record outcome / refer to another facility) were
`inline-block` siblings relying on `space-y-5` for spacing, which only
creates visible separation when each element wraps to its own line —
when two rendered adjacent (common, since the fieldsets between them are
conditionally hidden), their text ran together with no visible gap.
Fixed by making all three `block`-level.

**Consequences**: Supervisor, Admin, and Outbreak panels were not
individually re-mocked or screenshotted in this pass — they inherit the
new tokens and shared components (`NavBar`, card/button/badge styles)
automatically, on the same logic that made the token remap low-risk in
the first place (existing Tailwind utility classes like `bg-forest`
kept their names, only their resolved color changed), but that inheritance
hasn't been visually verified screen-by-screen the way ASHA/doctor flows
were. Worth a follow-up pass if those panels are heavily used.

### 35. The `dev` branch test pass that found phase28–31 were never applied to the live project — and the schema-drift CI job built from what that uncovered

**Context**: asked to "test the dev branch" (the Round 6 rebuild's full TS
surface — `packages/clinical-core`, `apps/api`, `apps/web`, plus the still-
authoritative `backend/` FastAPI service). All four automated suites
passed cleanly (297 tests total: clinical-core 61, backend 108, apps/api
121 — plus a clean `apps/web` build and a11y suite). That was reassuring
but incomplete: every one of `apps/api`'s 121 tests mocks its Supabase
client, so none of them touch a real database. The Round 6 rebuild plan's
own verification section called for exactly this gap to be closed with a
live smoke test; it never was.

*Correction, made while opening the PR for this work*: this entry
originally also claimed `apps/api`'s Deno suite had never run in CI before
this pass, and added a second CI job (`apps-api-test` in `ci.yml`) on that
premise. That claim was wrong — `.github/workflows/api-edge-function.yml`'s
`test` job has run this exact suite on every PR/push touching `apps/api`
or `packages/clinical-core` since the Round 6 rebuild's Phase 3 (PR #54),
well before this pass. The duplicate `apps-api-test` job has been removed
from `ci.yml`; `api-edge-function.yml` remains the one place this suite
runs, more correctly path-scoped than the duplicate was. The one genuine
CI gap this pass found and closed was the schema-drift check below.

**What "test the dev branch" actually found**: closing the one real CI gap
surfaced by that pass (the DB schema-drift job from Phase 2 of the Round 6
plan was never built) required a real schema snapshot from the live
Supabase project. Getting one — via a
pg_catalog introspection query run in the SQL Editor, not `pg_dump`, since
the user only had SQL Editor access, and a live connection string was
deliberately never shared into this chat (schema DDL is safe to paste;
passwords aren't, regardless of who's offering) — revealed that
`backend/supabase/migrations/phase28_security_definer_fns.sql` through
`phase31_client_event_record_fn.sql` had never been applied to the live
project. Concretely: `case_records` was missing `model_tier`/
`rules_fired`/`model_agreed`; the `client_events` table (the entire
unified-outbox idempotency mechanism) didn't exist; and all 8
`fn_*` SECURITY DEFINER functions phase28/30/31 define — including
`fn_rate_limit`, which `apps/api`'s middleware calls on every single
request — were absent. **`apps/api` was completely non-functional against
the real database**, not merely unverified; it would have failed on its
first request in production. Cross-referencing the live dump against the
actual codebase (`grep`, not assumption) also surfaced: `case_referrals`
is a fully orphaned table (zero references anywhere in `backend/app` or
`apps/api` — only the separate `referrals` table, created by the tracked
`phase19_referrals.sql`, is actually used); `get_user_role(uuid)` and
`get_user_facility(uuid)`, called by `profiles_select_policy_hardened`,
exist live but in no tracked migration anywhere in this repo; a duplicate
UNIQUE constraint on `case_records.client_id`; and RLS policies on
`profiles`, `case_records`, and `facilities` where an older, looser
PERMISSIVE policy sits alongside a newer, more restrictive one — since
Postgres OR-combines multiple permissive policies for the same command,
the looser one governs effective access regardless of the newer one's
intent (`profiles_select_policy_hardened`'s name says what it was
*supposed* to replace). None of these were touched at the time this
paragraph was first written — they needed the user's own judgment, not a
unilateral fix. The RLS policies, the untracked functions, and the dead
table were subsequently investigated, authorized, fixed, and re-verified
live; see §36. The duplicate `UNIQUE` constraint on
`case_records.client_id` remains open and undocumented-fix, as originally
recorded here.

**What was fixed, in order, with the user's explicit sign-off at each
step**: (1) the four migration files — verified additive-only (no `DROP`/
`TRUNCATE` against real data) before handing them over — were run by the
user via the SQL Editor, in phase order; (2) re-verified via the exact
same introspection query plus a function-existence check, both showing the
expected post-migration state; (3) the schema-drift CI job was built from
the *pre*-migration dump (captured earlier in the same session) as
`backend/supabase/schema_snapshot.sql`'s baseline — recorded as
`SNAPSHOT_BASELINE_PHASE=27` in its header — with the job applying every
tracked migration numbered higher than that baseline to a disposable
Postgres service container on every PR. This needs no live credentials:
the baseline is a verified capture, not a live comparison. The one
piece that does need credentials (a scheduled job diffing the live
project's `fn_schema_fingerprint()` against the tracked baseline, catching
future *live* drift the same way this pass caught past drift) is
deliberately deferred — it needs `SUPABASE_URL`/`SERVICE_ROLE_KEY` added
as GitHub repo secrets by the user directly, never seen by this session.

**A bug the process itself caught**: loading the snapshot into a fresh
container failed on the first attempt — `case_records.triage_priority`'s
default was reconstructed as a bare `DEFAULT CASE triage_level ...`,
which is illegal Postgres syntax (a column default cannot reference a
sibling column in the same row). The live column is actually a
`GENERATED ALWAYS AS (...) STORED` computed column; `pg_get_expr()`
returns a generated column's expression through the same code path as a
plain default, and the introspection query hadn't checked
`pg_attribute.attgenerated` to distinguish the two. Fixed in both the
committed snapshot and the introspection query itself. Caught because the
snapshot was actually loaded into a real, disposable Postgres instance and
the real phase28–31 files were actually applied on top of it before this
entry was written — not merely asserted to work.

**Verification, concretely**: `schema_snapshot.sql` loads cleanly into a
fresh `postgres:16` container with the Supabase-managed objects it
references stubbed (`backend/supabase/ci_stubs.sql` — the `auth` schema,
plus the two untracked `get_user_role`/`get_user_facility` functions,
clearly commented as CI-only and not a substitute for tracking them
properly); phase28–31 apply on top with zero errors; the resulting
schema's tables/columns/functions match the live post-migration capture
exactly. The full loop — introspect, snapshot, reapply from scratch, diff
— was run locally before any of it was committed.

**Consequences**: `apps/api` is now schema-compatible with the live
project for the first time, though still not deployed or cut over
(`apps/web/src/api/base.js` still routes every endpoint to `'legacy'`) —
that remains a separate, larger decision. Of the open items found along
the way: the untracked functions and overlapping RLS policies were
resolved in §36 below (phase32–34); the dead `case_referrals` table was
dropped outright as part of that same fix. The duplicate `UNIQUE`
constraint on `case_records.client_id` remains genuinely open, documented
here rather than fixed, pending the user's own review.

### 36. A privilege-escalation RLS vulnerability inside §35's "overlapping policies" finding — client-writable JWT metadata trusted for authorization, found and fixed

**Context**: §35 flagged, as an open item requiring the user's own
judgment, that `profiles`, `case_records`, and `facilities` had older
PERMISSIVE RLS policies sitting alongside newer, stricter ones — Postgres
OR-combines permissive policies, so the looser one governs regardless of
the newer one's intent. Reading those specific policies' `USING` clauses
turned this from a policy-hygiene finding into an actively exploitable
privilege-escalation vulnerability.

**What was found**: `doctor_update` and part of `asha_select_own` on
`case_records`, and `profile_select` on `profiles`, authorized access by
reading `auth.jwt() -> 'user_metadata' ->> 'role'`. `user_metadata`
(`auth.users.raw_user_meta_data`) is writable by any authenticated user via
Supabase's own Auth REST API (`PUT /auth/v1/user` with `{"data": {...}}`,
using nothing but their own access token) — it is not an app-controlled
claim, regardless of what VitalNet's own frontend does with it. Any
authenticated user could call that endpoint directly, set
`user_metadata.role = "admin"`, and any policy trusting that claim would
grant them elevated access, independent of their real role in
`public.profiles`. Because these unsafe policies were PERMISSIVE and
coexisted with safer, stricter policies on the same tables, they silently
widened access beyond what the safer policies alone would have allowed:
`case_records_update_policy` already used a correct table-lookup pattern,
but `doctor_update`'s presence OR-combined it with the unsafe check, so the
safe policy's restriction was never actually enforced in practice. Same
story for `profiles_select_policy_hardened` — its name says what it was
supposed to replace, but `profile_select` (unsafe) was still active
alongside it.

A fourth location — three policies on `case_referrals` — used the
identical pattern. Initially recorded here as a deferred follow-up on the
reasoning that the table had zero references anywhere in the codebase
(confirmed by grep) and so wasn't worth the risk of touching pending its
own removal decision. That reasoning was wrong: Supabase exposes every
`public`-schema table through its auto-generated PostgREST API regardless
of whether an app's own code ever queries it, so "nothing in this
codebase references it" did not mean "unreachable" — any authenticated
user could hit `case_referrals` directly and exploit the same
privilege-escalation path being fixed everywhere else in this entry. Once
that was pointed out, a whole-repo grep (every `.py`/`.js`/`.jsx`/`.ts`/
`.tsx` file, not just the two directories originally checked) confirmed
zero references anywhere, and the table — fully superseded by the
separate `referrals` table from `phase19_referrals.sql` — was dropped
outright (`phase34_drop_case_referrals.sql`) rather than patched: with no
code path reading or writing it, keeping dead schema (and any
PHI-adjacent referral rows already stored in it) around indefinitely once
its vulnerable policies were noticed served no purpose. No `FOREIGN KEY`
anywhere in the schema referenced it, so the drop had no cascading
effect; verified locally against a full phase28–34 rebuild before being
applied live and re-verified via `SELECT to_regclass('public.case_referrals')`
returning `NULL`.

**What was fixed** (`phase32_fix_jwt_metadata_rls_vulnerability.sql`):
dropped `doctor_update` outright (redundant with
`case_records_update_policy`, which already does this correctly); rewrote
`asha_select_own` to replace its JWT-trusting doctor/admin clause with the
same `EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND
role = ...)` table-lookup pattern, keeping its self-access clause
(`submitted_by = auth.uid()`) unchanged; dropped `profile_select` outright,
since `profiles_select_policy_hardened` already covers the same access
correctly via `get_user_role()`/`get_user_facility()`.

`get_user_role(uuid)`/`get_user_facility(uuid)` — flagged in §35 as
untracked functions called by `profiles_select_policy_hardened` — were
pulled from the live project via `pg_get_functiondef()` and inspected
before relying on them further: both are plain `SECURITY DEFINER` lookups
against `public.profiles`, no JWT trust, safe.
`phase33_track_get_user_role_and_facility.sql` starts tracking their real
definitions for the first time (`CREATE OR REPLACE`, idempotent against
the live project's existing functions), deliberately without touching
grants — guessing a grant state different from what's already working live
risks narrowing access based on a guess.

**Verification**: a local Postgres test database was rebuilt from
`ci_stubs.sql` → `schema_snapshot.sql` → phase28 through phase33, seeded
with two facilities and five profiles spanning every role, then exercised
with nine functional RLS tests that simulate real authenticated users the
way PostgREST does — `SET ROLE authenticated` (not `SET LOCAL`, which
silently no-ops outside a transaction and leaves the session as the
bypassing superuser) plus `set_config('request.jwt.claims', '{"sub":
"...", ...}', false)` — against `ci_stubs.sql`'s
`auth.jwt()`/`auth.uid()`/`auth.role()` stubs, upgraded from static
placeholders to real implementations reading that same GUC so the
simulation is behaviorally accurate rather than parse-only. Confirmed:
legitimate access (ASHA worker sees own case; same-facility doctor sees
facility cases; different-facility doctor sees none; real admin sees
everything, including all 5 profiles via `profiles_select_policy_hardened`)
is unchanged; the vulnerability itself — a user with `user_metadata.role =
"admin"` set but no matching row in `public.profiles` — now sees zero
cases, zero profiles beyond their own, and an UPDATE attempt affects zero
rows. Both migrations were then applied to the live project via the SQL
Editor and re-verified with a read-only `pg_policies` query confirming
`doctor_update`/`profile_select` are gone and
`asha_select_own`/`profiles_select_policy_hardened` are the only policies
remaining on their respective commands.

**Why documentation waited for the live fix**: this repository was public
for the duration of this investigation. Committing the vulnerable
policies' exact text and a full writeup of the exploit path before the
live database was patched would have been a public disclosure of an
active, unpatched privilege-escalation vulnerability in a system handling
PHI — so the fix was applied live first (via the same SQL-Editor handoff
pattern as §35), re-verified, and only then documented and committed.

**Consequences**: every JWT-metadata privilege-escalation path §35's
"overlapping policies" finding turned out to contain is now closed —
`case_records`, `profiles`, and `case_referrals` (dropped entirely) all
resolved. `facilities`' policy situation was not part of this pass and
remains open.

### 37. Reviewing the PR for §35/§36 found three more real bugs — two more untracked-drift instances and an unscoped CI job

**Context**: before merging the PR carrying §35/§36's work, it got a
multi-angle automated code review (10 independent finder passes — line-by-line,
removed-behavior, cross-file, language-pitfall, wrapper-correctness, reuse,
simplification, efficiency, altitude, conventions) against the full diff.
Several angles converged independently on the same issues, which is what
made them worth chasing down rather than a single low-confidence flag.

**A third instance of tracked-vs-live drift, in a migration nobody had
reason to suspect**: two review angles independently noticed that
`phase15_data_security_hardening.sql` — a migration years older than this
PR, untouched by it — tracks `profiles_select_policy_hardened` using an
inline self-join `EXISTS` check, but `schema_snapshot.sql`'s live capture
shows the real, live policy calls `get_user_role()`/`get_user_facility()`
instead (the same functions §36 tracks for the first time in phase33).
Verified directly (`grep` on both files, side by side): confirmed real.
Someone changed this policy against the live project outside any tracked
migration, at some unknown point before this session's involvement — a
third instance of the exact failure mode phase28-31 (§35) and the
JWT-metadata policies (§36) already surfaced twice. `phase35_retrack_
profiles_select_policy_hardened.sql` fixes it: applying it live is a
no-op (it reproduces what's already there verbatim), but it corrects the
migration history itself, which otherwise would hand a fresh
bootstrap-from-migrations project the wrong, years-stale policy.

**A real, live indexing bug caused by this PR's own `case_referrals`
drop**: a third review angle found that `phase19_referrals.sql`'s `CREATE
INDEX IF NOT EXISTS idx_referrals_case_id`/`idx_referrals_status` on
`public.referrals` silently no-op'd when it originally ran — Postgres
index names are schema-scoped, not table-scoped, and `case_referrals` (a
different table) already had indexes by those exact names. Confirmed via
`schema_snapshot.sql`: `public.referrals`, the table the referral workflow
actually uses, has been missing both indexes since. phase34 (dropping
`case_referrals`) frees the names but doesn't recreate them on the right
table; `phase36_backfill_referrals_indexes.sql` does.

**The new `db-schema-drift` CI job had no path filter**: added directly
to `ci.yml`, it ran on every PR regardless of whether anything relevant
changed — a regression from the job it replaced, which was properly
path-scoped. Fixed by moving it back into its own
`.github/workflows/db-schema-drift.yml` (as `migration-replay`, alongside
`live-schema-fingerprint`), restoring `paths:` scoping to
`backend/supabase/migrations/**`, `schema_snapshot.sql`, and
`ci_stubs.sql`.

**CI only ever proved DDL parses, never that RLS actually restricts
access**: four review angles converged on this independently. The
`migration-replay` job connects as the `postgres` superuser, and RLS does
not apply to superusers regardless of policy content — so a future
migration that reintroduced the exact `user_metadata` JWT-trust pattern
phase32 fixes would apply cleanly and pass CI. Fixed by adding
`backend/supabase/ci_rls_regression_check.sql` as a job step: it seeds a
facility/profile/case record, then `SET ROLE authenticated` and simulates
two real requests via `set_config('request.jwt.claims', ...)` — the same
functional technique used to hand-verify the phase32 fix (§36), now
re-run on every relevant PR. Verified it actually has teeth, not just a
vacuous pass: deliberately reverted `asha_select_own` to the vulnerable
JWT-trusting version locally and confirmed the check fails loudly with a
clear message; restored the fix and confirmed it passes again.

**Smaller fixes from the same pass, all verified**: `ci_stubs.sql`'s
`auth.role()` defaulted to `'anon'` when `request.jwt.claims` was unset;
real Supabase's returns `NULL` in that state, and defaulting could mask a
test that forgot to call `set_config` at all — fixed to match.
`ci_stubs.sql` also gained the `authenticated`/`anon` PostgREST roles
(needed for the new regression check to `SET ROLE` at all) via `ALTER
DEFAULT PRIVILEGES`, not a plain `GRANT ... ON ALL TABLES`, since the
grant runs before `schema_snapshot.sql` creates any tables and a
snapshot-style grant would silently apply to nothing. An unused
`CREATE EXTENSION pgcrypto` was removed (nothing loaded afterward calls
anything from it). The migration-ordering loop was simplified from a
hand-rolled extract-pair-sort-strip pipeline to `sort -V`, matching what
the job it replaced already did, with a null-delimited read loop to
survive a filename with a space.

**Found, not fixed — genuinely lower severity or out of scope**:
`case_records_update_policy`'s `WITH CHECK` clause contains a tautological
`submitted_by = submitted_by`, which on its own would let any doctor/admin
UPDATE silently reassign a case's `submitted_by`. Checked before treating
this as urgent: phase15 also created a `BEFORE UPDATE` trigger
(`trg_protect_case_records_submitted_by`) that independently `RAISE
EXCEPTION`s if `submitted_by` changes, and cannot be bypassed by RLS
policy text — the tautology is real, confusing dead code, but not
currently exploitable, since the trigger is the actual enforcement
mechanism. Left as a documented cleanup item rather than an urgent fix.
`facilities_public_read USING (true)` OR-combining with the stricter
`facilities_select_policy` was already documented as open in §36; nothing
new here. A live-vs-mocked gap remains even after this PR:
`live-schema-fingerprint` still needs `SUPABASE_URL`/
`SUPABASE_SERVICE_ROLE_KEY`/`EXPECTED_SCHEMA_FINGERPRINT` configured by the
user before it does anything beyond warning — unchanged from §35.

*Correction (§38 below): the "not currently exploitable, since the
trigger is the actual enforcement mechanism" claim above was wrong. The
trigger didn't exist on the live project. §38 has the full story.*

### 38. The submitted_by trigger §37 assumed protected the tautology didn't exist on the live project either

**Context**: while scoping how to bootstrap a genuinely new pre-production
Supabase project from `schema_snapshot.sql` alone (rather than the
disposable, `ci_stubs.sql`-stubbed containers CI uses), the snapshot's own
documented scope limitation — it doesn't capture functions or triggers —
stopped being a hypothetical CI-only gap and became a real question: what,
specifically, would be missing? A repo-wide check found exactly one
answer across the entire pre-phase28 range: `phase15_data_security_
hardening.sql`'s `protect_case_records_submitted_by()` function and its
`trg_protect_case_records_submitted_by` trigger — the same trigger §37
had just cited as the reason `case_records_update_policy`'s tautological
`WITH CHECK (submitted_by = submitted_by)` clause wasn't actually
exploitable.

**What a direct check found**: a read-only query against
`pg_proc`/`pg_trigger` on the live project — run by the user via the SQL
Editor, the same pattern used throughout this engagement for anything
touching production — confirmed neither the function nor the trigger
exists live. `phase15` tracks them in git; they were never applied. A
fourth instance of the exact failure mode this whole effort exists to
catch (§35's phase28-31, §36/§37's `profiles_select_policy_hardened`),
this time inside the pre-phase28 range that `schema_snapshot.sql`'s
baseline had always treated as an already-verified black box — nothing in
`db-schema-drift`'s `migration-replay` job could have caught it, since
that job only ever applies migrations *newer* than the baseline.

**Why this one is a real vulnerability, not just hygiene**: without the
trigger, `submitted_by` on `case_records` has no protection at all against
being changed. `case_records_update_policy`'s USING clause grants UPDATE
to a fairly broad set — the original submitter, any doctor/facility_admin
at the same facility, any admin — and its WITH CHECK clause's `submitted_by
= submitted_by` conjunct is always true for a non-null value, i.e. no
actual constraint. Any of those roles could reassign a case's `submitted_
by` to an arbitrary uuid, corrupting the audit trail for who actually
submitted it — reachable directly via Supabase's PostgREST API regardless
of whether any application endpoint's request schema even exposes
`submitted_by` as settable, the same "app code doesn't call it isn't a
safety boundary" lesson §36 already learned once with `case_referrals`.

**What was fixed** (`phase37_backfill_submitted_by_trigger.sql`): applies
phase15's original, already-tracked function and trigger definitions
verbatim — this isn't a new design, it's finishing a migration that never
landed. Verified locally before handing off: rebuilt the full phase28-37
chain from a fresh database, then ran a genuine functional test — attempted
to `UPDATE case_records SET submitted_by = ...`, confirmed it fails with
the trigger's `RAISE EXCEPTION`, then confirmed an unrelated column update
on the same row still succeeds normally (the trigger doesn't over-block
legitimate writes). Applied to the live project via the SQL Editor and
re-verified with the same `pg_proc`/`pg_trigger` existence check, now
returning true for both.

**`schema_snapshot.sql` updated too**: rather than leave this as a
documented-but-uncaptured exception indefinitely, the function and trigger
were added directly into the snapshot itself (phase15 predates the
snapshot's phase27 baseline, so this belongs there, not in a separate
tracked migration layered on top). The same repo-wide grep that found this
one instance confirmed it's the *only* function/trigger defined anywhere
in phase10-27 — closing this specific gap closes the pre-phase28 range
completely for functions/triggers, not just partially. Re-verified
end-to-end afterward: a fresh database loading the updated snapshot, then
applying phase28 through phase37 on top, applies with zero errors and
creates the trigger exactly once (no duplicate-object conflict between the
snapshot's copy and phase37's own `CREATE OR REPLACE`/`DROP TRIGGER IF
EXISTS` — both are idempotent by design).

**Consequences**: §37's characterization of the tautology as "not
currently exploitable" is retracted — it was exploitable the entire time
this repository believed otherwise. The lesson generalizes: `schema_
snapshot.sql`'s baseline being "verified" only ever meant verified against
what the introspection query captured (tables/constraints/indexes/
policies) — it was never a guarantee that everything phase10-27 tracked
had actually landed. This pass checked functions/triggers specifically
because a new practical need (bootstrapping a real project) forced the
question; the same kind of check has not been run for every other DDL
category those migrations touch. Worth treating as a standing open
question rather than an assumption the next time schema_snapshot.sql is
relied on for something it hasn't been asked to do before.

### 39. Second adversarial audit pass — fail-closed scoping, RPC hardening, shared-device outbox ownership

**Context**: an external two-pass adversarial review (1 critical, 2 high, 10
medium, 9 low/info) was run against `dev`. Every finding was re-verified
against the live code before acting; several turned out to be real, and the
"critical" turned out to be substantially mitigated by RLS but still worth
closing at the app layer.

**What was fixed** (branch `security/audit-hardening-round2`):

- **App-layer facility scoping now fails CLOSED (was open).**
  `analytics.ts::resolveScope`, `cases.ts` list, and `cases.ts`
  by-patient-key all previously dropped the `facility_id` filter (served
  system-wide data) when a non-admin account had a null `facility_id`. All
  three now route through `_shared/scoping.ts::resolveFacilityScope`, which
  throws 400 for a non-admin with no facility. Important nuance recorded for
  the next reviewer: the `asha_select_own` RLS policy (phase32) already
  restricts doctors to their facility and ASHA workers to their own
  submissions, so this was defense-in-depth, not the unbounded "every
  facility" leak the report described — **provided phase32 is actually live**
  (see §36/§38 on how often that assumption has been wrong here; worth a live
  spot-check).

- **`fn_rate_limit` DoS bounded (phase38).** It is granted to `anon`, so it
  was callable directly via PostgREST with an unbounded `p_window_s` (which
  also set the cleanup horizon `4 × p_window_s`) and no `p_key` length cap —
  a storage-exhaustion vector against the shared limiter. Now bounds
  `p_window_s ≤ 3600`, `p_key ≤ 200`, `p_max ≤ 1e6`. Legit callers only ever
  pass window ≤ ~300 and short keys, so no real traffic is affected.

- **`fn_deterioration_count` role-checked (phase38).** Was `is_active`-only,
  so a supervisor could probe a patient's repeated-severe-visit signal by
  key — contradicting supervisor_routes.py's documented "only sanctioned
  path" isolation. Now restricted to `asha_worker`/`doctor`/`admin` (the
  submit-path + already-case-authorized roles); supervisor is excluded.

- **Shared-device outbox is owner-scoped.** On the handed-between-workers PHC
  tablets, `processQueue()` drained *all* pending outbox rows under whoever
  was logged in (submitting Worker A's patient data under Worker B's JWT),
  and the dead-letter UI rendered any worker's `patient_name`/complaint. Rows
  now carry `owner_id`; draining and the dead-letter list are scoped to the
  logged-in worker. `signOut()` additionally clears in-progress form-drafts
  and the cached facility phone. The outbox itself is deliberately **not**
  wiped on logout (it is owner-scoped, and wiping it would break the
  offline-first guarantee that a queued case survives until it syncs) — the
  residual "raw IndexedDB readable via devtools on a shared device" is a
  lower-severity, inherent-to-offline-first item left open (see below).

- **Bounded LLM briefing chain (30s), sanitized LLM→LLM chaining, CORS
  fail-closed, Gemini key moved to a header, dependabot repointed at the
  monorepo, admin/user pagination ordered, degraded-count clamped, push
  payload sanitized, draft-key `'anonymous'` collision closed.**

**Deliberately deferred (documented, not fixed here):** LOW-1 (X-Forwarded-For
left-most trust — fixing safely needs the exact proxy hop count), LOW-5
(referral write-endpoint doc gap), LOW-6 (newborn age clamp — advisory-model
only, needs golden-vector regeneration in two languages + clinician review, so
its own PR), LOW-7/LOW-8/INFO-1 (perf/non-security), MED-5 (await-in-loop
latency), MED-6 (voice buffers before size check), MED-10 (legacy `/api/admin/
stats` under-count — the legacy backend is on the decommission path). Also
open: the shared-device IndexedDB-at-rest residue described above.

**Verification**: full migration-replay chain (stubs → snapshot → phase28–38 →
RLS regression) applied cleanly against a local Postgres 16; phase38's bounds
and the supervisor block were functionally exercised. `deno fmt/lint/check`
and the edge test suite pass for all edited files (the 4 pre-existing
`auth.test.ts`/`queryTimeout.test.ts` timer-leak failures reproduce
unchanged on clean `dev` under Deno 2.4's stricter sanitizer — a
deno-version artifact, not this change). clinical-core (61) and the web build
are green.

### 39. Supervisor global aggregate-scope database migration alignment (phase40)

**Context**: During pre-production testing on `test` branch commit `99e9bd2`, sign-in for an organisation-scoped Supervisor (no `facility_id` assigned) succeeded, but loading the Team Metrics panel sent `GET /api/supervisor/team-metrics?days=30` which failed with HTTP `502`. Render logs showed `Supervisor team-metrics query failed: {'code': '22023', ..., 'message': 'account has no facility assigned'}`.

**Root cause analysis**: The application-level scope resolver `app/core/scoping.py` was correctly updated to `GLOBAL_SCOPE_ROLE = "supervisor"` (Supervisor is organisation-wide by default, no `facility_id` required). However, the underlying SECURITY DEFINER PostgreSQL functions created in `phase28_security_definer_fns.sql` (`fn_team_metrics` and `fn_outbreak_signal_counts`) still contained an obsolete check requiring `v_own_facility IS NOT NULL` for non-admin roles and threw SQLSTATE `22023`.

**Decision**: Added additive migration `phase40_supervisor_global_aggregate_scope.sql` to align the database-level authorization with the application RBAC model:
- `fn_team_metrics`: `supervisor` and `admin` are permitted. `supervisor` defaults to organisation-wide (`p_facility_id = NULL`), or narrows if `p_facility_id` is supplied. `admin` (PHC Administrator) is strictly forced to `v_own_facility`.
- `fn_outbreak_signal_counts`: `doctor`, `supervisor`, and `admin` are permitted. `supervisor` is organisation-wide by default (`p_facility_id = NULL`), or narrows if `p_facility_id` is supplied. `doctor` and `admin` are strictly forced to `v_own_facility`.
- Permissions: `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO authenticated`. `SECURITY DEFINER` and `SET search_path = public` hardening preserved.
- **Clinical Data Boundary**: Supervisor remains aggregate-only with zero direct `case_records` row-level access.

### 40. Protocol Assistant Supervisor global scope and nullable facility_id (phase41)

**Context**: In pre-production testing on `test` commit `48335f4`, a facility-unassigned Supervisor (`supervisor@test.vitalnet`) attempted to submit a general protocol question (`POST /api/protocol/ask`), which returned HTTP 400 `{"detail": "Account has no facility assigned"}`.

**Root cause analysis**:
1. In `backend/app/api/routes/protocol_routes.py`, `ask_protocol_question` checked `if not facility_id: raise HTTPException(status_code=400, detail="Account has no facility assigned")` without checking whether the caller was a Supervisor.
2. In the original `phase25_protocol_questions.sql` migration, `protocol_questions.facility_id` was defined with a `NOT NULL` constraint, preventing a facility-unassigned Supervisor from persisting an organisation-wide general question.
3. The Phase 39 RLS policies (`phase39_protocol_rls_governance.sql`) had already established that Supervisors have global SELECT and UPDATE access across all protocol questions, including rows with `facility_id IS NULL`, while Doctors, PHC Admins, and ASHA Workers remain strictly facility-scoped.

**Decision**:
- Added incremental migration `phase41_protocol_supervisor_global_scope.sql` to execute `ALTER TABLE public.protocol_questions ALTER COLUMN facility_id DROP NOT NULL;`. Foreign key referential integrity and indexes are retained.
- Updated `ask_protocol_question` route guard in `protocol_routes.py` to derive `role = user.get("resolved_role") or ""` from the verified database profile (never JWT metadata) and only reject missing `facility_id` if `role != "supervisor"`. Facility-unassigned Supervisors persist `facility_id = None`.
- Preserved all existing security boundaries: `require_role(*ALL_ROLES)`, rate limit 20/min, max 500 chars, LLM patient-specific refusal, user-scoped Supabase client (never service role), and 0 direct patient `case_records` row access for Supervisors.
- Updated UI wording in `ProtocolAssistant.jsx` to render "Organization FAQ" for Supervisors while retaining "Facility FAQ" for PHC-local roles.

### 41. ASHA online submission CORS preflight X-Event-Id allow-list and backend reachability probe (phase42)

**Context**: In pre-production testing on `test`, an ASHA Worker's online case submission failed to reach the backend, displaying "Saved Offline" and remaining queued in the outbox.

**Root cause analysis**:
1. `apps/web/src/stores/syncStore.js` sends custom idempotency header `X-Event-Id` on case submission (`POST /api/submit`) and outbox drain.
2. In `backend/app/main.py`, `CORSMiddleware` configured `allow_headers=["Authorization", "Content-Type", "X-CSRF-Token", "X-Device-Id", "X-Request-ID"]` which omitted `X-Event-Id`.
3. The browser sent an `OPTIONS /api/submit` preflight with `Access-Control-Request-Headers: authorization,content-type,x-event-id`. Because `X-Event-Id` was omitted from `allow_headers`, the backend rejected the preflight with HTTP 400 `Disallowed CORS headers`, causing the browser `fetch` to reject with a `TypeError`.
4. `syncStore.js` caught the network failure and queued the submission in the offline outbox as intended for true network outages, resulting in the misleading "Saved Offline" state.
5. In addition, `apps/web/src/lib/connectivity.js` probed relative path `/api/health`, hitting the frontend Vercel SPA domain (which returned HTML 200) instead of the actual configured backend URL (`VITE_API_BASE_URL`).

**Decision**:
- Explicitly added `"X-Event-Id"` to `CORSMiddleware` `allow_headers` in `backend/app/main.py`. Retained the explicit allow-list without wildcards (`*`) to preserve origin and header boundaries.
- Added middleware-level regression tests in `backend/tests/test_cors_preflight.py` asserting 200 OK, `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, case-insensitive inclusion of `x-event-id`, `authorization`, `content-type`, and denial of untrusted origins.
- Updated `apps/web/src/lib/connectivity.js` to probe `${apiBase('health')}/api/health`, preserving the 5-second timeout and `cache: 'no-store'` behavior while targeting the configured backend URL.

### 42. MIMIC-IV-ED Gate 2 benchmark architecture and credentialed data governance

**Context**: To conduct VitalNet's first credentialed external benchmark on a large clinical emergency dataset (MIMIC-IV-ED v2.2, ~425k stays from Beth Israel Deaconess Medical Center, Boston, MA) while keeping the production classifier frozen and strictly enforcing local-only data boundaries.

**Decisions**:
1. **Primary arm strictly triage-time (`mimic_triage_contract_v1`)**:
   - Ingests triage vitals (`triage.csv`), anchor age (`patients.anchor_age`), and stay-level sex (`edstays.gender`).
   - Does not claim full unrestricted or full frontline ASHA-contract validation (unmeasured fields like pregnancy, location, endemic exposures, illness duration remain uninvented empty/None placeholders).
2. **Hard-disabled medication reconciliation arm (`mimic_full_available_context_v1`)**:
   - `medrecon.charttime` records medication reconciliation entry time, not proven availability at triage time.
   - Refused by default (`EvaluationRefusedError`), requiring independent temporal-eligibility review and separate authorization (`gate_medrecon_temporal_authorized=True`). Gate M4 authorization alone cannot unlock this arm.
3. **Prohibited tables and fields constants**:
   - `PROHIBITED_TABLE_NAMES = ["diagnosis", "pyxis", "vitalsign", "disposition", "admission", "outcomes"]` rejected at adapter instantiation.
   - `PROHIBITED_FIELD_NAMES = ["hadm_id", "outtime", "disposition", "length_of_stay", "los", "dod", "anchor_year", "anchor_year_group"]` stripped *before* canonical patient record construction and never included in `form_data`, `raw_fields`, or output reports.
4. **Exact source precedence and version-specific age handling**:
   - Sex precedence: `edstays.gender` (primary) -> `patients.gender` (fallback if missing) with aggregate `gender_conflict` tracking.
   - Age precedence: `patients.anchor_age` directly. Preserves MIMIC-IV v2.x integer `91` top-coding for patients $\ge 89$ years without attempting de-identified date reconstruction. Missing age linkages are excluded and tracked (`missing_age_linkage`).
5. **Vital plausibility filtering & BP inversion handling**:
   - Temperature converted from °F to °C via `(temp_f - 32.0) * 5/9` with plausible range bounds ($80.0^\circ\text{F} \le \text{temp} \le 110.0^\circ\text{F}$). Readings outside bounds are sanitized to `None` (not silently clipped or imputed) and counted under `temp_out_of_plausible_range`.
   - Doppler sentinel code `998` sanitized to `None`.
   - Blood pressure inversion (`sbp <= dbp`) sanitized to `None` and tracked under `invalid_bp_inversion`.
6. **Isolation of respiratory rate and pain**:
   - `resprate` and `pain` are isolated from model input (`form_data`) and included solely in aggregate inspection metadata.
7. **Deterministic allow-list symptom parser (`mimic_symptom_parser_v1`)**:
   - Regex/keyword parser mapping unstructured chief complaints into the 12 canonical `ALLOWED_SYMPTOMS`.
   - 100% deterministic, zero external API/LLM calls, strictly sorted outputs.
   - Local and aggregate-only: raw complaint strings are never logged, emitted in exceptions, or stored in report JSONs.
8. **Pre-registered cohort policies**:
   - `all_stays` (primary): evaluates all eligible `stay_id` encounters, auditing repeated `subject_id` visits in metadata.
   - `first_stay_only` (pre-registered sensitivity): evaluates only the first chronological encounter per `subject_id`, tracking exclusions under `duplicate_subject_excluded`.
9. **Staged scoring refusal & internal synthetic testing**:
   - `load_for_evaluation()` refuses evaluation by default (`EvaluationRefusedError`, exit code 2) unless `--gate-m4-authorized` is explicitly provided.
   - Test harness uses internal `_synthetic_test_mode=True`, strictly bounded to `tests/fixtures/` and rejected if pointed at any non-fixture path.
10. **Strict zero patient data leakage assertion**:
    - All JSON reports and console outputs are recursively validated via `assert_zero_patient_leakage()`.
1. **Close the current public-data evaluation cycle** and consolidate the evidence in `docs/evaluation/PUBLIC_DATA_EVALUATION_CLOSURE.md`.
2. **Record the safety signal without averaging incompatible benchmarks**: NHAMCS emergency sensitivity was 14.4%; KTAS primary emergency sensitivity was 25.2%; KTAS vital-only emergency sensitivity was 17.9%. These are cohort-specific proxy results, not clinical validation.
3. **Keep the production model frozen**. No retraining, tuning, threshold changes, classifier changes, deployment, or promotion are justified by these results.
4. **Treat missing symptoms and clinical context as the next safety-remediation target**. The ASHA contract study and KTAS arm comparison show that structured symptom/context availability materially affects emergency sensitivity.
5. **Defer MIMIC-IV-ED**. Credentialing remains incomplete; no unofficial copy may be used and no full MIMIC benchmark claim may be made.
6. **Create a design-only safety-remediation gate** before any candidate implementation. The design must define missing-context behavior, required ASHA/PHC intake fields, human escalation, pre-registered safety metrics, subgroup analyses, and a qualified clinical reviewer for acceptance criteria.
7. **Require synthetic-first comparison against the frozen baseline** for any future candidate. Any real-data rerun requires fresh dataset-specific explicit authorization, and no candidate may reach production or preproduction without clinical review, prospective/shadow evidence, and governance approval.
**Evidence**: `docs/evaluation/PUBLIC_DATA_EVALUATION_CLOSURE.md`, `docs/evaluation/KTAS_2019_SOURCE_CARD.md`, `docs/VALIDATION_PROTOCOL.md`, and `docs/CLINICAL_RISK_MANAGEMENT.md`.


### 44. Roadmap refinement workstreams remain additive, deterministic, and governance-gated

**Context**: The roadmap refinement cycle addressed five high-value gaps without changing the frozen model v3.1.0: doctor review routing, cross-visit vital trends, deterministic referral handoff, paediatric capture, and localization review infrastructure. These features touch clinical workflow and data capture, so a superficially successful implementation must not be mistaken for clinical validation or authorization to activate new advisories.

**Decision**: Merge the five workstreams into `dev` only, through reviewed pull requests, while keeping production inference, model weights, thresholds, rules, APIs outside the approved additive scope, and deployment branches untouched. PR #123 implements flagged-first doctor queue routing with stable `needs_review` keyset pagination. PR #124 implements bounded five-vital history, accessible trend visualization, and deterministic SBAR drafting with a persisted/editable handoff. PR #125 implements nullable, bounded `age_months` and `muac_mm` capture with cross-field validation and a default-off paediatric advisory. PR #126 implements a machine-checkable locale review manifest, exact key-parity enforcement, and visible review-status signaling; Hindi and Tamil remain English placeholders until qualified medical-language review.

The paediatric advisory may not be activated from engineering evidence alone. Any activation, tier-floor behavior, or effective-age model wiring requires a qualified clinical-governance decision. Likewise, localization may not be described as pilot-ready until a qualified reviewer has checked the medical terminology and approved the locale. The deterministic SBAR is authoritative; optional LLM polishing is not part of this cycle. The bounded history and routing features are workflow aids, not clinical validation.

**Consequences**: The roadmap can distinguish implemented engineering foundations from external clinical gates. Future work must preserve the model freeze and must not promote these changes to `test`, `main`, pre-production, Render, Vercel, or Supabase without the separately documented release process. The existing public-data evaluation closure and shadow-evaluation protocol remain evaluation/governance artifacts; they do not establish clinical validity.


### 45. Repository hygiene and current-state documentation closeout

**Context**: After the refinement cycle and controlled `dev` → `test` promotion, the repository contained current monorepo behavior alongside older documentation that still used the retired `frontend/` layout or described pre-migration parity scripts. Local verification also created ignored build, cache, browser-report, and evaluation artifacts.

**Decisions**:
1. Treat `CODEBASE_MAP.md` and `docs/REPOSITORY_STATUS.md` as the current orientation and operational-status sources of truth. Treat `docs/DEPLOYMENT_RUNBOOK.md` as the current dev-to-test and preproduction deployment procedure.
2. Align current setup, testing, onboarding, package, R&D, API-reference, changelog, and roadmap documents with `apps/web`, `packages/clinical-core`, the live legacy FastAPI backend, and the not-yet-live Edge Function backend.
3. Keep historical rebuild, improvement, and security-audit records intact when their old paths explain the historical state; label them as historical rather than rewriting their evidence.
4. Keep generated build output, caches, local environment files, Playwright reports, and evaluation outputs out of Git. Real evaluation data may remain local-only when needed, but must never be tracked or emitted into logs, reports, CI, deployments, or chat.
5. Do not alter the frozen production model, clinical thresholds, production endpoint routing, production branches, or production deployments as part of repository cleanup. Documentation claims of readiness remain separate from clinical validation and qualified governance approval.

**Consequences**: Future structural or workflow changes must update the relevant current-state documentation in the same change. Cleanup PRs must show a clean diff, preserve synthetic-test evidence, and distinguish repository hygiene from clinical or production authorization.


### 46. August 2026 Recursive Security Audit Remediation (33 Valid Findings & Multi-Tier Hardening)

**Context**: A comprehensive recursive security audit conducted in August 2026 identified 33 valid security, architectural, and clinical safety findings spanning database RLS policies, backend authentication and rate limiting, clinical rules and vital thresholds, LLM briefing guardrails, frontend session isolation, edge functions, and supply chain configuration. All 33 findings were systematically remediated across seven phases.

**Decisions**:
1. **Live Database Drift & Policy Isolation (Phase 0 & Phase 2, `phase44`–`phase49`)**:
   - Dropped all legacy policies and tables referencing `auth.jwt() -> 'user_metadata'` (`doctor_update`, `asha_select_own`, `case_referrals`, `profile_select`).
   - Replaced permissive insert policies with facility-checked policies enforcing active profile status and facility matching: `(role IN ('admin', 'super_admin') OR facility_id = case_records.facility_id) AND is_active = true`.
   - Created PostgreSQL triggers on `case_records` (`protect_case_records_clinical_columns`) preventing submitters from modifying clinical/vital/identity columns post-creation.
   - Enforced append-only immutability on `case_reviews` and added foreign-key facility integrity checks to `referrals_insert_policy`.
   - Restricted `fn_schema_fingerprint()` to `service_role` and introduced `fn_list_policies()` for CI drift diagnosis.
2. **Backend Authentication, Rate Limiting, and Scoping (Phase 1)**:
   - Configured `ENVIRONMENT=production` as the safe fail-closed default in `config.py`.
   - Replaced CSRF token static-equality comparison with header-presence verification in `csrf_and_device_guard`.
   - Bounded `_profile_cache` to 10,000 items with LRU eviction and fail-closed handling on uncached transient errors.
   - Added asymmetric JWKS signature verification (`RS256`/`ES256`) before IP fallback in rate limiting.
   - Implemented right-to-left `X-Forwarded-For` traversal with `trusted_proxy_ips` filtering.
   - Closed multi-tenant DSR IDOR by adding facility ownership checks in `/api/admin/cases/{id}/export` and `/api/admin/cases/{id}/erase`.
   - Secured `/api/admin/emergency-escalations/check` with fail-closed `X-Internal-Scheduler-Token` validation and facility-scoped querying.
   - Replaced global `list_users` pagination in admin routes with profile-targeted queries.
   - Replaced wildcard `SELECT *` in `get_case_detail` with explicit 49-column projection.
3. **PALS-Aligned Clinical Safety & Tree Traversal (Phase 3)**:
   - Implemented age-banded vital sign emergency thresholds aligned with PALS 5th-percentile pediatric standards (<1mo, <1yr, <3yr, <5yr, <10yr, <18yr, adult) across both TypeScript (`clinical-core`) and Python (`app.ml.classifier`).
   - Updated `checkOverrides` to accumulate multiple matching emergency rules into a composite rule ID (`rule1+rule2`) with full audit detail.
   - Flagged `hasNaN = true` when encountering `NaN` features during offline decision tree traversal, marking predictions as `lowConfidence`.
4. **LLM Prompt-Injection Guardrail & ML Model Integrity (Phase 4)**:
   - Eliminated stored prompt-injection surface in `generate_patient_summary` by removing free-text briefing concatenation and substituting curated `_TIER_PHRASING` and `_TIER_ACTIONS`.
   - Added `.pkl.sha256` content-hash verification and HMAC deploy signature checking (`VITALNET_MODEL_SIGNING_KEY`) before unpickling `triage_classifier.pkl`.
   - Bounded SHAP feature explanation computation with a `ThreadPoolExecutor` timeout (100ms).

5. **Shared-Device Frontend Isolation & Edge Function Hardening (Phase 5)**:
   - Resolved user role strictly from database `profiles` rather than `app_metadata`.
   - Stored facility contact phone and ephemeral AES-256-GCM outbox encryption keys in `sessionStorage` (cleared on logout).
   - Scoped offline draft clearing and outbox queue retrieval strictly to the authenticated `owner_id`.
   - Added URL hostname allowlists (`*.supabase.co`, `localhost`) to edge function JWKS fetchers.
6. **Supply Chain & CI Hardening (Phase 6)**:
   - Pinned `pnpm/action-setup` to verified commit SHAs across all GitHub workflows.
   - Created `.github/workflows/deno-deps-audit.yml` for recurring automated edge function dependency audits.
   - Updated `db-schema-drift.yml` to compute dynamic replay fingerprints and output policy diff diagnostics via `fn_list_policies()`.

### 35. Strangler-Fig Tranche A Edge Cutover & Offline Clinical Calculators (Roadmap §4.3)

**Context**:
1. Strangler-fig backend migration (DECISIONS §33): routing initial safe endpoints to the Deno/Hono edge function (`apps/api`) while preserving Python legacy backend observability and complex RPCs.
2. Clinical decision-support tools: field health workers frequently need exact arithmetic under pressure for paediatric dosing by weight, WHO dehydration/ORS rehydration, IV drip rates, and maintenance fluids.

**Decisions**:
1. **Strangler-Fig Tranche A Cutover (`apps/web/src/api/base.js`)**:
   - Flipped non-PHI, safe read-only/status endpoints (`health`, `outbreak.signals`, `referrals.listFacilities`) to `'edge'` when `VITE_EDGE_API_BASE_URL` is set.
   - Retained `metrics` on `'legacy'` to ensure direct Prometheus scraping preserves Python in-process ML triage counters and LLM telemetry without data loss.
   - Retained `supervisor.teamMetrics` on `'legacy'` pending dedicated edge RPC contract conformance verification for `fn_team_metrics`.
   - Updated `connectivity.js` with resilient dual-probe reachability (primary probe with automatic legacy fallback before concluding offline state).
2. **Deterministic Offline Clinical Calculators (`packages/clinical-core/src/calculators.ts`)**:
   - Single source of clinical truth in `@vitalnet/clinical-core`: pure-JS/TS deterministic arithmetic, zero PHI, zero network dependency, precached for complete offline availability.
   - Paediatric dosing: curated essential drug presets (WHO Model Formulary for Children / INF), strict weight boundaries (1.0 kg – 100.0 kg), neonate <1.0 kg referral refusal, single-dose ceiling caps, 24-hour cumulative dose caps (`maxMgPerDay` & `maxMgPerKgPerDay`), and PRN minimum interval time guards.
   - WHO diarrhoea rehydration: Plan A (home maintenance / 10 mL/kg), Plan B (4-hour 75 mL/kg ORS with hourly rates), and Plan C (100 mL/kg IV Ringer's Lactate infant/child time-split resuscitation).
   - IV drip rate: Macrodrip (10, 15, 20 gtt/mL) and Microdrip (60 gtt/mL) calculation for drops/min and volumetric pump mL/hr.
   - Holliday-Segar fluid: 4-2-1 maintenance rule with visual tier breakdown and adult protocol advisory for patients >14 years or >50 kg.
   - Integrated as a first-class, lazy-loaded `'calculators'` tab across `ASHAPanel`, `DoctorPanel`, and `SupervisorPanel`.


### 47. SMS Gateway Authentication, Scheduler Pinning, and Caller Facility Spoofing Prevention (Phase 53)

**Context**: Inbound SMS gateway ingest (`/api/cases/sms-gateway` in `backend/app/api/routes/cases.py` and `apps/api/supabase/functions/api/routes/cases.ts`) processes SMS-encoded emergency triage packets from remote ASHA workers operating in feature-phone or low-connectivity environments (Finding VN-53-01). The endpoint previously allowed unauthenticated requests or accepted an unvalidated `facility_id` in the request body, creating a multi-tenant privilege-escalation vulnerability where a malicious caller could inject cases into foreign facilities. Furthermore, background emergency push escalation checks (`/api/push/check-emergency-escalations` in `backend/app/api/routes/push_routes.py` and `apps/api/supabase/functions/api/routes/push.ts`) were vulnerable to timing side-channel attacks on secret comparison (Finding VN-53-05).

**Decisions**:
1. **Mandatory Ingest Authentication (VN-53-01)**:
   - Reject unauthenticated requests to `/api/cases/sms-gateway` with `HTTP 401 Unauthorized`.
   - Accept either:
     a. A standard Bearer JWT from an authenticated clinician account (`require_role` verifying `asha_worker`, `doctor`, `facility_admin`, `admin`, or `super_admin`).
     b. A dedicated internal scheduler/webhook header (`X-Internal-Scheduler-Token` or `X-SMS-Webhook-Token`) validated via constant-time digest comparison.
2. **Caller Facility Spoofing Prevention (VN-53-01)**:
   - For authenticated clinician JWT callers, derive `facility_id` strictly from the caller's database profile (`user.resolved_facility_id` or `user.facility_id`).
   - Explicitly ignore and reject any caller-injected `facility_id` supplied in the JSON request body, unless the caller holds the `super_admin` role.
   - If an authenticated clinician account has no assigned facility, fail closed immediately with `HTTP 400 Bad Request` ("Clinician account has no assigned facility").
3. **Constant-Time Scheduler Digest Comparison (VN-53-05)**:
   - In `backend/app/api/routes/push_routes.py`, verify `X-Internal-Scheduler-Token` using `secrets.compare_digest(token, settings.internal_scheduler_token)` to eliminate timing side-channels.
   - In Deno Edge (`apps/api/supabase/functions/api/routes/push.ts`), implement equivalent constant-time bitwise comparison over UTF-8 byte arrays.

**Consequences**: Unauthenticated actors cannot submit forged triage cases or trigger emergency dispatch workflows. Compromised ASHA worker credentials cannot be leveraged to inject cases into other facilities. Automated scheduler invocations are protected against timing attacks.


### 48. Strict Supervisor Role Boundary: Denial of Direct Case Row Access, DSR Export, and Consent Revocation (Phase 53)

**Context**: The `supervisor` role in VitalNet represents non-clinical field supervisors (such as ASHA Facilitators and Block Program Managers) whose operational responsibility is community-level oversight: monitoring aggregate community health metrics, worker coverage, team activity, and syndromic outbreak signals. Supervisors are not direct care providers and do not possess clinical credentials. Prior audits revealed that supervisors had access to clinical follow-up case rows (Finding VN-53-02), administrative Data Subject Request (DSR) export and erasure endpoints (Finding VN-53-03), and consent revocation triggers (Finding VN-53-07), violating DPDP/HIPAA data-minimization mandates and role boundaries.

**Decisions**:
1. **Bar Supervisor from Clinical Follow-ups Due (VN-53-02)**:
   - In `/api/cases/followups/due` (`cases.py` and `cases.ts`), remove `supervisor` from the authorized roles.
   - Restrict access strictly to direct care providers and facility administrators: `asha_worker`, `doctor`, `facility_admin`, `admin`, `super_admin`.
   - Explicitly reject `supervisor` requests with `HTTP 403 Forbidden` ("Supervisors do not have access to individual clinical follow-up records").
2. **Bar Supervisor from Administrative DSR Operations (VN-53-03)**:
   - In `/api/admin/cases/{id}/export` and `/api/admin/cases/{id}/erase` (`dsr_routes.py` and `dsr.ts`), bar the `supervisor` role with `HTTP 403 Forbidden`.
   - Restrict DSR operations exclusively to facility `admin` (scoped to their facility) and `super_admin` (global scope).
3. **Database-Level Consent Revocation Restriction (VN-53-07)**:
   - In `backend/supabase/migrations/phase53_security_hardening.sql`, update consent revocation triggers and RLS policies on `case_records` to explicitly deny the `supervisor` role from modifying patient consent state or invoking anonymization/deletion functions.

**Consequences**: The `supervisor` role is strictly confined to aggregate, de-identified dashboards (`/api/supervisor/team-metrics`, `/api/outbreak/signals`, `/api/analytics/*`). Supervisors cannot inspect identifiable patient charts, export patient medical history, erase clinical audit trails, or alter consent records.


### 49. Fail-Closed Clinician Facility Scoping and Multi-Tenant Isolation (Phase 53)

**Context**: In VitalNet's multi-tenant architecture, health data is strictly segregated by facility (`facility_id`). Clinicians (`doctor`, `asha_worker`, `facility_admin`) must belong to a specific primary healthcare center (PHC) or hospital. Previously, if a clinician user profile existed without an assigned `facility_id` (e.g. an improperly onboarded doctor account or corrupted profile), queries to `/api/cases` in `backend/app/api/routes/cases.py` and `apps/api/supabase/functions/api/routes/cases.ts` failed to filter by facility, potentially returning cases across all facilities or unassigned records (Finding VN-53-04). Similarly, aggregate RPCs could leak cross-tenant metrics if invoked with a null facility parameter (Finding VN-53-09).

**Decisions**:
1. **Fail-Closed Case Queries (VN-53-04)**:
   - In `cases.py` and `cases.ts`, when resolving the authenticated user's facility in `get_cases`, check if `user.role` is a clinician role (`doctor`, `asha_worker`, `facility_admin`).
   - If `user.facility_id` is null, empty, or unresolvable, immediately fail closed with `HTTP 400 Bad Request` ("Clinician account has no assigned facility. Contact administrator.").
   - Do not fall back to an un-scoped query under any circumstances.
2. **Two-Tier Facility Scoping in Metrics RPCs (VN-53-09)**:
   - In database functions `fn_team_metrics`, `fn_outbreak_signal_counts`, and `fn_triage_metrics`, enforce two-tier role scoping:
     a. `super_admin` may pass an arbitrary facility UUID or `NULL` (for global aggregates).
     b. Facility-scoped roles (`doctor`, `facility_admin`, `asha_worker`) must provide their matching `facility_id`. If `NULL` is passed by a facility-scoped caller, the function raises an exception or returns empty rows fail-closed.
     c. Validate caller role and active profile status within each SECURITY DEFINER function before executing aggregation queries.

**Consequences**: Misconfigured or incomplete clinician accounts cannot inadvertently access patient data across facility boundaries. Multi-tenant isolation is guaranteed at both the API route layer and the PostgreSQL RPC layer.


### 50. Database Migration Phase 53 Policy Hardening and Window Bound Protections (Phase 53)

**Context**: Comprehensive security audit GLM-5.3 #2 identified seven database-level RLS policy and stored procedure vulnerabilities in Supabase PostgreSQL (Findings VN-53-06 through VN-53-12). These included unpinned update policies allowing cross-facility case modification before review, unbounded window parameters causing potential denial-of-service, self-registration privilege escalation, rate-limit table bloat, unauthenticated audit logging, and lack of active-status checks on ancillary clinical tables.

**Decisions**:
All fixes were codified in `backend/supabase/migrations/phase53_security_hardening.sql`:
1. **Facility Pinning on Case Update Policy (VN-53-06)**:
   - Updated `case_records_update_policy` to enforce strict facility matching `(facility_id = auth_user_facility_id() OR auth_user_role() = 'super_admin')` even when `reviewed_by IS NULL`. This prevents doctors from claiming or modifying unreviewed cases belonging to other facilities.
2. **Window Ceiling and Role Guards on `fn_deterioration_count` (VN-53-08)**:
   - Added parameter bounds enforcement: `v_window_days := LEAST(GREATEST(COALESCE(p_window_days, 7), 1), 30)`. Callers cannot request unbounded date windows that degrade database performance.
   - Enforced caller role authorization: callers must possess active profiles with roles `doctor`, `facility_admin`, `admin`, or `super_admin`.
3. **Profile Self-Registration Guard (VN-53-10)**:
   - Hardened `profiles_insert_own` RLS policy on the `profiles` table to prohibit new signups from self-assigning privileged roles (`admin`, `super_admin`, `doctor`, `facility_admin`, `supervisor`) or setting `is_active = true`. Self-registered profiles default to inactive and must be approved by a facility administrator.
4. **Rate Limit 4-Hour Cleanup Horizon (VN-53-11)**:
   - In `fn_rate_limit`, set a fixed 4-hour cleanup horizon: `DELETE FROM rate_limit_buckets WHERE window_start < (v_now - INTERVAL '4 hours')`. This prevents table bloat while ensuring window continuity.
5. **Two-Tier Scoping & `is_active` Enforcement on Ancillary Tables (VN-53-12)**:
   - Hardened RLS policies across `case_outcomes`, `case_reviews`, `case_attachments`, `case_referrals`, and `client_events` to enforce two-tier facility matching and verify `is_active = true` on the caller's profile.
6. **Authenticated Audit Log Insertion**:
   - Updated `phi_audit_log` insert policy to require `auth.role() = 'authenticated'` or `service_role`, barring anonymous writes to forensic audit trails.

**Consequences**: Eliminates database-level privilege escalation, ensures deterministic query planner performance via bounded time windows, and guarantees that deactivated users immediately lose row-level access across all clinical and telemetry tables.


### 51. Preservation of Phase 52 JSONB Allowlist Trigger vs Column Blacklist and Submitter Fast-Path Bypass (Phase 54)

**Context**: In Phase 52 (`phase52_security_definer_and_trigger_hardening.sql`), the `protect_case_records_clinical_columns` PostgreSQL trigger was introduced to prevent case submitters (ASHA workers) from modifying clinical, triage, vital sign, or identity columns post-submission. The trigger was designed as a fail-closed JSONB allowlist: `(to_jsonb(NEW) - v_allowed_submitter_cols) IS DISTINCT FROM (to_jsonb(OLD) - v_allowed_submitter_cols)`. During Phase 54 performance analysis, proposals arose to replace this JSONB subtraction with a column blacklist (`IF NEW.vitals IS DISTINCT FROM OLD.vitals...`) to reduce trigger overhead, or to bypass the check entirely.

**Decisions**:
1. **Preservation of Fail-Closed JSONB Allowlist (Safety Invariant R3-1)**:
   - A column blacklist is strictly **fail-open**: whenever a future migration adds a new column to `case_records` (e.g. `respiratory_rate` in Phase 54, clinical decision support data, or audit metadata), that new column would be completely unprotected and mutable by submitters unless manually added to every trigger blacklist across the database.
   - The JSONB allowlist operator `(to_jsonb(ROW) - text[])` is strictly **fail-closed**: any column not explicitly declared in `v_allowed_submitter_cols` (`deleted_at`, `human_review_requested`, `human_review_reason`, `follow_up_completed_at`, `updated_at`) is automatically locked and immutable to submitters.
   - Replacing the JSONB allowlist with a column blacklist is explicitly prohibited.
2. **Phase 54 Submitter Fast-Path Short-Circuit (Finding B2)**:
   - In `backend/supabase/migrations/phase54_performance_indexing_and_scale_hardening.sql`, optimize the trigger by adding an immediate fast-path check before any database lookup or JSON transformation:
     ```sql
     IF auth.uid() IS DISTINCT FROM OLD.submitted_by THEN
       RETURN NEW;
     END IF;
     ```
   - When a clinician, doctor, or administrator updates a case (e.g., adding clinical reviews, diagnosis, or triage overrides), the trigger short-circuits on line 1, bypassing the `profiles` table lookup and JSONB subtraction entirely.
   - When the submitter updates their own row, the trigger falls through to the full fail-closed JSONB allowlist validation.

**Consequences**: Clinical review and triage update operations by doctors incur near-zero trigger overhead. Submitter updates remain 100% protected under a fail-closed allowlist that automatically defends newly added columns against unauthorized tampering.


### 52. Invariant Exclusion: Prohibition of Database Connection Pools in `database.py` and Sleep Queues in `audit.py` (Phase 54)

**Context**: Audit proposals suggested two architectural refactorings aimed at backend efficiency:
1. Creating a shared global Supabase `Client` connection pool in `backend/app/core/database.py` with dynamically swapped authorization tokens.
2. Replacing synchronous audit logging in `backend/app/core/audit.py` with an asynchronous delayed "sleep queue" or in-memory batch buffer.
Both proposals were formally rejected based on safety, multi-tenant security, and forensic compliance invariants.

**Decisions**:
1. **Prohibition of Shared Supabase Client Pool (Safety Invariant R3-2)**:
   - In `supabase-py` and PostgREST, calling `client.postgrest.auth(token)` mutates internal request headers on the shared client object. Under concurrent asynchronous requests in FastAPI, swapping tokens on a shared client introduces critical race conditions where request A executes using request B's JWT token, causing cross-tenant RLS data leaks.
   - `backend/app/core/database.py` must NOT use a shared `Client` singleton with dynamically swapped tokens.
   - The existing architecture (DECISIONS §4) is reaffirmed: construct an isolated `Client` instance per request via `get_supabase_for_user(raw_token)` while reusing a shared persistent socket transport (`_shared_transport = httpx.HTTPTransport(retries=3, limits=_shared_limits)`). This prevents TCP/TLS socket exhaustion under load (BUG-43) while maintaining complete thread/async token isolation.
2. **Prohibition of Asynchronous Sleep Queues in Audit Logging (Safety Invariant R3-3)**:
   - Introducing an asynchronous in-memory sleep queue, delayed buffer, or background flush task for PHI audit logging creates a critical failure mode: if the container or serverless worker terminates abruptly (SIGTERM, container restart, OOM, host preemption on Render/Kubernetes), unwritten audit entries residing in memory are permanently lost.
   - DPDP (Digital Personal Data Protection Act) and HIPAA mandate strict non-repudiation for audit trails of Protected Health Information (PHI) access.
   - `backend/app/core/audit.py` must synchronously write structured audit logs to stdout/syslog (captured immediately by container log drains) followed by best-effort synchronous database insert to `phi_audit_log`. Delayed in-memory queues are strictly forbidden.

**Consequences**: Complete multi-tenant request isolation is preserved without cross-tenant token pollution. Forensic PHI audit trails cannot be lost during process restarts or scaling events.


### 53. Invariant Exclusion: Prohibition of `cryptoWorker.js` in Favor of Lazy Outbox Metadata Enumeration (Phase 54)

**Context**: VitalNet's offline-first PWA uses client-side encryption (AES-256-GCM) in `apps/web/src/lib/outbox.js` to protect sensitive patient intake records stored in IndexedDB before syncing to the cloud. Proposals were made to offload client-side cryptographic operations to a dedicated Web Worker (`cryptoWorker.js`). However, investigation revealed that Web Workers introduce substantial serialization overhead and failure modes on low-end hardware, whereas the true bottleneck was premature decryption during UI queue inspection (Finding F-14).

**Decisions**:
1. **Prohibition of `cryptoWorker.js` (Safety Invariant R3-4)**:
   - The native Web Crypto API (`crypto.subtle`) is already non-blocking: modern browser runtimes (Chromium, WebKit, Gecko) execute Web Crypto primitives on internal C++/Rust worker thread pools outside the main JavaScript execution loop.
   - Introducing a Web Worker introduces structured cloning memory overhead for large arrays, increases garbage collection pressure, and causes Out-Of-Memory (OOM) browser tab crashes on low-end Android mobile devices (e.g. 2GB–3GB RAM tablets commonly deployed to rural ASHA workers).
   - Furthermore, CryptoKey handles stored as non-extractable in IndexedDB cannot always be cloned across worker boundaries portably across mobile browser engines.
   - `cryptoWorker.js` must NOT be created or introduced.
2. **Lazy Outbox Metadata Enumeration (Finding F-14)**:
   - In `apps/web/src/lib/outbox.js`, implement `getPendingEventMetas(ownerId)` which reads queue items from IndexedDB and extracts unencrypted event metadata (`id`, `eventType`, `ownerId`, `createdAt`, `status`, `retryCount`) without decrypting the `encryptedPayload` ciphertext bytes.
   - UI components (e.g. `OfflineBanner`, `SyncStatusBadge`, `ASHAPanel`) call `getPendingEventMetas` to render pending queue counts and sync status instantly with zero cryptographic operations.
   - Full payload decryption (`getEventPayload`) is deferred until an event is actively dequeued for network transmission in `syncStore.js`.

**Consequences**: Completely eliminates UI freezes and outbox queue rendering delays on low-end mobile devices without the complexity, memory overhead, or cross-browser fragility of a Web Worker.


### 54. Client-Side Concurrency Guard, Adaptive Backoff, and Realtime Filter Optimization (Phase 54)

**Context**: High-concurrency field usage identified three client-side scaling bottlenecks in `apps/web`:
1. Multi-tab outbox drain collisions in `syncStore.js` when an ASHA worker opened multiple browser tabs on the same device (Finding F-01).
2. Naive 4xx error handling in `syncStore.js` treating HTTP 429 (Too Many Requests) as an unrecoverable client error, dead-lettering valid clinical cases instead of backing off (Finding F-02).
3. Complex multi-predicate Supabase Realtime subscriptions in `useRealtimeCases.js` creating excessive WebSocket subscription channels and overloading server-side Postgres replication slots (Finding F-15).

**Decisions**:
1. **Web Locks API Outbox Concurrency Guard (Finding F-01)**:
   - In `apps/web/src/stores/syncStore.js`, wrap the queue drain process (`processQueue`) in the Web Locks API: `navigator.locks.request('vitalnet_outbox_drain', { ifAvailable: true }, async (lock) => { ... })`.
   - If another tab is already draining the outbox, `lock` is `null`: the secondary tab gracefully yields immediately without contention or duplicate API requests.
   - If Web Locks API is unsupported in the host environment, fallback safely to a single-flight in-memory promise lock (`_activeDrainPromise`).
   - Reset `_activeDrainPromise = null` on lock contention or completion to ensure subsequent triggers can acquire the lock.
2. **Adaptive HTTP 429 Backoff & Reconnect Jitter (Finding F-02)**:
   - In `syncStore.js`, isolate `status === 429` from general 4xx fatal client errors. Do not dead-letter cases on HTTP 429.
   - Parse the standard `Retry-After` HTTP header (supporting both integer seconds and RFC 2822 date strings).
   - Apply bounded exponential backoff with jitter: `Math.min(retryDelay * 1.5, 60000)`.
   - On online reconnect events (`window.addEventListener('online')` in `syncStore.js` and `ASHAPanel.jsx`), inject a 0–2000ms randomized jitter delay (`Math.random() * 2000`) before triggering queue drains, preventing the "thundering herd" problem when rural connectivity is restored.
3. **Single Realtime Primary Filter with Client-Side Guard (Finding F-15)**:
   - In `apps/web/src/hooks/useRealtimeCases.js`, replace complex multi-predicate Postgres Realtime filters with a single `primaryFilter` on `facility_id=eq.${facilityId}`.
   - Maximizes Supabase Realtime multiplexing by sharing a single broadcast channel per facility across all connected clinicians.
   - Secondary filtering criteria (e.g., matching assigned clinician, active vs resolved triage state) are evaluated locally in client React state (`isCaseMatch` helper) with negligible CPU impact.

**Consequences**: Eliminates race conditions across multiple open browser tabs. Prevents data loss from accidental dead-lettering during temporary backend rate limiting. Minimizes database connection and replication load on Supabase Realtime.


**Implementation note (December 2026)**. The current drain parses integer
`Retry-After` seconds with a five-second default and a one-to-sixty-second
clamp. HTTP 429 pauses the current drain and leaves the event queued. The
earlier date-header and exponential-delay descriptions were design proposals.

### 55. Server & Database Scale Hardening: Edge Profile LRU Cache, Push Fanout, Streaming Analytics, and Composite Indexes (Phase 54)

**Context**: Under simulated high-concurrency loads (thousands of concurrent field visits and large syndromic surveillance queries), profiling revealed scaling bottlenecks across Edge Function memory, push notification dispatch, analytics CSV exports, and database query planning.

**Decisions**:
1. **Edge Function Profile LRU Cache (Finding A1-a)**:
   - In `apps/api/supabase/functions/api/_shared/auth.ts`, implement a bounded Least-Recently-Used (LRU) cache for user profiles with a hard ceiling of 10,000 entries.
   - Prevents memory leaks and V8 isolate Out-Of-Memory termination in long-running Deno Edge Functions handling multi-tenant traffic.
2. **Bounded Parallel Push Notification Fanout (Finding F-07)**:
   - In `apps/api/supabase/functions/api/_shared/webpush.ts`, replace sequential push delivery loops with `Promise.allSettled` parallel dispatch.
   - Slow or failing Web Push endpoints (e.g. network timeouts to external FCM/Mozilla push services) do not block or delay notifications to other on-call clinicians.
3. **Chunked Streaming CSV Analytics Export (Finding F-06)**:
   - In `backend/app/api/routes/analytics_routes.py`, replace in-memory Pandas dataframe construction with an asynchronous chunked generator using FastAPI's `StreamingResponse`.
   - Streams database records in 500-row batches directly to the client with `media_type="text/csv"`, keeping server memory usage constant ($O(1)$) regardless of export size.
4. **InitPlan Caching for RLS Policies (Finding B1)**:
   - In `backend/supabase/migrations/phase54_performance_indexing_and_scale_hardening.sql`, replace direct `auth.uid()` calls in `asha_select_own` with `(SELECT auth.uid())` subqueries and mark helper functions `STABLE`.
   - Allows PostgreSQL to compute the user ID once per query plan (InitPlan) rather than re-evaluating the authentication function for every candidate row in table scans.
5. **Six Targeted Composite and Partial Indexes (Findings B3 & F-11)**:
   - Added six high-impact indexes in `phase54_performance_indexing_and_scale_hardening.sql`:
     1. `idx_case_records_facility_triage_created` on `case_records(facility_id, triage_level, created_at DESC)` for clinician triage queues.
     2. `idx_case_records_submitted_by_created` on `case_records(submitted_by, created_at DESC)` for ASHA submission history.
     3. `idx_case_records_pending_review` partial index on `case_records(facility_id, created_at DESC) WHERE reviewed_by IS NULL` for unreviewed case queues.
     4. `idx_case_records_facility_active` partial index on `case_records(facility_id, created_at DESC) WHERE deleted_at IS NULL` for active case filtering.
     5. `idx_case_referrals_facility_status` on `case_referrals(facility_id, status, created_at DESC)` for referral tracking.
     6. `idx_client_events_user_created` on `client_events(user_id, created_at DESC)` for client telemetry.
6. **In-Database Syndromic Aggregation RPC (Finding A3-2)**:
   - Created `fn_ears_daily_counts(p_facility_id UUID, p_days INT)` in `phase54_performance_indexing_and_scale_hardening.sql`. Aggregates EARS syndromic surveillance counts directly in PostgreSQL by facility, symptom, and date, reducing network payload size by 99% compared to raw row fetching.
7. **`respiratory_rate` Schema Reconciliation (Finding F-05)**:
   - Added `respiratory_rate INTEGER` with check constraint `CHECK (respiratory_rate IS NULL OR (respiratory_rate >= 5 AND respiratory_rate <= 120))` to `case_records`. Reconciles database schema with frontend intake forms and clinical core validation.

**Consequences**: Reduces p99 query latency on clinical queues, eliminates Edge isolate memory bloat, enables streaming downloads of large epidemiological datasets without memory pressure, and speeds up doctor review queues via partial indexing.

**Implementation note (December 2026)**. The migration creates active-case
indexes by submitter and facility, and queue indexes for referrals and
protocol questions. Its names and predicates are in
[phase 54 SQL](../backend/supabase/migrations/phase54_performance_indexing_and_scale_hardening.sql).
The active outbreak route calls `fn_outbreak_signal_counts`. Phase 54
also defines `fn_ears_daily_counts`. The outcomes above describe design
intent. Production-scale latency measurements remain pending.

### 56. Make referral reliability a database contract

Full-capacity acknowledgement belongs to the destination status the sender
actually saw. A stale status returns HTTP 409 so the sender can refresh.
Both APIs create a deterministic SBAR draft from recorded facts. Formatter
`sbar.v2` preserves a lone systolic or diastolic measurement under its own
label, and stored older drafts remain readable.

Phase 55 adds a partial unique index for active referrals and schedules the
originating case's 48-hour follow-up inside the referral status transaction.
That retires direct scheduling through the older RPC and avoids losing a
follow-up between the status write and a subsequent request. Another completed
referral for the same case can start a fresh follow-up. The index can reject deployment against older duplicate data,
so review the aggregate conflict count before migration.

Phase 56 adds an anonymous, metadata-only readiness function for FastAPI
startup. The separate SQL preflight verifies additional schema prerequisites.
The disposable replay confirmed the repair sequence for ten catalog gaps
observed in preproduction. See [preproduction evidence](PREPRODUCTION_EVIDENCE.md)
for the earlier migrations and the rollout hold.

### 57. Isolate optional external text processing

The earlier four-model chain describes the historical provider setup. Both
servers now require an explicit synthetic-development opt-in for Gemini.
Set `EXTERNAL_PATIENT_TEXT_ENABLED=false` to use local clinical
briefings and patient summaries. The setting defaults to disabled (`false`) when
omitted so patient text stays local unless explicitly enabled. Voice and protocol Q&A have independent code paths.
See [processor evidence](PROCESSOR_EVIDENCE.md).

### 58. Verify the current build without changing the clinical baseline

FastAPI uses PyJWT with local HS256 verification, a Supabase Auth fallback
for request authentication and cached project JWKS for asymmetric rate-limit
identity. Caller-scoped Supabase clients reuse only their HTTP transport.
The phases 53–54 boundaries for clinical and supervisor roles still apply.

The browser uses per-owner device keys for encrypted drafts and outbox
payloads. Submission reachability probes check the backend that receives the
write. When queued intake sync returns server triage, the cache reconciles
the earlier provisional visit by its client ID. These changes keep retries
and offline-to-online transitions consistent without changing triage rules.

The current committed conformance fixture contains 2,000 synthetic rows.
The earlier 10,000-row results in §33 came from a separate cohort. See the
[conformance provenance](evaluation/CONFORMANCE_PROVENANCE.md) and
[missing-vitals experiment](evaluation/MISSING_CONTEXT_EVIDENCE.md) for the
current replay and its research limits.
