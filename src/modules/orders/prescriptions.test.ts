import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Pool } from 'pg';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrdersRouter } from './orders.router.js';
import { checkoutSchema, PRESCRIPTION_CONSENT_VERSION } from './orders.schema.js';

const TOKEN = 'P'.repeat(43);
const servers: { close: () => void }[] = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

const setup = (insertFails = false) => {
  const queries: { sql: string; values?: unknown[] }[] = [];
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (insertFails && sql.includes('INSERT INTO orders.prescriptions')) throw new Error('db down');
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = { connect: async () => client, query: client.query } as unknown as Pool;
  const storage = { upload: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) };
  const app = express();
  app.use(createOrdersRouter(pool, { accessTokenSecret: 's'.repeat(40), prescriptionStorage: storage }));
  app.use((_error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(500).json({ error: 'internal' });
  });
  const server = app.listen(0);
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/prescriptions`;
  return { url, storage, queries };
};

const photo = () =>
  sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 250, g: 250, b: 250 } } })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Copyright: 'secret' } } })
    .toBuffer();

const upload = (url: string, body: Buffer, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Prescription-Token': TOKEN,
      'X-Health-Data-Consent': PRESCRIPTION_CONSENT_VERSION,
      ...headers,
    },
    body: new Uint8Array(body),
  });

describe('prescription upload', () => {
  it('stores a re-encoded copy in the private bucket and keeps only the token hash', async () => {
    const { url, storage, queries } = setup();
    const response = await upload(url, await photo());
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { id } = (await response.json()) as { id: string };
    const [path, data, type] = storage.upload.mock.calls[0] as unknown as [string, Buffer, string];
    expect(path).toMatch(new RegExp(`^\\d{4}-\\d{2}/${id}\\.webp$`));
    expect(type).toBe('image/webp');
    const meta = await sharp(data).metadata();
    expect([meta.width, meta.height, meta.exif]).toEqual([2000, 1000, undefined]);
    const insert = queries.find((query) => query.sql.includes('INSERT INTO orders.prescriptions'))!;
    expect(insert.values).toEqual([
      id,
      path,
      createHash('sha256').update(TOKEN).digest('hex'),
      null,
      PRESCRIPTION_CONSENT_VERSION,
    ]);
  });

  it('requires consent and a valid token, and rejects files that are not images', async () => {
    const { url, storage } = setup();
    const image = await photo();
    expect((await upload(url, image, { 'X-Health-Data-Consent': 'no' })).status).toBe(400);
    expect((await upload(url, image, { 'X-Prescription-Token': 'short' })).status).toBe(400);
    expect((await upload(url, Buffer.from('%PDF-1.7'), { 'Content-Type': 'application/pdf' })).status).toBe(415);
    const corrupt = await upload(url, Buffer.from('not really a jpeg'));
    expect(corrupt.status).toBe(422);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('removes the stored photo when the record cannot be saved', async () => {
    const { url, storage } = setup(true);
    expect((await upload(url, await photo())).status).toBe(500);
    const [path] = storage.upload.mock.calls[0] as unknown as [string];
    expect(storage.remove).toHaveBeenCalledWith(path);
  });
});

describe('checkout with prescription', () => {
  const base = {
    contact: { fullName: 'Ana Pérez', phone: '999111222' },
    fulfillment: { type: 'pickup', pickupPointId: '717a1477-ae49-497a-8d05-15c91c8f2173' },
    payment: { method: 'cash_on_pickup' },
  };
  it('accepts an optional prescription claim with id and token only', () => {
    const prescription = { id: '0b3c8f5e-2a41-4c1e-9b7d-6f2a1e3d4c5b', token: TOKEN };
    expect(checkoutSchema.safeParse({ ...base, prescription }).success).toBe(true);
    expect(checkoutSchema.safeParse(base).success).toBe(true);
    for (const invalid of [{ ...prescription, token: 'x' }, { ...prescription, path: 'a.webp' }, { id: 'x', token: TOKEN }])
      expect(checkoutSchema.safeParse({ ...base, prescription: invalid }).success).toBe(false);
  });
});
