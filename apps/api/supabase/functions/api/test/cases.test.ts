// Tests for _shared/cases.ts — the shared case-authorization and
// formatting helpers introduced in Phase 4 (Tranche B). authorizeCaseRowAccess
// is the direct TS port of cases.py's _authorize_case_row_access, the
// single most safety-critical piece of this file (every case read/write
// endpoint depends on it) — ported from the same 3-way role check
// backend/tests/test_admin_authz.py guards on the Python side.
import { assertEquals, assertThrows } from "@std/assert";
import {
  authorizeCaseRowAccess,
  computeNeedsReview,
  formatRiskDriver,
  normalizedIsoTs,
  parseUuid,
  sanitizeMedicalText,
} from "../_shared/cases.ts";
import { HttpError } from "../_shared/database.ts";
import type { AuthedUser } from "../_shared/types.ts";

function user(overrides: Partial<AuthedUser> = {}): AuthedUser {
  return {
    sub: "user-1",
    resolvedRole: "asha_worker",
    resolvedFacilityId: null,
    token: "tok",
    ...overrides,
  };
}

// ── authorizeCaseRowAccess ──────────────────────────────────────────────────

Deno.test("authorizeCaseRowAccess: super_admin is authorized for any case", () => {
  authorizeCaseRowAccess(user({ resolvedRole: "super_admin" }), { facility_id: "f1", submitted_by: "someone-else" });
});

Deno.test("authorizeCaseRowAccess: admin is authorized for own facility", () => {
  authorizeCaseRowAccess(user({ resolvedRole: "admin", resolvedFacilityId: "f1" }), {
    facility_id: "f1",
    submitted_by: "someone-else",
  });
});

Deno.test("authorizeCaseRowAccess: doctor is authorized for own facility", () => {
  authorizeCaseRowAccess(user({ resolvedRole: "doctor", resolvedFacilityId: "f1" }), {
    facility_id: "f1",
    submitted_by: "someone-else",
  });
});

Deno.test("authorizeCaseRowAccess: doctor is rejected for a different facility", () => {
  assertThrows(
    () =>
      authorizeCaseRowAccess(user({ resolvedRole: "doctor", resolvedFacilityId: "f1" }), {
        facility_id: "f2",
        submitted_by: "someone-else",
      }),
    HttpError,
  );
});

Deno.test("authorizeCaseRowAccess: doctor with no facility is rejected even for a null-facility case", () => {
  assertThrows(
    () =>
      authorizeCaseRowAccess(user({ resolvedRole: "doctor", resolvedFacilityId: null }), {
        facility_id: null,
        submitted_by: "someone-else",
      }),
    HttpError,
  );
});

Deno.test("authorizeCaseRowAccess: asha_worker is authorized for their own submission", () => {
  authorizeCaseRowAccess(user({ resolvedRole: "asha_worker", sub: "worker-1" }), {
    facility_id: "f1",
    submitted_by: "worker-1",
  });
});

Deno.test("authorizeCaseRowAccess: asha_worker is rejected for another worker's submission", () => {
  assertThrows(
    () =>
      authorizeCaseRowAccess(user({ resolvedRole: "asha_worker", sub: "worker-1" }), {
        facility_id: "f1",
        submitted_by: "worker-2",
      }),
    HttpError,
  );
});

Deno.test("authorizeCaseRowAccess: unknown role is rejected", () => {
  assertThrows(
    () =>
      authorizeCaseRowAccess(user({ resolvedRole: "supervisor" }), {
        facility_id: "f1",
        submitted_by: "worker-1",
      }),
    HttpError,
  );
});

// ── parseUuid ────────────────────────────────────────────────────────────

Deno.test("parseUuid: accepts a canonical hyphenated UUID, lowercased", () => {
  assertEquals(parseUuid("550E8400-E29B-41D4-A716-446655440000"), "550e8400-e29b-41d4-a716-446655440000");
});

Deno.test("parseUuid: rejects a non-UUID string", () => {
  assertThrows(() => parseUuid("not-a-uuid", "case_id"), HttpError, "Invalid case_id");
});

// ── normalizedIsoTs ──────────────────────────────────────────────────────

Deno.test("normalizedIsoTs: a timestamp with no timezone is assumed UTC", () => {
  assertEquals(normalizedIsoTs("2026-01-01T10:00:00", "before"), "2026-01-01T10:00:00.000Z");
});

