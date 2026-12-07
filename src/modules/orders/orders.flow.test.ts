import { createHash, createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { createRateLimiter } from './orders.router.js';

const SECRET = 's'.repeat(40);
const CUSTOMER = '6f1c2b8e-1f43-4a39-9d43-2f7d1c0d5a11';
const ORDER = '0d7a1c55-3b2e-4f61-9a8c-5e4d3c2b1a00';
const PICKUP = '717a1477-ae49-497a-8d05-15c91c8f2173';
const ZONE = '0b3c8f5e-2a41-4c1e-9b7d-6f2a1e3d4c5b';
const RX = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const REQUEST_ID = '11111111-2222-4333-8444-555555555555'.toUpperCase();
const GUEST = 'G'.repeat(43);
const RX_TOKEN = 'R'.repeat(43);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const bearer = () => {
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: CUSTOMER, id: CUSTOMER, email: 'ana@example.org', roles: ['customer'],
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  return `Bearer ${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
};

type Row = Record<string, unknown>;
interface Scenario {
  cartId: string | null;
  lines: { product_id: string; quantity: number }[];
  prescriptionProducts: string[];
  claimValid: boolean;
  pickupActive: boolean;
  zone: Row | null;
  reserveError: { code: string; message: string; detail?: string } | Error | null;
  previous: { id: string; request_hash: string } | null;
  knownProducts: string[];
  guestCartCreated: boolean;
  method: 'pickup' | 'delivery';
  orderFound: boolean;
  prescriptionStatus: string | null;
}

let scenario: Scenario;
let queries: { sql: string; values?: unknown[] }[];

const respond = (sql: string, values: unknown[] = []): Row[] => {
  const has = (part: string) => sql.includes(part);
  if (has('WHERE o.idempotency_key')) return scenario.previous ? [scenario.previous] : [];
  if (has('FROM orders.carts WHERE customer_id')) return scenario.cartId ? [{ id: scenario.cartId }] : [];
  if (has('SELECT product_id, quantity FROM orders.cart_items')) return scenario.lines;
  if (has('AND requires_prescription')) return scenario.prescriptionProducts.map((id) => ({ id }));
  if (has('AND claim_hash = $2'))
    return scenario.claimValid && values[1] === sha(RX_TOKEN) ? [{ id: values[0] }] : [];
  if (has('FROM orders.pickup_points WHERE id = $1')) return scenario.pickupActive ? [{ id: values[0] }] : [];
  if (has('WHERE z.id = $1')) return scenario.zone ? [scenario.zone] : [];
  if (has('reserve_catalog_stock')) {
    if (scenario.reserveError) throw scenario.reserveError;
    return scenario.lines.map((line) => ({
      id: line.product_id, sku: `SKU-${line.product_id}`, name: `Producto ${line.product_id}`, price_in_cents: 300,
    }));
  }
  if (has('INSERT INTO orders.orders')) return [{ id: ORDER }];
  if (has('LEFT JOIN orders.prescriptions rx')) {
    if (!scenario.orderFound) return [];
    return [{
      id: ORDER, status: 'pending_confirmation', createdAt: '2026-12-07T15:00:00Z',
      contact_name: 'Ana Pérez', contact_email: 'ana@example.org', contact_phone: '999111222',
      subtotal_cents: '600', delivery_fee_cents: scenario.method === 'delivery' ? '500' : '0',
      total_cents: scenario.method === 'delivery' ? '1100' : '600',
      fulfillment_method: scenario.method, fulfillment_status: 'pending',
      delivery_address: 'Av. Huaylas 123', delivery_district: 'Chorrillos', delivery_reference: null,
      pickup_id: PICKUP, pickup_name: 'Botica Ya', pickup_address: 'Cuadra 3 de Av. Matellini',
      pickup_district: 'Chorrillos', pickup_schedule: '8 a 22', payment_status: 'pending',
      payment_amount: scenario.method === 'delivery' ? '1100' : '600',
      prescription_status: scenario.prescriptionStatus,
    }];
  }
  if (has('FROM orders.order_items WHERE order_id'))
    return [{ productId: 'p1', sku: 'SKU-p1', name: 'Producto p1', quantity: 2, unitPriceInCents: 300 }];
  if (has('SELECT id FROM public.products WHERE id = ANY'))
    return scenario.knownProducts.map((id) => ({ id }));
  if (has('INSERT INTO orders.carts (guest_token_hash)')) return scenario.guestCartCreated ? [{ id: 'guest-cart' }] : [];
  if (has('FROM orders.cart_items ci'))
    return [
      { productId: 'p1', quantity: 2, imagePath: 'p1/foto uno.webp', available: true },
      { productId: 'p2', quantity: 1, imagePath: null, available: false },
    ];
  if (has('FROM orders.pickup_points\n')) return [{ id: PICKUP, name: 'Botica Ya' }];
  if (has('WHERE z.active ORDER BY')) return [{ id: ZONE, district: 'Chorrillos', feeInCents: 500, minOrderInCents: 500 }];
  if (has('FROM orders.orders WHERE customer_id')) return [{ id: ORDER, status: 'pending_confirmation' }];
  return [];
};

const client = {
  query: vi.fn(async (sql: string, values?: unknown[]) => {
    queries.push({ sql, values });
    return { rows: respond(sql, values) };
  }),
  release: vi.fn(),
};
const pool = { connect: async () => client, query: client.query } as unknown as Pool;

const servers: { close: () => void }[] = [];
let base = '';
beforeEach(async () => {
  queries = [];
  scenario = {
    cartId: 'cart-1', lines: [{ product_id: 'p1', quantity: 2 }], prescriptionProducts: [], claimValid: true,
    pickupActive: true, zone: { dispatch_point_id: PICKUP, fee_cents: 500, min_order_cents: 500, district: 'Chorrillos' },
    reserveError: null, previous: null, knownProducts: ['p1'], guestCartCreated: true, method: 'pickup',
    orderFound: true, prescriptionStatus: null,
  };
  const server = createApp(pool, {
    ordersEnabled: true, accessTokenSecret: SECRET, imagesBaseUrl: 'https://project.supabase.co/',
  }).listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => servers.splice(0).forEach((server) => server.close()));

const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(base + path, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const signedIn = (extra: Record<string, string> = {}) => ({ Authorization: bearer(), ...extra });

const pickupCheckout = {
  contact: { fullName: 'Ana Pérez', phone: '999111222' },
  fulfillment: { type: 'pickup', pickupPointId: PICKUP },
  payment: { method: 'cash_on_pickup' },
};
const deliveryCheckout = {
  ...pickupCheckout,
  fulfillment: { type: 'delivery', zoneId: ZONE, address: 'Av. Huaylas 123', reference: '' },
  payment: { method: 'cash_on_delivery' },
};
const placeOrder = (body: unknown = pickupCheckout) =>
  call('/api/orders', { method: 'POST', body, headers: signedIn({ 'Idempotency-Key': REQUEST_ID }) });

describe('orders module with a scripted database', () => {
  it('lists pickup points and delivery zones', async () => {
    expect(await (await call('/api/pickup-points')).json()).toEqual([{ id: PICKUP, name: 'Botica Ya' }]);
    expect(await (await call('/api/delivery-zones')).json()).toEqual([
      { id: ZONE, district: 'Chorrillos', feeInCents: 500, minOrderInCents: 500 },
    ]);
  });

  it('requires a valid customer token for the cart and orders', async () => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }] as Record<string, string>[]) {
      const response = await call('/api/cart', { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('reads the cart with public image urls', async () => {
    const cart = await (await call('/api/cart', { headers: signedIn() })).json();
    expect(cart.items[0].imageUrl).toBe(
      'https://project.supabase.co/storage/v1/object/public/product-images/p1/foto%20uno.webp',
    );
    expect(cart.items[0]).not.toHaveProperty('imagePath');
    expect(cart.items[1].imageUrl).toBeNull();
    scenario.cartId = null;
    expect(await (await call('/api/cart', { headers: signedIn() })).json()).toEqual({ items: [] });
  });

  it('replaces the cart inside a write transaction and rejects unknown products', async () => {
    const response = await call('/api/cart', {
      method: 'PUT', body: { items: [{ productId: 'p1', quantity: 2 }] }, headers: signedIn(),
    });
    expect(response.status).toBe(200);
    expect(queries[0]!.sql).toBe('BEGIN READ WRITE');
    expect(queries.some((q) => q.sql.includes('INSERT INTO orders.cart_items'))).toBe(true);
    expect(queries.at(-1)!.sql).toBe('COMMIT');

    const empty = await call('/api/cart', { method: 'PUT', body: { items: [] }, headers: signedIn() });
    expect(empty.status).toBe(200);

    const unknown = await call('/api/cart', {
      method: 'PUT', body: { items: [{ productId: 'ghost', quantity: 1 }] }, headers: signedIn(),
    });
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ error: 'unknown_product', productId: 'ghost' });
    expect(queries.at(-1)!.sql).toBe('ROLLBACK');

    expect((await call('/api/cart', { method: 'PUT', body: { items: 'x' }, headers: signedIn() })).status).toBe(400);
    scenario.cartId = null;
    expect((await call('/api/cart', { method: 'PUT', body: { items: [] }, headers: signedIn() })).status).toBe(503);
  });

  it('places a pickup order with server prices and cash on pickup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await placeOrder();
    expect(response.status).toBe(201);
    const order = await response.json();
    expect(order).toMatchObject({
      id: ORDER, totalInCents: 600, payment: { method: 'cash', amountInCents: 600 },
      fulfillment: { method: 'pickup', pickupPoint: { id: PICKUP } }, prescription: null,
    });
    const insert = queries.find((q) => q.sql.includes('INSERT INTO orders.orders'))!;
    expect(insert.values).toEqual(expect.arrayContaining([CUSTOMER, 600, 0, REQUEST_ID.toLowerCase(), 'pending_confirmation']));
    const payment = queries.find((q) => q.sql.includes('INSERT INTO orders.payments'))!;
    expect(payment.values).toEqual([ORDER, 'pickup', 600]);
    expect(queries.some((q) => q.sql.includes("status = 'converted'"))).toBe(true);
  });

  it('places a delivery order with the zone fee and enforces the minimum', async () => {
    scenario.method = 'delivery';
    const response = await placeOrder(deliveryCheckout);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      totalInCents: 1100, deliveryFeeInCents: 500,
      fulfillment: { method: 'delivery', district: 'Chorrillos', address: 'Av. Huaylas 123', reference: null },
    });
    const fulfillment = queries.find((q) => q.sql.includes('INSERT INTO orders.fulfillments'))!;
    expect(fulfillment.values).toEqual([ORDER, PICKUP, 'delivery', 'Chorrillos', 'Av. Huaylas 123', null]);

    scenario.zone = { ...scenario.zone!, min_order_cents: 5000 };
    const below = await placeOrder(deliveryCheckout);
    expect(below.status).toBe(422);
    expect((await below.json()).error).toBe('below_delivery_minimum');

    scenario.zone = null;
    expect((await (await placeOrder(deliveryCheckout)).json()).error).toBe('delivery_zone_unavailable');
  });

  it('maps checkout failures to safe errors', async () => {
    scenario.pickupActive = false;
    expect((await (await placeOrder()).json()).error).toBe('pickup_point_unavailable');
    scenario.pickupActive = true;

    scenario.reserveError = { code: 'P0001', message: 'insufficient_stock', detail: 'p1' };
    const stock = await placeOrder();
    expect(stock.status).toBe(409);
    expect(await stock.json()).toMatchObject({ error: 'insufficient_stock', productId: 'p1' });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    scenario.reserveError = Object.assign(new Error('boom'), { code: '57014' });
    expect((await placeOrder()).status).toBe(503);
    scenario.reserveError = null;

    scenario.lines = [];
    expect((await (await placeOrder()).json()).error).toBe('empty_cart');
    scenario.cartId = null;
    expect((await (await placeOrder()).json()).error).toBe('empty_cart');

    expect((await placeOrder({ ...pickupCheckout, payment: { method: 'cash_on_delivery' } })).status).toBe(400);
    expect((await call('/api/orders', { method: 'POST', body: pickupCheckout, headers: signedIn() })).status).toBe(400);
  });

  it('replays the same request and rejects a reused key with other data', async () => {
    scenario.previous = { id: ORDER, request_hash: sha(JSON.stringify(pickupCheckout)) };
    const replay = await placeOrder();
    expect(replay.status).toBe(200);
    expect(queries.some((q) => q.sql.includes('INSERT INTO orders.orders'))).toBe(false);

    scenario.previous = { id: ORDER, request_hash: 'f'.repeat(64) };
    const conflict = await placeOrder();
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toBe('idempotency_conflict');
  });

  it('needs a valid, unused prescription for prescription products', async () => {
    scenario.prescriptionProducts = ['p1'];
    const missing = await placeOrder();
    expect(await missing.json()).toMatchObject({ error: 'prescription_required', productId: 'p1' });

    const withRx = { ...pickupCheckout, prescription: { id: RX, token: RX_TOKEN } };
    scenario.claimValid = false;
    expect((await (await placeOrder(withRx)).json()).error).toBe('prescription_invalid');

    scenario.claimValid = true;
    scenario.prescriptionStatus = 'pending_review';
    const placed = await placeOrder(withRx);
    expect(placed.status).toBe(201);
    expect((await placed.json()).prescription).toEqual({ status: 'pending_review' });
    expect(queries.find((q) => q.sql.includes('reserve_catalog_stock'))!.values![2]).toBe(true);
    expect(queries.find((q) => q.sql.includes('INSERT INTO orders.orders'))!.values).toContain('pending_prescription');
    expect(queries.find((q) => q.sql.includes('UPDATE orders.prescriptions'))!.values).toEqual([ORDER, RX]);
  });

  it('lists and reads only the customer orders', async () => {
    expect(await (await call('/api/orders', { headers: signedIn() })).json()).toEqual([
      { id: ORDER, status: 'pending_confirmation' },
    ]);
    const order = await call(`/api/orders/${ORDER}`, { headers: signedIn() });
    expect(order.status).toBe(200);
    expect(queries.find((q) => q.sql.includes('LEFT JOIN orders.prescriptions rx'))!.values).toEqual([ORDER, CUSTOMER]);
    expect((await call('/api/orders/not-a-uuid', { headers: signedIn() })).status).toBe(404);
    scenario.orderFound = false;
    expect((await call(`/api/orders/${ORDER}`, { headers: signedIn() })).status).toBe(404);
  });

  it('places and reads a guest order tied to the guest token hash', async () => {
    const body = {
      items: [{ productId: 'p1', quantity: 2 }],
      contact: { fullName: 'Ana Pérez', email: 'Ana@Example.org', phone: '999111222' },
      fulfillment: pickupCheckout.fulfillment,
      payment: pickupCheckout.payment,
    };
    const headers = { 'X-Guest-Token': GUEST, 'Idempotency-Key': REQUEST_ID };
    const placed = await call('/api/guest/orders', { method: 'POST', body, headers });
    expect(placed.status).toBe(201);
    expect(placed.headers.get('cache-control')).toBe('no-store');
    expect(queries.find((q) => q.sql.includes('INSERT INTO orders.carts (guest_token_hash)'))!.values).toEqual([sha(GUEST)]);
    const insert = queries.find((q) => q.sql.includes('INSERT INTO orders.orders'))!;
    expect(insert.values).toContain('ana@example.org');
    expect(insert.values![1]).toBeNull();

    scenario.guestCartCreated = false;
    expect((await (await call('/api/guest/orders', { method: 'POST', body, headers })).json()).error).toBe(
      'idempotency_conflict',
    );
    scenario.knownProducts = [];
    expect((await (await call('/api/guest/orders', { method: 'POST', body, headers })).json()).error).toBe(
      'unknown_product',
    );
    expect((await call('/api/guest/orders', { method: 'POST', body, headers: { 'Idempotency-Key': REQUEST_ID } })).status).toBe(400);

    const read = await call(`/api/guest/orders/${ORDER}`, { headers: { 'X-Guest-Token': GUEST } });
    expect(read.status).toBe(200);
    expect(queries.at(-2)!.values).toEqual([ORDER, sha(GUEST)]);
    expect((await call(`/api/guest/orders/${ORDER}`)).status).toBe(404);
  });

  it('rate limits guest orders per address', () => {
    let time = 0;
    const limit = createRateLimiter(2, 1000, () => time, 2);
    expect([limit('a'), limit('a'), limit('a')]).toEqual([null, null, 1]);
    limit('b');
    limit('c');
    time = 2000;
    expect(limit('a')).toBeNull();
  });
});
