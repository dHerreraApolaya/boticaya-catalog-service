import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Customer } from './accessToken.js';
import type { CartInput, CheckoutInput, GuestCheckoutInput } from './orders.schema.js';

export type OrderErrorCode =
  | 'empty_cart'
  | 'unknown_product'
  | 'prescription_required'
  | 'insufficient_stock'
  | 'pickup_point_unavailable'
  | 'delivery_zone_unavailable'
  | 'below_delivery_minimum'
  | 'prescription_invalid'
  | 'idempotency_conflict';

export class OrderError extends Error {
  constructor(
    public readonly code: OrderErrorCode,
    public readonly productId?: string,
  ) {
    super(code);
  }
}

const STOCK_ERRORS = new Set<OrderErrorCode>([
  'unknown_product',
  'prescription_required',
  'insufficient_stock',
]);

/** Who places or reads an order: a signed-in customer, or a guest holding a secret token. */
export type OrderOwner =
  | { kind: 'customer'; customerId: string; email: string }
  | { kind: 'guest'; tokenHash: string; email: string };

const ownerFilter = (owner: OrderOwner) =>
  owner.kind === 'customer'
    ? { sql: 'o.customer_id = $2', value: owner.customerId }
    : {
        sql: `o.customer_id IS NULL AND EXISTS (
                SELECT 1 FROM orders.carts c WHERE c.id = o.cart_id AND c.guest_token_hash = $2)`,
        value: owner.tokenHash,
      };

export interface CartLine {
  productId: string;
  quantity: number;
  sku: string | null;
  name: string | null;
  presentation: string | null;
  priceInCents: number | null;
  availableQuantity: number;
  requiresPrescription: boolean;
  available: boolean;
  /** Storage path of the first published photo (bucket product-images), if any. */
  imagePath: string | null;
}

export interface PickupPoint {
  id: string;
  name: string;
  address: string;
  district: string;
  schedule: string;
}

export interface DeliveryZone {
  id: string;
  district: string;
  feeInCents: number;
  minOrderInCents: number;
}

export type FulfillmentView =
  | { method: 'pickup'; status: string; pickupPoint: PickupPoint }
  | {
      method: 'delivery';
      status: string;
      address: string;
      district: string;
      reference: string | null;
    };

