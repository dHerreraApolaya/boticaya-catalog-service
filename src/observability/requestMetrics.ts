import type { RequestHandler } from "express";

export type Journey = "search" | "checkout" | "account" | "other";

export interface RequestMetric {
  dt: string;
  event: "http_request";
  service: "catalog";
  journey: Journey;
  route: string;
  method: string;
  status: number;
  duration_ms: number;
  region?: string;
}

const ROUTES: { pattern: RegExp; route: string; journey: Journey }[] = [
  { pattern: /^\/api\/products\/search$/, route: "/api/products/search", journey: "search" },
  { pattern: /^\/api\/products\/catalog$/, route: "/api/products/catalog", journey: "search" },
  { pattern: /^\/api\/categories$/, route: "/api/categories", journey: "search" },
  { pattern: /^\/api\/cart$/, route: "/api/cart", journey: "checkout" },
  { pattern: /^\/api\/pickup-points$/, route: "/api/pickup-points", journey: "checkout" },
  { pattern: /^\/api\/delivery-zones$/, route: "/api/delivery-zones", journey: "checkout" },
  { pattern: /^\/api\/prescriptions$/, route: "/api/prescriptions", journey: "checkout" },
  { pattern: /^\/api\/orders$/, route: "/api/orders", journey: "checkout" },
  { pattern: /^\/api\/guest\/orders$/, route: "/api/guest/orders", journey: "checkout" },
  { pattern: /^\/api\/orders\/[^/]+$/, route: "/api/orders/:id", journey: "account" },
  { pattern: /^\/api\/guest\/orders\/[^/]+$/, route: "/api/guest/orders/:id", journey: "account" },
];

/** Route template only: ids, query strings and bodies never reach the metric. */
export const classifyRoute = (path: string) =>
  ROUTES.find((entry) => entry.pattern.test(path)) ?? { route: "other", journey: "other" as const };

export function createRequestMetrics(
  sink: (metric: RequestMetric) => void,
  now: () => number = () => performance.now(),
  region = process.env.VERCEL_REGION,
): RequestHandler {
  return (request, response, next) => {
    const started = now();
    response.once("finish", () => {
      const { route, journey } = classifyRoute(request.path);
      if (route === "other") return;
      sink({
        dt: new Date().toISOString(),
        event: "http_request",
        service: "catalog",
        journey,
        route,
        method: request.method,
        status: response.statusCode,
        duration_ms: Math.round((now() - started) * 10) / 10,
        ...(region ? { region } : {}),
      });
    });
    next();
  };
}

/**
 * Sends each metric to a Better Stack HTTP source and always writes it to stdout as JSON,
 * so it is visible in Vercel logs too. Delivery failures never affect the request.
 */
export function createBetterStackSink(options: {
  ingestUrl?: string;
  sourceToken?: string;
  fetcher?: typeof fetch;
  defer?: (work: Promise<unknown>) => void;
  log?: (line: string) => void;
}) {
  const { ingestUrl, sourceToken, fetcher = fetch, defer = () => undefined, log = console.log } = options;
  return (metric: RequestMetric) => {
    log(JSON.stringify(metric));
    if (!ingestUrl || !sourceToken) return;
    defer(
      fetcher(ingestUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sourceToken}` },
        body: JSON.stringify(metric),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined),
    );
  };
}
