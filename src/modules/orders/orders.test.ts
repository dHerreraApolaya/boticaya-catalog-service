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
