import { context, SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import type { RequestHandler } from "express";
import type { Pool, PoolClient } from "pg";
import { classifyRoute } from "./requestMetrics.js";

export interface Tracing {
  middleware: RequestHandler;
  tracePool: (pool: Pool) => Pool;
  flush: () => Promise<void>;
}

const TRACED = Symbol("traced");

/** SQL text only (the API always uses $n parameters), collapsed and capped. Values never reach a span. */
export const sanitizeStatement = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 500);

const operationOf = (sql: string) => sql.trim().split(/\s+/, 1)[0]!.toUpperCase();

type QueryFn = (...args: unknown[]) => unknown;

function wrapQuery(tracer: Tracer, original: QueryFn, self: unknown): QueryFn {
  return (...args: unknown[]) => {
    const first = args[0];
    const sql = typeof first === "string" ? first : (first as { text?: string } | undefined)?.text;
    if (!sql || typeof args[args.length - 1] === "function") return original.apply(self, args);
    const span = tracer.startSpan(`db ${operationOf(sql)}`, {
      kind: SpanKind.CLIENT,
      attributes: {
        "db.system.name": "postgresql",
        "db.operation.name": operationOf(sql),
        "db.query.text": sanitizeStatement(sql),
      },
    });
    const result = original.apply(self, args) as Promise<{ rowCount?: number | null }>;
    return result.then(
      (value) => {
        if (typeof value?.rowCount === "number") span.setAttribute("db.response.returned_rows", value.rowCount);
        span.end();
        return value;
      },
      (error: unknown) => {
        // Only the error class and Postgres code: messages can contain data.
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute("error.type", (error as { code?: string })?.code ?? (error as Error)?.name ?? "error");
        span.end();
        throw error;
      },
    );
  };
}

export function createTracing(options: {
  exporter: SpanExporter;
  defer?: (work: Promise<unknown>) => void;
  region?: string;
}): Tracing {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": "boticaya-catalog",
      ...(options.region ? { "cloud.region": options.region } : {}),
    }),
    spanProcessors: [new BatchSpanProcessor({ exporter: options.exporter, scheduledDelayMillis: 1000 })],
  });
  const tracer = provider.getTracer("boticaya-catalog");
  const defer = options.defer ?? (() => undefined);

  const middleware: RequestHandler = (request, response, next) => {
    const { route, journey } = classifyRoute(request.path);
    if (route === "other") return next();
    const span = tracer.startSpan(`${request.method} ${route}`, {
      kind: SpanKind.SERVER,
      attributes: { "http.request.method": request.method, "http.route": route, "app.journey": journey },
    });
    response.once("finish", () => {
      span.setAttribute("http.response.status_code", response.statusCode);
      if (response.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      defer(provider.forceFlush().catch(() => undefined));
    });
    context.with(trace.setSpan(context.active(), span), next);
  };

  const traceClient = (client: PoolClient) => {
    const marked = client as PoolClient & { [TRACED]?: boolean };
    if (!marked[TRACED]) {
      client.query = wrapQuery(tracer, client.query as QueryFn, client) as PoolClient["query"];
      marked[TRACED] = true;
    }
    return client;
  };

  const tracePool = (pool: Pool) =>
    new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "query") return wrapQuery(tracer, target.query as QueryFn, target);
        if (property === "connect") {
          return (...args: unknown[]) => {
            if (typeof args[0] === "function") return (target.connect as QueryFn).apply(target, args);
            return target.connect().then(traceClient);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  return { middleware, tracePool, flush: () => provider.forceFlush() };
}

/** Better Stack accepts OTLP/HTTP traces on the same ingesting host and token as the logs source. */
export function createBetterStackTracing(options: {
  ingestUrl?: string;
  sourceToken?: string;
  defer?: (work: Promise<unknown>) => void;
}): Tracing | null {
  if (!options.ingestUrl || !options.sourceToken) return null;
  return createTracing({
    exporter: new OTLPTraceExporter({
      url: new URL("/v1/traces", options.ingestUrl).toString(),
      headers: { Authorization: `Bearer ${options.sourceToken}` },
      timeoutMillis: 2000,
    }),
    defer: options.defer,
    region: process.env.VERCEL_REGION,
  });
}
