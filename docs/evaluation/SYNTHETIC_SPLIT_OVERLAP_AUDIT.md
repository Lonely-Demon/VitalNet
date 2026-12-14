# Synthetic training split overlap audit

**Run date:** 2026-12-13

**Scope:** seeded synthetic training cohort only; no real patient data, model
fit, external service call, or production artifact write.

## Method

The audit ran `tools/training/split_overlap_audit.py
--reproduce-training-split`. It reset NumPy's generator to seed `42`, invoked
the existing synthetic generator and clinical-core label CLI, then applied
the same `sklearn.model_selection.train_test_split` call used in
`tools/training/train_classifier.py`: `test_size=0.15`, `random_state=42`,
`stratify=labels`. It audits raw generated patient records; the split is made
over row indices exactly as the training pipeline does. The run generated
48,000 draws to fill the three 12,000-record label buckets, yielding 36,000
selected records.

## Measured result

| Measure | Result |
|---|---:|
| Training records | 30,600 (10,200 per label) |
| Test records | 5,400 (1,800 per label) |
| Exact canonical patient-record fingerprints found in both splits | 0 |
| Exact model-input feature-vector fingerprints found in both splits | 0 |
| Test records matching a training vector on at least 42 of 43 inputs | 1 / 5,400 (0.019%) |
| Records with a generation-group ID | 0 / 36,000 |
| Shared generation-group IDs | 0 observed; no group IDs were supplied |

The zero exact-record result means no identical raw patient JSON rows were
found across the reproduced train/test split after excluding split metadata.
The separate feature-vector measure used the 43 clinical-core features in
canonical feature order, converted to float32 exactly as in the training
pipeline. It found no identical model inputs crossing the split, including
cases where raw records could differ but collapse to the same model input.
Dropping one feature column at a time and checking exact equality of the
remaining float32 inputs found one test record matching a training example
on 42 inputs. Each test row was counted at most once. The differing value
could be clinically important. This comparison cannot establish leakage,
independence or clinical accuracy.

## Limits and reproducibility

The generator does not persist per-record generation ancestry, so a
group-held-out analysis cannot be measured. This audit does not detect
similarity spread across multiple features, shared templates or latent generation dependencies. No split
strategy, labels, features, training code, or model artifacts were changed.
The command emits its audit result to stdout (alongside generator progress)
and does not save generated data.

Re-run from `tools/training/` with the repository's configured Python and
Node dependencies:

```bash
python split_overlap_audit.py --reproduce-training-split
```

The measured code snapshot used `train_classifier.py` SHA-256
`d40794a06c93a3e68c161ce56a558e5c6a82379e7f1fc059a3152bba7fc56e17`.
Deterministic reproduction also depends on the compatible Python/NumPy,
scikit-learn, Node, and clinical-core CLI environment.
