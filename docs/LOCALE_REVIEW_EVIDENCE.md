# Hindi and Tamil readiness review inventory

**Readiness result: not ready for a Hindi- or Tamil-language pilot.** As of
this repository snapshot, `hi.json` and `ta.json` are exact copies of the
English source at the string-value level. The manifest records both as
`draft-placeholder`, requires qualified medical-language review, and has no
translator, reviewer, review date, or pilot approval. The language picker
and `document.documentElement.lang` switch languages, but the displayed
clinical text remains English. A selected locale must not be treated as proof
that its content is translated or reviewed.

This inventory is based on the live source files and wiring, not on a proposed
translation. It is a handoff for qualified Hindi and Tamil medical-language
reviewers and the clinical/product owners who must decide whether the reviewed
content is suitable for a specific pilot.

## Evidence checked

| Evidence | Finding |
| --- | --- |
| [`apps/web/src/locales/en.json`](../apps/web/src/locales/en.json) | English source has 146 leaf strings: 4 under `common`, 138 under `intakeForm`, and 4 under `calculators`. |
| [`apps/web/src/locales/hi.json`](../apps/web/src/locales/hi.json) and [`ta.json`](../apps/web/src/locales/ta.json) | Both have the same 146 leaves and are value-for-value equal to English. This includes the current additions for unreadable drafts, pending sync, and classification failure. |
| [`localeReviewManifest.json`](../apps/web/src/locales/localeReviewManifest.json) | `hi` and `ta` are `draft-placeholder`; reviewer and translator are null; `reviewedAt` is null; `pilotApproved` is false. |
| [`i18n.js`](../apps/web/src/i18n.js), [`NavBar.jsx`](../apps/web/src/components/NavBar.jsx) | `hi` and `ta` are selectable and persisted; the document language changes; the nav displays “Draft — review needed” for unapproved locales. English is the fallback. |
| [`IntakeForm.jsx`](../apps/web/src/pages/IntakeForm.jsx) | Display labels are keyed separately for complaint and duration choices; symptom identifiers are used as keys. The review must not change those stable wire values. |
| [`FEATURES_ROADMAP.md`](../FEATURES_ROADMAP.md) §2.1 and launch blocker; [`DECISIONS.md`](DECISIONS.md) §10 | State that translations need qualified medical-language review and prohibit machine translation as a substitute. |

Both exports from `tools/ci/review_locale.py` contain 146 rows plus the CSV
header (147 lines). The current pair digest, emitted by the exporter, is
`f15a5f9828cbed05bd82d042124d6345a55c4b41349d21ca5aa70e4b06c97d8b` for
either locale. It fingerprints the English and target JSON bytes together; it
is not an approval signature.

## Review inventory for each locale

Use `python tools/ci/review_locale.py hi > hi-review.csv` and repeat for
`ta`. Review every row and record a decision and notes in the CSV. The export
flattens nested objects and includes list entries such as consent items.
English source keys must remain unchanged when reviewed values are applied.

