import json
import unittest
from pathlib import Path

from validate_tree_bundle import validate_bundle


class TreeBundleValidationTests(unittest.TestCase):
    def test_committed_bundle_is_structurally_compatible(self):
        root = Path(__file__).resolve().parents[3]
        trees = json.loads((root / "apps/web/public/models/triage_trees.json").read_text())
        config = json.loads((root / "apps/web/public/models/features_config.json").read_text())
        self.assertEqual(validate_bundle(trees, config), [])

    def test_rejects_feature_mismatch_bad_index_bad_child_and_nonfinite_split(self):
        trees = {
            "n_features": 1, "n_classes": 2, "labels": [0, 1], "base_values": [0, 0],
            "post_transform": "SOFTMAX", "trees": [{
                "feat": [2, -1], "thr": [float("nan"), 0], "left": [8, 0],
                "right": [1, 0], "leaf": [None, [[4, 1]]],
            }],
        }
        config = {"feature_names": ["x", "x"], "num_features": 2}
        errors = validate_bundle(trees, config)
        self.assertTrue(any("unique" in e for e in errors))
        self.assertTrue(any("n_features" in e for e in errors))
        self.assertTrue(any("feature index" in e for e in errors))
        self.assertTrue(any("child index" in e for e in errors))
        self.assertTrue(any("threshold" in e for e in errors))
        self.assertTrue(any("class contribution" in e for e in errors))


if __name__ == "__main__":
    unittest.main()
