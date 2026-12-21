# VitalNet Agent Instructions (AGENTS.md)

This document provides essential instructions, commands, and code style guidelines for agentic coding assistants (e.g., Claude, Cursor, Copilot, Antigravity) operating in the VitalNet repository. Always refer to these guidelines before modifying code, reading context, or running commands.

For deeper context beyond conventions: **[CODEBASE_MAP.md](./CODEBASE_MAP.md)** (architecture + diagrams), **[docs/API_REFERENCE.md](./docs/API_REFERENCE.md)** (every endpoint), **[docs/DECISIONS.md](./docs/DECISIONS.md)** (why things are built this way — read before "simplifying" anything that looks odd), **[CONTRIBUTING.md](./CONTRIBUTING.md)** (branch/PR workflow).

## 📍 Where to start (read in this order)

This repo has a lot of documentation — that's deliberate (see "Keeping
documentation current" below), but it means a fresh agent can drown before
doing anything useful. In order:

1. **This file**, in full — conventions, commands, the current
   mid-migration architecture split (next section).
2. **[CODEBASE_MAP.md](./CODEBASE_MAP.md) §1** — the one-paragraph summary
   + system diagram. Skim the rest; you'll come back to specific sections
   as needed.
3. **[docs/LESSONS_LEARNED.md](./docs/LESSONS_LEARNED.md)** — dead ends
   already walked, and — importantly — a list of substantive unmerged work
   sitting on stale branches that's easy to miss with `git log` alone.
   Check this before starting any clinical-safety or ML-architecture work
   specifically; there is real prior work there that hasn't been reconciled
   with `dev` yet.
4. **[docs/DECISIONS.md](./docs/DECISIONS.md)** — not cover-to-cover, but
   check it before touching anything that looks like it could have a
   non-obvious reason (it usually does). §29, §32, §33 are the most
   consequential recent entries.
5. Whatever domain doc matches your actual task — `docs/TESTING_STRATEGY.md`,
   `docs/SECURITY.md`, `docs/CLINICAL_GOVERNANCE.md` +
   `docs/CLINICAL_REVIEW.md` (required reading before touching
   `packages/clinical-core/src/rules/**`), `FEATURES_ROADMAP.md`, etc.

## 🏗️ Project Architecture Overview

**Mid-migration** (`docs/DECISIONS.md` §33) — read this before assuming which
backend a task touches:
- **`backend/`** — the live FastAPI runtime (Python 3.13, Supabase,
  scikit-learn). Retain its CI and keep-alive workflow while it serves traffic.
- **`packages/clinical-core/`** — the shared TypeScript schema, rules engine,
  feature engineering and offline tree evaluator used by the web app, Edge
  API and training pipeline. The legacy FastAPI evaluator stays independently
  covered during this migration.
- **`apps/web/`** — the React 19, Vite, Tailwind and react-i18next PWA.
  `apps/web/src/api/base.js` resolves each endpoint. It sends health, outbreak
  signals and facility listing to Edge when `VITE_EDGE_API_BASE_URL` is set.
  FastAPI handles the other endpoints and all requests if the Edge URL is unset.
- **`apps/api/`** — the Deno and Hono backend in one Supabase Edge Function,
  running clinical-core in hybrid mode (with rules-first kept disabled by
  default until clinical review). The production cutover and deployed
  authentication/push acceptance remain open.
- **`tools/training/`** — the Python ML training pipeline. Generates
  synthetic patients and pipes them through `packages/clinical-core` (via a
  subprocess CLI) for labels and features; Python only does sklearn
  training + ONNX→tree-JSON export now.
- **Monorepo structure**: pnpm workspace (`pnpm-workspace.yaml`:
  `apps/*`, `packages/*`) + the standalone `backend/` (Python, not part of
  the pnpm workspace) and `tools/training/` (Python).

---

## 🌿 Git Branch Workflow — read before your first commit

Exactly three long-lived branches for building, testing, and deploying what's
already shipped: **`dev`** (active development — work here), **`main`** (periodically synced to match `dev` once verified-good), **`test`** (pre-production staging). See `docs/DECISIONS.md` §9 for the full rationale.