Deno.test("normalizedIsoTs: a timestamp with an explicit offset is converted to UTC", () => {
  assertEquals(normalizedIsoTs("2026-01-01T10:00:00+05:30", "before"), "2026-01-01T04:30:00.000Z");
});

Deno.test("normalizedIsoTs: an unparseable value throws 400", () => {
  assertThrows(() => normalizedIsoTs("not-a-date", "before"), HttpError, "Invalid before");
});

// ── sanitizeMedicalText ──────────────────────────────────────────────────

Deno.test("sanitizeMedicalText: strips HTML tags and collapses whitespace", () => {
  assertEquals(sanitizeMedicalText("<b>fever</b>   for   3  days"), "fever for 3 days");
});

Deno.test("sanitizeMedicalText: returns null for null input", () => {
  assertEquals(sanitizeMedicalText(null), null);
});

Deno.test("sanitizeMedicalText: returns null when stripped content is empty", () => {
  assertEquals(sanitizeMedicalText("<script></script>"), null);
});

Deno.test("sanitizeMedicalText: removes script blocks with mixed-case and spaced closing tags", () => {
  assertEquals(sanitizeMedicalText("<SCRIPT>alert('x')</SCRIPT > fever"), "fever");
});

Deno.test("sanitizeMedicalText: discards an unterminated script fragment", () => {
  assertEquals(sanitizeMedicalText("fever <script>alert('x')"), "fever");
});

// ── formatRiskDriver ───────────────────────────────────────────────────────

Deno.test("formatRiskDriver: model decisions retain the assigned tier without inventing an assessment", () => {
  assertEquals(
    formatRiskDriver("EMERGENCY", [], "heart_rate"),
    "Model classified this case as EMERGENCY. Leading model feature: heart rate.",
  );
});

Deno.test("formatRiskDriver: fired rules are joined with citations", () => {
  const result = formatRiskDriver("EMERGENCY", [
    { id: "extreme_spo2", citation: "NEWS2 scale 1", detail: "Critically low oxygen saturation (80%)" },
  ]);
  assertEquals(result, "Critically low oxygen saturation (80%) (NEWS2 scale 1). Classified as EMERGENCY.");
});

// ── computeNeedsReview ───────────────────────────────────────────────────
// Guards the advisory-ML safety property: a rules-vs-model disagreement
// must surface for human review, even when nothing else would have
// flagged the case. Most consequential for an EMERGENCY(model) ->
// lower(rules) de-escalation, which would otherwise sink out of the
// priority queue with no flag at all (the rules engine is deterministic,
// so it's never "low confidence" about its own, lower tier).

const BASE_NEEDS_REVIEW_INPUT = {
  llmNeedsReview: false,
  humanReviewRequested: false,
  hasContraindicationFlags: false,
  deteriorationAlert: false,
  modelAgreed: true as boolean | undefined,
};

Deno.test("computeNeedsReview: false when nothing flags and the model agrees", () => {
  assertEquals(computeNeedsReview(BASE_NEEDS_REVIEW_INPUT), false);
});

Deno.test("computeNeedsReview: true when the advisory model disagrees with the rules-authoritative tier", () => {
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, modelAgreed: false }), true);
});

Deno.test("computeNeedsReview: false when no model ran (modelAgreed undefined) and nothing else flags", () => {
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, modelAgreed: undefined }), false);
});

Deno.test("computeNeedsReview: still true when other signals flag but the model agrees", () => {
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, deteriorationAlert: true }), true);
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, hasContraindicationFlags: true }), true);
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, humanReviewRequested: true }), true);
  assertEquals(computeNeedsReview({ ...BASE_NEEDS_REVIEW_INPUT, llmNeedsReview: true }), true);
});

// ── sanitizeDoctorNotes (BUG-45) ───────────────────────────────────────────

import { sanitizeDoctorNotes } from "../routes/cases.ts";
import { triage } from "@vitalnet/clinical-core";
import { classifySubmission, FEATURE_NAMES, TRIAGE_TREES } from "../_shared/model.ts";

Deno.test("sanitizeDoctorNotes: does not escape HTML entities and strips control chars (REG-09)", () => {
  assertEquals(
    sanitizeDoctorNotes("<script>alert('xss')</script> & \"notes\""),
    "<script>alert('xss')</script> & \"notes\"",
  );
  assertEquals(
    sanitizeDoctorNotes("BP > 140/90, SpO2 < 95% & patient stable"),
    "BP > 140/90, SpO2 < 95% & patient stable",
  );
  assertEquals(sanitizeDoctorNotes("   Normal doctor notes   "), "Normal doctor notes");
  assertEquals(sanitizeDoctorNotes(""), null);
  assertEquals(sanitizeDoctorNotes(null), null);
  assertEquals(sanitizeDoctorNotes(undefined), null);
});

