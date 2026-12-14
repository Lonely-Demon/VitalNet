#!/usr/bin/env python3
"""Offline structural validation for the committed browser tree bundle.

This does not evaluate patients or alter inference. It checks that the exported
tree artifact and feature-order config are mutually compatible before release.
"""
import argparse
import json
import math
from pathlib import Path


def validate_bundle(tree: dict, config: dict) -> list[str]:
    errors: list[str] = []
    names = config.get("feature_names")
    n_features = tree.get("n_features")
    n_classes = tree.get("n_classes")
    if not isinstance(names, list) or not names or any(not isinstance(n, str) or not n for n in names):
        errors.append("feature_names must be a non-empty list of names")
        names = []
    if len(set(names)) != len(names):
        errors.append("feature_names must be unique")
    if not isinstance(n_features, int) or n_features != len(names):
        errors.append("tree n_features must equal feature_names length")
    if config.get("num_features") != len(names):
        errors.append("config num_features must equal feature_names length")
    labels = tree.get("labels")
    if not isinstance(n_classes, int) or n_classes < 2 or not isinstance(labels, list) or len(labels) != n_classes:
        errors.append("class count and labels are inconsistent")
    base = tree.get("base_values", [])
    if base and (len(base) != n_classes or not all(_finite(v) for v in base)):
        errors.append("base_values must be finite and match n_classes")
    if tree.get("post_transform") not in ("SOFTMAX", "NONE"):
        errors.append("unsupported post_transform")
    trees = tree.get("trees")
    if not isinstance(trees, list) or not trees:
        errors.append("trees must be a non-empty list")
        return errors
    for ti, item in enumerate(trees):
        if not isinstance(item, dict):
            errors.append(f"tree[{ti}] must be an object")
            continue
        arrays = [item.get(k) for k in ("feat", "thr", "left", "right", "leaf")]
        if any(not isinstance(a, list) for a in arrays):
            errors.append(f"tree[{ti}] is missing a required node array")
            continue
        feat, thr, left, right, leaf = arrays
        size = len(feat)
        if size == 0 or any(len(a) != size for a in arrays):
            errors.append(f"tree[{ti}] node arrays must have equal non-zero lengths")
            continue
        default_left = item.get("defaultLeft")
        if default_left is not None and len(default_left) != size:
            errors.append(f"tree[{ti}] defaultLeft length must match node arrays")
        for ni, f in enumerate(feat):
            if not isinstance(f, int) or f < -1 or (isinstance(n_features, int) and f >= n_features):
                errors.append(f"tree[{ti}] node[{ni}] has invalid feature index")
            if f == -1:
                if not isinstance(leaf[ni], list):
                    errors.append(f"tree[{ti}] leaf node[{ni}] has no contribution list")
                else:
                    for pair in leaf[ni]:
                        if (not isinstance(pair, list) or len(pair) != 2 or
                                not isinstance(pair[0], int) or not isinstance(n_classes, int) or
                                pair[0] < 0 or pair[0] >= n_classes or not _finite(pair[1])):
                            errors.append(f"tree[{ti}] leaf node[{ni}] has invalid class contribution")
                            break
            else:
                for child in (left[ni], right[ni]):
                    if not isinstance(child, int) or child < 0 or child >= size:
                        errors.append(f"tree[{ti}] node[{ni}] has invalid child index")
                        break
                if not _finite(thr[ni]):
                    errors.append(f"tree[{ti}] node[{ni}] has non-finite threshold")
    return errors


def _finite(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trees", type=Path, default=root / "apps/web/public/models/triage_trees.json")
    parser.add_argument("--features", type=Path, default=root / "apps/web/public/models/features_config.json")
    args = parser.parse_args()
    try:
        tree = json.loads(args.trees.read_text())
        config = json.loads(args.features.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        parser.error(str(exc))
    errors = validate_bundle(tree, config)
    if errors:
        print("Invalid tree bundle:")
        print("\n".join(f"- {e}" for e in errors))
        return 1
    print(f"Tree bundle structurally valid ({tree['n_features']} features, {len(tree['trees'])} trees).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
