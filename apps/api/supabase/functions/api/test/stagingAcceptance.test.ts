// Offline preflight for the eventual staging Edge acceptance run. This uses
// synthetic credentials and push endpoints only; it deliberately performs no
// network requests and cannot prove deployed JWKS or provider compatibility.
import { assertEquals } from "@std/assert";
import { SignJWT } from "jose";
import { verifyToken } from "../_shared/auth.ts";
import { _setConfigForTest, type Config } from "../_shared/config.ts";
import { validatePushEndpoint } from "../_shared/webpush.ts";

const syntheticSecret = "offline-staging-gate-secret-at-least-32-bytes";

function syntheticConfig(): Config {
  return {
    supabaseUrl: "https://synthetic-project.supabase.co",
    supabaseAnonKey: "synthetic-anon-key",
    supabaseJwtSecret: syntheticSecret,
    supabaseServiceRoleKey: "synthetic-service-key",
    environment: "staging",
    corsAllowedOrigins: "https://staging.example.invalid",
    frontendUrl: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 300,
    csrfToken: "synthetic-csrf-token",
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "synthetic-vapid-public",
    vapidPrivateKey: "synthetic-vapid-private",
    vapidSubject: "mailto:offline@example.invalid",
    dataRetentionDays: 0,
  };
}

Deno.test("staging acceptance preflight: synthetic auth and push contracts", async () => {
  _setConfigForTest(syntheticConfig());
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ sub: "synthetic-user", role: "authenticated" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .setAudience("authenticated")
    .sign(new TextEncoder().encode(syntheticSecret));

  const payload = await verifyToken(token);
  assertEquals(payload.sub, "synthetic-user");
  assertEquals(payload.aud, "authenticated");

  // Validates the route's accepted push-provider URL shape without sending.
  validatePushEndpoint("https://fcm.googleapis.com/fcm/send/synthetic-token");
});