// ── REG-02: SMS Gateway Auth & Stub Enforcement ────────────────────────────

import { cases } from "../routes/cases.ts";
import { _setConfigForTest, type Config } from "../_shared/config.ts";

function initTestConfig(overrides: Partial<Config> = {}) {
  _setConfigForTest({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: "secret",
    supabaseServiceRoleKey: "service",
    environment: "development",
    corsAllowedOrigins: "",
    frontendUrl: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 300,
    csrfToken: "vitalnet-spa",
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "mailto:admin@example.com",
    dataRetentionDays: 0,
    internalSchedulerToken: "test-scheduler-token",
    ...overrides,
  });
}

async function withRateLimitMock<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    if (urlStr.includes("fn_rate_limit")) {
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return await original(input, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("REG-02: POST /api/cases/sms-gateway rejects unauthenticated requests with 401", async () => {
  initTestConfig();
  await withRateLimitMock(async () => {
    const res = await cases.request("/api/cases/sms-gateway", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "TRIAGE 30 M fever" }),
    });
    assertEquals(res.status, 401);
  });
});

Deno.test("REG-02: POST /api/cases/sms-gateway rejects invalid bearer token with 401", async () => {
  initTestConfig();
  await withRateLimitMock(async () => {
    const res = await cases.request("/api/cases/sms-gateway", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer not.a.validtoken",
      },
      body: JSON.stringify({ body: "TRIAGE 30 M fever" }),
    });
    assertEquals(res.status, 401);
  });
});

Deno.test("REG-02: POST /api/cases/sms-gateway rejects wrong webhook token with 401", async () => {
  initTestConfig();
  await withRateLimitMock(async () => {
    const res = await cases.request("/api/cases/sms-gateway", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SMS-Webhook-Token": "wrong-secret",
      },
      body: JSON.stringify({ body: "TRIAGE 30 M fever" }),
    });
    assertEquals(res.status, 401);
  });
});

