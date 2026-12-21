import { assertEquals } from "@std/assert";
import { _resetConfigForTest, allowedOrigins, type Config, getConfig } from "../_shared/config.ts";

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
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
    internalSchedulerToken: "",
    ...overrides,
  };
}

Deno.test("allowedOrigins: development includes localhost vite ports", () => {
  const origins = allowedOrigins(baseConfig());
  assertEquals(origins.includes("http://localhost:5173"), true);
  assertEquals(origins.includes("http://127.0.0.1:4173"), true);
});

Deno.test("allowedOrigins: production excludes localhost", () => {
  const origins = allowedOrigins(baseConfig({ environment: "production" }));
  assertEquals(origins.includes("http://localhost:5173"), false);
});

Deno.test("allowedOrigins: frontendUrl trailing slash is stripped", () => {
  const origins = allowedOrigins(baseConfig({ environment: "production", frontendUrl: "https://app.example.com/" }));
  assertEquals(origins, ["https://app.example.com"]);
});

Deno.test("allowedOrigins: cors_allowed_origins is comma-split, trimmed, and de-duplicated", () => {
  const origins = allowedOrigins(
    baseConfig({
      environment: "production",
      frontendUrl: "https://app.example.com",
      corsAllowedOrigins: " https://staging.example.com/, https://app.example.com ,,",
    }),
  );
  assertEquals(origins, ["https://app.example.com", "https://staging.example.com"]);
});

Deno.test("getConfig: defaults environment to production and externalPatientTextEnabled to false", () => {
  const prevEnv = Deno.env.get("ENVIRONMENT");
  const prevExternal = Deno.env.get("EXTERNAL_PATIENT_TEXT_ENABLED");
  const prevDeploy = Deno.env.get("DENO_DEPLOYMENT_ID");
  try {
    Deno.env.delete("ENVIRONMENT");
    Deno.env.delete("EXTERNAL_PATIENT_TEXT_ENABLED");
    Deno.env.delete("DENO_DEPLOYMENT_ID");
    _resetConfigForTest();
    const cfg = getConfig();
    assertEquals(cfg.environment, "production");
    assertEquals(cfg.externalPatientTextEnabled, false);
  } finally {
    _resetConfigForTest();
    if (prevEnv !== undefined) Deno.env.set("ENVIRONMENT", prevEnv);
    else Deno.env.delete("ENVIRONMENT");
    if (prevExternal !== undefined) Deno.env.set("EXTERNAL_PATIENT_TEXT_ENABLED", prevExternal);
    else Deno.env.delete("EXTERNAL_PATIENT_TEXT_ENABLED");
    if (prevDeploy !== undefined) Deno.env.set("DENO_DEPLOYMENT_ID", prevDeploy);
    else Deno.env.delete("DENO_DEPLOYMENT_ID");
  }
});
