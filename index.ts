import express from "express";
import { attachDatabasePool, waitUntil } from "@vercel/functions";
import { readConfig } from "./src/config.js";
import { createPool } from "./src/database/pool.js";
import { verifyCatalogReader } from "./src/database/readerCheck.js";
import { createPublicCatalogApp } from "./src/publicApp.js";
import { createBetterStackSink, createRequestMetrics } from "./src/observability/requestMetrics.js";
import { createBetterStackTracing } from "./src/observability/tracing.js";
import { createSupabaseImageStorage } from "./src/modules/productImages/storage.js";

const config = readConfig(process.env);
if (!config.BOTICAYA_DB_SSL || config.BOTICAYA_IMAGE_ADMIN_ENABLED) {
  throw new Error("Public deployment requires TLS and disabled image admin");
}
const pool = createPool(config, { serverless: true });
pool.on("error", () => console.error("Catalog database connection failed"));
attachDatabasePool(pool);
const tracing = createBetterStackTracing({
  ingestUrl: config.BETTERSTACK_INGEST_URL,
  sourceToken: config.BETTERSTACK_SOURCE_TOKEN,
  defer: waitUntil,
});
const requestMetrics = createRequestMetrics(createBetterStackSink({
  ingestUrl: config.BETTERSTACK_INGEST_URL,
  sourceToken: config.BETTERSTACK_SOURCE_TOKEN,
  defer: waitUntil,
}));
const database = tracing ? tracing.tracePool(pool) : pool;
const app = express();
app.disable("x-powered-by");
// Vercel sets X-Forwarded-For to the real client address, which the order rate limits key on.
app.set("trust proxy", true);
app.use(createPublicCatalogApp(database, {
  allowedOrigin: process.env.BOTICAYA_WEB_ORIGIN ?? "",
  verifyReader: () => verifyCatalogReader(pool),
  imagesBaseUrl: config.SUPABASE_URL,
  metrics: tracing
    ? (request, response, next) => tracing.middleware(request, response, () => requestMetrics(request, response, next))
    : requestMetrics,
  orders: config.BOTICAYA_ORDERS_ENABLED
    ? {
        accessTokenSecret: config.BOTICAYA_ACCESS_TOKEN_SECRET!,
        prescriptionStorage:
          config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY
            ? createSupabaseImageStorage({
                url: config.SUPABASE_URL,
                serviceKey: config.SUPABASE_SERVICE_ROLE_KEY,
                bucket: "prescriptions",
              })
            : undefined,
      }
    : undefined,
}));
export default app;
