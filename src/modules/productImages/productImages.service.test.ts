import type { Pool } from 'pg';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { ProductNotFound, createProductImagesService } from './productImages.service.js';

const ROW = {
  id: 'img-1', product_id: 'Prod 1/X', storage_path: 'prod-1-x/a.webp', alt_text: 'Paracetamol',
  width: 600, height: 400, display_order: 0,
};

const setup = (options: { product?: boolean; insertFails?: boolean; deleted?: boolean; removeFails?: boolean } = {}) => {
  const queries: { sql: string; values?: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    queries.push({ sql, values });
    if (sql.includes('SELECT name FROM public.products'))
      return { rows: options.product === false ? [] : [{ name: 'Paracetamol 500 mg' }] };
    if (sql.includes('INSERT INTO public.product_images')) {
      if (options.insertFails) throw new Error('db down');
      return { rows: [ROW] };
    }
    if (sql.includes('DELETE FROM public.product_images'))
      return { rows: options.deleted === false ? [] : [{ storage_path: ROW.storage_path }] };
    if (sql.includes("status = 'published'")) return { rows: [ROW] };
    return { rows: [] };
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: async () => client, query } as unknown as Pool;
  const storage = {
    upload: vi.fn(async () => undefined),
    remove: vi.fn(async () => {
      if (options.removeFails) throw new Error('storage down');
    }),
  };
  const service = createProductImagesService({ pool, storage, supabaseUrl: 'https://project.supabase.co' });
  return { service, storage, queries, client };
};

const photo = () => sharp({ create: { width: 40, height: 20, channels: 3, background: '#fff' } }).png().toBuffer();
const url = 'https://project.supabase.co/storage/v1/object/public/product-images/prod-1-x/a.webp';

describe('product images service', () => {
  it('lists published images with public urls', async () => {
    const { service } = setup();
    expect(await service.list('p1')).toEqual([
      { id: 'img-1', productId: 'Prod 1/X', url, altText: 'Paracetamol', width: 600, height: 400, displayOrder: 0 },
    ]);
  });

  it('stores the re-encoded file under a safe folder and records it in one transaction', async () => {
    const { service, storage, queries } = setup();
    const image = await service.upload('Prod 1/X', await photo(), '   ');
    expect(image.url).toBe(url);
    const [path, , mime] = storage.upload.mock.calls[0] as unknown as [string, Buffer, string];
    expect(path).toMatch(/^prod-1-x\/[0-9a-f-]{36}\.webp$/);
    expect(mime).toBe('image/webp');
    const insert = queries.find((q) => q.sql.includes('INSERT INTO public.product_images'))!;
    expect(insert.values![3]).toBe('Paracetamol 500 mg');
    expect(queries.map((q) => q.sql)).toContain('COMMIT');
  });

  it('rejects unknown products before touching storage', async () => {
    const { service, storage } = setup({ product: false });
    await expect(service.upload('ghost', await photo())).rejects.toBeInstanceOf(ProductNotFound);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('removes the uploaded file when the database insert fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { service, storage, queries } = setup({ insertFails: true, removeFails: true });
    await expect(service.upload('%%%', await photo(), 'Caja')).rejects.toThrow('db down');
    const [path] = storage.upload.mock.calls[0] as unknown as [string];
    expect(path).toMatch(/^product\//);
    expect(storage.remove).toHaveBeenCalledWith(path);
    expect(queries.map((q) => q.sql)).toContain('ROLLBACK');
    expect(error).toHaveBeenCalledWith('Orphan product image could not be removed');
  });

  it('deletes the row first and then the file', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { service, storage } = setup({ removeFails: true });
    expect(await service.remove('p1', 'img-1')).toBe(true);
    expect(storage.remove).toHaveBeenCalledWith(ROW.storage_path);
    expect(error).toHaveBeenCalledWith('Unused product image could not be removed');
    expect(await setup({ deleted: false }).service.remove('p1', 'img-2')).toBe(false);
  });

  it('rolls back a failed delete', async () => {
    const { service, client } = setup();
    client.query.mockImplementationOnce(async () => ({ rows: [] })).mockRejectedValueOnce(new Error('locked'));
    await expect(service.remove('p1', 'img-1')).rejects.toThrow('locked');
    expect(client.release).toHaveBeenCalled();
  });
});
