// The deployed function bundles the same frozen model as the offline PWA.
// Keep the decision policy explicit so a clinical-core default change cannot
// silently switch routed submissions to rules-first.
import treesJson from "./models/triage_trees.json" with { type: "json" };
import featuresConfig from "./models/features_config.json" with { type: "json" };
// @deno-types="../../../../../../packages/clinical-core/dist/index.d.ts"
import { type TreeJson, triage, type TriageFormInput } from "@vitalnet/clinical-core";

export const TRIAGE_TREES = treesJson as unknown as TreeJson;
export const FEATURE_NAMES: readonly string[] = featuresConfig.feature_names;
export const TRIAGE_MODE = "hybrid";
export const TRIAGE_MODEL_VERSION = featuresConfig.model_version;

if (
  !TRIAGE_MODEL_VERSION || !FEATURE_NAMES.length ||
  new Set(FEATURE_NAMES).size !== FEATURE_NAMES.length ||
  FEATURE_NAMES.length !== featuresConfig.num_features || FEATURE_NAMES.length !== treesJson.n_features ||
  treesJson.n_classes !== 3 || treesJson.labels.join(",") !== "0,1,2" || !treesJson.trees.length
) {
  throw new Error("Invalid bundled triage model or feature configuration");
}

export function classifySubmission(input: TriageFormInput) {
  const result = triage(input, { mode: TRIAGE_MODE, trees: TRIAGE_TREES, featureNames: FEATURE_NAMES });
  // FastAPI resolves uncertainty at the NEWS2 floor except with sparse inputs.
  const floorApplied = result.model?.tier === "ROUTINE" && result.tier === "URGENT";
  const lowConfidence = floorApplied ? result.completenessState === "SPARSE_CONTEXT" : result.lowConfidence;
  return { result, lowConfidence };
}
