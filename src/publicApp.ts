import express, { type RequestHandler } from "express";
import type { Pool } from "pg";
import { createApp } from "./app.js";
import type { ImageStorage } from "./modules/productImages/storage.js";

const paths = new Set(["/api/categories", "/api/products/catalog", "/api/products/search"]);
const ORDER_ID = "[0-9a-fA-F-]{36}";
const orderRoutes: { pattern: RegExp; methods: string[] }[] = [
  { pattern: /^\/api\/(pickup-points|delivery-zones)$/, methods: ["GET", "HEAD"] },
  { pattern: /^\/api\/cart$/, methods: ["GET", "HEAD", "PUT"] },
  { pattern: /^\/api\/(orders|guest\/orders)$/, methods: ["GET", "HEAD", "POST"] },
  { pattern: new RegExp(`^/api/(orders|guest/orders)/${ORDER_ID}$`), methods: ["GET", "HEAD"] },
  { pattern: /^\/api\/prescriptions$/, methods: ["POST"] },
];

export function createPublicCatalogApp(pool: Pool, options: {
  allowedOrigin: string;
  verifyReader: () => Promise<void>;
  imagesBaseUrl?: string;
  /** Turns on the orders module (cart, checkout, guest orders, prescriptions) behind the same boundary. */
  orders?: { accessTokenSecret: string; prescriptionStorage?: ImageStorage };
  metrics?: RequestHandler;
}) {
  const origin = new URL(options.allowedOrigin);
  if (origin.protocol !== "https:" || origin.origin !== options.allowedOrigin) {
    throw new Error("Invalid BOTICAYA_WEB_ORIGIN");
  }
  const app = express();
  app.disable("x-powered-by");
  if (options.metrics) app.use(options.metrics);
  let readiness: Promise<void> | undefined;
  app.use(async (request, response, next) => {
    response.set({
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    response.vary("Origin");
    if (request.originalUrl.length > 2048) {
      response.status(414).json({ error: "uri_too_long" }); return;
    }
    const orderRoute = options.orders ? orderRoutes.find(route => route.pattern.test(request.path)) : undefined;
    if (!paths.has(request.path) && request.path !== "/healthz" && !orderRoute) {
      response.status(404).json({ error: "not_found" }); return;
    }
    const methods = orderRoute?.methods ?? ["GET", "HEAD"];
    const requestOrigin = request.get("Origin");
    if (requestOrigin && requestOrigin !== options.allowedOrigin) {
      response.status(403).json({ error: "origin_not_allowed" }); return;
    }
    if (requestOrigin) response.set("Access-Control-Allow-Origin", options.allowedOrigin);
    const allowed = [...methods, "OPTIONS"].join(", ");
    response.set("Allow", allowed);
    if (request.method === "OPTIONS") {
      response.set("Access-Control-Allow-Methods", allowed);
      response.sendStatus(204); return;
    }
    if (!methods.includes(request.method)) {
      response.status(405).json({ error: "method_not_allowed" }); return;
    }
    if (request.path === "/healthz") {
      response.json({ status: "ok", mode: options.orders ? "demo-orders" : "demo-read-only" }); return;
    }
    try {
      readiness ??= options.verifyReader().catch((error: unknown) => {
        readiness = undefined;
        throw error;
      });
      await readiness;
      next();
    } catch {
      response.status(503).json({ error: "service_unavailable", message: "Servicio temporalmente no disponible." });
    }
  });
  app.use(createApp(pool, {
    ordersEnabled: Boolean(options.orders),
    accessTokenSecret: options.orders?.accessTokenSecret,
    prescriptionStorage: options.orders?.prescriptionStorage,
    imagesBaseUrl: options.imagesBaseUrl,
  }));
  return app;
}