export interface OrderView {
  id: string;
  status: string;
  createdAt: string;
  contact: { fullName: string; email: string; phone: string };
  subtotalInCents: number;
  deliveryFeeInCents: number;
  totalInCents: number;
  items: { productId: string; sku: string; name: string; quantity: number; unitPriceInCents: number }[];
  fulfillment: FulfillmentView;
  payment: { method: 'cash'; status: string; amountInCents: number };
  prescription: { status: string } | null;
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    // The service role defaults to read-only (catalog reads); only this module opens writes,
    // and its grants limit them to orders.* plus the stock reservation function.
    await client.query('BEGIN READ WRITE');
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const CART_LINES = `
  SELECT ci.product_id AS "productId", ci.quantity,
         p.sku, p.name, p.presentation, p.price_in_cents AS "priceInCents",
         COALESCE(p.available_quantity, 0) AS "availableQuantity",
         COALESCE(p.requires_prescription, false) AS "requiresPrescription",
         (p.id IS NOT NULL) AS available, img.storage_path AS "imagePath"
  FROM orders.cart_items ci
  LEFT JOIN public.products p ON p.id = ci.product_id
  LEFT JOIN LATERAL (
    SELECT i.storage_path FROM public.product_images i
    WHERE i.product_id = p.id AND i.status = 'published' AND i.bucket = 'product-images'
    ORDER BY i.display_order, i.id LIMIT 1
  ) img ON true
  WHERE ci.cart_id = $1
  ORDER BY ci.line_id`;

export function createOrdersRepository(pool: Pool) {
  async function readCart(db: Pool | PoolClient, cartId: string | undefined) {
    if (!cartId) return { items: [] as CartLine[] };
    const lines = await db.query<CartLine>(CART_LINES, [cartId]);
    return { items: lines.rows };
  }

  async function activeCartId(db: Pool | PoolClient, customerId: string, lock = false) {
    const result = await db.query<{ id: string }>(
      `SELECT id FROM orders.carts WHERE customer_id = $1 AND status = 'active'${lock ? ' FOR UPDATE' : ''}`,
      [customerId],
    );
    return result.rows[0]?.id;
  }

  async function readOrder(db: Pool | PoolClient, owner: OrderOwner, orderId: string) {
    const filter = ownerFilter(owner);
    const order = await db.query(
      `SELECT o.id, o.status, o.created_at AS "createdAt", o.contact_name, o.contact_email,
              o.contact_phone, o.subtotal_cents, o.delivery_fee_cents, o.total_cents,
              f.method AS fulfillment_method, f.status AS fulfillment_status,
              f.address AS delivery_address, f.district AS delivery_district,
              f.address_reference AS delivery_reference, pp.id AS pickup_id, pp.name AS pickup_name,
              pp.address AS pickup_address, pp.district AS pickup_district,
              pp.schedule AS pickup_schedule, pay.status AS payment_status,
              pay.amount_cents AS payment_amount, rx.status AS prescription_status
       FROM orders.orders o
       LEFT JOIN orders.prescriptions rx ON rx.order_id = o.id
       JOIN orders.fulfillments f ON f.order_id = o.id
       JOIN orders.pickup_points pp ON pp.id = f.warehouse_id
       JOIN orders.payments pay ON pay.order_id = o.id AND pay.status IN ('pending', 'paid')
       WHERE o.id = $1 AND ${filter.sql}`,
      [orderId, filter.value],
    );
    const row = order.rows[0];
    if (!row) return null;
    const items = await db.query(
      `SELECT product_id AS "productId", sku, product_name AS name, quantity,
              unit_price_cents::int AS "unitPriceInCents"
       FROM orders.order_items WHERE order_id = $1 ORDER BY line_id`,
      [orderId],
    );
    const view: OrderView = {
      id: row.id,
      status: row.status,
      createdAt: new Date(row.createdAt).toISOString(),
      contact: { fullName: row.contact_name, email: row.contact_email, phone: row.contact_phone },
      subtotalInCents: Number(row.subtotal_cents),
      deliveryFeeInCents: Number(row.delivery_fee_cents),
      totalInCents: Number(row.total_cents),
      items: items.rows,
      fulfillment:
        row.fulfillment_method === 'delivery'
          ? {
              method: 'delivery',
              status: row.fulfillment_status,
              address: row.delivery_address,
              district: row.delivery_district,
              reference: row.delivery_reference,
            }
          : {
              method: 'pickup',
              status: row.fulfillment_status,
              pickupPoint: {
                id: row.pickup_id,
                name: row.pickup_name,
                address: row.pickup_address,
                district: row.pickup_district,
                schedule: row.pickup_schedule,
              },
            },
      payment: { method: 'cash', status: row.payment_status, amountInCents: Number(row.payment_amount) },
      prescription: row.prescription_status ? { status: row.prescription_status } : null,
    };
    return view;
  }

  async function placeOrder(
    owner: OrderOwner,
    input: CheckoutInput,
    idempotencyKey: string,
    prepareCart: (client: PoolClient) => Promise<string | undefined>,
    hashedPayload: string = JSON.stringify(input),
  ) {
    const requestHash = createHash('sha256').update(hashedPayload).digest('hex');
    const scope = owner.kind === 'customer' ? owner.customerId : `guest:${owner.tokenHash}`;
    return transaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${scope}:${idempotencyKey}`]);
      const filter = ownerFilter(owner);
      const previous = await client.query<{ id: string; request_hash: string }>(
        `SELECT o.id, o.request_hash FROM orders.orders o WHERE o.idempotency_key = $1 AND ${filter.sql}`,
        [idempotencyKey, filter.value],
      );
      if (previous.rows[0]) {
        if (previous.rows[0].request_hash !== requestHash) throw new OrderError('idempotency_conflict');
        return { order: (await readOrder(client, owner, previous.rows[0].id))!, replayed: true };
      }
      const cartId = await prepareCart(client);
        const lines = cartId
          ? (
              await client.query<{ product_id: string; quantity: number }>(
                'SELECT product_id, quantity FROM orders.cart_items WHERE cart_id = $1 ORDER BY product_id',
                [cartId],
              )
            ).rows
          : [];
        if (!cartId || !lines.length) throw new OrderError('empty_cart');

        const prescriptionItems = await client.query<{ id: string }>(
          'SELECT id FROM public.products WHERE id = ANY($1::text[]) AND requires_prescription ORDER BY id',
          [lines.map((line) => line.product_id)],
        );
        const needsPrescription = prescriptionItems.rows.length > 0;
        let prescriptionId: string | null = null;
        if (needsPrescription) {
          if (!input.prescription) throw new OrderError('prescription_required', prescriptionItems.rows[0]!.id);
          const claim = await client.query<{ id: string }>(
            `SELECT id FROM orders.prescriptions
             WHERE id = $1 AND claim_hash = $2 AND order_id IS NULL FOR UPDATE`,
            [input.prescription.id, createHash('sha256').update(input.prescription.token).digest('hex')],
          );
          if (!claim.rows[0]) throw new OrderError('prescription_invalid');
          prescriptionId = claim.rows[0].id;
        }

        const fulfillment = input.fulfillment;
        let dispatch: { pointId: string; feeInCents: number; minOrderInCents: number; district: string | null };
        if (fulfillment.type === 'pickup') {
          const pickup = await client.query<{ id: string }>(
            'SELECT id FROM orders.pickup_points WHERE id = $1 AND active',
            [fulfillment.pickupPointId],
          );
          if (!pickup.rows[0]) throw new OrderError('pickup_point_unavailable');
          dispatch = { pointId: pickup.rows[0].id, feeInCents: 0, minOrderInCents: 0, district: null };
        } else {
          const zone = await client.query<{
            dispatch_point_id: string;
            fee_cents: number;
            min_order_cents: number;
            district: string;
          }>(
            `SELECT z.dispatch_point_id, z.fee_cents, z.min_order_cents, z.district FROM orders.delivery_zones z
             JOIN orders.pickup_points pp ON pp.id = z.dispatch_point_id AND pp.active
             WHERE z.id = $1 AND z.active`,
            [fulfillment.zoneId],
          );
          const row = zone.rows[0];
          if (!row) throw new OrderError('delivery_zone_unavailable');
          dispatch = {
            pointId: row.dispatch_point_id,
            feeInCents: Number(row.fee_cents),
            minOrderInCents: Number(row.min_order_cents),
            district: row.district,
          };
        }

        let reserved;
        try {
          reserved = await client.query<{ id: string; sku: string; name: string; price_in_cents: number }>(
            'SELECT * FROM inventory.reserve_catalog_stock($1::text[], $2::int[], $3::boolean)',
            [lines.map((line) => line.product_id), lines.map((line) => line.quantity), prescriptionId !== null],
          );
        } catch (error) {
          const failure = error as { code?: string; message?: string; detail?: string };
          if (failure.code === 'P0001' && STOCK_ERRORS.has(failure.message as OrderErrorCode))
            throw new OrderError(failure.message as OrderErrorCode, failure.detail);
          throw error;
        }
        const prices = new Map(reserved.rows.map((row) => [row.id, row]));
        const items = lines.map((line) => {
          const product = prices.get(line.product_id)!;
          return { ...line, sku: product.sku, name: product.name, price: product.price_in_cents };
        });
        const subtotal = items.reduce((total, item) => total + item.price * item.quantity, 0);
        if (subtotal < dispatch.minOrderInCents) throw new OrderError('below_delivery_minimum');

        const created = await client.query<{ id: string }>(
          `INSERT INTO orders.orders (cart_id, customer_id, status, contact_name, contact_email,
             contact_phone, subtotal_cents, delivery_fee_cents, idempotency_key, request_hash)
           VALUES ($1, $2, $10, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [cartId, owner.kind === 'customer' ? owner.customerId : null, input.contact.fullName, owner.email,
            input.contact.phone, subtotal, dispatch.feeInCents,
            idempotencyKey, requestHash, prescriptionId ? 'pending_prescription' : 'pending_confirmation'],
        );
        const orderId = created.rows[0]!.id;
        if (prescriptionId)
          await client.query('UPDATE orders.prescriptions SET order_id = $1 WHERE id = $2', [orderId, prescriptionId]);
        for (const item of items) {
          await client.query(
            `INSERT INTO orders.order_items (order_id, product_id, sku, product_name, quantity, unit_price_cents)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [orderId, item.product_id, item.sku, item.name, item.quantity, item.price],
          );
        }
        await client.query(
          `INSERT INTO orders.fulfillments (order_id, warehouse_id, method, district, address, address_reference)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orderId, dispatch.pointId, fulfillment.type, dispatch.district,
            fulfillment.type === 'delivery' ? fulfillment.address : null,
            fulfillment.type === 'delivery' ? fulfillment.reference || null : null],
        );
        await client.query(
          `INSERT INTO orders.payments (order_id, fulfillment_method, method, amount_cents)
           VALUES ($1, $2, 'cash', $3)`,
          [orderId, fulfillment.type, subtotal + dispatch.feeInCents],
        );
        await client.query("UPDATE orders.carts SET status = 'converted', updated_at = now() WHERE id = $1", [
          cartId,
        ]);
        return { order: (await readOrder(client, owner, orderId))!, replayed: false };
    });
  }

  return {
    async pickupPoints(): Promise<PickupPoint[]> {
      const result = await pool.query<PickupPoint>(
        `SELECT id, name, address, district, schedule FROM orders.pickup_points
         WHERE active ORDER BY name`,
      );
      return result.rows;
    },

    async savePrescription(input: {
      id: string;
      storagePath: string;
      claimHash: string;
      customerId: string | null;
      consentVersion: string;
    }) {
      await transaction(pool, (client) =>
        client.query(
          `INSERT INTO orders.prescriptions (id, storage_path, claim_hash, customer_id, consent_version)
           VALUES ($1, $2, $3, $4, $5)`,
          [input.id, input.storagePath, input.claimHash, input.customerId, input.consentVersion],
        ),
      );
    },

    async deliveryZones(): Promise<DeliveryZone[]> {
      const result = await pool.query<DeliveryZone>(
        `SELECT z.id, z.district, z.fee_cents AS "feeInCents", z.min_order_cents AS "minOrderInCents"
         FROM orders.delivery_zones z
         JOIN orders.pickup_points pp ON pp.id = z.dispatch_point_id AND pp.active
         WHERE z.active ORDER BY z.district`,
      );
      return result.rows;
    },

    async cart(customer: Customer) {
      return readCart(pool, await activeCartId(pool, customer.id));
    },

    async replaceCart(customer: Customer, input: CartInput) {
      return transaction(pool, async (client) => {
        await client.query(
          `INSERT INTO orders.carts (customer_id) VALUES ($1)
           ON CONFLICT (customer_id) WHERE status = 'active' AND customer_id IS NOT NULL DO NOTHING`,
          [customer.id],
        );
        const cartId = await activeCartId(client, customer.id, true);
        if (!cartId) throw new Error('Active cart missing after upsert');
        const ids = input.items.map((item) => item.productId);
        if (ids.length) {
          const known = await client.query<{ id: string }>(
            'SELECT id FROM public.products WHERE id = ANY($1::text[])',
            [ids],
          );
          const visible = new Set(known.rows.map((row) => row.id));
          const missing = ids.find((id) => !visible.has(id));
          if (missing) throw new OrderError('unknown_product', missing);
        }
        await client.query(
          'DELETE FROM orders.cart_items WHERE cart_id = $1 AND NOT (product_id = ANY($2::text[]))',
          [cartId, ids],
        );
        for (const item of input.items) {
          await client.query(
            `INSERT INTO orders.cart_items (cart_id, product_id, quantity) VALUES ($1, $2, $3)
             ON CONFLICT (cart_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
            [cartId, item.productId, item.quantity],
          );
        }
        await client.query('UPDATE orders.carts SET updated_at = now() WHERE id = $1', [cartId]);
        return readCart(client, cartId);
      });
    },

    async createOrder(customer: Customer, input: CheckoutInput, idempotencyKey: string) {
      const owner: OrderOwner = { kind: 'customer', customerId: customer.id, email: customer.email };
      return placeOrder(owner, input, idempotencyKey, (client) => activeCartId(client, customer.id, true));
    },

    /** Guest checkout: the cart is created from the request and tied to the guest token. */
    async createGuestOrder(guest: { tokenHash: string; email: string }, input: GuestCheckoutInput, idempotencyKey: string) {
      const owner: OrderOwner = { kind: 'guest', tokenHash: guest.tokenHash, email: guest.email };
      const { items, ...checkout } = input;
      return placeOrder(owner, { ...checkout, contact: { fullName: input.contact.fullName, phone: input.contact.phone } },
        idempotencyKey, async (client) => {
          const ids = items.map((item) => item.productId);
          const known = await client.query<{ id: string }>('SELECT id FROM public.products WHERE id = ANY($1::text[])', [ids]);
          const visible = new Set(known.rows.map((row) => row.id));
          const missing = ids.find((id) => !visible.has(id));
          if (missing) throw new OrderError('unknown_product', missing);
          const cart = await client.query<{ id: string }>(
            `INSERT INTO orders.carts (guest_token_hash) VALUES ($1)
             ON CONFLICT (guest_token_hash) DO NOTHING RETURNING id`,
            [guest.tokenHash],
          );
          // A guest token places exactly one order; reuse with another key is a conflict.
          if (!cart.rows[0]) throw new OrderError('idempotency_conflict');
          for (const item of items) {
            await client.query('INSERT INTO orders.cart_items (cart_id, product_id, quantity) VALUES ($1, $2, $3)', [
              cart.rows[0].id, item.productId, item.quantity,
            ]);
          }
          return cart.rows[0].id;
        }, JSON.stringify(input));
    },

    order: (customer: Customer, orderId: string) =>
      readOrder(pool, { kind: 'customer', customerId: customer.id, email: customer.email }, orderId),
    guestOrder: (tokenHash: string, orderId: string) =>
      readOrder(pool, { kind: 'guest', tokenHash, email: '' }, orderId),

    async orders(customer: Customer) {
      const result = await pool.query(
        `SELECT id, status, created_at AS "createdAt", total_cents::int AS "totalInCents"
         FROM orders.orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [customer.id],
      );
      return result.rows;
    },
  };
}

export type OrdersRepository = ReturnType<typeof createOrdersRepository>;
