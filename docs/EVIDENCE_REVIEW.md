# VitalNet decision brief · 13 December 2026

**Continue with a controlled synthetic handoff evaluation. Hold deployment
and any claim of patient benefit.** The strongest case for VitalNet is that
first-contact observations may carry information that cannot be recovered
by repeating an examination later. The unresolved question is how reliably
the receiving clinician can retrieve that information at first review.

## What supports the problem

| Question | Evidence | Interpretation |
|---|---|---|
| Is important information actually missing in India? | [Delhi obstetric ICU audit](https://pmc.ncbi.nlm.nih.gov/articles/PMC11372672/) recorded examination findings in 340/3,220 referrals (10.6%) and treatment in 1,580 (49.1%). [Urban Maharashtra](https://pmc.ncbi.nlm.nih.gov/articles/PMC10149969/) reported complete documentation in 9,279/25,253 (37%). | Specific referral settings show documentation gaps. They cannot estimate national ASHA-to-PHC prevalence, and absent documentation does not prove absent care. |
| Can earlier findings matter when arrival measurements look normal? | In a [trauma cohort](https://pubmed.ncbi.nlm.nih.gov/17099534/), 37% of 71 patients with earlier hypotension required emergency therapeutic surgery versus 11% of 957 without earlier hypotension. All had normal arrival blood pressure. | Prior physiology was informative. Both groups had records, so this comparison cannot measure the effect of sharing one. |
| What changed when information was missing or supplied? | A [Canadian emergency department study](https://pubmed.ncbi.nlm.nih.gov/14609971/) found perceived gaps in 323/1,002 visits and an adjusted 1.2-hour longer stay with gaps. A [randomized pilot](https://pubmed.ncbi.nlm.nih.gov/11782726/) found no difference in admissions or repeat visits when another institution's records were provided. | The observational association cannot be claimed as time saved. Giving access alone did not consistently improve the randomized trial's endpoints. |

The [comparative evidence review](evaluation/HANDOFF_COMPARATIVE_STUDIES.md)
covers study designs and limitations. The [referral evidence register](REFERRAL_EVIDENCE.md)
adds neonatal, pediatric, transport and community intervention evidence.

## What the software experiments establish

We replayed the frozen hybrid classifier on 2,000 synthetic cases, then
removed one measured vital at a time. The table restricts each comparison
to cases originally classified EMERGENCY with that field present.

| Removed field | Eligible emergency cases | Changed to urgent | Changed to routine | Any lower tier |
|---|---:|---:|---:|---:|
| Oxygen saturation | 460 | 122 | 7 | 129 (28.0%) |
| Systolic blood pressure | 429 | 47 | 14 | 61 (14.2%) |
| Heart rate | 476 | 27 | 2 | 29 (6.1%) |
| Temperature | 524 | 19 | 1 | 20 (3.8%) |
| Diastolic blood pressure | 429 | 4 | 0 | 4 (0.9%) |

The same case can appear in several rows. Do not add them together.
These are changes in software output with one input removed. They cannot
identify the correct clinical decision, measure a clinician's response to a
handoff, or estimate the effect of VitalNet on patients. See the
[paired study](evaluation/MISSING_CONTEXT_EVIDENCE.md) for all directions,
including increases in urgency.

The [conformance replay](evaluation/CONFORMANCE_PROVENANCE.md) reproduced
2,000/2,000 hybrid agreement with stored labels. Rules-first changed 15
tiers, including nine EMERGENCY-to-URGENT changes. The historical 10,000-row
report is a separate cohort. Agreement with software labels cannot substitute
for clinical review. The [split audit](evaluation/SYNTHETIC_SPLIT_OVERLAP_AUDIT.md)
also cannot establish external validity.

## How to test the core claim directly

Use fictional episodes with a clinician-reviewed answer key. Include cases
where a finding resolves, where a measure was never taken, and where the
correct response is that an earlier event did not occur. Allocate matched
scenarios across reviewers so a reviewer never sees two versions of the
same episode. Keep the current examination and review time budget identical.

1. Present only the current examination.
2. Add prior observations on a structured paper handoff.
3. Present the same prior observations through VitalNet, with generated text disabled.

Predefine the primary endpoint as correctly recovered relevant earlier events
divided by all relevant earlier events assigned. Count failed transfers in the
denominator. Track false reports separately, along with time to retrieval,
sender effort, unavailable measurements and failed access. Compare paper with
current-only to estimate information value, then VitalNet with paper to
estimate presentation and delivery value. Report uncertainty accounting for
repeated reviewers and scenarios. Set the target difference and sample size
with the study owner before recruiting. No participant results exist yet.

## What prevents release

- [Preproduction](PREPRODUCTION_EVIDENCE.md) lacked ten required database
  objects or enabled triggers. No Edge function was listed. Resolve drift
  before any API rollout. The local replay passed.
- [Provider terms](PROCESSOR_EVIDENCE.md) restrict Gemini Developer API use.
  The code permits it only in explicitly opted-in synthetic development.
  Keep external patient text off until processor approval. Voice and protocol
  questions have separate paths.
- Both [draft locales](LOCALE_REVIEW_EVIDENCE.md) still contain English
  placeholders for all 146 strings. Qualified reviewers must supply and
  approve language-specific wording.
- The [India governance review](INDIA_GOVERNANCE_EVIDENCE.md) distinguishes
  published guidance from unanswered legal and institutional questions.
  Gazette commencement details, clinical ownership, site authorization and
  ethics determination remain open.
- [Local recovery](LOCAL_RECOVERY_EXERCISE.md) and the [browser queue exercise](SLO.md)
  covered synthetic failures. Provider recovery, live alert delivery, deployed
  authentication and push acceptance still lack evidence.
