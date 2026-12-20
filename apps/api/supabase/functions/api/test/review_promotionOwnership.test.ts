// Review regression test for PR194's webhook-stub promotion ownership.
//
// Expected behaviour: when an ASHA worker submits the full form for a
// webhook-created SMS stub (submitted_by IS NULL, same facility), the
// promotion via fn_promote_webhook_sms_stub must transfer ownership to the
// submitting worker (submitted_by = workerId, is_sms_stub = false).
// Otherwise phase54's asha_select_own RLS policy hides the row forever and
// the worker cannot open, follow up, or revoke consent for their own case.

import { assertEquals } from "@std/assert";
import { SignJWT } from "jose";
import { cases } from "../routes/cases.ts";
import { _setConfigForTest } from "../_shared/config.ts";

const secret = "synthetic-signing-key-of-at-least-32-bytes";
const workerId = "00000000-0000-0000-0000-000000000011";
const facilityId = "00000000-0000-0000-0000-0000000000a1";
const stubId = "00000000-0000-0000-0000-000000000099";

Deno.test("webhook stub promotion must give the promoting ASHA ownership and visibility", async () => {
  _setConfigForTest({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: secret,
    supabaseServiceRoleKey: "service",
    environment: "development",
    corsAllowedOrigins: "",
    frontendUrl: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 0,
    csrfToken: "vitalnet-spa",
    externalPatientTextEnabled: false,
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "mailto:admin@example.com",
    dataRetentionDays: 0,
  });

  const clientId = crypto.randomUUID();
  const token = await new SignJWT({ sub: workerId }).setAudience("authenticated")
    .setExpirationTime("1h").setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(secret));

  const row: Record<string, unknown> = {
    id: stubId,
    client_id: clientId,
    is_sms_stub: true,
    submitted_by: null,
    facility_id: facilityId,
    created_at: "2026-01-01T00:00:00.000Z",
    created_offline: true,
    reviewed_at: null,
    overridden_triage: null,
    triage_level: "ROUTINE",
    triage_confidence: 0.9,
    risk_driver: "SMS Gateway Emergency Stub Intake",
    needs_review: true,
    deleted_at: null,
  };

  const original = globalThis.fetch;
  let promotedViaRpc = false;
  let detailLookups = 0;

  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const isAdmin = req.headers.get("authorization") === "Bearer service";

    if (url.pathname.endsWith("/rpc/fn_rate_limit")) return Response.json(true);
    if (url.pathname.endsWith("/profiles")) {
      return Response.json([{ role: "asha_worker", facility_id: facilityId, is_active: true }]);
    }
    if (url.pathname.endsWith("/phi_audit_log")) return Response.json([]);

    if (url.pathname.endsWith("/rpc/fn_promote_webhook_sms_stub")) {
      const body = await req.json() as { p_client_id: string; p_payload: Record<string, unknown> };
      assertEquals(body.p_client_id, clientId);
      promotedViaRpc = true;
      Object.assign(row, body.p_payload, {
        submitted_by: workerId,
        is_sms_stub: false,
      });
      return Response.json({ status: "promoted", row });
    }

    if (url.pathname.endsWith("/case_records")) {
      if (req.method === "GET") {
        if (url.searchParams.get("id")) {
          // GET /api/cases/:id goes through the worker's RLS client.
          detailLookups++;
          return Response.json(row.submitted_by === workerId ? [row] : []);
        }
        if (!isAdmin && row.submitted_by !== workerId) {
          const isSingle = req.headers.get("accept")?.includes("application/vnd.pgrst.object+json");
          return isSingle ? Response.json(null) : Response.json([]);
        }
        return Response.json([row]);
      }
      if (req.method === "POST") {
        // ON CONFLICT (client_id) DO NOTHING: the stub already exists.
        return Response.json([], { status: 201 });
      }
    }
    throw new Error(`Unexpected fetch in test: ${req.method} ${url.pathname}`);
  };

  try {
    const res = await cases.request("/api/submit", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        patient_name: "Synthetic Patient",
        patient_age: 41,
        patient_sex: "male",
        chief_complaint: "Headache",
        complaint_duration: "1 day",
        location: "Test Village",
        consent_captured: true,
        symptoms: [],
      }),
    });
    assertEquals(res.status, 200);
    assertEquals(promotedViaRpc, true);
    assertEquals(row.submitted_by, workerId);
    assertEquals(row.is_sms_stub, false);

    // And the worker must be able to read the promoted case afterwards.
    const detail = await cases.request(`/api/cases/${stubId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(detail.status, 200);
    assertEquals(detailLookups, 1);
  } finally {
    globalThis.fetch = original;
  }
});
