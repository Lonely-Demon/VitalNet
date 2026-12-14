import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Hono } from "hono";
import type { AppEnv } from "../_shared/types.ts";
import { observeHttp, renderHttpMetrics } from "../_shared/httpMetrics.ts";

Deno.test("HTTP metrics aggregate path templates and never emit raw URLs", async () => {
  const app = new Hono<AppEnv>();
  app.use("*", observeHttp);
  app.get("/api/items/:id", (c) => c.text("ok"));
  app.get("/api/rejected", (c) => c.text("denied", 403));
  await app.request("/api/items/private-id?secret=value");
  await app.request("/api/items/another-id");
  await app.request("/unknown/private-path");
  assertEquals((await app.request("/api/rejected")).status, 403);
  const text = renderHttpMetrics();
  assertStringIncludes(text, 'vitalnet_http_requests_total{method="GET",route="/api/items/:id",status="200"} 2');
  assertStringIncludes(
    text,
    'vitalnet_http_request_duration_seconds_bucket{method="GET",route="/api/items/:id",le="+Inf"} 2',
  );
  assertStringIncludes(text, 'vitalnet_http_requests_total{method="GET",route="/api/rejected",status="403"} 1');
  assertStringIncludes(text, 'status="404"');
  assert(!/private|secret|another-id/.test(text));
});
