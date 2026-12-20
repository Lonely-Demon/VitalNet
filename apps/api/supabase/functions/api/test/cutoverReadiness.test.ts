import { assertEquals } from "@std/assert";
import app from "../app.ts";
import { stripFunctionPrefix } from "../_shared/functionPrefix.ts";
import { _resetReadinessForTest } from "../_shared/readiness.ts";

Deno.test("gateway preflight and anonymous health exercise the Edge contract", async () => {
  _resetReadinessForTest();
  Deno.env.set("SUPABASE_URL", "https://example.supabase.co");
  Deno.env.set("SUPABASE_ANON_KEY", "synthetic");
  Deno.env.set("ENVIRONMENT", "staging");
  Deno.env.set("FRONTEND_URL", "https://frontend.example");
  const original = globalThis.fetch;
  let ready = false;
  let checks = 0;
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    let result: unknown;
    switch (url.pathname) {
      case "/rest/v1/rpc/edge_contract_ready":
        checks++;
        result = ready;
        break;
      case "/rest/v1/rpc/fn_rate_limit":
        result = true;
        break;
      case "/rest/v1/facilities":
        result = [{ id: "synthetic" }];
        break;
      default:
        throw new Error("Unexpected test fixture request");
    }
    return Promise.resolve(Response.json(result));
  };
  try {
    const submit = "https://example.supabase.co/api/api/submit";
    const preflight = await app.fetch(stripFunctionPrefix(
      new Request(submit, {
        method: "OPTIONS",
        headers: {
          Origin: "https://frontend.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Authorization,X-Event-Id,X-CSRF-Token,X-Device-Id",
        },
      }),
    ));
    assertEquals(preflight.status, 204);
    assertEquals(preflight.headers.get("Access-Control-Allow-Origin"), "https://frontend.example");
    assertEquals(preflight.headers.get("Access-Control-Allow-Headers")?.toLowerCase().includes("x-event-id"), true);
    assertEquals(checks, 0);
    const health = () => app.fetch(stripFunctionPrefix(new Request("https://example.supabase.co/api/api/health")));
    assertEquals((await health()).status, 503);
    _resetReadinessForTest();
    ready = true;
    assertEquals((await health()).status, 200);
    assertEquals((await health()).status, 200);
    assertEquals(checks, 2);
    const protectedResponse = await app.fetch(stripFunctionPrefix(new Request(submit, { method: "POST" })));
    assertEquals(protectedResponse.status, 401);
  } finally {
    _resetReadinessForTest();
    globalThis.fetch = original;
    for (const name of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "ENVIRONMENT", "FRONTEND_URL"]) Deno.env.delete(name);
  }
});
