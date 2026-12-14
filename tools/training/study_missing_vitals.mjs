#!/usr/bin/env node
// Paired, in-memory missing-vital perturbation study over the committed
// synthetic conformance fixture. Reads only; emits aggregate JSON to stdout.
// No fixture, model, or report files are written.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { triage } from "../../packages/clinical-core/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const files = {
  cohort: resolve(root, "packages/clinical-core/test/conformance/patients_with_python_tier.jsonl"),
  trees: resolve(root, "apps/web/public/models/triage_trees.json"),
  features: resolve(root, "apps/web/public/models/features_config.json"),
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bytes = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p)]));
const records = bytes.cohort.toString("utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const trees = JSON.parse(bytes.trees);
const featureNames = JSON.parse(bytes.features).feature_names;
const tiers = ["ROUTINE", "URGENT", "EMERGENCY"];
const vitals = ["bp_systolic", "bp_diastolic", "heart_rate", "spo2", "temperature"];
const matrix = () => Object.fromEntries(tiers.map((from) => [from, Object.fromEntries(tiers.map((to) => [to, 0]))]));
const isMeasured = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const run = (input) => triage(input, { mode: "hybrid", trees, featureNames });

const results = Object.fromEntries(vitals.map((vital) => [vital, {
  eligiblePairs: 0, modelEvaluatedPairs: 0, tierTransitions: matrix(), modelTransitions: matrix(),
  completenessTransitions: {}, lowConfidenceTransitions: { falseToTrue: 0, trueToFalse: 0, unchanged: 0 },
}]));
let baselineEmergency = 0;
const baselineTiers = Object.fromEntries(tiers.map((t) => [t, 0]));
for (let i = 0; i < records.length; i++) {
  const record = records[i];
  const baseline = run(record);
  baselineTiers[baseline.tier]++;
  if (baseline.tier === "EMERGENCY") baselineEmergency++;
  for (const vital of vitals) {
    if (!isMeasured(record[vital])) continue;
    const perturbed = run({ ...record, [vital]: null });
    const result = results[vital];
    result.eligiblePairs++;
    result.tierTransitions[baseline.tier][perturbed.tier]++;
    if (baseline.model && perturbed.model) {
      result.modelEvaluatedPairs++;
      result.modelTransitions[baseline.model.tier][perturbed.model.tier]++;
    }
    const pair = `${baseline.completenessState}->${perturbed.completenessState}`;
    result.completenessTransitions[pair] = (result.completenessTransitions[pair] ?? 0) + 1;
    if (!baseline.lowConfidence && perturbed.lowConfidence) result.lowConfidenceTransitions.falseToTrue++;
    else if (baseline.lowConfidence && !perturbed.lowConfidence) result.lowConfidenceTransitions.trueToFalse++;
    else result.lowConfidenceTransitions.unchanged++;
  }
}
const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const sourceFiles = ["packages/clinical-core/src/triage.ts", "packages/clinical-core/src/features.ts", "packages/clinical-core/src/treeEvaluator.ts"];
const sourceHashes = Object.fromEntries(sourceFiles.map((p) => [p, sha256(readFileSync(resolve(root, p)))]));
console.log(JSON.stringify({
  study: "paired_missing_vital_null_perturbation_v1",
  study_provenance: {
    execution_mode: "synthetic_frozen_hybrid_replay",
    evaluation_harness_version: "1.0.1",
    model_version: "sha256:" + sha256(bytes.trees),
    git_commit: git(["rev-parse", "HEAD"]),
    timestamp_utc: new Date().toISOString(),
    sample_size: records.length,
    random_seed: null, // Exhaustive replay over a fixed fixture, no sampling.
    harness_sha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
  },
  limitations: "Frozen synthetic software behavior only. No clinical validation, efficacy or treatment effect is measured.",
  method: "For each committed synthetic record and each positive measured vital, compare hybrid triage before and after replacing only that value with null.",
  cohortRows: records.length,
  baselineTierCounts: baselineTiers,
  baselineEmergencyCount: baselineEmergency,
  fieldSemantics: "Each vital is perturbed independently; no combinations are included. Existing null, absent, nonnumeric, zero, or negative values are excluded from that vital's eligible-pair denominator.",
  mode: "hybrid (committed conformance replay path)",
  artifacts: Object.fromEntries(Object.keys(bytes).map((k) => [k, { path: files[k].replace(`${root}/`, ""), sha256: sha256(bytes[k]) }])),
  sourceHashes,
  gitHead: git(["rev-parse", "HEAD"]),
  results,
}, null, 2));
