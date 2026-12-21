# VitalNet Backend

FastAPI (Python 3.13) service — API, ML triage classifier, LLM briefing
generation. For full project context, start at the repo root
[README.md](../README.md) and [CODEBASE_MAP.md](../CODEBASE_MAP.md) §3.

## Quick start

```bash
python -m venv venv
source venv/bin/activate        # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env.local      # fill in local Supabase credentials
python -m uvicorn app.main:app --reload --port 8000
```
Use a local or isolated synthetic Supabase project with the tracked
migrations through phase 58. FastAPI calls the anonymous
`workflow_contract_ready()` and `edge_contract_ready()` readiness RPCs before
serving traffic without issuing PHI table `SELECT` probes. Check migration
history, grants and the PostgREST schema cache if startup fails.
After startup, verify liveness at http://localhost:8000/api/health.

The sample environment uses local briefing and patient summary text.
Provider credentials are optional for local development. Voice and protocol
Q&A have separate paths. See [processor evidence](../docs/PROCESSOR_EVIDENCE.md)
for the restrictions on provider use.

## Layout

```
app/
├── main.py              Entry point: middleware, routers, exception handlers
├── core/                 Config, auth, database, audit logging, correlation IDs
├── api/routes/           HTTP endpoints — see ../docs/API_REFERENCE.md
├── models/schemas.py     Pydantic request/response contracts
├── ml/                   Classifier + feature engineering — see app/ml/README.md
└── services/             LLM briefing, Web Push, SMS-fallback scaffolding
../tools/training/        Synthetic training and evaluation pipelines
supabase/migrations/      Version-controlled schema (canonical source)
tests/                    pytest suite + standalone smoke/integration scripts
```

Full file-by-file detail: [../CODEBASE_MAP.md](../CODEBASE_MAP.md) §3.

## Common commands

```bash
ruff check .                                          # lint (zero-tolerance in CI)
pytest tests/ --ignore=tests/test_e2e.py -v            # offline test suite
PYTHONPATH=. python tests/test_direct.py               # classifier-only smoke test
python tests/test_e2e.py                               # full integration (needs live server)
```

## Frozen classifier and training tooling

The release loads a committed model. For routine development use the
existing bundle and the offline tests. An authorized synthetic training
run starts at [tools/training/train_classifier.py](../tools/training/train_classifier.py)
with built clinical-core and the training requirements. It produces coupled
backend, browser and conformance artifacts. See the
[model card](app/ml/MODEL_CARD.md) and [clinical review](../docs/CLINICAL_REVIEW.md)
for change control.

## Deployment

The repository includes Railway configuration. Render hosts the recorded
preproduction FastAPI service. Use the
[deployment runbook](../docs/DEPLOYMENT_RUNBOOK.md) for environment settings
and the [preproduction evidence](../docs/PREPRODUCTION_EVIDENCE.md) for the
migration gate. The disposable recovery rehearsal passes locally. The
preproduction inspection still shows prerequisites to reconcile.