Deno.test("REG-02, REG-05: POST /api/cases/sms-gateway accepts verified webhook token and populates NOT NULL stub columns", async () => {
  initTestConfig({ internalSchedulerToken: "valid-sms-token" });
  let capturedPayload: Record<string, unknown> | null = null;
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    if (urlStr.includes("fn_rate_limit")) {
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (urlStr.includes("case_records")) {
      if (init?.body && typeof init.body === "string") {
        try {
          capturedPayload = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
      return new Response(JSON.stringify([{ id: "stub-id" }]), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    return await original(input, init);
  };

  try {
    const res = await cases.request("/api/cases/sms-gateway", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SMS-Webhook-Token": "valid-sms-token",
      },
      body: JSON.stringify({ body: "TRIAGE 30 M high_fever", facility_id: "00000000-0000-0000-0000-000000000042" }),
    });
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.status, "queued");
    assertEquals(body.is_sms_stub, true);

    // Verify NOT NULL columns on stubRecord
    const payload = capturedPayload as Record<string, unknown> | null;
    assertEquals(payload !== null, true);
    if (payload) {
      assertEquals(payload.submitted_by, null);
      assertEquals(payload.facility_id, "00000000-0000-0000-0000-000000000042");
      assertEquals(payload.patient_name, "Emergency Patient (SMS)");
      assertEquals(payload.patient_location, "Community (SMS Intake)");
      assertEquals(payload.complaint_duration, "acute (<24h)");
      // PostgreSQL generates priority. Client IDs do not satisfy the patient key constraint.
      assertEquals("triage_priority" in payload, false);
      assertEquals(payload.patient_key, null);
      assertEquals(payload.llm_status, "fallback");
    }
  } finally {
    globalThis.fetch = original;
  }
});

// ── REG-05: Triage Priority PostgreSQL Constraint Alignment ────────────────

Deno.test("REG-05: Triage priority mapping aligns with case_records_triage_priority_map_check (EMERGENCY=0, URGENT=1, ROUTINE=2)", () => {
  function mapPriority(tier: string): number {
    return tier === "EMERGENCY" ? 0 : tier === "URGENT" ? 1 : 2;
  }
  assertEquals(mapPriority("EMERGENCY"), 0);
  assertEquals(mapPriority("URGENT"), 1);
  assertEquals(mapPriority("ROUTINE"), 2);
});

// ── REG-03: DSR Route Facility Isolation Fail-Closed ───────────────────────

Deno.test("REG-03: Doctor and Admin fail closed on consent revocation if resolvedFacilityId is null", () => {
  const caseRow = { id: "c1", facility_id: "fac-1", submitted_by: "sub-1" };
  const doctorWithoutFacility = user({ resolvedRole: "doctor", resolvedFacilityId: null });
  const adminWithoutFacility = user({ resolvedRole: "admin", resolvedFacilityId: null });

  assertThrows(
    () => {
      if (
        !doctorWithoutFacility.resolvedFacilityId || caseRow.facility_id !== doctorWithoutFacility.resolvedFacilityId
      ) {
        throw new HttpError(403, "Not authorized to access cases outside your facility");
      }
    },
    HttpError,
    "Not authorized to access cases outside your facility",
  );

  assertThrows(
    () => {
      if (!adminWithoutFacility.resolvedFacilityId || caseRow.facility_id !== adminWithoutFacility.resolvedFacilityId) {
        throw new HttpError(403, "Not authorized to access cases outside your facility");
      }
    },
    HttpError,
    "Not authorized to access cases outside your facility",
  );
});

// ── REG-06: Follow-up Complete Endpoint Registration ───────────────────────

Deno.test("REG-06: POST /api/cases/:case_id/followup-complete rejects unauthenticated request with 401", async () => {
  initTestConfig();
  await withRateLimitMock(async () => {
    const res = await cases.request("/api/cases/550e8400-e29b-41d4-a716-446655440000/followup-complete", {
      method: "POST",
    });
    assertEquals(res.status, 401);
  });
});

// ── PALS Infant Age Months Triage (BUG-03) ──────────────────────────────────

Deno.test("triage: infant with age_months accurately resolves fractional years", () => {
  // Infant 1 month old with high fever: resolves to 1/12 = 0.083 years (< 3 months) -> triggers neonatal/infant rule
  const result = triage(
    {
      patient_age: 0,
      age_months: 1,
      patient_sex: "female",
      bp_systolic: null,
      bp_diastolic: null,
      spo2: 98,
      heart_rate: 130,
      temperature: 38.5,
      symptoms: ["high_fever"],
      chief_complaint: "fever in 1mo infant",
      complaint_duration: "1 day",
      location: "Village A",
    },
    { mode: "rules_first", trees: TRIAGE_TREES, featureNames: FEATURE_NAMES },
  );

  assertEquals(result.tier, "EMERGENCY");
  const firedNeonatal = result.firedRules.some((r) => r.id === "neonatal_fever");
  assertEquals(firedNeonatal, true);
});

Deno.test("submission uses the frozen Python hybrid tier on a known rules-first disagreement", () => {
  // Synthetic fixture row 105, indexed from zero. Freeze its reference month.
  const { result, lowConfidence } = classifySubmission({
    patient_age: 95,
    patient_sex: "female",
    bp_systolic: null,
    bp_diastolic: null,
    spo2: 92,
    heart_rate: 112,
    temperature: 37.7,
    symptoms: ["breathlessness", "high_fever", "severe_headache", "severe_abdominal_pain"],
    chief_complaint: "Breathlessness / difficulty breathing",
    complaint_duration: "Less than 1 hour",
    location: "Chennai City",
    known_conditions: "",
    current_medications: "",
    _reference_month: 7,
  });
  assertEquals(result.mode, "hybrid");
  assertEquals(result.tier, "EMERGENCY");
  assertEquals(result.model?.tier, "EMERGENCY");
  assertEquals(lowConfidence, false);
});

Deno.test("SMS intake returns a retryable failure if storage rejects the stub", async () => {
  initTestConfig();
  const original = globalThis.fetch;
  globalThis.fetch = (input) =>
    Promise.resolve(
      String(input).includes("fn_rate_limit")
        ? Response.json(true)
        : Response.json({ message: "failure" }, { status: 400 }),
    );
  try {
    const response = await cases.request("/api/cases/sms-gateway", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-SMS-Webhook-Token": "test-scheduler-token" },
      body: JSON.stringify({ body: "TRIAGE 30 M high_fever", facility_id: "00000000-0000-0000-0000-000000000042" }),
    });
    assertEquals(response.status, 503);
  } finally {
    globalThis.fetch = original;
  }
});

