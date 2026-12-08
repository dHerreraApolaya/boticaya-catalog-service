import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import express from "express";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBetterStackTracing, createTracing, sanitizeStatement } from "./tracing.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

const fakePool = () => {
  const rawQuery = vi.fn(async () => ({ rowCount: 1, rows: [] }));
  const client = { query: rawQuery, release: vi.fn() };
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("fail")) throw Object.assign(new Error("secret value leaked"), { code: "23505" });
      return { rowCount: 2, rows: [] };
    }),
    connect: vi.fn(async () => client),
    totalCount: 3,
  };
  return { pool: pool as unknown as Pool, rawQuery };
};

const serve = async (app: express.Express) => {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe("tracing", () => {
  it("creates a server span per known route with database child spans, without query values", async () => {
    const exporter = new InMemorySpanExporter();
    const deferred: Promise<unknown>[] = [];
    const tracing = createTracing({ exporter, defer: (work) => deferred.push(work) });
    const { pool } = fakePool();
    const traced = tracing.tracePool(pool);
    const app = express();
    app.use(tracing.middleware);
    app.get("/api/products/search", async (_request, response) => {
      await traced.query("SELECT  id\n FROM products WHERE name ILIKE $1", ["%ibuprofeno%"]);
      response.json([]);
    });
    app.get("/healthz", (_request, response) => void response.json({}));
    const base = await serve(app);

    await fetch(`${base}/api/products/search?q=ibuprofeno`);
    await fetch(`${base}/healthz`);
    await vi.waitFor(() => expect(deferred.length).toBe(1));
    await Promise.all(deferred);

    const spans = exporter.getFinishedSpans();
    const server = spans.find((span) => span.name === "GET /api/products/search")!;
    const db = spans.find((span) => span.name === "db SELECT")!;
    expect(server.attributes).toMatchObject({ "http.route": "/api/products/search", "http.response.status_code": 200, "app.journey": "search" });
    expect(db.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(db.attributes["db.query.text"]).toBe("SELECT id FROM products WHERE name ILIKE $1");
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("ibuprofeno");
    expect(spans).toHaveLength(2);
  });

  it("records only the error code of a failing query and traces transaction clients", async () => {
    const exporter = new InMemorySpanExporter();
    const tracing = createTracing({ exporter });
    const { pool, rawQuery } = fakePool();
    const traced = tracing.tracePool(pool);
    await expect(traced.query("SELECT fail")).rejects.toThrow();
    const connected = await traced.connect();
    await connected.query("BEGIN");
    expect(traced.totalCount).toBe(3);
    expect(rawQuery).toHaveBeenCalledWith("BEGIN");
    await tracing.flush();
    const spans = exporter.getFinishedSpans();
    const failed = spans.find((span) => span.attributes["db.query.text"] === "SELECT fail")!;
    expect(failed.attributes["error.type"]).toBe("23505");
    expect(JSON.stringify([failed.attributes, failed.events, failed.status])).not.toContain("secret value");
    expect(spans.some((span) => span.name === "db BEGIN")).toBe(true);
  });

  it("is disabled without Better Stack settings and caps long statements", () => {
    expect(createBetterStackTracing({})).toBeNull();
    expect(createBetterStackTracing({ ingestUrl: "https://in.example.test", sourceToken: "token_123456" })).not.toBeNull();
    expect(sanitizeStatement("x".repeat(900))).toHaveLength(500);
  });
});
