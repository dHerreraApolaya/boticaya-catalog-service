import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { InvalidImage, processProductImage } from '../productImages/imageProcessor.js';
import type { ImageStorage } from '../productImages/storage.js';
import type { Pool } from 'pg';
import { verifyAccessToken, type Customer } from './accessToken.js';
import { createOrdersRepository, OrderError, type CartLine, type OrderErrorCode } from './orders.repository.js';
import { createHash } from 'node:crypto';
import {
  cartSchema,
  checkoutSchema,
  guestCheckoutSchema,
  guestTokenSchema,
  idempotencyKeySchema,
  orderIdSchema,
  PRESCRIPTION_CONSENT_VERSION,
  prescriptionTokenSchema,
} from './orders.schema.js';

const PRESCRIPTION_MAX_INPUT_BYTES = 10 * 1024 * 1024;
const PRESCRIPTION_MESSAGES: Record<InvalidImage['reason'], string> = {
  too_large: 'La foto de la receta supera los 10 MB.',
  unsupported_type: 'Sube una foto de la receta en JPG, PNG o WebP.',
  corrupt: 'No pudimos leer la foto. Prueba con otra.',
};

/** Fixed-window limiter per client address for unauthenticated order creation. */
export function createRateLimiter(limit: number, windowMs: number, now: () => number = Date.now, maxKeys = 10_000) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (key: string): number | null => {
    const time = now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= time) {
      if (hits.size >= maxKeys) for (const [k, v] of hits) if (v.resetAt <= time) hits.delete(k);
      if (hits.size >= maxKeys) hits.delete(hits.keys().next().value!);
      hits.set(key, { count: 1, resetAt: time + windowMs });
      return null;
    }
    entry.count += 1;
    return entry.count > limit ? Math.ceil((entry.resetAt - time) / 1000) : null;
  };
}

const MESSAGES: Record<OrderErrorCode, string> = {
  empty_cart: 'Tu carrito está vacío.',
  unknown_product: 'Uno de los productos ya no está disponible.',
  prescription_required: 'Sube la receta médica para los productos que la requieren.',
  prescription_invalid: 'La receta que subiste ya no es válida. Súbela de nuevo.',
  insufficient_stock: 'No hay stock suficiente para uno de los productos.',
  pickup_point_unavailable: 'El local de recojo elegido no está disponible.',
  delivery_zone_unavailable: 'Por ahora no hacemos delivery a ese distrito.',
  below_delivery_minimum: 'El pedido mínimo para delivery no se alcanza. Agrega productos o elige recojo en botica.',
  idempotency_conflict: 'Este pedido ya se envió con otros datos. Recarga la página e inténtalo de nuevo.',
};

type Authenticated = Request & { customer?: Customer };

/**
 * Orders module. Self-contained (no imports from other catalog modules) so it can move
 * to its own service later; it only shares the pg pool and the Identity access token.
 */