- **Do your work on `dev`** (or a short-lived feature branch merged into `dev` via PR). Do not develop directly on `main`.
- Both `main` and `dev` have branch protection rejecting plain merge commits via the GitHub API/UI — PRs merge via **squash or rebase only**. GitHub auto-deletes the head branch on merge.
- `pull_request` workflows run against the PR merge ref by default and can exercise workflow changes in the PR. `pull_request_target` runs in the base branch context. Keep privileged workflow triggers away from untrusted PR code.
- `.github/dependabot.yml` targets `dev`.
- If `main` needs to catch up to `dev` (e.g. because Dependabot/security scanning watches the configured default branch): merge `dev` into `main` favoring `dev`'s content, push to a branch, open a PR, squash-merge — do not re-do work independently on `main`.

**Fourth branch, `experimental`, is a separate track for major reforms** —
multi-phase architectural rewrites expected to leave the repo in an
intermediate/broken state across many commits (e.g. a language migration).
It is NOT branched from and does not merge into `dev`/`main`/`test` as part
of routine work; those three stay reserved for building, testing, and
deploying already-shipped functionality. See `docs/DECISIONS.md` §32.

### PR Hygiene — learned the hard way

These invariants were established through repeated corrections across multiple
development cycles and are among the most commonly violated rules in this repo's
agent-interaction history:

- **Verify `origin/dev` HEAD before branching.** Always `git fetch origin` and
  confirm the merge base matches current `dev` before creating a feature branch.
  Stale bases have caused document regressions, duplicate PRs, and wasted review
  cycles (PRs #112, #113, #114).
- **Never open duplicate PRs** for the same conceptual task. If a PR is stale or
  flawed, close it with an explanatory comment and open a single clean
  replacement from the current `dev` HEAD.
- **Minimal changed-file scope.** PR diffs must be strictly confined to
  authorized task files. Do not touch unrelated files, canonical source cards, or
  baseline closure documents. If you ran `ruff format .` and it touched 49 files
  you didn't write, `git checkout -- <those files>` before committing.
- **Stop after opening a PR.** Agents must never autonomously merge, deploy,
  promote, or execute unauthorized real-data reruns. Wait for explicit human
  review and approval.

---

## 🚀 Build, Run, and Lint Commands

### Backend (Python/FastAPI — legacy, live)
Always operate within a virtual environment (`python -m venv venv && source venv/bin/activate`).
- **Install Dependencies**: `pip install -r backend/requirements.txt`
- **Run Server**: `cd backend && python -m uvicorn app.main:app --reload --port 8000`
- **Linting**: `cd backend && ruff check .`
- **Formatting**: `cd backend && ruff format .`
- **Regenerate ML Models**: `pnpm --filter @vitalnet/clinical-core build && cd tools/training && pip install -r ../../backend/requirements-train.txt && python train_classifier.py`
  (regenerates `app/ml/models/triage_classifier.pkl` (backend), `apps/web/public/models/triage_trees.json` + `features_config.json` (offline, pure-JS — no ONNX runtime), and the golden-vector fixtures from ONE training run so online/offline triage can never disagree. Labels and features both come from `packages/clinical-core` via a subprocess CLI. The legacy evaluator remains separate and has its own compatibility tests.)

### apps/web (React/Vite — pnpm workspace)
- **Install Dependencies**: Use Node 24 with pnpm 9.15.9 and run `pnpm install --frozen-lockfile` from the repository root.
- **Run Dev Server**: `pnpm --filter @vitalnet/web dev`
- **Build for Production**: `pnpm --filter @vitalnet/web run build`
- **Preview Build**: `pnpm --filter @vitalnet/web preview`

### packages/clinical-core (TypeScript)
- **Build**: `pnpm --filter @vitalnet/clinical-core build` (required before running apps/api or tools/training — both consume the `dist/` output, which is gitignored)
- **Test**: `pnpm --filter @vitalnet/clinical-core test`

### apps/api (Deno + Hono — new backend, not yet live)
- **Run locally**: `cd apps/api && supabase functions serve api` (after building clinical-core)
- **Test/lint/typecheck**: from `apps/api/supabase/functions/api/`: `deno test --allow-net --allow-env`, `deno lint .`, `deno check index.ts`, `deno fmt .`

---

## 🧪 Testing Guidelines

Full philosophy and coverage map: **[docs/TESTING_STRATEGY.md](./docs/TESTING_STRATEGY.md)**. Summary:

- **Backend (legacy) pytest suite** (offline, no server/DB — runs in CI):
  ```bash
  cd backend && pytest tests/ --ignore=tests/test_e2e.py -v
  ```
  Covers: classifier safety properties (`test_classifier_safety.py`), admin-route authz (`test_admin_authz.py`), the legacy `ClinicalFeatureEngineer`'s own regression fixture (`test_feature_parity.py` — Python-internal now, not a JS parity check, see that file's header), bulk-user-import row isolation (`test_bulk_user_import.py`), SMS parser (`test_sms_parser.py`). `conftest.py` supplies fake JWT-format Supabase creds so these never need a live project.
