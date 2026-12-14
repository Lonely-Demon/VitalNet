# VitalNet Disaster Recovery Runbook

**Owner** — Unassigned
**Reviewed** — 2026-12-13
**Status** — Local synthetic rehearsals passed. Provider recovery,
application rollback and recovery objectives still require verification.

## 1. Recovery objectives

| Metric | Target | Maximum tolerance |
|---|---:|---:|
| Recovery point objective (RPO) | 1 hour | 4 hours |
| Recovery time objective (RTO) | 4 hours | 8 hours |

Record the elapsed recovery time and the difference between the last
committed event and the recovered state during a provider rehearsal. The
current figures are planning targets.

## 2. Verify the environment and backup

Confirm account, project reference, service ID, environment, and source
revision in the relevant provider consoles. Render preproduction is
historically identified as `vitalnet-preprod-api`. Confirm the production
FastAPI provider and the Vercel alias assignments before operating.
[Deployment runbook](DEPLOYMENT_RUNBOOK.md)

- For production, obtain the incident approvals recorded in Appendix A and
  agree on a window, incident owner, and rollback point.
- Confirm the Supabase project's backup plan, actual retention and available
  timestamps in the provider console. Record the backup identifier and where
  the authorized operator can access it. Backup schedules, PITR eligibility
  and external exports have no verified inventory in this repository.
- Preserve the current database and deployment state using the approved
  backup and secrets storage. Record the result in the incident log.
- Rehearse restoration in an isolated environment with synthetic records.
  Compare its metadata and behavior to the intended deployment revision and
  record the results before an in-place restore.

## 3. Repeatable local rehearsals

- The synthetic fixture restore compares recovered case/event rows and
  verifies referential integrity in a disposable local cluster.
  [Local recovery exercise](LOCAL_RECOVERY_EXERCISE.md)
- PostgreSQL 16 migration replay can reproduce the ten gaps previously
  observed in preproduction, reconcile those definitions, and exercise RLS
  and referral follow-up with restricted roles. Run from the repository
  root as a non-root user with PostgreSQL 16 tools on PATH.

  ```bash
  bash backend/tests/sql/rehearse_workflow_recovery.sh
  ```

  See the scope and recorded results.
  [Preproduction evidence](PREPRODUCTION_EVIDENCE.md#local-reconstruction-of-the-ten-gaps)
- The browser outbox recovery test measures retry after one injected 503.
  After a provider restore, verify queued events again using synthetic test
  identities, checking pending items, delivered events, and duplicate
  submissions across reconnection.
  [Outbox recovery exercise](SLO.md#synthetic-local-outbox-delivery-and-recovery-exercise)

## 4. Restore or roll back

### Database

Use the provider's available restore procedure and the backup or recovery
timestamp reviewed in section 2. Exercise it first in the approved isolated
environment. Use the target database's migration history and catalog metadata
to confirm the application can start. For the referral release, require zero
rows from [workflow_preflight.sql](../backend/supabase/workflow_preflight.sql)
and a true result from `workflow_contract_ready()` under the anonymous role.
Validate RLS, grants, and a synthetic referral workflow with follow-up before
restoring service. On synthetic data, compare aggregate record counts to the
baseline and check event and referral links for missing parents.

### FastAPI and Vercel

Select the last known-good deployment in the verified FastAPI or Vercel
project. Record its commit and check database compatibility in isolation.
Phase 55 revokes the legacy follow-up scheduling RPC, so an old FastAPI
build needs an explicit compatibility rehearsal after that migration. Include
the frontend's build-time API origins and auth project in the compatibility
check. Verify the correct deployment and alias after the authorized rollback.

### Model artifacts

Redeploy the known-good reviewed revision with its committed model files.
Verify `backend/app/ml/models/triage_classifier.pkl` against the checked-in
SHA-256 and the deployment signature if model signing is configured. The
tree bundles and feature configurations are committed under
`apps/web/public/models/` and
`apps/api/supabase/functions/api/_shared/models/`. Keep the artifact set
together for the rollback revision. See the [model card](../backend/app/ml/MODEL_CARD.md).

## 5. Verify service before restoring traffic

1. Run the [read-only checks](DEPLOYMENT_RUNBOOK.md#read-only-smoke-checks)
   against the approved environment and compare the expected commit in the
   provider console.
2. In isolated staging, use synthetic identities to exercise submission,
   case review, one referral and follow-up, and offline retry. Compare status,
   totals and duplicates to expectations. Record only aggregate evidence.
3. Confirm deployment and recovery results with the incident owner and
   record recovery time, known loss, and outstanding checks.

## 6. Incident decision

Treat data corruption, access-control regressions, startup failures and
critical workflow failure as reasons to stop promotion or pause affected
traffic and assess rollback. Compare error rates and latency with
[service targets](SLO.md). Follow the escalation and notification flow in
[incident response](INCIDENT_RESPONSE.md).

## 7. Emergency Contacts

| Role | Name | Contact |
|------|------|---------|
| DevOps Lead | [Name] | [Phone/Slack] |
| Security Lead | [Name] | [Phone/Slack] |
| Database Admin | [Name] | [Phone/Slack] |
| Clinical Operations | [Name] | [Phone/Slack] |

---

## Appendix A: Production Restore Approval Form

```
PRODUCTION RESTORE APPROVAL FORM
================================

Date: _______________
Time: _______________
Requestor: _______________

Restore Details:
- Target Environment: PRODUCTION
- Restore Type: [ ] PITR [ ] Full Backup [ ] Migration Rollback
- Target Timestamp: _______________
- Reason for Restore: _______________

Pre-Restore Checklist:
- [ ] Staging restore completed and verified
- [ ] Backup of current state created
- [ ] Stakeholders notified
- [ ] Maintenance window scheduled

Approvals:
- DevOps Lead: _______________ Date: _______
- Security Lead: _______________ Date: _______
- Clinical Ops (if PHI): _______________ Date: _______

Post-Restore Verification:
- [ ] Data integrity checks passed
- [ ] API health checks passed
- [ ] User functionality verified
- [ ] No PHI data loss confirmed

Completion Time: _______________
Incident Report ID (if applicable): _______________
```

---

## Appendix B. Access and credentials

Use the deployment team's secrets store and provider login for the
verified environment. Keep tokens, database credentials, and backup
locations out of Git and incident chat. Record the names of responsible
operators in the private incident record.
