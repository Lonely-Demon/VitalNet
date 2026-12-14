import unittest

from split_overlap_audit import audit, audit_training_split


class SyntheticSplitOverlapAuditTests(unittest.TestCase):
    def test_reports_duplicate_synthetic_record_and_shared_generation_group(self):
        # Purely synthetic toy rows: mimics two generated variants from one
        # template family, with a copied row accidentally crossing the split.
        records = [
            {"split": "train", "generation_group": "template-a", "age": 42, "hr": 120, "label": "URGENT"},
            {"split": "test", "generation_group": "template-a", "age": 42, "hr": 120, "label": "URGENT"},
            {"split": "test", "generation_group": "template-b", "age": 31, "hr": 77, "label": "ROUTINE"},
        ]
        result = audit(records)
        self.assertEqual(result["train_records"], 1)
        self.assertEqual(result["test_records"], 2)
        self.assertEqual(result["exact_record_fingerprints_in_both"], 1)
        self.assertEqual(result["groups_in_both"], 1)

    def test_reports_duplicate_features_even_when_generation_groups_are_disjoint(self):
        records = [
            {"split": "train", "generation_group": "family-1", "age": 18, "hr": 80},
            {"split": "test", "generation_group": "family-2", "age": 18, "hr": 80},
        ]
        result = audit(records)
        self.assertEqual(result["exact_record_fingerprints_in_both"], 1)
        self.assertEqual(result["groups_in_both"], 0)


    def test_custom_group_key_and_missing_split(self):
        rows = [{"split": "train", "group": 1, "value": 3}, {"split": "test", "group": 2, "value": 3}]
        self.assertEqual(audit(rows, "group")["exact_record_fingerprints_in_both"], 1)
        with self.assertRaises(ValueError):
            audit(rows[:1])

    def test_reproduces_stratified_training_split_without_group_metadata(self):
        patients = [{"value": i} for i in range(20)]
        labels = [0] * 10 + [1] * 10
        result = audit_training_split(patients, labels, test_size=0.2, random_state=42)
        self.assertEqual(result["train_records"], 16)
        self.assertEqual(result["test_records"], 4)
        self.assertEqual(result["exact_record_fingerprints_in_both"], 0)
        self.assertEqual(result["records_without_group"], 20)
        self.assertEqual(result["random_state"], 42)

    def test_separates_feature_equivalence_from_raw_record_overlap(self):
        patients = [{"value": i} for i in range(20)]
        labels = [0] * 10 + [1] * 10
        # Distinct raw records collapse to one identical model-input vector.
        vectors = [[1.0, 2.0] for _ in patients]
        result = audit_training_split(
            patients, labels, test_size=0.2, random_state=42, feature_vectors=vectors
        )
        self.assertEqual(result["exact_record_fingerprints_in_both"], 0)
        self.assertEqual(result["exact_feature_vector_fingerprints_in_both"], 1)


    def test_close_rows_count_each_test_row_once(self):
        from split_overlap_audit import count_close_rows

        rows = [[1, 2, 0], [1, 3, 0], [1, 2, -0.0], [1, 4, 0], [2, 4, 0]]
        self.assertEqual(count_close_rows(rows, [0, 1], [2, 3, 4]), 2)
        with self.assertRaises(ValueError):
            count_close_rows([[float("nan")]], [0], [0])


if __name__ == "__main__":
    unittest.main()
