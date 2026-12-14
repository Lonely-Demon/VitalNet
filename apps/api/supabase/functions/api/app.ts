import { Hono } from "hono";
import { cors } from "hono/cors";
import { allowedOrigins, getConfig } from "./_shared/config.ts";
import { correlationId } from "./_shared/correlationId.ts";
import { securityHeaders } from "./_shared/securityHeaders.ts";
import { csrfAndDeviceGuard } from "./_shared/csrfDeviceGuard.ts";
import { requireEdgeContract } from "./_shared/readiness.ts";
import { observeHttp } from "./_shared/httpMetrics.ts";
import { HttpError } from "./_shared/database.ts";
import { health } from "./routes/health.ts";
import { outbreak } from "./routes/outbreak.ts";
import { supervisor } from "./routes/supervisor.ts";
import { referral } from "./routes/referral.ts";
import { metrics } from "./routes/metrics.ts";
import { protocol } from "./routes/protocol.ts";
import { analytics } from "./routes/analytics.ts";
import { cases } from "./routes/cases.ts";
import { security } from "./routes/security.ts";
import { dsr } from "./routes/dsr.ts";
import { admin } from "./routes/admin.ts";
import { push } from "./routes/push.ts";
import { voice } from "./routes/voice.ts";
import type { AppEnv } from "./_shared/types.ts";

const app = new Hono<AppEnv>();

app.use("*", observeHttp);
app.use(
  "*",
  cors({
    origin: (origin) => {
      const allowed = allowedOrigins(getConfig());
      // Only ever reflect an explicitly allow-listed origin. On any mismatch
      // return "" so no Access-Control-Allow-Origin is granted — never
      // default to allowed[0], which both reflected the wrong origin on a
      // mismatch and, if allowedOrigins() ever resolved empty in a
      // misconfigured env, handed every caller an empty ACAO. Matches the
      // Python original, which omits the header on a non-match.
      return origin && allowed.includes(origin) ? origin : "";
    },
    credentials: true,
    exposeHeaders: ["Retry-After", "X-Request-ID"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Authorization",
      "Content-Type",
      "X-CSRF-Token",
      "X-Device-Id",
      "X-Request-ID",
      "X-Event-Id",
      "X-Internal-Scheduler-Token",
    ],
  }),
);

app.use("*", securityHeaders);
app.use("*", correlationId);
app.use("*", csrfAndDeviceGuard);
app.use("*", requireEdgeContract);

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ detail: err.message }, err.status as 400 | 401 | 403 | 404 | 429 | 500);
  }
  console.error("Unhandled server error", c.get("correlationId"));
  return c.json({ detail: "Internal Server Error" }, 500);
});

app.notFound((c) => c.json({ detail: "Not Found" }, 404));

app.route("/", health);
app.route("/", outbreak);
app.route("/", supervisor);
app.route("/", referral);
app.route("/", metrics);
app.route("/", protocol);
app.route("/", analytics);

app.route("/", cases);
app.route("/", security);
app.route("/", dsr);
app.route("/", admin);
app.route("/", push);
app.route("/", voice);

export default app;
