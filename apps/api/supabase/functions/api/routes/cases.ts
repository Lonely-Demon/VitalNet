import { Hono } from "hono";
import { z } from "zod";
// @deno-types="../../../../../../packages/clinical-core/dist/index.d.ts"
import {
  ALLOWED_SYMPTOMS_SET,
  decodeEmergencySms,
  intakeFormSchema,
  PATIENT_KEY_RE,
  stripControlChars,
  type Symptom,
} from "@vitalnet/clinical-core";
import { type AuthedUser, getCurrentUser, requireRole } from "../_shared/auth.ts";
import { getConfig } from "../_shared/config.ts";
import { idempotent } from "../_shared/idempotency.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { extractBearerToken, getSupabaseAdmin, getSupabaseForUser, HttpError } from "../_shared/database.ts";
import { resolveFacilityScope } from "../_shared/scoping.ts";
import { constantTimeEqual } from "./push.ts";
import { AuditEventType, getClientIp, logPhiAccess } from "../_shared/audit.ts";
import {
  authorizeCaseRowAccess,
  type CaseRowAuth,
  computeNeedsReview,
  fetchAuthorizedCase,
  formatRiskDriver,
  normalizedIsoTs,
  parseUuid,
  sanitizeMedicalText,
} from "../_shared/cases.ts";
import { generateBriefing, generatePatientSummary } from "../_shared/llm.ts";
import { pushEmergencyAlert } from "../_shared/webpush.ts";
import { classifySubmission, TRIAGE_MODEL_VERSION } from "../_shared/model.ts";
import { buildPaediatricAdvisory } from "../_shared/paediatric.ts";
import type { AppEnv } from "../_shared/types.ts";

type CaseEnv = AppEnv & { Variables: { intake: ReturnType<typeof intakeFormSchema.parse> } };
export const cases = new Hono<CaseEnv>();

cases.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ detail: err.message }, err.status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503);
  }
  return c.json({ detail: "Internal Server Error" }, 500);
});

// supabase-js infers .select(...) column types from a literal select
// string; a concatenated one (below, for readability) loses that
// inference, so the list-query result rows are cast through these minimal
// shapes instead — same pattern as _shared/analyticsStats.ts's AshaWorkerRow.
interface CaseListRow {
  id: string;
  created_at: string;
  triage_priority: number;
  [key: string]: unknown;
}

interface MyCaseRow {
  id: string;
  created_at: string;
  [key: string]: unknown;
}

/** Fire a promise without blocking the response. Uses Supabase Edge
 * Runtime's waitUntil() when available (keeps the isolate alive until the
 * promise settles, the Deno-native equivalent of FastAPI's BackgroundTasks)
 * and falls back to a bare unawaited call for local `deno run`/tests. */
function runInBackground(promise: Promise<unknown>): void {
  const rt = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime;
  const guarded = promise.catch((e) => console.warn("Background task failed:", e));
  if (rt) {
    rt.waitUntil(guarded);
  }
}

/**
 * Strips control characters in doctor notes/reasons before storage (REG-09).
 * HTML entity escaping is omitted so React text rendering and exports do not
 * display raw entities like &gt; or &amp;.
 */
export function sanitizeDoctorNotes(value: string | null | undefined, maxLength = 1000): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = stripControlChars(value).trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
}

const triageOverrideSchema = z.object({
  overridden_triage: z.enum(["ROUTINE", "URGENT", "EMERGENCY"]),
  override_reason: z
    .string()
    .transform((val) => sanitizeDoctorNotes(val, 500) ?? "")
    .pipe(
      z.string().trim().min(1, "Reason cannot be empty or whitespace-only").max(
        500,
        "Reason must be at most 500 characters",
      ),
    ),
});

const caseOutcomeSchema = z.object({
  actual_severity: z.enum(["ROUTINE", "URGENT", "EMERGENCY"]),
  patient_disposition: z.enum([
    "treated_discharged",
    "admitted",
    "referred_higher_facility",
    "deceased",
    "unknown",
  ]),
  outcome_notes: z
    .string()
    .max(1000)
    .optional()
    .transform((val) => sanitizeDoctorNotes(val, 1000)),
});

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

// Cross-visit deterioration pattern: a repeated URGENT/EMERGENCY
// presentation from the same patient within this trailing window is a
// signal worth a clinician's eyes even if today's reading alone wouldn't
// trigger review.
const DETERIORATION_WINDOW_DAYS = 7;

async function checkDeteriorationPattern(
  db: ReturnType<typeof getSupabaseForUser>,
  patientKey: string | null | undefined,
  currentTriageLevel: string,
): Promise<{ alert: boolean; visitCount: number | null }> {
  if (!patientKey) return { alert: false, visitCount: null };

  const { data, error } = await db.rpc("fn_deterioration_count", {
    p_patient_key: patientKey,
    p_current_triage_level: currentTriageLevel,
    p_window_days: DETERIORATION_WINDOW_DAYS,
  });
  if (error) throw error;
  const row = (data ?? [{}])[0] ?? {};
  return { alert: Boolean(row.has_pattern), visitCount: row.visit_count ?? null };
}

function buildStubPromotionPayload(
  record: Record<string, unknown>,
  existingStub: {
    reviewed_at: unknown;
    overridden_triage: unknown;
    triage_level: unknown;
    needs_review: boolean | null;
  },
): Record<string, unknown> {
  const promotedRecord: Record<string, unknown> = { ...record };
  // BUG-52, REG-05: Preserve clinician review if already conducted on the emergency stub
  if (existingStub.reviewed_at !== null || existingStub.overridden_triage !== null) {
    promotedRecord.triage_level = existingStub.triage_level ?? promotedRecord.triage_level;
    promotedRecord.needs_review = existingStub.needs_review ?? false;
  }

  // Exclude immutables from update payload (BUG-02, BUG-52)
  const updatePayload: Record<string, unknown> = {};
  const immutables = new Set(["id", "client_id", "submitted_by", "facility_id"]);
  for (const [k, v] of Object.entries(promotedRecord)) {
    if (!immutables.has(k)) {
      updatePayload[k] = v;
    }
  }
  updatePayload.is_sms_stub = false;
  updatePayload.updated_at = new Date().toISOString();
  return updatePayload;
}

