# Edge staging acceptance gate

The automated local preflight is `stagingAcceptance.test.ts` in the Edge
function test directory. Run it with:

```sh
cd apps/api/supabase/functions/api
deno test --allow-net --allow-env test/stagingAcceptance.test.ts
```

It exercises the existing token verifier with a short-lived synthetic HS256
token and validates a synthetic FCM endpoint shape. The test is fully offline:
it does not read credentials from the environment, contact Supabase, invoke a
push provider, or use patient data. A passing result is only a local preflight;
it does not establish that deployed JWKS/ES256 verification or Deno Web Push
compatibility works in a project.

## Opt-in deployed staging smoke

After confirming that the project is isolated preproduction and the bearer
token belongs to a dedicated synthetic test identity, run this read-only
authenticated health check explicitly:

```sh
cd apps/api/supabase/functions/api
export VITALNET_STAGING_PROJECT_REF='your-staging-project-ref'
export VITALNET_STAGING_ORIGIN="https://${VITALNET_STAGING_PROJECT_REF}.supabase.co"
export VITALNET_STAGING_ACCOUNT='synthetic-edge-smoke'
export VITALNET_STAGING_BEARER_TOKEN='your-synthetic-account-access-token'
deno run --allow-net="${VITALNET_STAGING_PROJECT_REF}.supabase.co" --allow-env=VITALNET_STAGING_ORIGIN,VITALNET_STAGING_PROJECT_REF,VITALNET_STAGING_ACCOUNT,VITALNET_STAGING_BEARER_TOKEN test/staging_smoke.ts --confirm-staging-read-only
```

The command requires an explicit confirmation flag, HTTPS, and an exact
`<project-ref>.supabase.co` origin match. It rejects URL credentials, ports,
paths, queries, fragments, and redirects. It makes one GET to
`/functions/v1/api/api/health`, sends no body, and prints no token or response
body. It requires the authenticated diagnostics response: `status: ok`,
`database: connected`, and `triage: clinical-core hybrid`; the health route
checks database connectivity through a bounded facilities read. The operator
must independently verify that this token belongs to a doctor/admin synthetic
test identity; the account label is not proof of identity. Anonymous fallback
health responses fail the gate. This smoke does not exercise ES256/JWKS unless
the configured project uses that signing mode, and it does not send a push
notification.

## Required evidence before Edge routing expansion

An operator-run, credentialed smoke against the isolated preproduction
Supabase project is still required before expanding routing. Use a dedicated
staging project and test identities, with synthetic payloads only. Record the
commit, project reference, timestamp, response status for an authenticated
representative read, and the result of a push subscription/send compatibility
check. Do not record tokens, keys, subscription secrets, or response bodies.
Verify the project reference and `ENVIRONMENT=staging` before running. Stop on
any mismatch; do not route production traffic based on this gate.

The smoke script is never run by CI and makes a request only when explicitly
invoked with staging-only settings and the confirmation flag. Do not run it as
part of routine tests or against production.
