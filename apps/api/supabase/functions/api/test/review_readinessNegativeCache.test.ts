// Review regression test for PR192's readiness gate.
//
// Expected behaviour: a failed edge_contract_ready() probe must be cached for
// a short negative TTL so an unavailable database does not add a fresh 5s RPC
// to every inbound request. Two consecutive requests should make one probe,
// not two.

import { assertEquals } from "@std/assert";
import app from "../app.ts";
import { _setConfigForTest } from "../_shared/config.ts";
import { _resetReadinessForTest } from "../_shared/readiness.ts";

Deno.test("readiness gate should negative-cache a failed contract probe", async () => {
  _resetReadinessForTest();
  _setConfigForTest({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: "secret",
    supabaseServiceRoleKey: "service",
    environment: "staging",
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

  const original = globalThis.fetch;
  let checks = 0;
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/rpc/edge_contract_ready")) {
      checks++;
      return Promise.resolve(Response.json(false));
    }
    if (url.pathname.endsWith("/rpc/fn_rate_limit")) return Promise.resolve(Response.json(true));
    return Promise.resolve(Response.json({}));
  };

  try {
    const first = await app.fetch(new Request("https://example.supabase.co/api/health"));
    const second = await app.fetch(new Request("https://example.supabase.co/api/health"));
    assertEquals(first.status, 503);
    assertEquals(second.status, 503);
    // A short negative cache must collapse the repeated probe.
    assertEquals(checks, 1);
  } finally {
    globalThis.fetch = original;
    _resetReadinessForTest();
  }
});
