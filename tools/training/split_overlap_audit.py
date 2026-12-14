#!/usr/bin/env python3
"""Report exact record/group overlap in an explicitly split synthetic cohort.

Input JSONL rows must contain ``split`` (train or test). This read-only audit
does not assign labels, modify the training pipeline, or touch model artifacts.
"""
import argparse
import hashlib
import json
from pathlib import Path


def audit(records: list[dict], group_key: str = "generation_group") -> dict:
    by_split = {name: [] for name in ("train", "test")}
    for row in records:
        split = row.get("split")
        if split not in by_split:
            raise ValueError("Every row needs a train or test split")
        by_split[split].append(row)
    if not all(by_split.values()):
        raise ValueError("Both splits must contain records")
    train_fingerprints = {_fingerprint(row, group_key) for row in by_split["train"]}
    test_fingerprints = {_fingerprint(row, group_key) for row in by_split["test"]}
    train_groups = {row[group_key] for row in by_split["train"] if row.get(group_key) is not None}
    test_groups = {row[group_key] for row in by_split["test"] if row.get(group_key) is not None}
    return {
        "train_records": len(by_split["train"]),
        "test_records": len(by_split["test"]),
        "exact_record_fingerprints_in_both": len(train_fingerprints & test_fingerprints),
        "groups_in_both": len(train_groups & test_groups),
        "group_key": group_key,
        "records_without_group": sum(row.get(group_key) is None for row in records),
        "interpretation": "Exact fingerprint overlap only; this does not measure near-duplicates or prove clinical validity.",
    }


def _fingerprint(row: dict, group_key: str) -> str:
    payload = {key: value for key, value in row.items() if key not in ("split", group_key)}
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def audit_training_split(patients: list[dict], labels, test_size: float = 0.15,
                         random_state: int = 42, feature_vectors=None) -> dict:
    """Audit raw patient rows using train_classifier.py's stratified split.

    The split is reproduced over row indices, exactly as the training pipeline
    splits X/y. Nothing is trained or written to disk.
    """
    from sklearn.model_selection import train_test_split

    if len(patients) != len(labels):
        raise ValueError("Patients and labels must have equal lengths")
    indices = list(range(len(patients)))
    train_idx, test_idx = train_test_split(
        indices, test_size=test_size, random_state=random_state, stratify=labels
    )
    records = [
        {"split": split, **patients[index]}
        for split, subset in (("train", train_idx), ("test", test_idx))
        for index in subset
    ]
    result = audit(records)
    result.update({
        "split_method": "sklearn.model_selection.train_test_split(stratify=labels)",
        "random_state": random_state,
        "test_size": test_size,
    })
    if feature_vectors is not None:
        if len(feature_vectors) != len(patients):
            raise ValueError("Feature vectors and patients must have equal lengths")
        train_features = {_vector_fingerprint(feature_vectors[i]) for i in train_idx}
        test_features = {_vector_fingerprint(feature_vectors[i]) for i in test_idx}
        result["exact_feature_vector_fingerprints_in_both"] = len(train_features & test_features)
        result["interpretation"] = (
            "Exact fingerprints and test rows matching training on all but at most one "
            "coordinate. Does not establish statistical independence or clinical validity."
        )
        result["test_rows_within_one_feature_of_train"] = count_close_rows(
            feature_vectors, train_idx, test_idx
        )
    return result


def count_close_rows(vectors, train_idx, test_idx) -> int:
    """Count test rows matching a training row after dropping at most one column.

    Compare the trainer's float32 values exactly. This measures coordinate
    overlap, not clinical similarity. Each test row contributes at most once.
    """
    import numpy as np

    matrix = np.array(vectors, dtype=np.float32, copy=True)
    if matrix.ndim != 2 or not matrix.shape[1] or not np.isfinite(matrix).all():
        raise ValueError("Expected finite, nonempty feature vectors")
    matrix[matrix == 0] = 0  # canonicalize negative zero for byte comparison
    matched = set()
    for column in range(matrix.shape[1]):
        projected = np.delete(matrix, column, axis=1)
        train_keys = {projected[i].tobytes() for i in train_idx}
        matched.update(i for i in test_idx if projected[i].tobytes() in train_keys)
    return len(matched)


def _vector_fingerprint(vector) -> str:
    """Hash a model-input vector after canonical JSON serialization."""
    payload = json.dumps([float(value) for value in vector], separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jsonl", type=Path, nargs="?",
                        help="JSONL containing rows with a train/test split")
    parser.add_argument("--group-key", default="generation_group")
    parser.add_argument("--reproduce-training-split", action="store_true",
                        help="generate the seeded synthetic cohort and reproduce the training split")
    parser.add_argument("--n-per-class", type=int, default=12000,
                        help="rows per class for --reproduce-training-split (default: 12000)")
    args = parser.parse_args()
    if args.reproduce_training_split:
        import numpy as np
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import train_classifier

        np.random.seed(train_classifier.RANDOM_SEED)
        patients, labels = train_classifier.build_dataset(args.n_per_class)
        feature_maps = train_classifier.engineer_features_batch(patients)
        feature_vectors = np.asarray(
            [[row[name] for name in train_classifier.FEATURE_NAMES] for row in feature_maps],
            dtype=np.float32,
        )
        result = audit_training_split(
            patients, labels, train_classifier.TEST_SIZE, train_classifier.RANDOM_SEED,
            feature_vectors,
        )
        result.update({"cohort": "tools/training/train_classifier.py synthetic generator",
                      "records_per_class": args.n_per_class,
                      "feature_count": int(feature_vectors.shape[1]),
                      "feature_vector_dtype": str(feature_vectors.dtype),
                      "seed": train_classifier.RANDOM_SEED})
    else:
        if args.jsonl is None:
            parser.error("provide jsonl or --reproduce-training-split")
        records = [json.loads(line) for line in args.jsonl.read_text().splitlines() if line.strip()]
        result = audit(records, args.group_key)
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
