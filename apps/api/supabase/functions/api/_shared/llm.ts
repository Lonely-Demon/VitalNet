// VitalNet LLM briefing generator — ported from app/services/llm.py.
// Tier 1: Groq Llama-3.3-70B (primary, ~2s)
// Tier 2: Groq Llama-3.1-8B  (on Groq rate limit)
// Tier 3: Gemini 2.5 Flash    (on both Groq models exhausted)
// Tier 4: Gemini 2.5 Flash-Lite (on Gemini Flash rate limit)
// All tiers share the same output schema enforcement. The triage tier
// (from the rules engine — see routes/cases.ts) is locked; no LLM tier can
// override it.
//
// Ported via direct fetch() calls to each provider's REST API rather than
// an SDK (Round 6 rebuild plan, Phase 4: "protocol/briefing via fetch ->
// Groq/Gemini REST") — keeps the edge function's dependency graph small and
// avoids relying on a Node-shaped SDK's internals inside the Deno runtime.
//
// generateProtocolAnswer() below is a DELIBERATELY separate call path from
// generateBriefing()/generatePatientSummary() — it shares only the
// low-level callGroqJson/callGeminiJson/parseLlmJson transport helpers, not
// any triage-path prompt or state. It never takes patient vitals/symptoms
// as input and never produces a triage-like output, so it must stay
// structurally incapable of influencing, or being confused with, the
// triage-critical briefing path (see app/services/llm.py's original
// module header for the full rationale, ported verbatim into
// _shared/prompts.ts's PROTOCOL_SYSTEM_PROMPT comment).
import { getConfig } from "./config.ts";
import {
  CLINICAL_SYSTEM_PROMPT,
  FIXED_DISCLAIMER,
  LANGUAGE_NAMES,
  PATIENT_SUMMARY_SYSTEM_PROMPT,
  PROTOCOL_SYSTEM_PROMPT,
} from "./prompts.ts";
import { ALLOWED_SYMPTOMS_SET } from "@vitalnet/clinical-core";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_URL = (model: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const MAX_RETRIES_PER_MODEL = 1; // 1 retry = 2 total attempts per tier before downgrade

function geminiSyntheticDevEnabled(config: ReturnType<typeof getConfig>): boolean {
  return config.environment === "development" && config.geminiSyntheticDevEnabled === true &&
    Boolean(config.geminiApiKey);
}

class LlmRateLimitError extends Error {}
class LlmJsonParseError extends Error {}

// ─── JSON parsing with auto-repair ──────────────────────────────────────

function repairJson(raw: string): unknown {
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    s = s.slice(start, end + 1);
  }
  s = s.replace(/,(\s*[}\]])/g, "$1"); // trailing commas
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function parseLlmJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    const repaired = repairJson(raw);
    if (repaired && typeof repaired === "object" && !Array.isArray(repaired)) {
      return repaired as Record<string, unknown>;
    }
    throw new LlmJsonParseError("LLM output was not valid JSON, even after repair");
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ─── Provider calls ──────────────────────────────────────────────────────

async function callGroqJson(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userContent: string,
  maxTokens: number,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      GROQ_CHAT_URL,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
          response_format: { type: "json_object" },
          temperature: 0.1,
          max_tokens: maxTokens,
        }),
      },
      3_500, // ADR §52: 3.5s per-provider attempt limit
    );
  } catch (e) {
    throw new Error(`Groq/${model} request failed: ${e}`);
  }

  if (response.status === 429) {
    throw new LlmRateLimitError(`Groq/${model} rate limited`);
  }
  if (!response.ok) {
    throw new Error(`Groq/${model} request failed: HTTP ${response.status}`);
  }

  const body = await response.json();
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`Groq/${model} returned no content`);
  }
  return parseLlmJson(content);
}

