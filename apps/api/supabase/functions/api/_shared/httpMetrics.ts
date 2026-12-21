// Isolate-local observations. Workers recycle independently, so a single
// scrape cannot represent fleet-wide traffic. Use gateway telemetry for SLOs.
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./types.ts";
import { formatLabels, renderCounter } from "./prometheus.ts";

const bounds = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, Infinity];
const methods = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
interface Series {
  labels: { method: string; route: string };
  statuses: Map<number, number>;
  buckets: number[];
  sum: number;
}

const observations = new Map<string, Series>();

export const observeHttp: MiddlewareHandler<AppEnv> = async (c, next) => {
  const start = performance.now();
  try {
    await next();
  } finally {
    const duration = (performance.now() - start) / 1000;
    // Only use registered Hono templates. Raw paths, query strings and
    // arbitrary HTTP verbs would expose identifiers and unbound cardinality.
    const route = c.req.matchedRoutes.at(-1)?.path ?? "*";
    const method = methods.has(c.req.method) ? c.req.method : "OTHER";
    const key = method + " " + route;
    let series = observations.get(key);
    if (!series) {
      series = { labels: { method, route }, statuses: new Map(), buckets: bounds.map(() => 0), sum: 0 };
      observations.set(key, series);
    }
    const status = c.finalized ? c.res.status : 500;
    series.statuses.set(status, (series.statuses.get(status) ?? 0) + 1);
    series.sum += duration;
    for (const [index, upper] of bounds.entries()) {
      if (duration <= upper) series.buckets[index]!++;
    }
  }
};

export function renderHttpMetrics(): string {
  const name = "vitalnet_http_request_duration_seconds";
  const histogram = [`# HELP ${name} HTTP request latency in seconds`, `# TYPE ${name} histogram`];
  const requests = [];
  for (const { labels, buckets, statuses, sum } of observations.values()) {
    for (const [status, value] of statuses) {
      requests.push({ labels: { ...labels, status: String(status) }, value });
    }
    for (const [index, upper] of bounds.entries()) {
      const le = upper === Infinity ? "+Inf" : String(upper);
      histogram.push(`${name}_bucket${formatLabels({ ...labels, le })} ${buckets[index]}`);
    }
    histogram.push(
      `${name}_sum${formatLabels(labels)} ${sum}`,
      `${name}_count${formatLabels(labels)} ${buckets.at(-1)}`,
    );
  }
  return renderCounter("vitalnet_http_requests_total", "Total HTTP requests", requests) + histogram.join("\n") + "\n";
}