- **Classifier-only smoke test** (fastest feedback loop for ML changes, no server/DB):
  ```bash
  cd backend && PYTHONPATH=. python tests/test_direct.py
  ```
- **Full E2E** (needs a running server + seeded Supabase test users — see `Context/test_credentials.md`):
  ```bash
  cd backend && python tests/test_e2e.py
  ```
  Not run in the unit-test CI job (needs a live server).
- **clinical-core test suite** (CI-enforced — the authoritative rules-engine/feature-engineering tests, incl. golden vectors that replaced the old frontend-side parity suites):
  ```bash
  pnpm --filter @vitalnet/clinical-core test
  ```
  The tree/feature golden fixtures freeze the clock to a fixed reference instant (`docs/DECISIONS.md` §23) — if you add a new time-dependent engineered feature, extend that freeze or these will flake.
- **apps/api test suite** (Hono `app.request()` contract tests, Deno):
  ```bash
  cd apps/api/supabase/functions/api && deno test --allow-net --allow-env
  ```
- **apps/web build**: `pnpm --filter @vitalnet/web run build` — catches import errors and lets you inspect bundle-size regressions.
- **Playwright E2E**: Run `pnpm --filter @vitalnet/clinical-core build` from the root, then `pnpm --dir apps/web exec playwright test`. Default configuration starts Vite and uses synthetic fixtures. See [testing strategy](docs/TESTING_STRATEGY.md) for optional hosted acceptance.
- **Training pipeline smoke test** (fast, CI-enforced — does NOT run a real 36k-patient training run):
  ```bash
  cd tools/training && python smoke_test.py
  ```
