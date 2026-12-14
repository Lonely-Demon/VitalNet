import { buildSbar, SBAR_VERSION } from "../routes/referral.ts";

const baseCase = {
  patient_age: 4,
  patient_sex: "female",
  chief_complaint: "Fever",
  triage_level: "URGENT",
  bp_systolic: 100,
  bp_diastolic: 60,
};

Deno.test("SBAR preserves complete BP pairs and labels lone components", () => {
  const referral = { reason: "Synthetic reason", urgency: "URGENT" };
  const complete = buildSbar(baseCase, referral);
  const systolicOnly = buildSbar({ ...baseCase, bp_diastolic: null }, referral);
  const diastolicOnly = buildSbar({ ...baseCase, bp_systolic: null }, referral);

  if (SBAR_VERSION !== "sbar.v2") throw new Error(`Unexpected version: ${SBAR_VERSION}`);
  if (!complete.includes("BP 100/60 mmHg")) throw new Error("Complete pair changed");
  if (!systolicOnly.includes("BP systolic 100 mmHg") || systolicOnly.includes("BP 100 mmHg")) {
    throw new Error("Systolic-only value is not explicit");
  }
  if (!diastolicOnly.includes("BP diastolic 60 mmHg") || diastolicOnly.includes("None/60")) {
    throw new Error("Diastolic-only value is not explicit");
  }
});
