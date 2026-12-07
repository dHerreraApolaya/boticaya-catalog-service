import express, { type ErrorRequestHandler } from "express";
import { parseProductSearch } from "./products/productSearch.schema.js";
import { createProductSearch } from "./products/productSearch.service.js";
import { createPgProductSearchRepository } from "./products/productSearch.repository.js";
import { parseProductCatalog } from "./products/productCatalog.schema.js";
import { createPgProductCatalogRepository } from "./products/productCatalog.repository.js";
import type { Pool } from "pg";
import { getInventory, getProducts } from "./products/product.repository.js";
import type { ImageStorage } from "./modules/productImages/storage.js";
import { createOrdersRouter, orderErrorResponse } from "./modules/orders/orders.router.js";
import { createProductImagesRouter } from "./modules/productImages/productImages.router.js";
import type { ProductImagesService } from "./modules/productImages/productImages.service.js";
import { PRODUCT_IMAGES_BUCKET, categoryImagePath, publicImageUrl } from "./modules/productImages/storage.js";

export function createApp(
  pool: Pool,
  options: {
    ordersEnabled?: boolean;
    accessTokenSecret?: string;
    /** Public Supabase project URL; product images are served from its public bucket. */
    imagesBaseUrl?: string;
    imageAdmin?: ProductImagesService;
    /** Private bucket for prescription photos; without it prescription orders cannot be placed. */
    prescriptionStorage?: ImageStorage;
  } = {},
) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  const searchProducts = createProductSearch(
    createPgProductSearchRepository(pool),
  );
  const catalog = createPgProductCatalogRepository(pool);
  // Products without their own photo get their category's reference photo (flagged so
  // the UI can label it); the client shows its icon if that file does not exist yet.
  const withImageUrls = <
    T extends { categorySlug?: string; image: { bucket: string; storagePath: string } | null },
  >(items: T[]) =>
    items.map((item) => {
      const base = options.imagesBaseUrl;
      if (!base) return item;
      if (item.image)
        return { ...item, image: { ...item.image, url: publicImageUrl(base, item.image.bucket, item.image.storagePath) } };
      if (!item.categorySlug || !/^[a-z0-9-]{1,100}$/.test(item.categorySlug)) return item;
      const storagePath = categoryImagePath(item.categorySlug);
      return {
        ...item,
        image: {
          bucket: PRODUCT_IMAGES_BUCKET, storagePath, altText: "", reference: true,
          url: publicImageUrl(base, PRODUCT_IMAGES_BUCKET, storagePath),
        },
      };
    });
  app.get("/api/categories", async (_request, response) => {
    response.json(await catalog.categories());
  });
  app.get("/api/products/catalog", async (request, response) => {
    const search = parseProductCatalog(request.query);
    if (!search.success) {
      response.status(400).json({ error: "invalid_search",message: "Revisa los parámetros de búsqueda." });
      return;
    }
    const page = await catalog.find(search.data);
    response.json({ ...page, items: withImageUrls(page.items) });
  });
  app.get("/api/products/search", async (request, response) => {
    const search = parseProductSearch(request.query);
    if (!search.success) {
      response
        .status(400)
        .json({
          error: "invalid_search",
          message: "Revisa los parámetros de búsqueda.",
        });
      return;
    }
    const result = await searchProducts(search.data);
    response.json({ ...result, items: withImageUrls(result.items) });
  });

  app.get("/api/products", async (_request, response) => {
    response.json(await getProducts(pool));
  });
  app.get("/api/inventory", async (_request, response) => {
    response.json(await getInventory(pool));
  });
  if (options.ordersEnabled) {
    if (!options.accessTokenSecret) throw new Error("Orders require an access token secret");
    app.use(
      createOrdersRouter(pool, {
        accessTokenSecret: options.accessTokenSecret,
        imagesBaseUrl: options.imagesBaseUrl,
        prescriptionStorage: options.prescriptionStorage,
      }),
    );
  }

  if (options.imageAdmin) {
    if (!options.accessTokenSecret) throw new Error("Image admin requires an access token secret");
    app.use(createProductImagesRouter(options.imageAdmin, { accessTokenSecret: options.accessTokenSecret }));
  }

  app.use((_request, response) => {
    response
      .status(404)
      .json({ error: "not_found", message: "Ruta no encontrada." });
  });
  const handleError: ErrorRequestHandler = (
    error: unknown,
    _request,
    response,
    _next,
  ) => {
    const orderError = orderErrorResponse(error);
    if (orderError) {
      response.status(orderError.status).json(orderError.body);
      return;
    }
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? error.status
        : null;
    if (status === 400 || status === 413 || status === 415) {
      response
        .status(status)
        .json({
          error: "invalid_body",
          message: "El cuerpo de la solicitud no es válido.",
        });
      return;
    }
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown";
    console.error("API database operation failed", { code });
    response
      .status(503)
      .json({
        error: "service_unavailable",
        message: "Servicio temporalmente no disponible.",
      });
  };
  app.use(handleError);
  return app;
}