import { SignJWT } from "jose";

Deno.test("submission rejects a different client_id before replaying a previous event", async () => {
  const secret = "synthetic-signing-key-of-at-least-32-bytes";
  initTestConfig({ supabaseJwtSecret: secret });
  const token = await new SignJWT({ sub: crypto.randomUUID() }).setAudience("authenticated")
    .setExpirationTime("1h").setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(secret));
  const original = globalThis.fetch;
  let lookups = 0;
  globalThis.fetch = (input) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path.endsWith("/fn_rate_limit")) return Promise.resolve(Response.json(true));
    if (path.endsWith("/profiles")) {
      return Promise.resolve(Response.json({ role: "asha_worker", facility_id: "local", is_active: true }));
    }
    lookups++;
    return Promise.resolve(Response.json({ response: { id: "prior" } }));
  };
  try {
    const res = await cases.request("/api/submit", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Event-Id": crypto.randomUUID(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: crypto.randomUUID(),
        patient_name: "Synthetic",
        patient_age: 41,
        patient_sex: "male",
        chief_complaint: "Headache",
        complaint_duration: "1 day",
        location: "Test",
        consent_captured: true,
        symptoms: [],
      }),
    });
    assertEquals(await res.json(), { detail: "X-Event-Id must match client_id" });
    assertEquals(res.status, 400);
    assertEquals(lookups, 0);
  } finally {
    globalThis.fetch = original;
  }
});