| Source keys | Count | Review attention |
| --- | ---: | --- |
| `common.*` | 4 | Language names, labels, and visible instructions. |
| `intakeForm.sections.*` | 9 | Form section meaning and workflow order. |
| `intakeForm.fields.*` | 19 | Clinical and demographic terms, age/month units, MUAC, vital signs, pregnancy, and complaint entry. Confirm local comprehension and units. |
| `intakeForm.placeholders.*` | 18 | Examples and free-text prompts. Examples may influence what staff record; check culturally clear examples and preserve safe meaning. |
| `intakeForm.sexOptions.*` | 3 | Meaning and respectful local wording for sex options. |
| `intakeForm.complaints.*` | 14 | Chief-complaint labels including breathing difficulty, altered consciousness, pregnancy complication, trauma, and child illness. Confirm distinctions and avoid collapsing options. |
| `intakeForm.durations.*` | 5 | Time ranges and boundary meanings; retain the intended durations. |
| `intakeForm.symptoms.*` | 12 | Safety critical symptom choices, including high fever threshold, unilateral weakness, speech difficulty, facial/throat swelling, bleeding, seizure, and altered consciousness. Validate clinical equivalence with a clinician. |
| `intakeForm.consent.*` | 5 | Consent title, explanation, and all three data/AI/support/sharing items. Require a clinical/privacy owner to confirm local consent meaning in addition to linguistic review. |
| `intakeForm.review.*` | 2 | Explicit human-review request and disposition language. Confirm it cannot be read as optional when review is required. |
| `intakeForm.actions.*` | 8 | Submit, offline sync, and draft recovery controls. Check that action labels clearly describe consequences. |
| `intakeForm.result.*` | 20 | Offline/online status, preliminary AI triage, emergency workflow SMS, 108 ambulance call, contraindication warning, and patient continuity code. Clinician/product review is needed for clinical and operational claims. |
| `intakeForm.preliminary.*` | 7 | Pending status, unavailable local classification, uncertainty, escalation, and offline queue messaging. Preserve “unknown” acuity and clinician-review meaning. |
| `intakeForm.errors.*` | 7 | Consent, validation, queue-full, submission, patient-code and unreadable-draft messages. Confirm instructions do not imply loss or safe classification when unavailable. |
| `intakeForm.voice.*` | 6 | Microphone permission, support, offline, and failure prompts. Verify the text matches actual voice-input behavior. |
| `intakeForm.hints.*` | 2 | Patient-code continuity and governance-gated paediatric capture. Keep explicit that optional capture does not affect triage. |
| `calculators.*` | 4 | Clinical calculator title, scope, WHO/protocol basis, paediatric wording, and verification disclaimer. Requires qualified clinical review; this surface is outside the intake-only conversion described by the roadmap. |

The key counts are leaf strings in the current English JSON. Every one of the
146 entries needs review for each language, including non-clinical UI text;
the flagged groups above need additional clinician or workflow-owner attention.
The visible locale indicator is not a substitute for checking other app
surfaces: the roadmap says mechanical extraction of strings outside the intake
form remains incomplete.

## Human review and closure steps

For **each** locale, qualified reviewers should:

1. Confirm the target language variety/register and intended worker audience
   for the pilot geography. Hindi and Tamil require separate reviews.
2. Review all 146 source-to-target rows, including consent, emergency,
   symptom/complaint, dosage/calculator, offline-status, and error messaging.
   Record ambiguities, accepted terminology, and any source wording that needs
   product/clinical clarification. Do not infer translations from these notes.
3. Have a qualified clinician review clinical meaning, especially symptom
   distinctions, thresholds, pregnancy/paediatric terms, acuity and
   escalation, consent statements, and calculator disclaimers. Resolve source
   ambiguities with the English source owner before approving a target string.
4. Have the clinical/product owner decide whether the complete reviewed
   locale is appropriate for the intended pilot. Record the actual reviewer,
   translator, date, locale, scope, and approval decision; do not fill those
   fields speculatively.
5. Apply only reviewed values, keep all keys and wire identifiers stable, then
   regenerate the CSV and digest and run
   `python tools/ci/review_locale.py <hi|ta> --check`.
6. Update the manifest and draft-status test only from the completed human
   decision. Repeat independently for the other language.

## Review gate and limitations

Using the project Python environment, `tools/ci/review_locale.py hi --check` and
`... ta --check` both exit 1 with `Incomplete or placeholder locale`.
This is the expected fail-closed result for current exact-English placeholders.
Both plain export commands succeed and emit the paired CSV and digest. The
existing Playwright `locale_manifest.spec.js` asserts key parity, stable wire
identifier metadata, and that both locales are not pilot approved; it does not
assess translation quality.

The Python gate checks equal flattened key sets, rejects all-equal source and
target values, verifies non-empty target strings and interpolation-token
parity, then checks manifest status, truthy translator/reviewer/date fields,
approval and digest freshness. It does **not** authenticate reviewer identity,
establish medical-language qualification, prove that each CSV row was reviewed,
or assess translation accuracy, completeness of app-wide localization, or pilot
suitability. Manifest claims can be entered without independent evidence; the
gate is a mechanical consistency control, not a credential or clinical
approval system. A human review record remains necessary.