async function callGeminiJson(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userContent: string,
  maxTokens: number,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      GEMINI_URL(model),
      {
        method: "POST",
        // Key passed via the x-goog-api-key header, not a ?key= query
        // parameter — a URL query string is far more likely to be captured
        // verbatim in access/observability logs (including this environment's
        // own outbound proxy) than a request header.
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userContent }] }],
          generationConfig: { response_mime_type: "application/json", temperature: 0.1, maxOutputTokens: maxTokens },
        }),
      },
      3_500, // ADR §52: 3.5s per-provider attempt limit
    );
  } catch (e) {
    throw new Error(`Gemini/${model} request failed: ${e}`);
  }

  if (!response.ok) {
    throw new Error(`Gemini/${model} request failed: HTTP ${response.status}`);
  }

  const body = await response.json();
  const text = body?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`Gemini/${model} returned no content`);
  }
  return parseLlmJson(text);
}

// ─── Prompt-injection defense (untrusted free-text fields) (BUG-13) ──────────────

// deno-lint-ignore no-control-regex -- intentional: strips control chars, zero-width, and BiDi controls from untrusted LLM prompt input.
const PROMPT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const SCRIPT_TAG_RE = /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

const INJECTION_PATTERNS = [
  /(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|directions?|commands?|rules?|prompts?)/gi,
  /(?:^|[\s\[\(\{])(?:system|human|assistant|user|ai|developer)\s*[\]\)\}]?\s*:/gi,
  /(?:you are now|pretend you are|act as)\s+(?:a|an)\b/gi,
  /\b(?:jailbreak|dan mode|developer mode)\b/gi,
];

export function sanitizeForPrompt(value: unknown, maxLength = 300): string {
  if (value === null || value === undefined) return "";
  let s = String(value).replace(PROMPT_CONTROL_CHARS_RE, "");
  s = s.replace(SCRIPT_TAG_RE, "");
  s = s.replace(HTML_TAG_RE, " ");
  s = s.replaceAll("```", "");
  for (const pattern of INJECTION_PATTERNS) {
    s = s.replace(pattern, "[REDACTED]");
  }
  s = s.replaceAll("<", "[").replaceAll(">", "]");
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, maxLength);
}

function sanitizeField(value: unknown, maxLen = 300): string {
  return sanitizeForPrompt(value, maxLen);
}

// ─── Shared Cross-Request Circuit Breaker (BUG-26, BUG-64) ───────────────────

export enum CircuitState {
  CLOSED = "CLOSED",
  OPEN = "OPEN",
  HALF_OPEN = "HALF_OPEN",
}

export class LlmCircuitBreaker {
  failureThreshold: number;
  recoveryTimeoutMs: number;
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureTime: number;

  constructor(failureThreshold = 3, recoveryTimeoutMs = 30_000) {
    this.failureThreshold = failureThreshold;
    this.recoveryTimeoutMs = recoveryTimeoutMs;
    this.state = CircuitState.CLOSED;
    this.consecutiveFailures = 0;
    this.lastFailureTime = 0;
  }

  isOpen(): boolean {
    if (this.state === CircuitState.OPEN) {
      if (Date.now() - this.lastFailureTime >= this.recoveryTimeoutMs) {
        this.state = CircuitState.HALF_OPEN;
        return false;
      }
      return true;
    }
    return false;
  }

  canExecute(): boolean {
    return !this.isOpen();
  }

  getState(): CircuitState {
    this.isOpen();
    return this.state;
  }

  recordSuccess(): void {
    this.state = CircuitState.CLOSED;
    this.consecutiveFailures = 0;
  }

  recordFailure(isUpstream = true): void {
    if (!isUpstream) return;
    this.consecutiveFailures += 1;
    this.lastFailureTime = Date.now();
    if (this.consecutiveFailures >= this.failureThreshold || this.state === CircuitState.HALF_OPEN) {
      this.state = CircuitState.OPEN;
    }
  }

  reset(): void {
    this.state = CircuitState.CLOSED;
    this.consecutiveFailures = 0;
    this.lastFailureTime = 0;
  }
}

export const llmCircuitBreaker = new LlmCircuitBreaker();

// ─── Briefing generation ──────────────────────────────────────────────────

