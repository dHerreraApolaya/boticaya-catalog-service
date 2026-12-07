import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyAccessToken } from './accessToken.js';
import { cartSchema, checkoutSchema } from './orders.schema.js';

const secret = 's'.repeat(40);
const id = '6f1c2b8e-1f43-4a39-9d43-2f7d1c0d5a11';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }, key = secret) => {
  const body = `${encode(header)}.${encode(claims)}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
};
const now = Date.UTC(2026, 11, 7);
const claims = { sub: id, id, email: 'Ana@Example.org', roles: ['customer'], exp: now / 1000 + 600 };

describe('access token', () => {
  it('accepts a valid customer token and normalizes the email', () => {
    expect(verifyAccessToken(sign(claims), secret, now)).toEqual({ id, email: 'ana@example.org' });
  });

  it.each([
    ['wrong secret', sign(claims, undefined, 'x'.repeat(40))],
    ['expired', sign({ ...claims, exp: now / 1000 - 1 })],
    ['alg none', sign(claims, { alg: 'none' })],
    ['not a customer', sign({ ...claims, roles: ['pharmacist'] })],
    ['subject mismatch', sign({ ...claims, sub: '00000000-0000-4000-8000-000000000000' })],
    ['malformed', 'abc.def'],
    ['tampered payload', sign(claims).replace(/^([^.]+)\.[^.]+/, `$1.${encode({ ...claims, id: 'x' })}`)],
  ])('rejects %s', (_name, token) => {
    expect(verifyAccessToken(token, secret, now)).toBeNull();
  });
});

describe('order input', () => {
  const checkout = {
    contact: { fullName: 'Ana Pérez', phone: '999111222' },
    fulfillment: { type: 'pickup', pickupPointId: '717a1477-ae49-497a-8d05-15c91c8f2173' },
    payment: { method: 'cash_on_pickup' },
  };

  it('accepts pickup with cash on collection only', () => {
    expect(checkoutSchema.safeParse(checkout).success).toBe(true);
    for (const invalid of [
      { ...checkout, total: 1 },
      { ...checkout, payment: { method: 'card' } },
      { ...checkout, fulfillment: { type: 'delivery', address: 'x' } },
      { ...checkout, contact: { ...checkout.contact, phone: '<script>' } },
      { ...checkout, contact: { ...checkout.contact, email: 'other@example.org' } },
    ])
      expect(checkoutSchema.safeParse(invalid).success).toBe(false);
  });

  it('accepts delivery with cash on delivery and a matching payment only', () => {
    const delivery = {
      ...checkout,
      fulfillment: {
        type: 'delivery',
        zoneId: '0b3c8f5e-2a41-4c1e-9b7d-6f2a1e3d4c5b',
        address: '  Av. Huaylas 123, dpto 401 ',
        reference: 'Frente al parque',
      },
      payment: { method: 'cash_on_delivery' },
    };
    const parsed = checkoutSchema.safeParse(delivery);
    expect(parsed.success && parsed.data.fulfillment).toMatchObject({ address: 'Av. Huaylas 123, dpto 401' });
    for (const invalid of [
      { ...delivery, payment: { method: 'cash_on_pickup' } },
      { ...checkout, payment: { method: 'cash_on_delivery' } },
      { ...delivery, fulfillment: { ...delivery.fulfillment, address: 'abc' } },
      { ...delivery, fulfillment: { ...delivery.fulfillment, zoneId: 'chorrillos' } },
      { ...delivery, fulfillment: { ...delivery.fulfillment, feeInCents: 0 } },
    ])
      expect(checkoutSchema.safeParse(invalid).success).toBe(false);
  });

  it('accepts an empty cart and rejects prices, duplicates and bad quantities', () => {
    expect(cartSchema.safeParse({ items: [] }).success).toBe(true);
    for (const items of [
      [{ productId: 'a', quantity: 0 }],
      [{ productId: 'a', quantity: 1.5 }],
      [{ productId: 'a', quantity: 1, priceInCents: 1 }],
      [{ productId: 'a', quantity: 1 }, { productId: 'a', quantity: 2 }],
    ])
      expect(cartSchema.safeParse({ items }).success).toBe(false);
  });
});

describe('guest checkout', () => {
  const base = {
    items: [{ productId: 'demo-product-0001', quantity: 2 }],
    contact: { fullName: 'Ana Pérez', email: ' Ana@Example.org ', phone: '987654321' },
    fulfillment: { type: 'pickup', pickupPointId: '7677780f-4019-4ae3-b490-7837ae325279' },
    payment: { method: 'cash_on_pickup' },
  };

  it('accepts a guest order and normalizes the email', async () => {
    const { guestCheckoutSchema } = await import('./orders.schema.js');
    expect(guestCheckoutSchema.parse(base).contact.email).toBe('ana@example.org');
  });

  it.each([
    ['bad email', { ...base, contact: { ...base.contact, email: 'nope' } }],
    ['duplicate items', { ...base, items: [base.items[0], base.items[0]] }],
    ['extra fields', { ...base, customerId: id }],
    ['delivery', { ...base, fulfillment: { type: 'delivery' } }],
  ])('rejects %s', async (_name, input) => {
    const { guestCheckoutSchema } = await import('./orders.schema.js');
    expect(guestCheckoutSchema.safeParse(input).success).toBe(false);
  });

  it('only accepts 32-byte base64url guest tokens', async () => {
    const { guestTokenSchema } = await import('./orders.schema.js');
    expect(guestTokenSchema.safeParse('A'.repeat(43)).success).toBe(true);
    expect(guestTokenSchema.safeParse('A'.repeat(42)).success).toBe(false);
    expect(guestTokenSchema.safeParse(`${'A'.repeat(42)}=`).success).toBe(false);
  });

  it('rate limits per key within the window and resets afterwards', async () => {
    const { createRateLimiter } = await import('./orders.router.js');
    let time = 0;
    const limit = createRateLimiter(2, 1000, () => time, 2);
    expect([limit('a'), limit('a'), limit('a')]).toEqual([null, null, 1]);
    expect(limit('b')).toBeNull();
    limit('c');
    time = 1000;
    expect(limit('a')).toBeNull();
  });
});
