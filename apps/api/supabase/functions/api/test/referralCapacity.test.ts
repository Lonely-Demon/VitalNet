import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { _setConfigForTest } from "../_shared/config.ts";
import { assertReferralCapacityConfirmation, referral } from "../routes/referral.ts";
import { HttpError } from "../_shared/database.ts";
import type { AppEnv } from "../_shared/types.ts";

Deno.test("referral to a full facility requires explicit fresh confirmation", () => {
  try {
    assertReferralCapacityConfirmation("full", "full", false);
    throw new Error("expected confirmation error");
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409 || !error.message.includes("explicit confirmation")) {
      throw error;
    }
  }
  assertReferralCapacityConfirmation("full", "full", true);
});

Deno.test("referral creation rejects stale picker capacity", () => {
  const stalePairs: Array<[string, string]> = [["full", "available"], ["available", "full"]];
  for (const [current, seen] of stalePairs) {
    try {
      assertReferralCapacityConfirmation(current, seen, true);
      throw new Error("expected stale capacity error");
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409 || !error.message.includes("capacity changed")) {
        throw error;
      }
    }
  }
  assertReferralCapacityConfirmation("available", "available", false);
});

Deno.test("GET /api/referrals returns uniform pagination keys when non-admin lacks a facility", async () => {
  const secret = "synthetic-secret-for-offline-tests-only";
  _setConfigForTest({
    supabaseUrl: "https://synthetic-project.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: secret,
    supabaseServiceRoleKey: "service",
    environment: "staging",
    frontendUrl: "",
    corsAllowedOrigins: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 0,
    csrfToken: "test",
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "",
    dataRetentionDays: 0,
  });
  const caller = "00000000-0000-0000-0000-000000000077";
  const token = await new SignJWT({ sub: caller }).setProtectedHeader({ alg: "HS256" }).setAudience("authenticated")
    .setExpirationTime("5m").sign(new TextEncoder().encode(secret));
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ detail: err.message }, err.status as 400 | 403);
    throw err;
  });
  app.route("/", referral);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/rpc/fn_rate_limit")) return Promise.resolve(Response.json(true));
    if (url.pathname.endsWith("/profiles")) {
      return Promise.resolve(Response.json([{ role: "doctor", facility_id: null, is_active: true }]));
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };
  try {
    const res = await app.request("/api/referrals", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { referrals: [], hasMore: false, nextCursor: null });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