// ── Submit Case ────────────────────────────────────────────────────────────

cases.post(
  "/api/submit",
  rateLimit(20, 60),
  requireRole("asha_worker", "admin"),
  async (c, next) => {
    const rawBody = await readJsonBody(c);
    const parsed = intakeFormSchema.safeParse(rawBody);
    if (!parsed.success) {
      const errors: Record<string, string> = {};
      for (const issue of parsed.error.issues) errors[issue.path.join(".")] = issue.message;
      throw new HttpError(400, JSON.stringify({ detail: "Validation failed", errors }));
    }
    // The outbox treats any successful replay as confirmation of this
    // case. Match both identifiers before looking up a stored response.
    const eventId = c.req.header("X-Event-Id");
    if (eventId) {
      const id = parseUuid(eventId, "X-Event-Id");
      if (parsed.data.client_id && parsed.data.client_id.toLowerCase() !== id) {
        throw new HttpError(400, "X-Event-Id must match client_id");
      }
      parsed.data.client_id = id;
    }
    c.set("intake", parsed.data);
    await next();
  },
  idempotent("case.submit"),
  async (c) => {
    const form = c.get("intake");
    const user = c.get("user");
    const role = user.resolvedRole;
    const facilityId = user.resolvedFacilityId;
    if (role === "asha_worker" && !facilityId) {
      throw new HttpError(403, "User is not assigned to a facility");
    }

    try {
      const patientName = sanitizeMedicalText(form.patient_name, 500) ?? form.patient_name;
      const chiefComplaint = sanitizeMedicalText(form.chief_complaint, 200) ?? form.chief_complaint;
      const location = sanitizeMedicalText(form.location, 500) ?? form.location;
      const observations = form.observations !== undefined
        ? sanitizeMedicalText(form.observations, 500) ?? form.observations
        : form.observations;
      const knownConditions = form.known_conditions !== undefined
        ? sanitizeMedicalText(form.known_conditions, 500) ?? form.known_conditions
        : form.known_conditions;
      const currentMedications = form.current_medications !== undefined
        ? sanitizeMedicalText(form.current_medications, 500) ?? form.current_medications
        : form.current_medications;

      // Keep the same safety-net, model and NEWS2 ordering as the PWA.
      // Forward age_months so PALS pediatric rules accurately resolve fractional years (BUG-03).
      const { result, lowConfidence } = classifySubmission(
        {
          patient_age: form.patient_age,
          age_months: form.age_months ?? null,
          patient_sex: form.patient_sex,
          bp_systolic: form.bp_systolic ?? null,
          bp_diastolic: form.bp_diastolic ?? null,
          spo2: form.spo2 ?? null,
          heart_rate: form.heart_rate ?? null,
          temperature: form.temperature ?? null,
          symptoms: form.symptoms,
          is_pregnant: form.is_pregnant ?? null,
          chief_complaint: chiefComplaint,
          complaint_duration: form.complaint_duration,
          location,
          known_conditions: knownConditions ?? null,
          current_medications: currentMedications ?? null,
        },
      );

      const riskDriver = formatRiskDriver(result.tier, result.firedRules, result.model?.topFactors[0]?.feature);
      const triageConfidence = result.model?.confidence ?? 1.0;

      const rawToken = extractBearerToken(c.req.header("authorization"));
      const db = getSupabaseForUser(rawToken);

      // Pre-fetch cross-visit deterioration pattern and longitudinal trajectory (BUG-54)
      const { alert: deteriorationAlert, visitCount: deteriorationVisitCount } = await checkDeteriorationPattern(
        db,
        form.patient_key,
        result.tier,
      );

      let priorVisits: Array<Record<string, unknown>> = [];
      if (form.patient_key) {
        try {
          const { data, error } = await db.rpc("fn_patient_recent_trajectory", {
            p_patient_key: form.patient_key,
            p_limit: 3,
          });
          if (!error && Array.isArray(data)) {
            priorVisits = data;
          } else {
            const { data: rows } = await db
              .from("case_records")
              .select(
                "created_at, triage_level, chief_complaint, bp_systolic, bp_diastolic, heart_rate, temperature, spo2",
              )
              .eq("patient_key", form.patient_key)
              .order("created_at", { ascending: false })
              .limit(3);
            if (Array.isArray(rows)) {
              priorVisits = rows;
            }
          }
        } catch (_e) {
          // Fallback gracefully without longitudinal trajectory
        }
      }

      const briefing = await generateBriefing(
        {
          patient_age: form.patient_age,
          patient_sex: form.patient_sex,
          location,
          chief_complaint: chiefComplaint,
          complaint_duration: form.complaint_duration,
          bp_systolic: form.bp_systolic,
          bp_diastolic: form.bp_diastolic,
          spo2: form.spo2,
          heart_rate: form.heart_rate,
          temperature: form.temperature,
          symptoms: form.symptoms,
          observations,
          known_conditions: knownConditions,
          current_medications: currentMedications,
          is_pregnant: form.is_pregnant,
        },
        {
          triage_level: result.tier,
          confidence_score: triageConfidence,
          risk_driver: riskDriver,
          low_confidence: lowConfidence,
          deterioration_alert: deteriorationAlert,
          deterioration_visit_count: deteriorationVisitCount,
          prior_visits: priorVisits,
          contraindication_flags: result.contraindicationFlags,
        },
      );

      const paediatricAdvisory = buildPaediatricAdvisory(
        { patient_age: form.patient_age, age_months: form.age_months, muac_mm: form.muac_mm },
        Deno.env.get("PAEDIATRIC_ADVISORY_ENABLED") === "true",
      );

      const clientUuidStr = form.client_id ?? crypto.randomUUID();
      const record: Record<string, unknown> = {
        client_id: clientUuidStr,
        submitted_by: user.sub,
        facility_id: facilityId,
        patient_name: patientName,
        patient_age: form.patient_age,
        patient_sex: form.patient_sex,
        patient_location: location,
        bp_systolic: form.bp_systolic ?? null,
        bp_diastolic: form.bp_diastolic ?? null,
        spo2: form.spo2 ?? null,
        heart_rate: form.heart_rate ?? null,
        temperature: form.temperature ?? null,
        age_months: form.age_months ?? null,
        muac_mm: form.muac_mm ?? null,
        paediatric_advisory: paediatricAdvisory,
        is_pregnant: form.is_pregnant ?? null,
        chief_complaint: chiefComplaint,
        complaint_duration: form.complaint_duration,
        symptoms: form.symptoms ?? [],
        observations: observations ?? null,
        known_conditions: knownConditions ?? null,
        current_medications: currentMedications ?? null,
        human_review_requested: form.human_review_requested,
        human_review_reason: form.human_review_reason ?? null,
        patient_key: form.patient_key ?? null,
        consent_captured: form.consent_captured,
        consent_captured_at: form.consent_captured_at ?? new Date().toISOString(),
        triage_level: result.tier,
        triage_confidence: triageConfidence,
        risk_driver: riskDriver,
        triage_model_version: TRIAGE_MODEL_VERSION,
        low_confidence: lowConfidence,
        contraindication_flags: result.contraindicationFlags ?? [],
        deterioration_alert: deteriorationAlert,
        deterioration_visit_count: deteriorationVisitCount,
        llm_status: briefing.llm_status === "fallback" ? "fallback" : "generated",
        needs_review: computeNeedsReview({
          llmNeedsReview: Boolean(briefing.needs_review),
          humanReviewRequested: form.human_review_requested,
          hasContraindicationFlags: Boolean(result.contraindicationFlags && result.contraindicationFlags.length > 0),
          deteriorationAlert,
          // Hybrid records the raw model vs. floor delta for audit only.
          modelAgreed: undefined,
        }),
        briefing,
        llm_model_used: briefing._model_used ?? "unknown",
        created_offline: form.created_offline,
        client_submitted_at: form.client_submitted_at ?? null,
        // The raw model may differ from the final tier after the NEWS2 floor.
        model_tier: result.model?.tier ?? null,
        rules_fired: result.firedRules ?? [],
        model_agreed: result.modelAgreed ?? null,
        is_sms_stub: false,
      };

      // Check existing record by client_id to detect SMS stubs or duplicate submissions (BUG-52, BUG-53)
      const { data: existingRows, error: fetchErr } = await db
        .from("case_records")
        .select(
          "id, is_sms_stub, submitted_by, facility_id, created_at, reviewed_at, overridden_triage, triage_level, triage_priority, needs_review",
        )
        .eq("client_id", clientUuidStr);

      if (fetchErr) throw fetchErr;
      const existingRow = existingRows && existingRows.length > 0 ? existingRows[0] : null;

      let response: Record<string, unknown>;
      let isNewOrPromoted = false;

      if (existingRow && existingRow.is_sms_stub) {
        // BUG-52: Verify submitter authorization before promoting stub
        if (existingRow.submitted_by && existingRow.submitted_by !== user.sub) {
          throw new HttpError(403, "Not authorized to promote this SMS stub");
        }

        const updatePayload = buildStubPromotionPayload(record, existingRow);
        const { data: updatedRows, error: updateErr } = await db
          .from("case_records")
          .update(updatePayload)
          .eq("client_id", clientUuidStr)
          .eq("is_sms_stub", true)
          .select();

        if (updateErr) throw updateErr;
        response = updatedRows?.[0] ?? {};
        isNewOrPromoted = Boolean(response.id);
      } else if (existingRow) {
        response = {};
      } else {
        const { data: upserted, error: upsertError } = await db
          .from("case_records")
          .upsert(record, { onConflict: "client_id", ignoreDuplicates: true })
          .select();

        if (upsertError) throw upsertError;
        response = upserted?.[0] ?? {};
        isNewOrPromoted = Boolean(response.id);
      }

      if (!isNewOrPromoted) {
        // A concurrent promotion or retry must resolve to an actual saved
        // case before the caller can safely dequeue the event.
        const { data: saved, error } = await db.from("case_records")
          .select(
            "id, client_id, triage_level, triage_confidence, risk_driver, created_at, created_offline, facility_id, is_sms_stub",
          )
          .eq("client_id", clientUuidStr)
          .eq("submitted_by", user.sub)
          .eq("is_sms_stub", false)
          .is("deleted_at", null)
          .maybeSingle();
        if (error) throw error;

        if (saved?.id) {
          response = saved;
        } else {
          // RLS hides webhook-created SMS stubs (submitted_by IS NULL) from ASHA workers.
          // Inspect the conflicting row with service role to promote own-facility webhook stubs
          // or fail closed with deterministic 403/409 statuses on collisions/deletions.
          const svc = getSupabaseAdmin();
          const { data: conflictRow, error: conflictErr } = await svc
            .from("case_records")
            .select(
              "id, client_id, is_sms_stub, submitted_by, facility_id, created_at, created_offline, reviewed_at, overridden_triage, triage_level, triage_confidence, risk_driver, needs_review, deleted_at",
            )
            .eq("client_id", clientUuidStr)
            .maybeSingle();
          if (conflictErr) throw conflictErr;
          if (!conflictRow) {
            throw new HttpError(503, "Could not confirm a saved submission. Please retry.");
          }
          if (conflictRow.deleted_at !== null) {
            throw new HttpError(409, "Case record has been deleted and cannot be resubmitted");
          }

          const sameFacilityWebhookRecord = conflictRow.submitted_by === null &&
            facilityId !== null &&
            conflictRow.facility_id === facilityId;

          if (conflictRow.is_sms_stub) {
            if (!sameFacilityWebhookRecord) {
              throw new HttpError(403, "Not authorized to promote this SMS stub");
            }
            const updatePayload = buildStubPromotionPayload(record, conflictRow);
            const { data: promotedRows, error: promoteErr } = await svc
              .from("case_records")
              .update(updatePayload)
              .eq("client_id", clientUuidStr)
              .eq("is_sms_stub", true)
              .is("submitted_by", null)
              .is("deleted_at", null)
              .select();
            if (promoteErr) throw promoteErr;

            if (promotedRows?.[0]?.id) {
              response = promotedRows[0];
              isNewOrPromoted = true;
            } else {
              const { data: retriedSaved, error: retryErr } = await svc
                .from("case_records")
                .select(
                  "id, client_id, triage_level, triage_confidence, risk_driver, created_at, created_offline, facility_id, is_sms_stub",
                )
                .eq("client_id", clientUuidStr)
                .is("submitted_by", null)
                .eq("facility_id", facilityId)
                .eq("is_sms_stub", false)
                .is("deleted_at", null)
                .maybeSingle();
              if (retryErr) throw retryErr;
              if (!retriedSaved?.id) {
                throw new HttpError(503, "Could not confirm a saved submission. Please retry.");
              }
              response = retriedSaved;
            }
          } else if (sameFacilityWebhookRecord) {
            response = {
              id: conflictRow.id,
              client_id: conflictRow.client_id,
              triage_level: conflictRow.triage_level,
              triage_confidence: conflictRow.triage_confidence,
              risk_driver: conflictRow.risk_driver,
              created_at: conflictRow.created_at,
              created_offline: conflictRow.created_offline,
              facility_id: conflictRow.facility_id,
              is_sms_stub: conflictRow.is_sms_stub,
            };
          } else {
            throw new HttpError(403, "Not authorized for an existing case with this client_id");
          }
        }
      }

      await logPhiAccess({
        eventType: AuditEventType.PHI_CREATE,
        userId: user.sub ?? "unknown",
        userRole: role,
        resourceType: "case_records",
        resourceId: typeof response.id === "string" ? response.id : null,
        facilityId,
        ipAddress: getClientIp(c),
        details: {
          created_offline: Boolean(form.created_offline),
          needs_review: Boolean(response.needs_review ?? record.needs_review),
        },
      });

      // Genuinely new or promoted EMERGENCY case (not a retried duplicate) — notify doctors
      if (isNewOrPromoted && response.triage_level === "EMERGENCY") {
        const caseId = typeof response.id === "string" ? response.id : undefined;
        runInBackground(
          pushEmergencyAlert(
            facilityId,
            "EMERGENCY case submitted",
            "Open VitalNet to review this case.",
            caseId,
          ),
        );
      }

      return c.json(response);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      console.error("Case submission failed");
      throw new HttpError(500, "An internal server error occurred. The case was not saved. Please retry.");
    }
  },
);