- **Adding New Tests**: backend tests are real `pytest` files (`tests/test_<feature>.py`) — prefer `assert`-based pytest style over the older print-driven standalone-script pattern (`test_direct.py`/`test_e2e.py` predate this and are kept as-is for their specific purposes — a fast no-DB smoke test and a full-integration script respectively — but don't add *new* tests in that style). Ensure tests do not mutate production Supabase data.

---

## 🧑‍💻 Code Style & Conventions

### 1. Python (Backend)
- **Async Framework**: FastAPI routes should heavily utilize `async def` and `await` for I/O bound operations (database calls, LLM generation).
- **Typing**: Use standard Python type hints extensively. E.g., `async def process_data(user_id: str, payload: dict) -> list:`. Pydantic models (in `schemas.py`) should be used for all request/response validation.
- **Imports**:
  1. Standard library imports
  2. Third-party library imports (`fastapi`, `pydantic`, `supabase`)
  3. Local application imports, using the full `app.*` package path (e.g. `from app.core.database import ...`, `from app.ml.classifier import ...`) — the backend is a proper `app/` package (see `docs/ARCHITECTURE_RESTRUCTURE.md`), not flat files
- **Naming**:
  - `snake_case` for variables, functions, and file names.
  - `PascalCase` for Pydantic models and classes.
  - `UPPER_SNAKE_CASE` for global constants.
- **Error Handling**:
  - Use FastAPI's `HTTPException` for expected API errors (e.g., `raise HTTPException(status_code=404, detail="Not found")`).
  - Catch specific exceptions rather than bare `except Exception:`.
  - Log errors clearly server-side; never put exception text or PII in an HTTP response body (see `docs/SECURITY.md`).
- **New route checklist**: bounded Pydantic request model → `require_role(...)` dependency → `@limiter.limit(...)` → row-level authorization if the resource is per-user/per-facility (mirror `_authorize_case_row_access()`'s pattern) → `log_phi_access(...)` if it touches patient data → add it to `docs/API_REFERENCE.md` in the same change.
- **Machine Learning Constraints**:
  - **CRITICAL**: `scikit-learn` is pinned to an *exact* version (`==1.9.0`) in `requirements.txt`, not `>=`. A trained `.pkl` only reliably unpickles with the scikit-learn version that trained it — a prior unpinned `>=` constraint let a newer scikit-learn install that broke loading the committed model with `ModuleNotFoundError: No module named '_loss'`, a live startup-crashing bug. The managed model freeze covers dependency changes that force artifact regeneration. Follow the clinical review and validation protocol for a separately reviewed model migration.
  - `shap==0.51.0` is also pinned — do not downgrade to 0.46.0 (source build fails on Windows+Python 3.13) or upgrade past 0.51.x without re-verifying the SHAP round-trip on `triage_classifier.pkl`.
  - Never hand-edit `backend/app/ml/models/*.pkl` directly. Use `cd tools/training && python train_classifier.py` (after `pnpm --filter @vitalnet/clinical-core build`) to regenerate — it is the single source of truth for the backend `.pkl` and the frontend `triage_trees.json`/`features_config.json` (offline triage runs in pure JS via `packages/clinical-core/src/treeEvaluator.ts`; there is no onnxruntime dependency). See `backend/app/ml/README.md`, `backend/app/ml/MODEL_CARD.md`, and `docs/DECISIONS.md` §33.
  - Labels and features are no longer computed by a second Python implementation — `tools/training/train_classifier.py` pipes synthetic patients through `packages/clinical-core/cli.mjs`. If you change `packages/clinical-core/src/rules/` or `features.ts`, that's the entire update path; there's nothing to hand-mirror in Python.

### 2. JavaScript/React (Frontend)
- **File Extensions**: Use `.jsx` for React components and `.js` for utility functions/stores.
- **Component Style**:
  - Use functional components with hooks exclusively. Avoid class components.
  - Prefer default exports for page/panel components (`export default DoctorPanel`) and named exports for shared UI components or utilities.
- **Styling**:
  - Strictly use Tailwind CSS v4 utility classes.
  - Do not create custom CSS files unless absolutely necessary (rely on `index.css` for base styles and theme variables).
- **State Management**:
  - Use custom hooks or context (e.g., `authStore.jsx`) for global state.
  - Avoid deep prop-drilling.
- **Naming**:
  - `PascalCase` for component files (`DoctorPanel.jsx`) and component names.
  - `camelCase` for hooks (`useAuth`), variables, and utility functions.
- **Error Handling**:
  - Wrap async API calls in `try/catch` blocks.
  - Use the provided `ToastProvider` to display user-friendly error messages on the UI.
- **i18n**: any new user-facing string in a component that's already been converted (currently `IntakeForm.jsx`, `NavBar.jsx`) must go through `useTranslation()`'s `t()`, with the key added to `en.json` AND `hi.json`/`ta.json` (as an identical placeholder copy, per `docs/DECISIONS.md` §10 — never machine-translate a clinical term yourself). Wire-format values (symptom ids, `chief_complaint`) must stay decoupled from displayed labels — see `IntakeForm.jsx`'s `*_LABEL_KEYS` maps for the pattern.
- **New route/feature checklist**: for anything touching the intake/triage path, the Zod schema lives in `packages/clinical-core/src/schema.ts` (imported into `apps/web`, not redefined there) — extend it there, not in `apps/web`. For other features: stateless fetch wrapper in `api/<domain>.js` using `authHeaders()` → wire into `lib/api.js`'s barrel if other code imports through it → check `api/base.js`'s `ENDPOINT_BACKEND` map for which backend it should hit (almost always `'legacy'` today — apps/api is not live) → add to `docs/API_REFERENCE.md` in the same change if it's a new backend endpoint.

### 3. Database (Supabase)
- **Backend Context**: The backend connects to Supabase via the official `supabase-py` client. Use the service role key for administrative tasks and RLS bypassing, and the anon key when performing actions on behalf of a specific user context. A fresh client is constructed per request rather than a shared client with a swapped auth token — this is deliberate, not an oversight to "optimize" (see `docs/DECISIONS.md` §4).
- **apps/api context**: Deno's `@supabase/supabase-js` — same anon/service-role split as the backend. Prefer a `SECURITY DEFINER` Postgres function (`fn_*`, see `backend/supabase/migrations/phase28_*`) over a new bare service-role call site for any aggregate/cross-user query — service-role usage is meant to stay confined to `/api/admin` + audit writes (`docs/DECISIONS.md` §29).
- **Frontend Context**: The frontend connects via `@supabase/supabase-js`. Ensure RLS (Row Level Security) policies are respected.
- **Migrations**: every schema change is a new numbered `backend/supabase/migrations/phaseN_*.sql` file, written to be idempotent (safe to re-run), shared by both backends. Never edit the schema via the Supabase dashboard UI directly without immediately committing an equivalent migration file. `.github/workflows/db-schema-drift.yml` catches drift between the tracked migrations and both a fresh replay and the live project.

---

## 📖 Keeping documentation current

This repo treats documentation as load-bearing, not an afterthought. If your change would make any of the following wrong, **update it in the same commit/PR**:
- A new top-level directory, route file, service module, or major data flow → `CODEBASE_MAP.md`.
- A new/changed HTTP endpoint → `docs/API_REFERENCE.md`.
- A new environment variable → both `.env.example` files (backend AND frontend, immediately — never commit `.env`/`.env.local` themselves).
- A non-obvious architectural choice, especially one you expect someone to question later → add an entry to `docs/DECISIONS.md`.
- A new test file or testing pattern → `docs/TESTING_STRATEGY.md`.

Stale docs are worse than no docs — they actively mislead the next reader (human or agent). When in doubt, update.

---

## 🤖 Agentic Behavior Directives (Cursor, Copilot, Custom Agents)

1. **Path Construction**: Always use **absolute paths** when reading, writing, or editing files. Resolve relative paths against the repository root (wherever this `AGENTS.md` file lives) — do not assume a specific machine's home directory path.
2. **Context Gathering**: Always use your `read` or `glob` tools to verify the existence and contents of a file before attempting to edit it. Never assume a file's structure.
3. **Environment Variables**: Never commit `.env` or `.env.local` files. If adding new environment variables, update `.env.example` in both backend and frontend directories immediately.
4. **Proactiveness**: When asked to implement a feature, proactively implement the backend route, the frontend integration, and the UI styling without waiting for step-by-step confirmation. Deliver a complete slice of functionality.
5. **No Hallucinations**: If a required library is missing, use `npm install <lib>` or `pip install <lib>` before importing it in the code. Verify dependencies in `package.json` or `requirements.txt`. Before adding a new dependency, check it's actually needed — this repo has had genuinely-unused dependencies removed for exactly this reason (see `docs/DECISIONS.md` and the cleanup history).
6. **Self-Correction (Self-Healing)**: If a bash command fails (e.g., a test fails, linting fails), read the exact error output and correct the code immediately. Do not ask the user for help unless you are completely stuck after multiple debugging attempts.
7. **Clean Commits**: If requested to commit, group related changes logically and write clear, imperative commit messages (e.g., "Add SHAP explanations to DoctorPanel"). See `CONTRIBUTING.md` for the full convention.
8. **Don't guess at blocked decisions**: some FEATURES_ROADMAP items are explicitly scaffolding-only pending a product/vendor decision (SMS aggregator choice, photo-storage backend/consent policy — see `docs/DECISIONS.md` §11) or pending non-engineering review (clinical translation review — §10). Don't "finish" these by guessing at the blocking decision yourself; extend the scaffolding, flag the open decision, and stop there.
9. **Real-Data Diagnostic & Inspection Isolation**:
   - Diagnostic inspection of external datasets (e.g. NHAMCS, Iran ED) must operate in streaming aggregate-only mode.
   - Never materialize per-patient `CanonicalPatientRecord` or `form_data` objects for diagnostic-only runs.
   - Never load the ML classifier, call `predict_triage()`, or call clinical-core `assignTier()` during data diagnostics.
   - Always write unit tests that monkeypatch inference functions to raise if diagnostic mode is active.
   - Explicitly document proxy ground-truth definitions (e.g. NHAMCS `IMMEDR` waiting-time priority vs clinical outcome).
10. **Synthetic Ablation & Contract Study Invariants**:
    - **Label Freezing**: Compute reference labels once on the complete intended patient representation (`full_input`) via `assign_triage_labels()`. Reuse that frozen label across all ablation arms without recomputing after field blanking.
    - **Field Pipeline Parity**: Verify that field utilization matrices strictly match runtime pass-through contracts (e.g. `passed_to_offline_hybrid_triage` matching `apps/web/src/utils/triageClassifier.js::runTriage()`).
    - **Study Control Namespacing**: Isolate synthetic-generation controls (e.g. `_study_control_reference_month`) under explicit namespaces and assert they never reach production classifier inputs.
    - **Cohort-Scoped Reporting**: Express sensitivity findings as observed, cohort-scoped metrics with exact disagreement counts/rates.
    - **Zero Patient Leakage**: Recursively assert that evaluation outputs contain zero patient-level rows, IDs, raw form dicts, free text, or individual probability vectors (only aggregate distributions and mean probabilities).
11. **Evaluation Provenance & Non-Claims**:
    - Every evaluation or diagnostic report must emit a complete `study_provenance` block (`execution_mode`, `evaluation_harness_version`, `model_version`, `git_commit`, `timestamp_utc`, `sample_size`, `random_seed`).
    - Include explicit non-claims stating that diagnostic studies measure frozen model behavior without modification and do not constitute clinical validation or efficacy claims.

---

## 🏥 Clinical Governance Invariants

These invariants are non-negotiable and reflect hard lessons from clinical
evaluation, safety-remediation, and security audit work across the project's
history:

1. **Synthetic diagnostics ≠ clinical validation.** High synthetic sensitivity
   (e.g. 97.50%–99.38%) measures pipeline routing under simulated conditions,
   NOT clinical efficacy. Never present synthetic results as clinical safety
   evidence without explicit human clinical board sign-off
   (`docs/CLINICAL_REVIEW.md`). Multi-seed variance represents pseudo-random
   generator reproducibility, not population confidence intervals.
2. **Engineers cannot invent clinical acceptance thresholds.** All pass/fail
   criteria must be signed off by a qualified clinical authority. Arbitrary
   cutoffs (e.g. `max P(tier) < 0.60`) are prohibited — use exploratory
   threshold grids with explicit governance ownership disclaimers.
3. **Missing context must never silently default to ROUTINE.** Absence of
   symptoms or vital signs is not evidence of physiological stability. Missing
   context must trigger explicit indeterminate handling
   (`INSUFFICIENT_INFORMATION_FOR_CDS`) and mandatory Medical Officer review.
   There is a strict clinical distinction between *explicit negative screen*
   (clinician confirmed "no acute danger signs") and *unknown/not asked*.
4. **Extreme-vital safety rules are inviolable.** Severe physiological
   derangement (shock, hypertensive crisis, extreme tachycardia, profound
   hypoxemia) must ALWAYS trigger deterministically regardless of missing
   symptoms. Missing symptoms can never downgrade an obvious physiological
   emergency.
5. **Pediatric vitals use PALS 5th-percentile tables.** Age-stratified
   hypotension thresholds: Neonate (<1mo) <60, Infant (<1yr) <70, Toddler
   (<5yr) <75, Child (<10yr) <80, Adolescent (<18yr) <85, Adult (≥18yr) <90
   mmHg systolic. Never apply a single adult threshold to pediatric patients.
6. **Escalation workload is a first-class metric.** Routing ~40% of encounters
   to human review is a massive operational burden. Report it prominently
   alongside any headline sensitivity numbers, never hide it.

---

## 🔬 Evaluation & Benchmark Invariants

1. **Two-stage cohort generation.** Generate a canonical cohort (100% complete),
   assign ground-truth labels once, THEN derive masked/ablated study arms via
   deep copies. Reference labels are never recomputed after masking — a 3.7%–
   4.4% label divergence was found when this was violated.
2. **Default to inspection-only.** Evaluation adapters refuse scoring without
   explicit CLI authorization flags (`--gate-m4-authorized`,
   `--gate-3a-scoring-authorized`). Adapters raise `EvaluationRefusedError`
   (exit code 2) by default.
3. **Zero patient data leakage.** No patient-level records, form dictionaries,
   free text, row-level predictions, or patient IDs in Git, CI, logs, or cloud
   artifacts. Recursive `assert_zero_patient_leakage()` validators must scan all
   output data structures.
4. **Five-vital completeness uses all 5 vitals.** The canonical tuple is
   `("temperature", "heart_rate", "bp_systolic", "bp_diastolic", "spo2")`.
   Past implementations omitted `bp_diastolic` — this was explicitly corrected.
5. **Benchmark tasks must NEVER modify production artifacts.** Model weights,
   feature engineering, Zod schemas, rules engines, API endpoints, and frontend
   UI are strictly frozen during evaluation work.
6. **Real-data isolation guards have zero file-extension exceptions.** The
   `guarded_open` function unconditionally rejects *all* extensions accessing
   forbidden data paths.
7. **Streaming aggregate-only diagnostic parser.** Diagnostics on real sources
   must stream records directly into aggregate counters in a single pass without
   constructing `CanonicalPatientRecord` or `form_data` objects in memory.
8. **Field matrix parity with offline engineInput.** The
   `passed_to_offline_hybrid_triage` metadata must match the exact `engineInput`
   key structure in `apps/web/src/utils/triageClassifier.js::runTriage()`
   (`patient_name` and `observations` are `False`).

---

## 🖥️ Windows & Platform Invariants

1. **Windows venv**: invoke `backend\venv\Scripts\python.exe` and `pip.exe`
   explicitly. Never run bare `python` or `pip` globally.
2. **PowerShell**: use `;` to chain commands, not `&&`.
3. **`PYTHONPATH`**: set `$env:PYTHONPATH="."` when running standalone backend
   test scripts outside pytest.
4. **`signal.alarm()`**: Unix-only. Use `concurrent.futures.ThreadPoolExecutor`
   for cross-platform inference timeouts.
5. **Zod optional fields**: serialize empty strings as `undefined`
   (`val?.trim() || undefined`), never `null`.
6. **Pure module decoupling**: helpers shared between UI and test runners must be
   free of `import.meta.env`, Supabase imports, or React/DOM dependencies.
7. **CORS custom headers**: explicitly list custom headers like `X-Event-Id` in
   `allow_headers`. Omission causes silent preflight failures.

---

## 🔐 Security Hardening Invariants

1. **Diagnose before dropping DB objects.** Run read-only diagnostic queries
   (`pg_policies`, `pg_tables`) before any destructive DDL.
2. **GitHub Actions pinned to 40-char commit SHAs** — enforced by
   `tools/ci/check_action_pins.py`.
3. **LLM prompt injection**: use fixed template dictionaries (`_TIER_PHRASING`,
   `_TIER_ACTIONS`), never string-interpolate untrusted patient text.
4. **ML model integrity**: SHA-256 corruption check + optional HMAC tamper
   verification via `VITALNET_MODEL_SIGNING_KEY` before unpickling.
5. **Shared-tablet outbox encryption**: per-owner, non-extractable AES-GCM keys in the
   IndexedDB `device_keystore`. Outbox and draft payloads are encrypted and
   require a stable owner. Keep unrecoverable legacy queue items explicit.
6. **Internal scheduler fail-closed**: HTTP 503 if `INTERNAL_SCHEDULER_TOKEN` is
   unset; HTTP 403 on mismatch. Never fail open.
7. **CI SQL UUIDs must be valid hexadecimal.** Characters like `s`, `p`, `q`
   silently abort Postgres before RLS assertions run.

8. **Server-only text controls**. Set `EXTERNAL_PATIENT_TEXT_ENABLED=false`
   in FastAPI and Edge for local briefings and patient summaries. Gemini requires
   explicit opt-in in synthetic development. Voice and protocol Q&A have
   separate provider paths. See [processor evidence](docs/PROCESSOR_EVIDENCE.md).
9. **Database rollout**. Apply the tracked migrations in numeric order to a
   disposable rehearsal database and run the workflow preflight before API
   rollout. Follow the [preproduction evidence](docs/PREPRODUCTION_EVIDENCE.md)
   for missing prerequisites and the phase 55–56 release hold.
