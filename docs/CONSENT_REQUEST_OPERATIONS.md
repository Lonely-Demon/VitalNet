# Consent withdrawal and correction: bounded operating procedure

This is an engineering exercise and proposed control, not a statement of legal
rights, a legal interpretation, or an enabled production workflow. No new API,
intake behavior, inference behavior, or case submission path is implemented.
Do not place identifiable or real patient information in the exercise ledger.

## Gate before real use

The deploying organisation must approve the purpose-specific policy, notice
language, identity/guardian verification, authorized operators, escalation and
grievance contact, response targets, retention exceptions, processor handling,
and records that may need to be retained. Assign a data custodian and a
separate reviewer. Record approval/version/date and operating sites here or in
the organisation's controlled SOP. Until those decisions and a secure,
access-controlled channel exist, accept no real requests through this
prototype. This procedure makes no legal claim about deadlines or outcomes.

For a request involving a minor, the organisation must define and train a
verifiable guardian-authority process appropriate to its sites and approved
notice. The recipient records only `guardian_verification_pending` or
`guardian_verified` plus a protected evidence reference. Do not infer authority
from age, relationship, or an intake checkbox. If authority cannot be
established, pause substantive action and escalate to the designated reviewer.
This document does not define who qualifies as a guardian or what evidence is
sufficient.

## Request states and ledger

Use a restricted case-management system in a real deployment; the CSV below is
only a field template and must contain synthetic identifiers in exercises.
Record one opaque request ID, received time/channel, request type (`withdraw`,
`correction`, `both`, `unclear`), verification state, scope, assigned custodian,
reviewer, policy version, linked internal case references in the protected
system, action/decision, reason category, timestamps, and confirmation channel.
Do not copy health details, identity documents, or narrative into the tracker.

Allowed states: `received`, `verification_pending`, `scope_pending`,
`queued_offline`, `review_pending`, `action_pending`, `completed`,
`declined_or_limited`, `duplicate`, `cancelled`. Every transition records actor,
time, previous/new state, and a non-sensitive reason code. Never mark a request
complete merely because it was received or queued. A second person reviews
scope, any limitation, and completion evidence. Keep an append-only audit trail;
correct errors with a new event, never by silently overwriting history.

## Handling sequence

1. A trained recipient gives the requester the locally approved receipt and
   tracking reference, without promising a particular outcome. Log the minimum
   metadata and route through the approved channel.
2. Verify the requester and, where relevant, guardian authority using the
   organisation's approved procedure. Keep evidence in its approved secure
   system, not this tracker. Until verified, restrict action to safe triage and
   mark `verification_pending`.
3. Clarify whether the request concerns future processing, a correction, or
   both; identify affected records in the protected system. A correction is a
   proposed change: preserve source and corrected value with provenance and
   reviewer approval. Do not edit clinical history based only on a request
   message. Route disputes or unclear scope to the named reviewer.
4. For withdrawal, pause eligible future optional processing only through an
   approved control. Enumerate queued, retrying, scheduled, and downstream
   jobs, including training/export queues. Mark each as stopped, safely
   completed under approved policy, or pending owner review. Do not imply that
   withdrawal erases historical records. Any retention, anonymisation, or
   deletion decision follows the separately approved policy and authorized
   workflow; this document does not decide it.
5. Offline receipt is provisional. Put a synthetic/reference-only task in the
   local pending register, encrypted and access controlled by the deployment.
   Do not replay a stale consent snapshot as renewed permission. On reconnect,
   reconcile by opaque request ID, deduplicate idempotently, recheck current
   request state before dispatch, and quarantine conflicts for human review.
   Never auto-replay a withdrawal/correction as a case submission or inference
   request. A pending request remains visibly pending until server-side
   acknowledgement and review.
6. Reviewer checks the action evidence and unresolved jobs, then the custodian
   sends an approved, minimal status update through the verified channel.
   Record completion only after acknowledgement/evidence; unresolved downstream
   work remains open and assigned. Escalate suspected disclosure or unauthorized
   processing through the organisation's incident process.

## Offline replay invariants

- A request ID is stable across retries; duplicate delivery has one logical
  request and an auditable duplicate event.
- Newer withdrawal state dominates stale queued consent for future optional
  processing; conflicting or unverifiable state is quarantined, never guessed.
- Corrections are versioned proposals and never silently rewrite original
  values.
- Offline local status is not a server acknowledgement; replay cannot close a
  request without acknowledgement and reviewer disposition.
- Queue age, retry count, last attempt, and owner are visible without exposing
  patient information; failed synchronization alerts the designated custodian.

## Synthetic exercise

Run `python tools/privacy/exercise_consent_workflow.py`. It exercises duplicate
offline replay, withdrawal dominance over stale consent, correction provenance,
and pending status until acknowledged/reviewed. It creates no network or
database connection and uses fictional data only. Passing the exercise is not
evidence of production readiness.

## Tracking template (synthetic values only)

`request_id,received_at,channel,type,state,verified,scope_code,owner,reviewer,policy_version,last_transition_at,last_transition_actor,reason_code,acknowledged_at,completion_evidence_ref,queue_attempts,next_due_at`

Review this procedure with the operator, qualified privacy/legal reviewer,
clinical record custodian, and offline-sync owner before any real-data pilot.
