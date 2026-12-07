import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Pool } from 'pg';
import { verifyAccessToken, type Customer } from './accessToken.js';
import { createOrdersRepository, OrderError, type CartLine, type OrderErrorCode } from './orders.repository.js';
import { cartSchema, checkoutSchema, idempotencyKeySchema, orderIdSchema } from './orders.schema.js';

const MESSAGES: Record<OrderErrorCode, string> = {
  empty_cart: 'Tu carrito está vacío.',
  unknown_product: 'Uno de los productos ya no está disponible.',
  prescription_required: 'Los productos con receta todavía no se pueden comprar en línea.',
  insufficient_stock: 'No hay stock suficiente para uno de los productos.',
  pickup_point_unavailable: 'El local de recojo elegido no está disponible.',
  idempotency_conflict: 'Este pedido ya se envió con otros datos. Recarga la página e inténtalo de nuevo.',
};

type Authenticated = Request & { customer?: Customer };

/**
 * Orders module. Self-contained (no imports from other catalog modules) so it can move
 * to its own service later; it only shares the pg pool and the Identity access token.
 */
export function createOrdersRouter(
  pool: Pool,
  options: { accessTokenSecret: string; imagesBaseUrl?: string },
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
