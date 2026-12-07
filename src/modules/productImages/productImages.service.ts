import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { processProductImage } from './imageProcessor.js';
import { PRODUCT_IMAGES_BUCKET, publicImageUrl, type ImageStorage } from './storage.js';

export class ProductNotFound extends Error {
  constructor() {
    super('product_not_found');
  }
}

export interface StoredImage {
  id: string;
  productId: string;
  url: string;
  altText: string;
  width: number;
  height: number;
  displayOrder: number;
}

const folderFor = (productId: string) =>
  productId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'product';

/** The service login role defaults to read-only transactions; writes open one explicitly. */
async function write<T extends object>(pool: Pool, text: string, values: unknown[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ WRITE');
    const result = await client.query<T>(text, values);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createProductImagesService(options: { pool: Pool; storage: ImageStorage; supabaseUrl: string }) {
  const { pool, storage, supabaseUrl } = options;
  const toView = (row: {
    id: string; product_id: string; storage_path: string; alt_text: string;
    width: number; height: number; display_order: number;
  }): StoredImage => ({
    id: row.id,
    productId: row.product_id,
    url: publicImageUrl(supabaseUrl, PRODUCT_IMAGES_BUCKET, row.storage_path),
    altText: row.alt_text,
    width: row.width,
    height: row.height,
    displayOrder: row.display_order,
  });

  return {
    async list(productId: string): Promise<StoredImage[]> {
      const result = await pool.query(
        `SELECT id, product_id, storage_path, alt_text, width, height, display_order
         FROM public.product_images WHERE product_id = $1 AND status = 'published'
         ORDER BY display_order, id`,
        [productId],
      );
      return result.rows.map(toView);
    },

    async upload(productId: string, input: Buffer, altText?: string): Promise<StoredImage> {
      const product = await pool.query<{ name: string }>('SELECT name FROM public.products WHERE id = $1', [productId]);
      if (!product.rows[0]) throw new ProductNotFound();
      const image = await processProductImage(input);
      const path = `${folderFor(productId)}/${randomUUID()}.webp`;
      await storage.upload(path, image.data, image.mimeType);
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ WRITE');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [productId]);
        const inserted = await client.query(
          `INSERT INTO public.product_images
             (product_id, bucket, storage_path, alt_text, mime_type, byte_size, width, height, display_order, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             (SELECT coalesce(max(display_order) + 1, 0) FROM public.product_images WHERE product_id = $1),
             'published')
           RETURNING id, product_id, storage_path, alt_text, width, height, display_order`,
          [productId, PRODUCT_IMAGES_BUCKET, path, (altText?.trim() || product.rows[0].name).slice(0, 300),
            image.mimeType, image.byteSize, image.width, image.height],
        );
        await client.query('COMMIT');
        return toView(inserted.rows[0]);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        await storage.remove(path).catch(() => console.error('Orphan product image could not be removed'));
        throw error;
      } finally {
        client.release();
      }
    },

    async remove(productId: string, imageId: string): Promise<boolean> {
      const deleted = await write<{ storage_path: string }>(pool,
        'DELETE FROM public.product_images WHERE id = $1 AND product_id = $2 RETURNING storage_path',
        [imageId, productId],
      );
      const row = deleted.rows[0];
      if (!row) return false;
      // The catalog stops pointing at the file first; a failed file delete only leaves an unused object.
      await storage.remove(row.storage_path).catch(() => console.error('Unused product image could not be removed'));
      return true;
    },
  };
}

export type ProductImagesService = ReturnType<typeof createProductImagesService>;