export interface BriefingFormInput {
  patient_age: number;
  patient_sex: string;
  location: string;
  chief_complaint: string;
  complaint_duration: string;
  bp_systolic: number | null | undefined;
  bp_diastolic: number | null | undefined;
  spo2: number | null | undefined;
  heart_rate: number | null | undefined;
  temperature: number | null | undefined;
  symptoms: readonly string[];
  observations?: string | null;
  known_conditions?: string | null;
  current_medications?: string | null;
  is_pregnant?: boolean | null;
}

/** The triage facts the LLM is told (and locked to) — sourced from the
 * rules engine's decision, not the (now advisory-only) ML model. */
export interface BriefingTriageInput {
  triage_level: string;
  confidence_score: number;
  risk_driver: string;
  low_confidence: boolean;
  deterioration_alert?: boolean;
  deterioration_visit_count?: number | null;
  prior_visits?: Array<Record<string, unknown>>;
  contraindication_flags?: string[];
}

export interface Briefing {
  triage_level: string;
  primary_risk_driver: string;
  differential_diagnoses: string[];
  red_flags: string[];
  recommended_immediate_actions: string[];
  rule_mandated_actions?: string[];
  symptom_inferred_actions?: string[];
  recommended_tests: string[];
  uncertainty_flags: string;
  disclaimer: string;
  llm_status: string;
  needs_review: boolean;
  _model_used: string;
  [key: string]: unknown;
}

function fmtVital(val: number | null | undefined, unit = ""): string {
  return val !== null && val !== undefined ? `${val}${unit}` : "Not recorded";
}

export function buildPatientContext(form: BriefingFormInput, triageResult: BriefingTriageInput): string {
  // Only schema-approved symptom codes leave the service; arbitrary client
  // strings may contain identifiers or prompt instructions.
  const symptoms = form.symptoms.filter((symptom) => ALLOWED_SYMPTOMS_SET.has(symptom));
  const symptomsStr = symptoms.length ? symptoms.join(", ") : "None reported";

  const trajectoryLines: string[] = [];
  if (triageResult.deterioration_alert) {
    const cnt = triageResult.deterioration_visit_count || 1;
    trajectoryLines.push(
      `- Longitudinal Deterioration Alert: ${cnt} severe visits (URGENT/EMERGENCY) within trailing 7 days.`,
    );
  }
  // Longitudinal context contains structured vitals/tier only, never prior
  // complaint text or other free-text fields.
  for (const pv of triageResult.prior_visits ?? []) {
    trajectoryLines.push(
      `- Prior Visit: Tier=${pv.triage_level}, BP=${fmtVital(pv.bp_systolic as number)}/${
        fmtVital(pv.bp_diastolic as number)
      }, ` +
        `SpO2=${fmtVital(pv.spo2 as number, "%")}, HR=${fmtVital(pv.heart_rate as number, " bpm")}, ` +
        `Temp=${fmtVital(pv.temperature as number, "°C")}`,
    );
  }
  const trajectoryBlock = trajectoryLines.length
    ? `\nLONGITUDINAL TRAJECTORY (prior presentations):\n${trajectoryLines.join("\n")}\n`
    : "";

  // Groq/Gemini receive age/sex, coded symptoms, vitals and triage output.
  // Exact location and all current/prior free-text fields are excluded.
  // Provider retention follows its configured vendor account/contract; this
  // service does not persist prompts.
  return `PATIENT CONTEXT (structured clinical facts only):
- Age: ${form.patient_age} years
- Sex: ${form.patient_sex}
- BP: ${fmtVital(form.bp_systolic)}/${fmtVital(form.bp_diastolic)} mmHg
- SpO2: ${fmtVital(form.spo2, "%")}
- Heart Rate: ${fmtVital(form.heart_rate, " bpm")}
- Temperature: ${fmtVital(form.temperature, "°C")}
- Symptoms reported: ${symptomsStr}
${trajectoryBlock}
TRIAGE CLASSIFICATION (from the deterministic rules engine — locked, do not override):
Level: ${triageResult.triage_level}
Confidence: ${triageResult.confidence_score.toFixed(2)}
Primary signal: ${triageResult.risk_driver}`;
}

