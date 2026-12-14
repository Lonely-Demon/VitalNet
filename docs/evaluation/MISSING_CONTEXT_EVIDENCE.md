# Missing-context, uncertainty, and validation evidence

**Purpose.** This memo connects published methods and reporting guidance to research questions raised by VitalNet's own readiness record. It specifies reproducible, nonclinical engineering studies only. It does not set clinical policy, thresholds, acceptance criteria, or authorize production changes or external-data reruns.

## VitalNet evidence that motivates the questions

[`CLINICAL_READINESS_GATES.md`](../CLINICAL_READINESS_GATES.md) records low proxy-emergency sensitivity in two non-equivalent public cohorts: NHAMCS partial-input 14.4%; KTAS primary 25.2% and vital-only 17.9%. The document cautions against pooling or extrapolating these cohorts. It also records that missing vitals contribute zero to the NEWS2-like score, explicitly an implementation fact rather than an approved missing-means-normal policy. The [`SAFETY_REMEDIATION_DESIGN.md`](SAFETY_REMEDIATION_DESIGN.md) further summarizes synthetic ablations in which removing structured symptoms reduced emergency sensitivity and notes that observations were inert in the tested path. These are safety signals and hypotheses, not clinical validation.

The source code and contract should be inspected at the exact revision before any study: feature construction in `packages/clinical-core`, the model contract/artifacts, and the frozen baseline named by the study manifest. The study must distinguish “not measured,” “not recorded,” “explicitly negative,” and “not applicable”; collapsing those states would make missingness behavior unidentifiable.

## Evidence and research questions

### A. Missing observations (#2 and #27)

Donders et al. explain that missing-data mechanisms matter to analysis: missing completely at random, missing at random conditional on observed data, and missing not at random imply different risks; complete-case analysis and single-value imputation can bias estimates or understate uncertainty. This supports treating missingness as a first-class test dimension, not silently converting absent values to physiologic normality. It does **not** establish which missingness mechanism applies to VitalNet's users or what a safe clinical action should be.

**Research questions for a synthetic harness:**

1. Does the frozen inference path distinguish an omitted vital from an explicit normal value, an explicit abnormal value, and an explicit “not measured” marker? Record the serialized input, engineered features, rule outputs, model output, and missingness indicators for each paired case.
2. Across each vital independently and in combinations, how do outputs change under controlled missing-at-random-like and missing-not-at-random-like *synthetic mechanisms*? These are stress-test scenarios, not claims about real-world prevalence.
3. Can missingness indicators be independently tracked end-to-end without allowing a missing value to contribute a normal-valued score? Report any silent defaulting, dropped fields, and contract coercions as software defects/questions.
4. What is the effect of symptom omission versus explicit negative screening? Keep the two input states separate; do not treat an empty symptom list as confirmed absence.

**Pre-specified nonclinical test design:** Generate paired, deterministic synthetic fixtures from a fixed seed and generator revision. Hold all non-target inputs constant while changing exactly one field state at a time (present normal-like synthetic value / present abnormal-like synthetic value / omitted / explicit-not-measured / explicit-negative where applicable). Add factorial arms for each single vital, two-vital combinations, and symptom presence/omission. Include schema-boundary and malformed-input cases separately. Freeze model/rule artifacts and feature ordering; retain fixture and report hashes. Report counts and exact output transitions, stratified by missing-field pattern. Do not infer clinical safety from direction of change or use a clinical pass/fail threshold.

### B. Uncertainty and abstention behavior (#27)

DECIDE-AI recommends early-stage evaluation of AI decision-support in its intended clinical workflow, including human factors, safety, and how clinicians interact with uncertain or discrepant outputs. TRIPOD+AI emphasizes transparent reporting of model development and evaluation. These guidelines support making uncertainty, disagreement, and input limitations explicit study variables. Neither specifies a VitalNet confidence cutoff or proves that a particular abstention design is beneficial.

**Research questions:**

1. Are confidence/probability outputs present, stable, and correctly propagated from model result through the API/UI contract? What happens for missing inputs, out-of-distribution synthetic inputs, and model/rule disagreement?
2. Do output confidence or entropy diagnostics track known synthetic perturbation and missingness strata, or can the system be highly confident under incomplete context?
3. Can a proposed non-triage “insufficient information” state be represented without accidentally mapping to a routine/low-acuity value in serialization, UI display, offline mode, or downstream consumers?

**Pre-specified nonclinical tests:** Use synthetic paired perturbations and fixed artifact versions. Record raw class scores, normalized probabilities if exposed, entropy (diagnostic only), rule/model agreement, missingness pattern, and the exact user-visible contract value. Exercise each consumer with abstention, null, unknown, and disagreement fixtures; assert contract preservation and no implicit fallback to a routine value. Plot distributions descriptively by input stratum. Any confidence grid is a diagnostic grid only; it is not a clinical decision threshold.