export function createOrdersRouter(
  pool: Pool,
  options: {
    accessTokenSecret: string;
    imagesBaseUrl?: string;
    guestRateLimiter?: (key: string) => number | null;
    prescriptionStorage?: ImageStorage;
    prescriptionRateLimiter?: (key: string) => number | null;
  },
) {
  const repository = createOrdersRepository(pool);
  const imageBase = options.imagesBaseUrl
    ? `${options.imagesBaseUrl.replace(/\/$/, '')}/storage/v1/object/public/product-images/`
    : null;
  const withImages = (cart: { items: CartLine[] }) => ({
    items: cart.items.map(({ imagePath, ...line }) => ({
      ...line,
      imageUrl:
        imageBase && imagePath ? imageBase + imagePath.split('/').map(encodeURIComponent).join('/') : null,
    })),
  });
  const router = Router();

  const authenticate: RequestHandler = (request: Authenticated, response, next) => {
    const header = request.get('Authorization');
    const customer = header?.startsWith('Bearer ')
      ? verifyAccessToken(header.slice(7), options.accessTokenSecret)
      : null;
    if (!customer) {
      response.status(401).json({ error: 'unauthorized', message: 'Inicia sesión para continuar.' });
      return;
    }
    request.customer = customer;
    next();
  };
  const customerOf = (request: Request) => (request as Authenticated).customer!;
  const noStore: RequestHandler = (_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  };
  const invalid = (response: Response) =>
    response.status(400).json({ error: 'invalid_request', message: 'Revisa los datos enviados.' });

  router.get('/api/pickup-points', async (_request, response) => {
    response.json(await repository.pickupPoints());
  });

  router.get('/api/delivery-zones', async (_request, response) => {
    response.json(await repository.deliveryZones());
  });

  const prescriptionStorage = options.prescriptionStorage;
  if (prescriptionStorage) {
    const prescriptionLimiter = options.prescriptionRateLimiter ?? createRateLimiter(10, 15 * 60 * 1000);
    router.post(
      '/api/prescriptions',
      noStore,
      express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: PRESCRIPTION_MAX_INPUT_BYTES }),
      async (request, response) => {
        const retryAfter = prescriptionLimiter(request.ip ?? 'unknown');
        if (retryAfter !== null) {
          response.set('Retry-After', String(retryAfter));
          response.status(429).json({ error: 'too_many_requests', message: 'Subiste muchas recetas seguidas. Inténtalo en unos minutos.' });
          return;
        }
        const token = prescriptionTokenSchema.safeParse(request.get('X-Prescription-Token'));
        if (!token.success || request.get('X-Health-Data-Consent') !== PRESCRIPTION_CONSENT_VERSION)
          return void invalid(response);
        if (!Buffer.isBuffer(request.body) || request.body.length === 0)
          return void response.status(415).json({ error: 'unsupported_type', message: PRESCRIPTION_MESSAGES.unsupported_type });
        const header = request.get('Authorization');
        const customer = header?.startsWith('Bearer ')
          ? verifyAccessToken(header.slice(7), options.accessTokenSecret)
          : null;
        let image;
        try {
          image = await processProductImage(request.body, {
            maxSide: 2000,
            quality: 85,
            maxInputBytes: PRESCRIPTION_MAX_INPUT_BYTES,
          });
        } catch (error) {
          if (error instanceof InvalidImage)
            return void response.status(422).json({ error: error.reason, message: PRESCRIPTION_MESSAGES[error.reason] });
          throw error;
        }
        const id = randomUUID();
        const storagePath = `${new Date().toISOString().slice(0, 7)}/${id}.webp`;
        await prescriptionStorage.upload(storagePath, image.data, image.mimeType, { cacheSeconds: 0 });
        try {
          await repository.savePrescription({
            id,
            storagePath,
            claimHash: createHash('sha256').update(token.data).digest('hex'),
            customerId: customer?.id ?? null,
            consentVersion: PRESCRIPTION_CONSENT_VERSION,
          });
        } catch (error) {
          await prescriptionStorage.remove(storagePath).catch(() => undefined);
          throw error;
        }
        response.status(201).json({ id });
      },
    );
  }

  const guestLimiter = options.guestRateLimiter ?? createRateLimiter(10, 15 * 60 * 1000);
  const guestTokenHash = (request: Request) => {
    const token = guestTokenSchema.safeParse(request.get('X-Guest-Token'));
    return token.success ? createHash('sha256').update(token.data).digest('hex') : null;
  };
  router.use('/api/guest', noStore);
  router.post('/api/guest/orders', async (request, response) => {
    const retryAfter = guestLimiter(request.ip ?? 'unknown');
    if (retryAfter !== null) {
      response.set('Retry-After', String(retryAfter));
      response.status(429).json({ error: 'too_many_requests', message: 'Hiciste muchos pedidos seguidos. Inténtalo en unos minutos.' });
      return;
    }
    const input = guestCheckoutSchema.safeParse(request.body);
    const key = idempotencyKeySchema.safeParse(request.get('Idempotency-Key'));
    const tokenHash = guestTokenHash(request);
    if (!input.success || !key.success || !tokenHash) return void invalid(response);
    const result = await repository.createGuestOrder(
      { tokenHash, email: input.data.contact.email },
      input.data,
      key.data,
    );
    response.status(result.replayed ? 200 : 201).json(result.order);
  });
  router.get('/api/guest/orders/:id', async (request, response) => {
    const id = orderIdSchema.safeParse(request.params.id);
    const tokenHash = guestTokenHash(request);
    const order = id.success && tokenHash ? await repository.guestOrder(tokenHash, id.data) : null;
    if (!order) {
      response.status(404).json({ error: 'not_found', message: 'No encontramos este pedido.' });
      return;
    }
    response.json(order);
  });

  router.use(['/api/cart', '/api/orders'], noStore, authenticate);

  router.get('/api/cart', async (request, response) => {
    response.json(withImages(await repository.cart(customerOf(request))));
  });
  router.put('/api/cart', async (request, response) => {
    const cart = cartSchema.safeParse(request.body);
    if (!cart.success) return void invalid(response);
    response.json(withImages(await repository.replaceCart(customerOf(request), cart.data)));
  });

  router.get('/api/orders', async (request, response) => {
    response.json(await repository.orders(customerOf(request)));
  });
  router.get('/api/orders/:id', async (request, response) => {
    const id = orderIdSchema.safeParse(request.params.id);
    const order = id.success ? await repository.order(customerOf(request), id.data) : null;
    if (!order) {
      response.status(404).json({ error: 'not_found', message: 'No encontramos este pedido.' });
      return;
    }
    response.json(order);
  });
  router.post('/api/orders', async (request, response) => {
    const input = checkoutSchema.safeParse(request.body);
    const key = idempotencyKeySchema.safeParse(request.get('Idempotency-Key'));
    if (!input.success || !key.success) return void invalid(response);
    const result = await repository.createOrder(customerOf(request), input.data, key.data);
    response.status(result.replayed ? 200 : 201).json(result.order);
  });

  return router;
}

export function orderErrorResponse(error: unknown) {
  if (!(error instanceof OrderError)) return null;
  const status = error.code === 'idempotency_conflict' || error.code === 'insufficient_stock' ? 409 : 422;
  return {
    status,
    body: { error: error.code, message: MESSAGES[error.code], ...(error.productId ? { productId: error.productId } : {}) },
  };
}