const REQUIRED_FIELDS = [
  "triage_level",
  "primary_risk_driver",
  "differential_diagnoses",
  "red_flags",
  "recommended_immediate_actions",
  "recommended_tests",
  "uncertainty_flags",
  "disclaimer",
  "llm_status",
  "needs_review",
] as const;

const LIST_FIELDS = new Set([
  "differential_diagnoses",
  "red_flags",
  "recommended_immediate_actions",
  "recommended_tests",
]);

function enforceSchema(briefing: Record<string, unknown>, triageResult: BriefingTriageInput): Briefing {
  briefing.triage_level = triageResult.triage_level; // SAFETY: LLM cannot override
  briefing.disclaimer = FIXED_DISCLAIMER;
  briefing.llm_status = briefing.llm_status || "generated";
  // Surfaces the model's own abstention flag (when a model ran) to the
  // doctor, regardless of how confident the LLM's prose sounds.
  briefing.needs_review = Boolean(triageResult.low_confidence);
  for (const field of REQUIRED_FIELDS) {
    if (!(field in briefing)) {
      briefing[field] = LIST_FIELDS.has(field) ? [] : "Not available";
    }
  }
  return briefing as Briefing;
}

export function fallbackBriefing(triageResult: BriefingTriageInput, form?: BriefingFormInput): Briefing {
  const level = triageResult.triage_level || "ROUTINE";
  const symptoms = form?.symptoms ?? [];

  const differentials: string[] = [];
  if (symptoms.includes("chest_pain")) {
    differentials.push("Acute Coronary Syndrome (ACS) / Angina", "Aortic Dissection", "Pericarditis");
  }
  if (symptoms.includes("breathlessness")) {
    differentials.push("Acute Severe Asthma / COPD Exacerbation", "Lower Respiratory Tract Infection (LRTI)");
  }
  if (symptoms.includes("altered_consciousness")) {
    differentials.push("Acute CNS Infection", "Severe Sepsis / Septic Shock", "Metabolic Encephalopathy");
  }
  if (symptoms.includes("seizure")) {
    differentials.push("Status Epilepticus", form?.is_pregnant ? "Eclampsia" : "Febrile Convulsion");
  }
  if (symptoms.includes("severe_bleeding")) {
    differentials.push("Hemorrhagic Shock", "Severe Trauma / Internal Bleeding");
  }
  if (symptoms.includes("high_fever")) {
    differentials.push("Malaria / Dengue / Acute Febrile Illness", "Sepsis");
  }
  if (differentials.length === 0) {
    differentials.push("Acute Undifferentiated Febrile Illness", "Symptomatic Evaluation Required");
  }

  const redFlags: string[] = [];
  if (triageResult.risk_driver) {
    redFlags.push(`Primary risk driver: ${triageResult.risk_driver}`);
  }
  if (triageResult.deterioration_alert) {
    const cnt = triageResult.deterioration_visit_count || 1;
    redFlags.push(`Longitudinal deterioration alert: ${cnt} severe visits recorded within trailing 7 days`);
  }
  for (const flag of triageResult.contraindication_flags ?? []) {
    redFlags.push(`Contraindication warning: ${flag}`);
  }

  // Separate rule-mandated vs symptom-inferred actions (BUG-27)
  const ruleMandatedActions: string[] = [];
  if (level === "EMERGENCY") {
    ruleMandatedActions.push(
      "ABCDE resuscitation, high-flow oxygen, IV access, urgent 108 referral, do not discharge without Medical Officer sign-off.",
    );
  } else if (level === "URGENT") {
    ruleMandatedActions.push(
      "Prioritize Medical Officer consultation, re-measure vitals in 30 minutes, symptomatic management.",
    );
  } else {
    ruleMandatedActions.push(
      "Refer patient to PHC doctor for in-person evaluation and routine follow-up.",
    );
  }

  const symptomInferredActions: string[] = [];
  if (symptoms.includes("chest_pain")) {
    symptomInferredActions.push(
      "Obtain 12-lead ECG immediately; prepare sublingual nitrates/aspirin if not contraindicated.",
    );
  }
  if (symptoms.includes("breathlessness")) {
    symptomInferredActions.push(
      "Keep patient in propped-up sitting position; initiate nebulization if wheezing.",
    );
  }
  if (symptoms.includes("altered_consciousness")) {
    symptomInferredActions.push(
      "Check point-of-care capillary blood glucose immediately; secure airway.",
    );
  }
  if (symptoms.includes("severe_bleeding")) {
    symptomInferredActions.push(
      "Apply direct pressure with sterile dressing; elevate bleeding limb if feasible.",
    );
  }
  if (symptoms.includes("seizure")) {
    symptomInferredActions.push(
      "Position patient in recovery lateral position; prevent injury, do not place anything in mouth.",
    );
  }
  if (symptoms.includes("high_fever")) {
    symptomInferredActions.push(
      "Cold sponging, oral rehydration, and prepare paracetamol as per age/weight guidelines.",
    );
  }

  const actions = [
    ...ruleMandatedActions.map((a) => `[Rule-Mandated] ${a}`),
    ...symptomInferredActions.map((a) => `[Symptom-Inferred] ${a}`),
  ];

  return {
    triage_level: level,
    primary_risk_driver: triageResult.risk_driver || "Clinical review needed",
    differential_diagnoses: differentials,
    red_flags: redFlags,
    recommended_immediate_actions: actions,
    rule_mandated_actions: ruleMandatedActions,
    symptom_inferred_actions: symptomInferredActions,
    recommended_tests: ["12-lead ECG", "continuous SpO2", "POC glucose", "RDT malaria/dengue"],
    uncertainty_flags: "Synthesized deterministically from VitalNet clinical rules engine (Tier-5 fallback).",
    disclaimer: FIXED_DISCLAIMER,
    llm_status: "fallback",
    needs_review: Boolean(triageResult.low_confidence) || level === "URGENT" || level === "EMERGENCY",
    _model_used: "fallback",
  };
}

