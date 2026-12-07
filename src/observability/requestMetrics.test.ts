import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyRoute, createBetterStackSink, createRequestMetrics, type RequestMetric } from "./requestMetrics.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

const serve = async (sink: (metric: RequestMetric) => void) => {
  let time = 100;
  const app = express();
  app.use(createRequestMetrics(sink, () => (time += 12.34), "gru1"));
  app.get("/api/products/search", (_request, response) => void response.json([]));
  app.post("/api/guest/orders", (_request, response) => void response.status(422).json({}));
  app.get("/healthz", (_request, response) => void response.json({}));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe("request metrics", () => {
  it("classifies routes into journeys without ids", () => {
    expect(classifyRoute("/api/products/catalog")).toMatchObject({ journey: "search" });
    expect(classifyRoute("/api/guest/orders")).toMatchObject({ journey: "checkout" });
    expect(classifyRoute("/api/orders/0d7a1c55-3b2e-4f61-9a8c-5e4d3c2b1a00")).toMatchObject({
      route: "/api/orders/:id",
      journey: "account",
    });
    expect(classifyRoute("/healthz")).toMatchObject({ route: "other" });
  });

  it("records method, status, route template and duration once the response finishes", async () => {
    const sink = vi.fn();
    const base = await serve(sink);
    await fetch(`${base}/api/products/search?q=secret-term`);
    await fetch(`${base}/api/guest/orders`, { method: "POST" });
    await fetch(`${base}/healthz`);
    await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(2));
    expect(sink.mock.calls[0]![0]).toMatchObject({
      event: "http_request", service: "catalog", journey: "search", route: "/api/products/search",
      method: "GET", status: 200, duration_ms: 12.3, region: "gru1",
    });
    expect(JSON.stringify(sink.mock.calls)).not.toContain("secret-term");
    expect(sink.mock.calls[1]![0]).toMatchObject({ journey: "checkout", method: "POST", status: 422 });
  });
});

describe("Better Stack sink", () => {
  const metric = { event: "http_request", route: "/api/cart" } as RequestMetric;

  it("only logs to stdout when no source is configured", () => {
    const log = vi.fn();
    const fetcher = vi.fn();
    createBetterStackSink({ log, fetcher: fetcher as unknown as typeof fetch })(metric);
    expect(log).toHaveBeenCalledWith(JSON.stringify(metric));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("posts to the source in the background and swallows delivery errors", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("network down");
    });
    const deferred: Promise<unknown>[] = [];
    createBetterStackSink({
      ingestUrl: "https://in.example.test",
      sourceToken: "token_123456",
      fetcher: fetcher as unknown as typeof fetch,
      defer: (work) => deferred.push(work),
      log: () => undefined,
    })(metric);
    await expect(deferred[0]).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith(
      "https://in.example.test",
      expect.objectContaining({ method: "POST", headers: expect.objectContaining({ Authorization: "Bearer token_123456" }) }),
    );
  });
});