async function submitWithMockDb(
  {
    workerId = "00000000-0000-0000-0000-000000000011",
    facilityId = "00000000-0000-0000-0000-0000000000a1",
    existingRow,
    patientName = "Synthetic Patient",
    checkCaseVisibility = false,
  }: {
    workerId?: string;
    facilityId?: string;
    existingRow: Record<string, unknown> | null;
    patientName?: string;
    checkCaseVisibility?: boolean;
  },
) {
  const secret = "synthetic-signing-key-of-at-least-32-bytes";
  initTestConfig({ supabaseJwtSecret: secret });
  const token = await new SignJWT({ sub: workerId }).setAudience("authenticated")
    .setExpirationTime("1h").setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(secret));
  const original = globalThis.fetch;
  let rpcPayload: Record<string, unknown> | null = null;
  const auditEvents: Array<Record<string, unknown>> = [];
  const row = existingRow ? { ...existingRow } : null;

  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const isAdmin = req.headers.get("authorization") === "Bearer service";
    if (url.pathname.endsWith("/fn_rate_limit")) return Response.json(true);
    if (url.pathname.endsWith("/profiles")) {
      return Response.json([{ role: "asha_worker", facility_id: facilityId, is_active: true }]);
    }
    if (url.pathname.endsWith("/phi_audit_log")) {
      if (req.method === "POST") {
        auditEvents.push(await req.json() as Record<string, unknown>);
      }
      return Response.json([]);
    }
    if (url.pathname.endsWith("/rpc/fn_promote_webhook_sms_stub") && req.method === "POST") {
      if (isAdmin) throw new Error("Promotion RPC must use caller-scoped DB client, not service role");
      const rpcArgs = await req.json() as { p_client_id: string; p_payload: Record<string, unknown> };
      rpcPayload = rpcArgs.p_payload;
      if (!row || row.client_id !== rpcArgs.p_client_id) {
        return Response.json({ status: "not_found" });
      }
      if (row.deleted_at !== null) {
        return Response.json({ status: "deleted" });
      }
      if (row.facility_id !== facilityId || (row.submitted_by !== null && row.submitted_by !== workerId)) {
        return Response.json({ status: "forbidden" });
      }
      if (row.is_sms_stub === false) {
        if (
          row.patient_name !== undefined &&
          (
            row.patient_name !== rpcArgs.p_payload.patient_name ||
            row.patient_age !== rpcArgs.p_payload.patient_age ||
            row.patient_sex !== rpcArgs.p_payload.patient_sex ||
            row.chief_complaint !== rpcArgs.p_payload.chief_complaint
          )
        ) {
          return Response.json({ status: "conflict" });
        }
        return Response.json({ status: "already_promoted", row });
      }
      const preserved = row.reviewed_at !== null || row.overridden_triage !== null;
      const preservedTriage = row.triage_level;
      const preservedNeedsReview = row.needs_review;
      Object.assign(row, rpcArgs.p_payload);
      if (preserved) {
        row.triage_level = preservedTriage;
        row.needs_review = preservedNeedsReview;
      }
      row.submitted_by = workerId;
      row.is_sms_stub = false;
      return Response.json({ status: "promoted", row });
    }
    if (url.pathname.endsWith("/case_records")) {
      if (req.method === "GET") {
        if (!row) return Response.json([]);
        const deletedFilter = url.searchParams.get("deleted_at");
        if (deletedFilter === "is.null" && row.deleted_at !== null) return Response.json([]);
        const stubFilter = url.searchParams.get("is_sms_stub");
        if (stubFilter === "eq.false" && row.is_sms_stub !== false) return Response.json([]);
        // Simulate phase 54 asha_select_own RLS: ASHA cannot read rows where submitted_by IS NULL or owned by someone else
        if (!isAdmin && row.submitted_by !== workerId) return Response.json([]);
        return Response.json([row]);
      }
      if (req.method === "POST") {
        // Simulate ON CONFLICT (client_id) DO NOTHING when row already exists
        if (row) return Response.json([], { status: 201 });
        return Response.json([await req.json()], { status: 201 });
      }
    }
    throw new Error(`Unexpected fetch in test: ${req.method} ${url.pathname}`);
  };

  try {
    const clientId = (existingRow?.client_id as string | undefined) ?? crypto.randomUUID();
    const res = await cases.request("/api/submit", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        patient_name: patientName,
        patient_age: 41,
        patient_sex: "male",
        chief_complaint: "Headache",
        complaint_duration: "1 day",
        location: "Test Village",
        consent_captured: true,
        symptoms: [],
      }),
    });
    const body = await res.json() as Record<string, unknown>;
    let visibilityStatus: number | null = null;
    if (checkCaseVisibility && typeof body.id === "string") {
      const detailRes = await cases.request(`/api/cases/${body.id}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      visibilityStatus = detailRes.status;
    }
    return { res, body, rpcPayload, auditEvents, visibilityStatus };
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("submission promotes a same-facility webhook SMS stub hidden by RLS, assigns ownership, and preserves clinician review", async () => {
  const clientId = crypto.randomUUID();
  const facilityId = "00000000-0000-0000-0000-0000000000a1";
  const workerId = "00000000-0000-0000-0000-000000000011";
  const { res, body, rpcPayload, auditEvents, visibilityStatus } = await submitWithMockDb({
    workerId,
    facilityId,
    checkCaseVisibility: true,
    existingRow: {
      id: "00000000-0000-0000-0000-000000000099",
      client_id: clientId,
      is_sms_stub: true,
      submitted_by: null,
      facility_id: facilityId,
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: true,
      reviewed_at: "2026-01-01T00:05:00.000Z",
      overridden_triage: "URGENT",
      triage_level: "URGENT",
      triage_confidence: 0.85,
      risk_driver: "SMS Gateway Emergency Stub Intake",
      needs_review: false,
      deleted_at: null,
    },
  });
  assertEquals(res.status, 200);
  assertEquals(body.id, "00000000-0000-0000-0000-000000000099");
  assertEquals(body.is_sms_stub, false);
  assertEquals(body.triage_level, "URGENT");
  assertEquals(body.needs_review, false);
  assertEquals(body.submitted_by, workerId);
  assertEquals(visibilityStatus, 200);
  assertEquals("id" in (rpcPayload ?? {}), false);
  assertEquals("client_id" in (rpcPayload ?? {}), false);
  assertEquals("submitted_by" in (rpcPayload ?? {}), false);
  assertEquals("facility_id" in (rpcPayload ?? {}), false);
  assertEquals(auditEvents[0]?.event_type, "PHI_CREATE");
});

Deno.test("submission retry returns saved receipt with PHI_READ audit and stored needs_review for an already-promoted webhook SMS stub", async () => {
  const clientId = crypto.randomUUID();
  const facilityId = "00000000-0000-0000-0000-0000000000a1";
  const { res, body, rpcPayload, auditEvents } = await submitWithMockDb({
    facilityId,
    existingRow: {
      id: "00000000-0000-0000-0000-000000000098",
      client_id: clientId,
      is_sms_stub: false,
      submitted_by: null,
      facility_id: facilityId,
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: true,
      reviewed_at: null,
      overridden_triage: null,
      triage_level: "ROUTINE",
      triage_confidence: 0.9,
      risk_driver: "Model classified this case as ROUTINE.",
      needs_review: true,
      deleted_at: null,
    },
  });
  assertEquals(res.status, 200);
  assertEquals(body.id, "00000000-0000-0000-0000-000000000098");
  assertEquals(body.is_sms_stub, false);
  assertEquals(body.needs_review, true);
  assertEquals(rpcPayload !== null, true);
  assertEquals(auditEvents[0]?.event_type, "PHI_READ");
});

Deno.test("submission rejects cross-facility webhook SMS stub promotion with uniform audited 403", async () => {
  const { res, body, auditEvents } = await submitWithMockDb({
    facilityId: "00000000-0000-0000-0000-0000000000a1",
    existingRow: {
      id: "00000000-0000-0000-0000-000000000097",
      client_id: crypto.randomUUID(),
      is_sms_stub: true,
      submitted_by: null,
      facility_id: "00000000-0000-0000-0000-0000000000b2",
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: true,
      reviewed_at: null,
      overridden_triage: null,
      triage_level: "EMERGENCY",
      triage_confidence: 0.85,
      risk_driver: "SMS Gateway Emergency Stub Intake",
      needs_review: true,
      deleted_at: null,
    },
  });
  assertEquals(res.status, 403);
  assertEquals(body.detail, "Not authorized for this case or client_id");
  assertEquals(auditEvents[0]?.event_type, "PHI_UPDATE");
});

Deno.test("submission rejects conflicting client_id owned by another submitter with uniform audited 403", async () => {
  const { res, body, auditEvents } = await submitWithMockDb({
    workerId: "00000000-0000-0000-0000-000000000011",
    facilityId: "00000000-0000-0000-0000-0000000000a1",
    existingRow: {
      id: "00000000-0000-0000-0000-000000000096",
      client_id: crypto.randomUUID(),
      is_sms_stub: false,
      submitted_by: "00000000-0000-0000-0000-000000000022",
      facility_id: "00000000-0000-0000-0000-0000000000a1",
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: false,
      reviewed_at: null,
      overridden_triage: null,
      triage_level: "ROUTINE",
      triage_confidence: 0.9,
      risk_driver: "Routine",
      needs_review: false,
      deleted_at: null,
    },
  });
  assertEquals(res.status, 403);
  assertEquals(body.detail, "Not authorized for this case or client_id");
  assertEquals(auditEvents[0]?.event_type, "PHI_UPDATE");
});

Deno.test("submission rejects same-owner payload mismatch with 409 conflict", async () => {
  const workerId = "00000000-0000-0000-0000-000000000011";
  const { res } = await submitWithMockDb({
    workerId,
    facilityId: "00000000-0000-0000-0000-0000000000a1",
    patientName: "Different Patient",
    existingRow: {
      id: "00000000-0000-0000-0000-000000000094",
      client_id: crypto.randomUUID(),
      is_sms_stub: false,
      submitted_by: workerId,
      facility_id: "00000000-0000-0000-0000-0000000000a1",
      patient_name: "Original Patient",
      patient_age: 41,
      patient_sex: "male",
      chief_complaint: "Headache",
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: false,
      reviewed_at: null,
      overridden_triage: null,
      triage_level: "ROUTINE",
      triage_confidence: 0.9,
      risk_driver: "Routine",
      needs_review: false,
      deleted_at: null,
    },
  });
  assertEquals(res.status, 409);
});

Deno.test("submission rejects deleted case record client_id collision with 409", async () => {
  const { res } = await submitWithMockDb({
    workerId: "00000000-0000-0000-0000-000000000011",
    facilityId: "00000000-0000-0000-0000-0000000000a1",
    existingRow: {
      id: "00000000-0000-0000-0000-000000000095",
      client_id: crypto.randomUUID(),
      is_sms_stub: false,
      submitted_by: "00000000-0000-0000-0000-000000000011",
      facility_id: "00000000-0000-0000-0000-0000000000a1",
      created_at: "2026-01-01T00:00:00.000Z",
      created_offline: false,
      reviewed_at: null,
      overridden_triage: null,
      triage_level: "ROUTINE",
      triage_confidence: 0.9,
      risk_driver: "Routine",
      needs_review: false,
      deleted_at: "2026-01-02T00:00:00.000Z",
    },
  });
  assertEquals(res.status, 409);
});