// ADR §52: 6.5s circuit-breaker deadline (9.0s global timeout ceiling)
const BRIEFING_TOTAL_BUDGET_MS = 6_500;

/**
 * Generate a clinical briefing using the 4-tier fallback chain, bounded by
 * BRIEFING_TOTAL_BUDGET_MS overall and protected by cross-request circuit breaker.
 * Never throws — always returns a usable briefing.
 */
export async function generateBriefing(
  form: BriefingFormInput,
  triageResult: BriefingTriageInput,
): Promise<Briefing> {
  if (getConfig().externalPatientTextEnabled === false) return fallbackBriefing(triageResult, form);
  if (llmCircuitBreaker.isOpen()) {
    console.warn("LLM circuit breaker is OPEN — fast-failing to Tier-5 clinical synthesizer (<10ms)");
    return fallbackBriefing(triageResult, form);
  }

  // ReturnType<typeof setTimeout>, not number: under the edge function's type
  // resolution setTimeout returns a Timeout object (same idiom as
  // queryTimeout.ts), so typing this as number fails `deno check`.
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<Briefing>((resolve) => {
    budgetTimer = setTimeout(() => {
      console.warn(
        `LLM briefing exceeded ${BRIEFING_TOTAL_BUDGET_MS}ms budget — returning Tier-5 clinical synthesizer.`,
      );
      llmCircuitBreaker.recordFailure(true);
      resolve(fallbackBriefing(triageResult, form));
    }, BRIEFING_TOTAL_BUDGET_MS);
  });
  try {
    const res = await Promise.race([generateBriefingInner(form, triageResult), budget]);
    if (res.llm_status !== "fallback") {
      llmCircuitBreaker.recordSuccess();
    }
    return res;
  } catch (_e) {
    llmCircuitBreaker.recordFailure(true);
    return fallbackBriefing(triageResult, form);
  } finally {
    clearTimeout(budgetTimer);
  }
}

