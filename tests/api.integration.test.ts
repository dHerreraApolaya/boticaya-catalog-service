import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const databaseUrl = process.env.BOTICAYA_TEST_DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test')) {
  throw new Error('Set BOTICAYA_TEST_DATABASE_URL to a disposable database ending in _test');
}
const pool = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
let server: Server;
let baseUrl: string;

const product = {
  id: 'product-0001',
  sku: 'BY-0001',
  name: 'Paracetamol 500 mg Vitaluna',
  category: 'Medicamentos',
  brand: 'Vitaluna',
  presentation: 'Paquete de 1 unidad',
  priceInCents: 450,
  availableQuantity: 5,
  inStock: true,
  requiresPrescription: false,
  isFeatured: true,
};
const orderInput = {
  contact: { fullName: 'Test Customer', email: 'test@example.org', phone: '999888777' },
  fulfillment: { type: 'pickup', pharmacyId: 'botica-1' },
  items: [{ productId: 'product-0001', quantity: 2 }],
};

beforeAll(async () => {
  const fixture = await readFile(new URL('../sql/catalogo-prueba.sql', import.meta.url), 'utf8');
  await pool.query(fixture.replace(/^\uFEFF/, ''));
  server = createApp(pool).listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await pool.query('TRUNCATE public.products');
  const fixture = await readFile(new URL('../sql/catalogo-prueba.sql', import.meta.url), 'utf8');
  await pool.query(fixture.replace(/^\uFEFF/, ''));
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  await pool.end();
});

describe('Express with real PostgreSQL', () => {
  it('returns exactly the Spring catalog contract and BY-0001 with five units', async () => {
    const response = await fetch(`${baseUrl}/api/products`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(await response.json()).toEqual([product]);
  });

  it('returns inventory and derives out-of-stock from the database', async () => {
    expect(await (await fetch(`${baseUrl}/api/inventory`)).json()).toEqual([
      { productId: product.id, sku: product.sku, availableQuantity: 5, inStock: true },
    ]);
    await pool.query('UPDATE public.products SET available_quantity = 0');
    expect(await (await fetch(`${baseUrl}/api/products`)).json()).toEqual([
      { ...product, availableQuantity: 0, inStock: false },
    ]);
  });

  it('keeps product ordering and handles an empty catalog', async () => {
    await pool.query(`INSERT INTO public.products SELECT 'product-0000', 'BY-0000', name,
      category, brand, presentation, price_in_cents, available_quantity, requires_prescription,
      is_featured FROM public.products WHERE id = 'product-0001'`);
    const products = await (await fetch(`${baseUrl}/api/products`)).json();
    expect(products.map((item: { id: string }) => item.id)).toEqual([
      'product-0000',
      'product-0001',
    ]);
    await pool.query('DELETE FROM public.products');
    expect(await (await fetch(`${baseUrl}/api/products`)).json()).toEqual([]);
  });

  it('handles invalid JSON, unsupported encoding and oversized payloads', async () => {
    for (const [body, type, status] of [
      ['{', 'application/json', 400],
      [JSON.stringify(orderInput), 'application/json; charset=iso-8859-1', 415],
      [JSON.stringify({ padding: 'x'.repeat(40000) }), 'application/json', 413],
    ] as const) {
      const response = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': type },
        body,
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: 'invalid_body' });
    }
  });

  it('returns a generic 503 on database failure and never substitutes seed data', async () => {
    vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('private connection details'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await fetch(`${baseUrl}/api/products`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'service_unavailable',
      message: 'Servicio temporalmente no disponible.',
    });
    expect(console.error).toHaveBeenCalledWith('API database operation failed', { code: 'unknown' });
  });

  it('keeps order reception off by default and returns JSON for unknown routes', async () => {
    const catalogOnly = createApp(pool).listen(0, '127.0.0.1');
    await once(catalogOnly, 'listening');
    try {
      const response = await fetch(
        `http://127.0.0.1:${(catalogOnly.address() as AddressInfo).port}/api/orders`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(orderInput),
        }
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: 'not_found' });
    } finally {
      await new Promise<void>((resolve) => catalogOnly.close(() => resolve()));
    }
  });
});
