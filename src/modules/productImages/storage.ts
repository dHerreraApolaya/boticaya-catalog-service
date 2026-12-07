export const PRODUCT_IMAGES_BUCKET = 'product-images';

export const categoryImagePath = (slug: string) => `categories/${slug}.webp`;

export interface ImageStorage {
  upload(path: string, data: Buffer, contentType: string, options?: { replace?: boolean; cacheSeconds?: number }): Promise<void>;
  remove(path: string): Promise<void>;
}

const SAFE_PATH = /^[a-z0-9-]+(\/[a-z0-9-]+)*\.webp$/i;

/** Supabase Storage over its REST API; the service key stays on the server. */
export function createSupabaseImageStorage(options: {
  url: string;
  serviceKey: string;
  bucket?: string;
  fetcher?: typeof fetch;
}): ImageStorage {
  const base = `${options.url.replace(/\/$/, '')}/storage/v1/object/${options.bucket ?? PRODUCT_IMAGES_BUCKET}`;
  const fetcher = options.fetcher ?? fetch;
  const headers = { Authorization: `Bearer ${options.serviceKey}`, apikey: options.serviceKey };
  const target = (path: string) => {
    if (!SAFE_PATH.test(path)) throw new Error('Unsafe storage path');
    return `${base}/${path}`;
  };
  return {
    async upload(path, data, contentType, uploadOptions) {
      const response = await fetcher(target(path), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': contentType, 'Cache-Control': `max-age=${uploadOptions?.cacheSeconds ?? 31536000}`, 'x-upsert': uploadOptions?.replace ? 'true' : 'false' },
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`Storage upload failed with status ${response.status}`);
    },
    async remove(path) {
      const response = await fetcher(target(path), {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok && response.status !== 404) throw new Error(`Storage delete failed with status ${response.status}`);
    },
  };
}

export const publicImageUrl = (supabaseUrl: string, bucket: string, storagePath: string) =>
  `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/${encodeURIComponent(bucket)}/${storagePath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