// ── Inbound SMS Gateway Ingest (BUG-23) ───────────────────────────────────

cases.post("/api/cases/sms-gateway", rateLimit(60, 60), async (c) => {
  const contentType = c.req.header("content-type") ?? "";
  let bodyText = "";
  let facilityId: string | null = null;

  if (contentType.includes("application/json")) {
    try {
      const data = (await c.req.json()) as Record<string, unknown>;
      bodyText = String(data.body ?? data.message ?? data.text ?? "");
      facilityId = typeof data.facility_id === "string" ? data.facility_id : null;
    } catch {
      bodyText = "";
    }
  } else {
    try {
      bodyText = (await c.req.text()).trim();
    } catch {
      bodyText = "";
    }
  }

  if (!bodyText) {
    throw new HttpError(400, "Empty SMS body");
  }

  const rawAuth = c.req.header("authorization");
  const webhookToken = c.req.header("x-sms-webhook-token") ?? c.req.header("x-webhook-token") ??
    c.req.header("x-internal-scheduler-token");
  const config = getConfig();

  let user: AuthedUser | null = null;
  let _isWebhook = false;

  if (rawAuth) {
    user = await getCurrentUser(rawAuth);
    const allowed = ["asha_worker", "doctor", "admin", "super_admin"];
    if (!allowed.includes(user.resolvedRole)) {
      throw new HttpError(403, `Role '${user.resolvedRole}' is not permitted for SMS gateway`);
    }
  } else if (
    webhookToken && config.internalSchedulerToken && constantTimeEqual(webhookToken, config.internalSchedulerToken)
  ) {
    _isWebhook = true;
  } else {
    throw new HttpError(401, "Authentication required: valid JWT bearer token or webhook token required");
  }

  const rawToken = rawAuth ? extractBearerToken(rawAuth) : null;
  const db = rawToken ? getSupabaseForUser(rawToken) : getSupabaseAdmin();

  let decoded: {
    client_id?: string;
    clientId?: string;
    patient_age: number;
    age_months?: number | null;
    patient_sex: string;
    symptoms: string[];
    triage_level?: string;
    tier?: string;
    bp_systolic?: number | null;
    bp_diastolic?: number | null;
    spo2?: number | null;
    heart_rate?: number | null;
    temperature?: number | null;
    is_pregnant?: boolean | null;
  };

  if (bodyText.includes("VN1:")) {
    try {
      const decodedFrame = decodeEmergencySms(bodyText);
      decoded = {
        client_id: decodedFrame.clientId,
        patient_age: decodedFrame.patientAge,
        age_months: decodedFrame.ageMonths,
        patient_sex: decodedFrame.patientSex,
        symptoms: decodedFrame.symptoms as string[],
        triage_level: decodedFrame.triageTier,
        bp_systolic: decodedFrame.bpSystolic,
        bp_diastolic: decodedFrame.bpDiastolic,
        spo2: decodedFrame.spo2,
        heart_rate: decodedFrame.heartRate,
        temperature: decodedFrame.temperature,
        is_pregnant: decodedFrame.isPregnant,
      };
    } catch (e) {
      throw new HttpError(400, `Invalid VN1 frame: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    const match = bodyText.match(/^\s*TRIAGE\s+(?<age>\d{1,3})\s+(?<sex>[MFmf])\s+(?<symptoms>[a-zA-Z_,]+)\s*$/i);
    if (!match || !match.groups) {
      throw new HttpError(
        400,
        "Invalid plain text SMS format. Expected: TRIAGE <age> <sex:M|F> <symptoms_comma_separated>",
      );
    }
    const ageNum = Number.parseInt(match.groups.age!, 10);
    if (ageNum < 0 || ageNum > 120) {
      throw new HttpError(400, "Invalid patient age in SMS (must be between 0 and 120)");
    }
    const sexStr = match.groups.sex!.toUpperCase() === "F" ? "female" : "male";
    const rawSymptoms = match.groups.symptoms!
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    for (const sym of rawSymptoms) {
      if (!ALLOWED_SYMPTOMS_SET.has(sym as Symptom)) {
        throw new HttpError(400, `Unrecognized symptom in SMS: ${sym}`);
      }
    }

    decoded = {
      client_id: crypto.randomUUID(),
      patient_age: ageNum,
      patient_sex: sexStr,
      symptoms: rawSymptoms,
      triage_level: "ROUTINE",
    };
  }

  const clientId = decoded.client_id ?? decoded.clientId ?? crypto.randomUUID();
  // A client UUID is not a valid patient key. The full submission supplies one.
  const patientKey = null;
  const triageLevel = decoded.triage_level ?? decoded.tier ?? "ROUTINE";
  if (user && user.resolvedRole !== "super_admin" && !user.resolvedFacilityId) {
    throw new HttpError(403, "Account has no facility assigned");
  }

  const destination = user && user.resolvedRole !== "super_admin"
    ? user.resolvedFacilityId
    : facilityId ?? user?.resolvedFacilityId;
  if (!destination) throw new HttpError(400, "A facility is required for SMS intake");

  const stubRecord = {
    client_id: clientId,
    is_sms_stub: true,
    submitted_by: user?.sub ?? null,
    facility_id: parseUuid(destination, "facility_id"),
    patient_name: "Emergency Patient (SMS)",
    patient_location: "Community (SMS Intake)",
    complaint_duration: "acute (<24h)",
    patient_key: patientKey,
    patient_age: decoded.patient_age,
    age_months: decoded.age_months ?? null,
    patient_sex: decoded.patient_sex,
    symptoms: decoded.symptoms ?? [],
    bp_systolic: decoded.bp_systolic ?? null,
    bp_diastolic: decoded.bp_diastolic ?? null,
    spo2: decoded.spo2 ?? null,
    heart_rate: decoded.heart_rate ?? null,
    temperature: decoded.temperature ?? null,
    is_pregnant: decoded.is_pregnant ?? false,
    triage_level: triageLevel,
    llm_status: "fallback",
    triage_confidence: 0.85,
    risk_driver: "SMS Gateway Emergency Stub Intake",
    needs_review: true,
    chief_complaint: "[SMS Emergency Alert Stub — Pending Full Sync]",
    consent_captured: true,
    consent_captured_at: new Date().toISOString(),
    created_offline: true,
    briefing: {
      triage_level: triageLevel,
      primary_risk_driver: "Emergency SMS Alert Stub",
      recommended_immediate_actions: ["[Rule-Mandated] Await complete HTTPS transmission; monitor patient."],
      llm_status: "fallback",
    },
  };

  try {
    const { error: stubError } = await db
      .from("case_records")
      .upsert(stubRecord, { onConflict: "client_id", ignoreDuplicates: true });
    if (stubError) throw stubError;
  } catch {
    throw new HttpError(503, "SMS intake could not be saved. Please retry.");
  }

  return c.json({
    status: "queued",
    client_id: clientId,
    patient_key: patientKey,
    triage_level: stubRecord.triage_level,
    is_sms_stub: true,
  });
});

// ── Get Cases ──────────────────────────────────────────────────────────────

cases.get("/api/cases", rateLimit(60, 60), requireRole("doctor", "admin", "super_admin"), async (c) => {
  const user = c.get("user");
  const rawToken = extractBearerToken(c.req.header("authorization"));
  const db = getSupabaseForUser(rawToken);
  const role = user.resolvedRole;
  // Fail CLOSED: a doctor with no facility assigned is rejected (400) rather
  // than silently served every facility's queue. Admin resolves to null
  // (system-wide). RLS backstops this too, but the app layer must not fall
  // through to an unscoped list.
  const facilityScope = resolveFacilityScope(role, user.resolvedFacilityId, null);

  const limitParam = Number.parseInt(c.req.query("limit") ?? "25", 10);
  const limit = Math.max(1, Math.min(Number.isFinite(limitParam) ? limitParam : 25, 100));

  const beforeTimeRaw = c.req.query("before_time");
  const beforePriorityRaw = c.req.query("before_priority");
  const beforeNeedsReviewRaw = c.req.query("before_needs_review");
  const beforeIdRaw = c.req.query("before_id");

  let beforePriority: number | null = null;
  if (beforePriorityRaw !== undefined) {
    beforePriority = Number.parseInt(beforePriorityRaw, 10);
    if (![0, 1, 2].includes(beforePriority)) {
      throw new HttpError(400, "Invalid before_priority");
    }
  }

  let beforeNeedsReview: boolean | null = null;
  if (beforeNeedsReviewRaw !== undefined) {
    if (beforeNeedsReviewRaw !== "true" && beforeNeedsReviewRaw !== "false") {
      throw new HttpError(400, "Invalid before_needs_review");
    }
    beforeNeedsReview = beforeNeedsReviewRaw === "true";
  }

  const normalizedBeforeTime = beforeTimeRaw ? normalizedIsoTs(beforeTimeRaw, "before_time") : null;
  const parsedBeforeId = beforeIdRaw ? parseUuid(beforeIdRaw, "before_id") : null;

  let query = db
    .from("case_records")
    .select(
      "id, patient_name, patient_age, patient_sex, patient_location, chief_complaint, " +
        "triage_level, triage_priority, triage_confidence, risk_driver, briefing, " +
        "low_confidence, needs_review, human_review_requested, human_review_reason, " +
        "contraindication_flags, deterioration_alert, deterioration_visit_count, " +
        "triage_model_version, overridden_triage, override_reason, overridden_by, overridden_at, " +
        "patient_key, created_at, reviewed_at, reviewed_by, facility_id, created_offline",
    )
    .is("deleted_at", null)
    .order("triage_priority", { ascending: true })
    .order("needs_review", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);

  if (facilityScope !== null) {
    query = query.eq("facility_id", facilityScope);
  }

  if (normalizedBeforeTime !== null && beforePriority !== null) {
    if (beforeNeedsReview === null) {
      query = parsedBeforeId !== null
        ? query.or(
          `triage_priority.gt.${beforePriority},` +
            `and(triage_priority.eq.${beforePriority},created_at.lt.${normalizedBeforeTime}),` +
            `and(triage_priority.eq.${beforePriority},created_at.eq.${normalizedBeforeTime},id.lt.${parsedBeforeId})`,
        )
        : query.or(
          `triage_priority.gt.${beforePriority},` +
            `and(triage_priority.eq.${beforePriority},created_at.lt.${normalizedBeforeTime})`,
        );
    } else {
      const reviewLiteral = beforeNeedsReview ? "true" : "false";
      const clauses = [`triage_priority.gt.${beforePriority}`];
      if (beforeNeedsReview) {
        clauses.push(`and(triage_priority.eq.${beforePriority},needs_review.lt.true)`);
      }
      clauses.push(
        `and(triage_priority.eq.${beforePriority},needs_review.eq.${reviewLiteral},created_at.lt.${normalizedBeforeTime})`,
      );
      if (parsedBeforeId !== null) {
        clauses.push(
          `and(triage_priority.eq.${beforePriority},needs_review.eq.${reviewLiteral},created_at.eq.${normalizedBeforeTime},id.lt.${parsedBeforeId})`,
        );
      }
      query = query.or(clauses.join(","));
    }
  }

  const { data, error } = await query;
  if (error) {
    console.warn("List cases query failed:", error);
    throw new HttpError(502, "Cases query failed — try again");
  }

  const rows = (data ?? []) as unknown as CaseListRow[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return c.json({
    cases: page,
    hasMore,
    nextCursor: hasMore && last ? last.created_at : null,
    nextTriagePriority: hasMore && last ? last.triage_priority : null,
    nextNeedsReview: hasMore && last ? Boolean(last.needs_review) : null,
    nextId: hasMore && last ? last.id : null,
  });
});

// ── ASHA: My Submissions ───────────────────────────────────────────────────
// Registered before /api/cases/:case_id (below) — "mine" would otherwise be
// swallowed as a literal case_id value, matching cases.py's own source order.

cases.get("/api/cases/mine", rateLimit(60, 60), requireRole("asha_worker", "admin"), async (c) => {
  const user = c.get("user");
  const rawToken = extractBearerToken(c.req.header("authorization"));
  const db = getSupabaseForUser(rawToken);

  const limitParam = Number.parseInt(c.req.query("limit") ?? "25", 10);
  const limit = Math.max(1, Math.min(Number.isFinite(limitParam) ? limitParam : 25, 100));
  const beforeRaw = c.req.query("before");
  const beforeIdRaw = c.req.query("before_id");

  const normalizedBefore = beforeRaw ? normalizedIsoTs(beforeRaw, "before") : null;
  const parsedBeforeId = beforeIdRaw ? parseUuid(beforeIdRaw, "before_id") : null;

  let query = db
    .from("case_records")
    .select("id, patient_name, chief_complaint, triage_level, created_at, reviewed_at, patient_age, patient_sex")
    .eq("submitted_by", user.sub)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);

  if (normalizedBefore && parsedBeforeId) {
    query = query.or(
      `created_at.lt.${normalizedBefore},and(created_at.eq.${normalizedBefore},id.lt.${parsedBeforeId})`,
    );
  } else if (normalizedBefore) {
    query = query.lt("created_at", normalizedBefore);
  }

  const { data, error } = await query;
  if (error) {
    console.warn("My-cases query failed:", error);
    throw new HttpError(502, "Cases query failed — try again");
  }

  const rows = (data ?? []) as unknown as MyCaseRow[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return c.json({
    cases: page,
    hasMore,
    nextCursor: hasMore && last ? last.created_at : null,
    nextId: hasMore && last ? last.id : null,
  });
});

// ── Get Case History By Patient Key ───────────────────────────────────────
// Also registered before /api/cases/:case_id, for the same reason as /mine.

cases.get(
  "/api/cases/by-patient-key/:patient_key",
  rateLimit(60, 60),
  requireRole("asha_worker", "doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const key = (c.req.param("patient_key") || "").trim().toUpperCase();
    if (!PATIENT_KEY_RE.test(key)) {
      throw new HttpError(400, "Invalid patient_key format");
    }

    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;
    const facilityId = user.resolvedFacilityId;
    // Fail CLOSED for any non-admin without a facility (400). Admin resolves
    // to null (system-wide, an admin may follow a patient across facilities);
    // doctor/asha_worker are pinned to their own facility. RLS additionally
    // restricts asha_worker to their own submissions (asha_select_own), so
    // an ASHA worker can never see another facility's case history by key.
    const facilityScope = resolveFacilityScope(role, facilityId, null);

    let query = db
      .from("case_records")
      .select(
        "id, chief_complaint, triage_level, created_at, reviewed_at, patient_age, patient_sex, facility_id, " +
          "bp_systolic, bp_diastolic, spo2, heart_rate, temperature",
      )
      .eq("patient_key", key)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(50);

    if (facilityScope !== null) {
      query = query.eq("facility_id", facilityScope);
    }

    const { data, error } = await query;
    if (error) {
      console.warn("by-patient-key query failed:", error);
      throw new HttpError(502, "Cases query failed — try again");
    }
    const rows = data ?? [];

    await logPhiAccess({
      eventType: AuditEventType.PHI_READ,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_records",
      resourceId: null,
      facilityId,
      ipAddress: getClientIp(c),
      details: { view: "patient_key_history", match_count: rows.length, include: "bounded_vitals" },
    });

    return c.json({ cases: rows });
  },
);

// ── Review Case ────────────────────────────────────────────────────────────

cases.patch(
  "/api/cases/:case_id/review",
  rateLimit(60, 60),
  requireRole("doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;

    const caseRow = await fetchAuthorizedCase(db, caseUuid, user);

    let note = "Marked reviewed via API";
    let doctorNotes: string | null = null;
    try {
      const rawBody = await c.req.json();
      if (rawBody && typeof rawBody === "object") {
        const bodyObj = rawBody as Record<string, unknown>;
        const userNote = (typeof bodyObj.note === "string" ? bodyObj.note : null) ??
          (typeof bodyObj.doctor_notes === "string" ? bodyObj.doctor_notes : null);
        if (userNote) {
          const sanitized = sanitizeDoctorNotes(userNote, 1000);
          if (sanitized) {
            note = sanitized;
            doctorNotes = sanitized;
          }
        }
      }
    } catch {
      // Body optional on review
    }

    const updatePayload: Record<string, unknown> = {
      reviewed_by: user.sub,
      reviewed_at: new Date().toISOString(),
    };
    if (doctorNotes) {
      updatePayload.doctor_notes = doctorNotes;
    }

    const { data: updated, error: updateError } = await db
      .from("case_records")
      .update(updatePayload)
      .eq("id", caseUuid)
      .is("deleted_at", null)
      .select();
    if (updateError) throw updateError;
    if (!updated || updated.length === 0) {
      throw new HttpError(409, "Case could not be reviewed or already deleted");
    }

    const { error: reviewInsertError } = await db.from("case_reviews").insert({
      case_id: caseUuid,
      reviewer_id: user.sub,
      note,
    });
    if (reviewInsertError) throw reviewInsertError;

    await logPhiAccess({
      eventType: AuditEventType.PHI_UPDATE,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_records",
      resourceId: caseUuid,
      facilityId: caseRow.facility_id,
      ipAddress: getClientIp(c),
      details: { action: "review" },
    });

    return c.json({ status: "reviewed", case_id: caseUuid, reviewed_by: user.sub });
  },
);

// ── Triage Override ──────────────────────────────────────────────────────

cases.patch(
  "/api/cases/:case_id/triage-override",
  rateLimit(30, 60),
  requireRole("doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const rawBody = await readJsonBody(c);
    const parsed = triageOverrideSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, parsed.error.issues.map((i) => i.message).join("; "));
    }
    const body = parsed.data;

    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;

    const caseRow = await fetchAuthorizedCase(db, caseUuid, user);

    const { data: updated, error } = await db
      .from("case_records")
      .update({
        overridden_triage: body.overridden_triage,
        override_reason: body.override_reason,
        overridden_by: user.sub,
        overridden_at: new Date().toISOString(),
      })
      .eq("id", caseUuid)
      .is("deleted_at", null)
      .select();
    if (error) throw error;
    if (!updated || updated.length === 0) {
      throw new HttpError(409, "Case could not be updated or already deleted");
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_UPDATE,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_records",
      resourceId: caseUuid,
      facilityId: caseRow.facility_id,
      ipAddress: getClientIp(c),
      details: { action: "triage_override", overridden_triage: body.overridden_triage },
    });

    return c.json({
      status: "overridden",
      case_id: caseUuid,
      overridden_triage: body.overridden_triage,
      overridden_by: user.sub,
    });
  },
);

// ── Case Outcome ───────────────────────────────────────────────────────────

cases.patch(
  "/api/cases/:case_id/outcome",
  rateLimit(30, 60),
  requireRole("doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const rawBody = await readJsonBody(c);
    const parsed = caseOutcomeSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, parsed.error.issues.map((i) => i.message).join("; "));
    }
    const body = parsed.data;

    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;

    const caseRow = await fetchAuthorizedCase(db, caseUuid, user);

    const { data: inserted, error } = await db
      .from("case_outcomes")
      .insert({
        case_id: caseUuid,
        recorded_by: user.sub,
        actual_severity: body.actual_severity,
        patient_disposition: body.patient_disposition,
        outcome_notes: body.outcome_notes ?? null,
      })
      .select();
    if (error) throw error;
    if (!inserted || inserted.length === 0) {
      throw new HttpError(500, "Failed to record outcome");
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_CREATE,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_outcomes",
      resourceId: caseUuid,
      facilityId: caseRow.facility_id,
      ipAddress: getClientIp(c),
      details: { actual_severity: body.actual_severity, patient_disposition: body.patient_disposition },
    });

    return c.json(inserted[0]);
  },
);

// ── Get Cases Due For Follow-up (BUG-35, BUG-53) ───────────────────────────

cases.get(
  "/api/cases/followups/due",
  rateLimit(60, 60),
  requireRole("asha_worker", "doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;

    const limitParam = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const limit = Math.max(1, Math.min(Number.isFinite(limitParam) ? limitParam : 50, 100));
    const dueBefore = c.req.query("due_before");

    let query = db
      .from("case_records")
      .select(
        "id, client_id, patient_name, patient_age, patient_sex, patient_location, chief_complaint, " +
          "triage_level, follow_up_required, follow_up_due_at, facility_id, submitted_by, created_at",
      )
      .eq("follow_up_required", true)
      .is("follow_up_completed_at", null)
      .is("deleted_at", null)
      .order("follow_up_due_at", { ascending: true })
      .limit(limit);

    if (dueBefore) {
      query = query.lte("follow_up_due_at", normalizedIsoTs(dueBefore, "due_before"));
    }

    if (role === "asha_worker") {
      query = query.eq("submitted_by", user.sub);
    } else {
      const facilityScope = resolveFacilityScope(role, user.resolvedFacilityId, c.req.query("facility_id") ?? null);
      if (facilityScope !== null) {
        query = query.eq("facility_id", facilityScope);
      }
    }

    const { data, error } = await query;
    if (error) {
      console.warn("followups/due query failed:", error);
      throw new HttpError(502, "Follow-up cases query failed — try again");
    }
    const rows = data ?? [];

    await logPhiAccess({
      eventType: AuditEventType.PHI_READ,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_records",
      resourceId: null,
      facilityId: user.resolvedFacilityId,
      ipAddress: getClientIp(c),
      details: { view: "followups_due", count: rows.length },
    });

    return c.json({ cases: rows, count: rows.length });
  },
);

// ── Complete Case Follow-up (REG-06) ───────────────────────────────────────

cases.post(
  "/api/cases/:case_id/followup-complete",
  rateLimit(30, 60),
  requireRole("asha_worker", "doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);
    const role = user.resolvedRole;

    const caseRow = await fetchAuthorizedCase(db, caseUuid, user);

    const completedAt = new Date().toISOString();
    const { data: updated, error } = await db
      .from("case_records")
      .update({
        follow_up_completed_at: completedAt,
        follow_up_required: false,
      })
      .eq("id", caseUuid)
      .is("deleted_at", null)
      .select();
    if (error) throw error;
    if (!updated || updated.length === 0) {
      throw new HttpError(404, "Case not found or already deleted");
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_UPDATE,
      userId: user.sub ?? "unknown",
      userRole: role,
      resourceType: "case_records",
      resourceId: caseUuid,
      facilityId: caseRow.facility_id,
      ipAddress: getClientIp(c),
      details: { action: "followup_complete", follow_up_completed_at: completedAt },
    });

    return c.json({
      status: "followup_completed",
      case_id: caseUuid,
      follow_up_completed_at: completedAt,
      follow_up_required: false,
    });
  },
);

// ── Get Case Detail ────────────────────────────────────────────────────────

cases.get(
  "/api/cases/:case_id",
  rateLimit(60, 60),
  requireRole("asha_worker", "doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);

    const { data, error } = await db
      .from("case_records")
      .select("*")
      .eq("id", caseUuid)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(404, "Case not found");

    authorizeCaseRowAccess(user, data as CaseRowAuth);

    await logPhiAccess({
      eventType: AuditEventType.PHI_READ,
      userId: user.sub ?? "unknown",
      userRole: user.resolvedRole,
      resourceType: "case_records",
      resourceId: caseUuid,
      facilityId: (data as CaseRowAuth).facility_id,
      ipAddress: getClientIp(c),
      details: { view: "detail" },
    });

    return c.json(data);
  },
);

cases.post(
  "/api/cases/:case_id/patient-summary",
  rateLimit(20, 60),
  requireRole("asha_worker", "doctor", "admin", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
    const language = c.req.query("language") ?? "en";
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const db = getSupabaseForUser(rawToken);

    const { data, error } = await db
      .from("case_records")
      .select("id, facility_id, submitted_by, triage_level, risk_driver, briefing, deleted_at")
      .eq("id", caseUuid)
      .maybeSingle();
    if (error) throw error;
    if (!data || data.deleted_at !== null) throw new HttpError(404, "Case not found");

    authorizeCaseRowAccess(user, data as CaseRowAuth);

    const triageResult = { triage_level: String(data.triage_level), risk_driver: String(data.risk_driver ?? "") };
    const briefing = (data.briefing as Record<string, unknown>) ?? {};
    const summary = await generatePatientSummary(briefing, triageResult, language);

    return c.json(summary);
  },
);
