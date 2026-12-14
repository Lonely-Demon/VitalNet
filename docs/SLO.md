# VitalNet — Service Level Objectives

**Status: target objectives, not yet measured against live production
traffic.** VitalNet has no live deployment with real patient volume as of
this document. These are the SLOs a rural-clinic clinical decision-support
tool should be held to, and the SLIs/instrumentation needed to check them
— written now so the moment real traffic exists, there's something to
measure against, rather than inventing targets after the fact to match
whatever the numbers happened to be. Revise the targets once real traffic
data exists; don't quietly leave stale aspirational numbers here.

## Why this document exists

An SLO without a real incident/error-budget process behind it is just a
number on a page — this document is honest about that gap (see "What
this isn't," below). What it *is* good for now: a concrete definition of
"working correctly" for this specific clinical-triage system, so a future
on-call engineer or ops team has a starting point instead of guessing.

## Service Level Indicators (SLIs)

Sourced from `GET /api/metrics` (`app/core/metrics.py`, Prometheus
format, admin-only) plus `GET /api/health`:

| SLI | Metric | Source |
|---|---|---|
| Availability | `up{job="vitalnet-backend"}` (via your Prometheus scrape) or `/api/health` returning `200` | Scrape target health / health endpoint |
| Request latency | `vitalnet_http_request_duration_seconds` (histogram, labeled by `method`/`route`) | Metrics middleware, every request |
| Error rate | `vitalnet_http_requests_total{status=~"5.."}` / `vitalnet_http_requests_total` | Metrics middleware |
| Rate-limit rejection rate | `vitalnet_http_requests_total{status="429"}` | Metrics middleware |
| Triage classification volume/mix | `vitalnet_triage_classifications_total{triage_level=...}` | `cases.py::submit_case`, only on genuinely-new submissions |

## Service Level Objectives (targets)

### Availability

| Target | Window |
|---|---|
| 99.5% | Rolling 30 days |

At 99.5%, a 30-day window allows 3.6 hours of downtime. This planning
target assumes the single-region architecture in the
[deployment runbook](DEPLOYMENT_RUNBOOK.md). Multi-instance FastAPI
deployments can configure the shared `RATE_LIMIT_STORAGE_URI` store.

### Latency

| Endpoint class | p50 | p90 | p99 |
|---|---|---|---|
| `POST /api/submit` (submit + triage + briefing) | < 2.5s | < 6s | < 12s |
| Read endpoints (`GET /api/cases`, `/api/analytics/*`) | < 300ms | < 800ms | < 2s |
| `GET /api/health` | < 100ms | < 300ms | < 1s |

Measure submit latency with the provider configuration recorded. FastAPI can
use the local briefing or try Groq when enabled and configured. Gemini requires
explicit opt-in for synthetic development. Classification runs independently
of briefing generation. [Provider controls](SECURITY.md)

### Error rate

| Target | Window |
|---|---|
| < 0.5% of requests return 5xx | Rolling 7 days |

429s (rate-limited) are tracked separately and are **not** counted as
errors for this SLO — a 429 is the rate limiter working as designed
(`docs/DECISIONS.md` §8), not a service failure. A sustained spike in 429s
is still worth investigating (either legitimate load growth needing a
higher limit, or an abuse pattern) — see `docs/INCIDENT_RESPONSE.md`.

### Triage availability

Track finalized online classifications and preliminary browser results
separately. Online FastAPI uses deterministic safety rules, the model, and a
NEWS2 floor. Its application startup requires the workflow schema contract.
Offline intake uses the shared hybrid evaluator. If the browser model cannot
load, it can still surface a deterministic override. Cases with no
override remain pending for triage on sync. These states require separate
counts when measuring triage availability.
[Testing strategy](TESTING_STRATEGY.md)

## Error budget

At 99.5% monthly availability, the budget is ~3.6 hours/month of
acceptable downtime. There is currently no automated error-budget
tracking or burn-rate alerting — this section states the arithmetic, not
a working alerting pipeline (see "What this isn't").

## Operational measurement before a pilot

No production service-level baseline or alert delivery has been verified.
The current keep-alive workflows are availability nudges, not monitoring:
they do not measure case delivery, queue age, request latency distributions,
or alert a human owner. Before any pilot, use synthetic traffic to record
an aggregate baseline for request latency/errors, offline outbox age and
successful delivery, and degraded-service duration. Keep identifiers and
request bodies out of the telemetry. Assign an alert owner and demonstrate
one alert reaches them before treating an SLO as operational. Record the
date, environment, measured window, and result in the deployment evidence
log; do not promote aspirational targets to measured claims.

### Synthetic local outbox delivery and recovery exercise

The focused browser harness in
`apps/web/tests/offline_queue_measurement.spec.js` uses the real web
application's IndexedDB outbox, WebCrypto encryption, and `processQueue()`
drain path. It queues three fixed synthetic events, injects one transient
HTTP 503 from a Playwright-local mock receiver, and verifies that the other
two deliver on the first drain and the remaining event delivers on retry.
It reports only aggregate counts, timings, and harness provenance; event IDs
and payloads are not logged. Run from the repository root with fake local
configuration values (no Supabase or backend service is contacted):

```bash
VITE_SUPABASE_URL=https://test.supabase.co \
VITE_SUPABASE_ANON_KEY=synthetic-test-key \
VITE_API_BASE_URL=http://localhost:8000 \
pnpm --filter @vitalnet/web exec playwright test \
  --config playwright.measurement.config.js \
  tests/offline_queue_measurement.spec.js
```

One local run on 2026-12-13 completed successfully (Playwright test: 1
passed). Provenance: `2026-12-13T08:24:36.388Z`, commit
`983b93671c29340165e15f92ea01ade15eb96477`, working tree dirty, harness
version `1.0.0`, fixed synthetic inputs and fresh event UUIDs. With a three-event sample, 2/3
delivered on the first pass, the injected transient failure was recovered on
retry, and the final pending count was 0. Enqueue time was 47 ms, retry
recovery took 3,537 ms, and total enqueue-to-delivery time was 14,232 ms. The
latter includes the configured 3.5-second inter-item drain delay; it is not a
pure network-latency result. Each run emits its UTC timestamp, git commit,
execution mode, harness version, working-tree dirty flag, sample size, and
fixed scenario alongside aggregate measurements.

This is a repeatable code-path exercise, not a service-level estimate: the
receiver is mocked in one local Chromium browser, the sample is only three
events, and the injected outage is a single deterministic 503. It does not
measure production network variability, server persistence, long offline
duration, multi-tab races, queue capacity, throughput under load, or alert
delivery. No clinical validation or efficacy claim follows from it.

## Example queries (PromQL)

Once scraped into a real Prometheus instance:

```promql
# p99 latency for case submission
histogram_quantile(0.99, sum(rate(vitalnet_http_request_duration_seconds_bucket{route="/api/submit",method="POST"}[5m])) by (le))

# 5xx error rate, all routes
sum(rate(vitalnet_http_requests_total{status=~"5.."}[5m])) / sum(rate(vitalnet_http_requests_total[5m]))

# EMERGENCY-classification rate (a sudden shift here is worth a look — see docs/CLINICAL_GOVERNANCE.md's drift monitoring)
sum(rate(vitalnet_triage_classifications_total{triage_level="EMERGENCY"}[1h]))
```

### Scrape configuration

`/api/metrics` is admin-gated like every other admin surface
(`test_admin_authz.py`). Prometheus can read a bearer credential from a deployment-managed file. The
credential must carry a valid, current admin session:

```yaml
scrape_configs:
  - job_name: vitalnet-backend
    metrics_path: /api/metrics
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /run/secrets/vitalnet-metrics-token
    static_configs:
      - targets: ["your-fastapi-host.example"]
```

Provision and rotate the short-lived admin access token in the deployment environment. Monitor scrape failures when the credential expires.

## What this isn't

- **Not a validated production track record** — there is no live traffic
  to have validated these numbers against yet. Treat every number above
  as "the target we'd defend," not "the number we've measured."
- **Not an alerting pipeline** — no Alertmanager rules, no PagerDuty/on-call
  integration exist in this repository. The PromQL queries above are a
  starting point for writing real alert rules once there's a real
  Prometheus/Alertmanager deployment to write them into.
- **Not a substitute for `docs/DISASTER_RECOVERY.md` or
  `docs/INCIDENT_RESPONSE.md`** — this document defines "what good looks
  like"; those two define what to do when it isn't.
