# First-contact observations and referral continuity

Research note • 13 December 2026 • Design hypotheses, no clinical efficacy claim

A repeat examination tells the receiving clinician how the patient is doing now. It may miss an earlier abnormality that resolved during travel. VitalNet's testable proposition is that a structured handoff helps clinicians recover relevant earlier observations and interventions at first review.

## What the literature supports

| Setting and source | Finding | Interpretation limit |
|---|---|---|
| [Delhi obstetric intensive care audit, 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11372672/) | Among 3,220 referrals, 10.6% documented clinical examination findings and 49.1% documented treatment given. | An absent entry cannot establish whether an examination occurred. |
| [Urban Maharashtra, 2023, table 4](https://pmc.ncbi.nlm.nih.gov/articles/PMC10149969/) | 9,279 of 25,253 referrals in the documentation analysis had all ten fields completed (37%). | The larger cohort had 28,020 referrals. Completeness is sensitive to field definitions. |
| [Chandigarh neonatal referrals, 2022](https://pmc.ncbi.nlm.nih.gov/articles/PMC9400359/) | Among 404 admitted neonates, pretransport temperature was undocumented in 98% and oxygen saturation in 89%. | The paper gives conflicting complete-note counts (53 and 60). Exclude its outcome comparison. |
| [Pediatric referral education, 2020](https://pmc.ncbi.nlm.nih.gov/articles/PMC7430091/) | Poor letters fell from 93.2% to 78.2% after education. | Compare against trained staff with structured paper forms. |
| [Trauma cohort, 2006](https://pubmed.ncbi.nlm.nih.gov/17099534/) | Among 1,028 patients with normal arrival blood pressure, 37% with earlier hypotension versus 11% without it required emergency therapeutic surgery. | Earlier measurements carried risk information. The study did not randomize access to them. |
| [Trauma cohort, 2016](https://pmc.ncbi.nlm.nih.gov/articles/PMC5891702/) | ICU admission was 56.79% versus 22.82% with versus without earlier transient hypotension. | This association cannot quantify handoff benefit. |
| [Canadian emergency department, 2003](https://pubmed.ncbi.nlm.nih.gov/14609971/) | 323 of 1,002 visits had information gaps, associated with 1.2 hours longer adjusted mean stay. | No basis for predicting a 72-minute VitalNet saving. |
| [Suchana, India, 2020](https://pmc.ncbi.nlm.nih.gov/articles/PMC7311027/) | 29 of 263 post-intervention arrivals had advance notification. | Adoption matters. Advance notification and records carried on arrival serve different needs. |
| [CLIP, Karnataka, 2020](https://pmc.ncbi.nlm.nih.gov/articles/PMC7471838/) | Across 14,783 pregnancies the broader community intervention showed no significant primary outcome difference (adjusted OR 0.92, 95% CI 0.74–1.15). | Improved processes alone cannot establish patient benefit. |

These populations do not establish a national rate for ASHA-to-PHC information loss. The effect of access to the same observations in that setting remains open.

## First evaluation before adding features

Use synthetic episodes with an agreed answer key. Include resolved abnormalities, stable controls, unavailable measurements and corrected entries. Randomize case order and rotate equivalent scenarios across reviewers to limit recall.

1. Current assessment only.
2. Current assessment plus earlier observations on structured paper.
3. The same complete information in VitalNet, without generative assistance.

Compare 1 and 2 for the value of history, then 2 and 3 for the value of presentation. Primary measure is the proportion of relevant earlier events correctly recovered at first review. Also record false recollections, retrieval time, sender workload and failed transfers. Count unavailable measurements separately from recorded values lost in transit. Keep failures in the denominator. Clinical interpretation requires qualified reviewers and appropriate oversight.

## Deferred design questions

- Can the receiving facility recover the episode before the originating device syncs? Specify the physical carrier, including a fallback when the patient has no device.
- Preserve observer, observation time, units, corrections and source type. Distinguish reported symptoms, measurements and generated interpretations.
- Test altered, stale, duplicate and wrong-patient records. A signature authenticates signed data under key assumptions. It cannot establish measurement accuracy or confidentiality. Continue care when verification fails.
- Reconcile receipt and resolution separately after reconnection. Audit existing referral support before adding anything.
- Compare deterministic summaries with any proposed external AI processing. Justify each disclosed field and verify retention settings. Avoid guarantees of anonymity.

Compare portable records with [SMART Health Cards](https://spec.smarthealth.cards/) and [ABDM FHIR](https://nrces.in/ndhm/fhir/r4/) before claiming novelty.
