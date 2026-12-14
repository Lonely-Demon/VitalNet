import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { performStagingSmoke, stagingHealthEndpoint } from "./staging_smoke.ts";

Deno.test("staging smoke URL is pinned to exact HTTPS project and gateway route", () => {
  assertEquals(
    stagingHealthEndpoint("https://stage123.supabase.co", "stage123").href,
    "https://stage123.supabase.co/functions/v1/api/api/health",
  );
  for (
    const bad of [
      "http://stage123.supabase.co",
      "https://stage123.supabase.co:443",
      "https://user:pass@stage123.supabase.co",
      "https://stage123.supabase.co.attacker.invalid",
      "https://other.supabase.co",
    ]
  ) {
    assertThrows(() => stagingHealthEndpoint(bad, "stage123"), Error);
  }
});

Deno.test("staging smoke accepts authenticated diagnostics and sends no write method", async () => {
  let captured: RequestInit | undefined;
  await performStagingSmoke(
    stagingHealthEndpoint("https://stage123.supabase.co", "stage123"),
    "synthetic-token",
    (_input, init) => {
      captured = init;
      return Promise.resolve(
        Response.json({ status: "ok", database: "connected", triage: "clinical-core hybrid" }),
      );
    },
  );
  assertEquals(captured?.method, "GET");
  assertEquals(captured?.redirect, "error");
  assertEquals((captured?.headers as Record<string, string>).Authorization, "Bearer synthetic-token");
});

Deno.test("staging smoke rejects fallback and unhealthy health responses", async () => {
  await assertRejects(
    () =>
      performStagingSmoke(
        new URL("https://stage123.supabase.co/functions/v1/api/api/health"),
        "token",
        () => Promise.resolve(Response.json({ status: "ok" })),
      ),
    Error,
    "Authenticated diagnostics",
  );
  await assertRejects(
    () =>
      performStagingSmoke(
        new URL("https://stage123.supabase.co/functions/v1/api/api/health"),
        "token",
        () => Promise.resolve(new Response("", { status: 302 })),
      ),
    Error,
    "HTTP 302",
  );
});