### C. Validation design (#4)

TRIPOD+AI (2024) is a reporting guideline for prediction-model studies, covering development and evaluation, including transparent description of data, participants, outcomes, predictors, analysis, and performance. DECIDE-AI (2022) addresses early-stage live clinical evaluation and human factors; it is relevant to a later, separately approved stage, not a synthetic test. VitalNet's readiness gate independently requires an intended-use population, adjudicated reference standard, pre-registration, subgroup/missingness analyses, calibration, independent adjudication, and prospective shadow evaluation before visible decision support. Those local governance requirements are stricter and more specific to this project than software conformance alone.

**Research questions:** Are cohorts, target labels, index inputs, exclusions, and missing-data strata reproducible and independently adjudicated? Are all outcomes computed with confidence intervals and calibration diagnostics? Are datasets split by source/site/time or generation group as appropriate, with leakage and duplicate checks? Can findings be reproduced from a versioned manifest?

**Pre-specified nonclinical engineering protocol:**

- Define the study estimand and input contract before running; distinguish implementation conformance from model performance and clinical validation.
- Freeze code commit, model/rule artifact hashes, feature-order hash, generator/data version, random seed, sample count, environment, and scoring script hash in a machine-readable manifest.
- Use a frozen baseline and a separately identified candidate arm; do not tune on the evaluation fixture. Keep any stress-test arm explicitly labeled as such.
- For synthetic experiments, enforce deterministic seeds and disjoint generation groups across any train/test partition; use the repository's overlap audit where applicable. Synthetic labels derived from VitalNet rules are not independent reference standards.
- Report the full confusion matrix, per-class counts, emergency recall and under-triage descriptively with confidence intervals, missingness and symptom-availability strata, subgroup denominators, calibration diagnostics, uncertainty distributions, and all exclusions. Do not pool non-equivalent cohorts or claim target-population performance.
- For any public-data evaluation, use only previously authorized data and the local-only/aggregate-only boundary in the relevant source cards and closure documents. No rerun or acquisition is authorized by this memo.
- Preserve the current production baseline. Any prospective shadow or visible workflow evaluation requires a clinical partner/site, ethics and data approvals, a qualified clinical owner, and the separate governance gates in `CLINICAL_READINESS_GATES.md` and `SHADOW_EVALUATION_PROTOCOL.md`.

## References (primary sources / official guidance)