async function generateBriefingInner(
  form: BriefingFormInput,
  triageResult: BriefingTriageInput,
): Promise<Briefing> {
  const config = getConfig();
  const hasGroq = Boolean(config.groqApiKey);
  const hasGemini = geminiSyntheticDevEnabled(config);

  if (!hasGroq && !hasGemini) {
    console.warn("No LLM API keys configured — returning fallback briefing.");
    return fallbackBriefing(triageResult, form);
  }

  const patientContext = buildPatientContext(form, triageResult);

  if (hasGroq) {
    for (const model of ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"]) {
      for (let attempt = 0; attempt <= MAX_RETRIES_PER_MODEL; attempt++) {
        try {
          const briefing = await callGroqJson(config.groqApiKey, model, CLINICAL_SYSTEM_PROMPT, patientContext, 1000);
          briefing._model_used = model;
          return enforceSchema(briefing, triageResult);
        } catch (e) {
          if (e instanceof LlmRateLimitError) {
            console.warn(`Rate limit on Groq/${model} — moving to next tier`);
            break;
          }
          if (e instanceof LlmJsonParseError) {
            if (attempt < MAX_RETRIES_PER_MODEL) {
              console.warn(`JSON parse error on Groq/${model} (attempt ${attempt + 1}) — retrying same model`);
              continue;
            }
            console.warn(`JSON parse error on Groq/${model} after ${MAX_RETRIES_PER_MODEL + 1} attempts — downgrading`);
            break;
          }
          console.warn(`Unexpected error on Groq/${model}: ${e} — moving to next tier`);
          break;
        }
      }
    }
  }

  if (hasGemini) {
    for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
      for (let attempt = 0; attempt <= MAX_RETRIES_PER_MODEL; attempt++) {
        try {
          const briefing = await callGeminiJson(
            config.geminiApiKey,
            model,
            CLINICAL_SYSTEM_PROMPT,
            patientContext,
            1000,
          );
          briefing._model_used = model;
          return enforceSchema(briefing, triageResult);
        } catch (e) {
          if (e instanceof LlmJsonParseError) {
            if (attempt < MAX_RETRIES_PER_MODEL) {
              console.warn(`JSON parse error on Gemini/${model} (attempt ${attempt + 1}) — retrying same model`);
              continue;
            }
            console.warn(
              `JSON parse error on Gemini/${model} after ${MAX_RETRIES_PER_MODEL + 1} attempts — downgrading`,
            );
            break;
          }
          console.warn(`Error on Gemini/${model}: ${e} — moving to next tier`);
          break;
        }
      }
    }
  }

  console.warn("All LLM tiers exhausted — returning fallback briefing. Triage badge intact.");
  return fallbackBriefing(triageResult, form);
}

// ─── Patient-facing plain-language summary ────────────────────────────────
// On-demand only — see app/services/llm.py's original header for the full
// rationale. Deliberately NOT a fresh clinical-reasoning call: it only
// restates the already-fixed triage_level/briefing content in plain words.

function fallbackPatientSummary(triageResult: { triage_level: string }): string {
  const level = triageResult.triage_level;
  if (level === "EMERGENCY") {
    return "This looks serious and needs urgent medical attention right away. " +
      "Please go to the nearest health facility or call for help now. " +
      "A doctor still needs to confirm this.";
  }
  if (level === "URGENT") {
    return "This needs a doctor to check soon, within the next day. " +
      "Please keep an eye on how the patient is feeling and get them " +
      "seen as soon as possible. A doctor still needs to confirm this.";
  }
  return "This does not look like an emergency right now, but a doctor should " +
    "still check when convenient. A doctor still needs to confirm this.";
}

/** Best-effort. Returns {summary, generated} — never throws. generated=false
 * means the safe canned fallback was used. */
