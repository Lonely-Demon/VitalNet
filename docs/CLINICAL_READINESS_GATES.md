# Clinical readiness gates

This is a design and evidence register, not clinical approval. VitalNet is
not clinically validated; synthetic checks establish software behavior only.
Production inference and model artifacts remain frozen while these gates are
open.

## Missing context and review policy

Public-data evaluations found low proxy-emergency sensitivity with partial
inputs (NHAMCS 14.4%; KTAS primary 25.2%, vital-only 17.9%). Cohorts and
reference labels differ and must not be pooled or extrapolated to ASHA
patients. The results support a safety concern, not a proposed clinical
threshold. Missing vitals currently contribute zero to the NEWS2-like score;
this is an implementation fact, not an approved policy that missing means
normal. A qualified clinical reviewer must define required fields,
insufficient-information behavior, emergency escalation, and queue visibility
before any candidate change or clinical use. Candidate evaluation begins with
synthetic cases against the frozen baseline; any external-data rerun needs its
own authorization.

## Conformance cohort reconciliation

The committed conformance artifacts currently represent **2,000** synthetic
patients. `test/conformance/report.md` establishes 2,000/2,000 hybrid parity;
`test/conformance/RULES_FIRST_DELTA.md` reports 15 changed tiers, including 9
EMERGENCY-to-URGENT downgrades. The older narrative in
`docs/CLINICAL_REVIEW.md` (51 downgrades in 10,000) is confirmed by a distinct
historic fixture and report in git history at `aec59d1`; the fixture was
reduced to 2,000 rows by `20e0748`. It is not supported by the current
2,000-row artifacts and must not be represented as their result. The
reconciliation and read-only replay evidence are recorded in
`docs/evaluation/CONFORMANCE_PROVENANCE.md`. Neither cohort constitutes
clinical validation. Do not use either count as the clinician review packet
until the selected cohort is regenerated and versioned with its generator
revision, seed, sample count, mode, model/artifact version, fixture SHA-256,
and report SHA-256. Review only that matched packet, and record the clinician's
named disposition before rules-first production cutover.

### Current engineering snapshot

The tracked fixture contains 2,000 records and was confirmed by the
clinical-core conformance suite (18 files, 250 tests; hybrid parity 2,000/2,000;
rules-first delta 15/2,000, with 9 EMERGENCY→URGENT and 6 upward changes).
These checks replay a fixture; they do not freshly regenerate its Python
labels. Snapshot identifiers:

| Artifact | SHA-256 |
|---|---|
| Synthetic JSONL fixture | `1dfb3cd6e75ee2a520f95b8b595f4cd2b0f7aee45499399bb242266c0f6d9469` |
| Hybrid report | `923b1d73280949805810320e9a91ba0ecca31a964f1ff87b03a5a1cf924a125e` |
| Rules-first delta report | `b800b3a94ed6eb2aa389800e9b5f43a5bed19f08434ad5d2771af5c75ff1e5ab` |
| Tree bundle | `b763dd9ad609c3b21f9c65ee451f9fd633deb273e6057d454a54cbaf53dbe506` |
| Feature-order config | `bbb5b5451a09e2ca1904d76e4133f253d66e9f87ea61ea0d079d6691b58d6005` |
| Conformance generator | `69da859a10adae79053616041f9138eeab32535e3d5ad3cf7cde4cc15db29809` |

The fixture's declared seed is `20260711`; the generator defaults to 10,000
records, while this checked-in fixture has 2,000. The seed alone does not
establish a fresh regeneration unless sample count, source tree, Python
environment, and model bundle are also fixed. Hashes identify this snapshot;
they do not make it a clinician-approved review packet. The older 51-case
claim remains from a separate 10,000-case cohort.

## Synthetic split-overlap audit

`tools/training/split_overlap_audit.py` is a read-only utility for explicitly
split synthetic JSONL rows. Its unit tests inject duplicate rows and shared
generation-group IDs across train/test and verify that both overlaps are
reported, then verify disjoint groups. This exercises the auditor only; it
does not show that the current training corpus has overlap, and the current
training generator does not persist a per-record group ID. A measured
near-duplicate/group-heldout analysis of an actual synthetic training cohort
requires a future study fixture with group provenance; no split strategy,
training, or model artifact was changed here.

## Independent clinical validation

Before relying on VitalNet in care, obtain a clinical partner and site, ethics
and data approvals, and an adjudicated target-population reference standard.
Pre-register intended use, cohort and sample-size rationale, missingness and
subgroup analyses, emergency sensitivity and under-triage criteria, calibration,
stop rules, and independent adjudication procedures. Conduct prospective
shadow evaluation with outputs hidden from care teams before considering
visible decision support. Synthetic agreement, public proxy benchmarks, and
engineering conformance do not satisfy this gate.

## Clinical signal exclusions and pediatric scope

The authoritative scorer uses systolic pressure, heart rate, oxygen
saturation, temperature, and symptoms; diastolic pressure is used in the
pregnancy-specific override, not in general scoring. This scope requires
explicit clinical review; this document does not endorse adding or removing a
signal. Emergency-tier uncertainty and disagreement visibility also require
human-factors review. No routing or scoring changes are authorized here.

Age-months and MUAC are capture/research fields. MUAC does not affect triage;
the pediatric advisory remains default-off. Activation requires pediatric
evidence appropriate to the intended population, qualified pediatric sign-off,
and separate regression and human-factors review. Capture tests and synthetic
examples alone do not clear that gate.