1. Donders ART, van der Heijden GJMG, Stijnen T, Moons KGM. Review: a gentle introduction to imputation of missing values. *Journal of Clinical Epidemiology*. 2006;59(10):1087–1091. doi:[10.1016/j.jclinepi.2006.01.014](https://doi.org/10.1016/j.jclinepi.2006.01.014). PubMed: [16980149](https://pubmed.ncbi.nlm.nih.gov/16980149/). Methodological basis for distinguishing missingness mechanisms and cautions around common handling strategies.
2. Vasey B, Nagendran M, Campbell B, et al. Reporting guideline for the early-stage clinical evaluation of decision support systems driven by artificial intelligence: DECIDE-AI. *Nature Medicine*. 2022;28:924–933. doi:[10.1038/s41591-022-01772-9](https://doi.org/10.1038/s41591-022-01772-9). Official guideline site: [decide-ai.org](https://www.decide-ai.org/).
3. Collins GS, Moons KGM, Dhiman P, et al. TRIPOD+AI statement: updated guidance for reporting clinical prediction models that use regression or machine learning methods. *BMJ*. 2024;385:e078378. doi:[10.1136/bmj-2023-078378](https://doi.org/10.1136/bmj-2023-078378). Official reporting guideline and checklist: [tripod-statement.org](https://www.tripod-statement.org/).
4. Collins GS, Reitsma JB, Altman DG, Moons KGM. Transparent Reporting of a multivariable prediction model for Individual Prognosis Or Diagnosis (TRIPOD): the TRIPOD statement. *Annals of Internal Medicine*. 2015;162(1):55–63. doi:[10.7326/M14-0697](https://doi.org/10.7326/M14-0697). General reporting framework; superseded for current AI-model reporting by TRIPOD+AI.

References identify methods and reporting expectations; they do not prescribe VitalNet clinical thresholds or establish clinical validity.

## Paired synthetic perturbation run (2026-12-13)

Executed a read-only, in-memory paired experiment over the **committed 2,000-row synthetic conformance cohort**, using `triage()` in `hybrid` mode, the committed conformance replay path. For every row and each of five vital fields independently, where the original value was a finite positive number, the script replaced only that field with `null` and compared the tier and model outputs. It did not alter the cohort, retrain, tune, or write data/results into the repository. The separate script is [`tools/training/study_missing_vitals.mjs`](../../tools/training/study_missing_vitals.mjs).

Fixture and artifact identities used:

| Input | SHA-256 |
|---|---|
| Synthetic conformance JSONL (2,000 rows) | `1dfb3cd6e75ee2a520f95b8b595f4cd2b0f7aee45499399bb242266c0f6d9469` |
| Tree bundle | `b763dd9ad609c3b21f9c65ee451f9fd633deb273e6057d454a54cbaf53dbe506` |
| Feature order config | `bbb5b5451a09e2ca1904d76e4133f253d66e9f87ea61ea0d079d6691b58d6005` |

The source revision was `983b93671c29340165e15f92ea01ade15eb96477` (2026-11-20). Source SHA-256: `triage.ts` `be51a7fbc87add8a5fd9d44e4acaaea2bab1690e49fa06c8de6b1a00dc7cbaba`; `features.ts` `3555441ce59da430a843b3a09f77dfaad9f5380288bb7850e66ed07dd0f72c70`; `treeEvaluator.ts` `83e18a9574a5055c8f0fe25d21226a3709d2bebc8b7e72a010c5e9e7c5c30b03`. Script SHA-256 is `27883d3c437b8c3cfe267e8bb5fbb7d87572354870db250b13c96ab806e60f1e`. Node v24.22.3 and pnpm 9.15.9 were used. Two runs matched after removing only `study_provenance.timestamp_utc`. The SHA-256 of Python's sorted, compact JSON with that timestamp removed is `d3dd8cb2a727c30583875f92e6b0348778c73e25edd3024537fe7c3bc15eb4d7`. The fixture contains no positive respiratory-rate values, so the study cannot estimate sensitivity to losing that field.

The unperturbed hybrid tier counts were ROUTINE 554, URGENT 893, EMERGENCY 553. Eligible pairs differ by field because pre-existing null, absent, nonnumeric, zero, or negative values were excluded from that field's denominator. Each cell below is **baseline tier → tier after that one field became null**; rows are original tier and columns are perturbed tier.

| Field set to null | Eligible pairs | ROUTINE → (R/U/E) | URGENT → (R/U/E) | EMERGENCY → (R/U/E) | Tier changes (down / same / up) |
|---|---:|---:|---:|---:|---:|
| `bp_systolic` | 1,449 | 303 / 39 / 2 | 155 / 515 / 6 | 14 / 47 / 368 | 216 / 1,186 / 47 |
| `bp_diastolic` | 1,449 | 344 / 0 / 0 | 2 / 673 / 1 | 0 / 4 / 425 | 6 / 1,442 / 1 |
| `heart_rate` | 1,749 | 483 / 0 / 0 | 61 / 725 / 4 | 2 / 27 / 447 | 90 / 1,655 / 4 |
| `spo2` | 1,575 | 432 / 0 / 0 | 33 / 646 / 4 | 7 / 122 / 331 | 162 / 1,409 / 4 |
| `temperature` | 1,889 | 519 / 0 / 0 | 24 / 819 / 3 | 1 / 19 / 504 | 44 / 1,842 / 3 |

Here R/U/E abbreviate ROUTINE/URGENT/EMERGENCY. In this particular deterministic fixture and current hybrid replay, setting systolic BP missing changed 14 EMERGENCY outputs to ROUTINE and 47 to URGENT; missing SpO₂ changed 7 EMERGENCY outputs to ROUTINE and 122 to URGENT. These are exact software output transitions under these perturbations, not estimates of real-world rates, clinical error rates, or causal effects. The same perturbation also changed tiers upward in some rows. Missingness therefore does not map to one uniform tier direction in this model path.

Model confidence/uncertainty behavior also varied. `lowConfidence` changed false→true in 37 systolic, 26 diastolic, 122 heart-rate, 118 SpO₂, and 131 temperature pairs; it changed true→false in 11, 8, 7, 7, and 7 pairs respectively. These are model diagnostic flags, not evidence that confidence is calibrated or that a review policy is adequate. The script reports complete model-tier transition matrices and completeness-state transitions in its JSON stdout.

**Reproduction:** from repository root, after the already-built `packages/clinical-core/dist` is available:

```sh
pnpm --filter @vitalnet/clinical-core run build
node tools/training/study_missing_vitals.mjs
```

The script reads the fixture, model bundle, feature config and built core bundle, prints aggregate JSON only (no row identifiers or row-level records), and writes no files. Re-running this command with the same bytes, runtime, and source revision reproduced identical results apart from the execution timestamp. This experiment does not re-run Python labels, independently establish ground truth, test combinations of missing vitals, measure human/operator effects, or validate a clinical policy. The baseline is the transitional hybrid conformance path, not a clinical comparator. Results are descriptive of this synthetic cohort and must not be extrapolated to patients or used to set thresholds. The perturbation operationalizes a missing field as explicit `null`; it does not test an omitted JSON key or explicit “not measured” representation.