export async function generatePatientSummary(
  briefing: Record<string, unknown>,
  triageResult: { triage_level: string; risk_driver: string },
  language = "en",
): Promise<{ summary: string; generated: boolean }> {
  const config = getConfig();
  const languageName = LANGUAGE_NAMES[language] ?? "English";

  if (config.externalPatientTextEnabled === false || !config.groqApiKey) {
    return { summary: fallbackPatientSummary(triageResult), generated: false };
  }

  // briefing.* is the OUTPUT of the first (triage-briefing) LLM call. If that
  // call were ever jailbroken via patient free text, its output would be
  // attacker-influenced — so it gets the same sanitizeField() treatment here
  // as raw patient fields do before entering the first prompt, closing a
  // prompt-injection chaining gap between the two calls.
  const actionsList = Array.isArray(briefing.recommended_immediate_actions)
    ? (briefing.recommended_immediate_actions as unknown[]).map((a) => sanitizeField(a, 200))
    : [];
  const actions = actionsList.length ? actionsList.join("; ") : "See a doctor for further guidance.";
  const prompt = `Write the explanation in ${languageName}.\n\n` +
    `Triage level: ${triageResult.triage_level}\n` +
    `What this means: ${sanitizeField(briefing.primary_risk_driver, 300)}\n` +
    `What should happen next: ${actions}`;

  try {
    const response = await fetchWithTimeout(
      GROQ_CHAT_URL,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${config.groqApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages: [
            { role: "system", content: PATIENT_SUMMARY_SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
          temperature: 0.2,
          max_tokens: 300,
        }),
      },
      10_000,
    );
    if (!response.ok) throw new Error(`Groq request failed: HTTP ${response.status}`);
    const body = await response.json();
    const text = String(body?.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error("empty LLM response");
    return { summary: text, generated: true };
  } catch (e) {
    console.warn(`Patient-summary generation failed: ${e} — using fallback text`);
    return { summary: fallbackPatientSummary(triageResult), generated: false };
  }
}

// ─── Protocol / guideline lookup assistant ────────────────────────────────
// See this file's module header — deliberately isolated from the triage
// path above beyond the shared low-level transport helpers.

function fallbackProtocolAnswer(): { answer: string; grounded: boolean; generated: boolean } {
  return {
    answer: "The protocol assistant is temporarily unavailable. Your question has " +
      "been forwarded to a supervisor/doctor for an answer.",
    grounded: false,
    generated: false,
  };
}

export async function generateProtocolAnswer(
  questionText: string,
  language: "en" | "hi" | "ta" = "en",
): Promise<{ answer: string; grounded: boolean; generated: boolean }> {
  const config = getConfig();
  const languageName = LANGUAGE_NAMES[language] ?? "English";
  const question = sanitizeField(questionText, 500);
  const userContent = `Question (answer in ${languageName}): ${question}`;

  if (config.groqApiKey) {
    for (const model of ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"]) {
      try {
        const parsed = await callGroqJson(config.groqApiKey, model, PROTOCOL_SYSTEM_PROMPT, userContent, 400);
        return {
          answer: String(parsed.answer ?? "").trim() || fallbackProtocolAnswer().answer,
          grounded: Boolean(parsed.grounded),
          generated: true,
        };
      } catch (e) {
        console.warn(`Error on Groq/${model} for protocol answer: ${e} — moving to next tier`);
      }
    }
  }

  if (geminiSyntheticDevEnabled(config)) {
    for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
      try {
        const parsed = await callGeminiJson(config.geminiApiKey, model, PROTOCOL_SYSTEM_PROMPT, userContent, 400);
        return {
          answer: String(parsed.answer ?? "").trim() || fallbackProtocolAnswer().answer,
          grounded: Boolean(parsed.grounded),
          generated: true,
        };
      } catch (e) {
        console.warn(`Error on Gemini/${model} for protocol answer: ${e} — moving to next tier`);
      }
    }
  }

  console.warn("All LLM tiers exhausted for protocol question — queuing for curation.");
  return fallbackProtocolAnswer();
}
