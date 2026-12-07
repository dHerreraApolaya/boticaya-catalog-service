import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidImage, processProductImage, sniffImageType } from './imageProcessor.js';
import { createProductImagesRouter } from './productImages.router.js';
import { ProductNotFound, type ProductImagesService } from './productImages.service.js';
import { createSupabaseImageStorage, publicImageUrl } from './storage.js';

const secret = 's'.repeat(40);
const id = '6f1c2b8e-1f43-4a39-9d43-2f7d1c0d5a11';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (roles: string[]) => {
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: id, id, email: 'admin@example.test', roles, exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
};
const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 10, g: 120, b: 80, alpha: 0.5 } } })
    .withMetadata({ exif: { IFD0: { Copyright: 'secret-location' } } })
    .png()
    .toBuffer();

describe('image processor', () => {
  it('sniffs real formats from bytes, not names', async () => {
    expect(sniffImageType(await png(2, 2))).toBe('png');
    expect(sniffImageType(await sharp(await png(2, 2)).jpeg().toBuffer())).toBe('jpeg');
    expect(sniffImageType(await sharp(await png(2, 2)).webp().toBuffer())).toBe('webp');
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  });

  it('re-encodes to bounded WebP and drops metadata', async () => {
    const result = await processProductImage(await png(2400, 1200));
    expect(result).toMatchObject({ mimeType: 'image/webp', width: 1200, height: 600 });
    const metadata = await sharp(result.data).metadata();
    expect(metadata.format).toBe('webp');
    expect(metadata.exif).toBeUndefined();
    expect(metadata.hasAlpha).toBe(false);
  });

  it('does not upscale small photos', async () => {
    expect(await processProductImage(await png(300, 200))).toMatchObject({ width: 300, height: 200 });
  });

  it.each([
    ['empty', Buffer.alloc(0), 'too_large'],
    ['oversized', Buffer.alloc(5 * 1024 * 1024 + 1, 0xff), 'too_large'],
    ['html disguised', Buffer.from('<html><script>alert(1)</script></html>'), 'unsupported_type'],
    ['truncated jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a]), 'corrupt'],
  ])('rejects %s input', async (_name, input, reason) => {
    await expect(processProductImage(input)).rejects.toEqual(new InvalidImage(reason as InvalidImage['reason']));
  });
});

describe('storage', () => {
  it('uploads with the server key and refuses unsafe paths', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
    const storage = createSupabaseImageStorage({ url: 'https://ref.supabase.co/', serviceKey: 'k'.repeat(30), fetcher });
    await storage.upload('demo-product-0001/abc.webp', Buffer.from('x'), 'image/webp');
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ref.supabase.co/storage/v1/object/product-images/demo-product-0001/abc.webp');
    expect(init.headers).toMatchObject({ 'x-upsert': 'false', 'Content-Type': 'image/webp' });
    await expect(storage.upload('../secrets.webp', Buffer.from('x'), 'image/webp')).rejects.toThrow('Unsafe');
    await expect(storage.remove('a/b.png')).rejects.toThrow('Unsafe');
  });

  it('treats missing objects as already removed and surfaces other failures', async () => {
    const storage = (status: number) =>
      createSupabaseImageStorage({ url: 'https://ref.supabase.co', serviceKey: 'k'.repeat(30),
        fetcher: async () => new Response('', { status }) });
    await expect(storage(404).remove('a/b.webp')).resolves.toBeUndefined();
    await expect(storage(500).remove('a/b.webp')).rejects.toThrow('500');
    await expect(storage(400).upload('a/b.webp', Buffer.from('x'), 'image/webp')).rejects.toThrow('400');
  });

  it('builds encoded public URLs', () => {
    expect(publicImageUrl('https://ref.supabase.co/', 'product-images', 'p 1/a.webp')).toBe(
      'https://ref.supabase.co/storage/v1/object/public/product-images/p%201/a.webp',
    );
  });
});

describe('admin image routes', () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  const start = async (service: Partial<ProductImagesService>) => {
    const app = express();
    app.use(createProductImagesRouter(service as ProductImagesService, { accessTokenSecret: secret }));
    app.use(((error, _request, response, _next) => {
      response.status(error.status ?? 500).json({ error: 'failed' });
    }) as express.ErrorRequestHandler);
    const server = app.listen(0);
    close = () => server.close();
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('requires an administrator token', async () => {
    const base = await start({ list: vi.fn() });
    expect((await fetch(`${base}/api/admin/products/p1/images`)).status).toBe(401);
    const customer = await fetch(`${base}/api/admin/products/p1/images`, {
      headers: { Authorization: `Bearer ${token(['customer'])}` },
    });
    expect(customer.status).toBe(403);
    expect(customer.headers.get('cache-control')).toBe('no-store');
  });

  it('uploads, lists and deletes for administrators', async () => {
    const image = { id, productId: 'p1', url: 'https://x/y.webp', altText: 'Foto', width: 10, height: 10, displayOrder: 0 };
    const service = {
      upload: vi.fn(async () => image),
      list: vi.fn(async () => [image]),
      remove: vi.fn(async () => true),
    };
    const base = await start(service);
    const auth = { Authorization: `Bearer ${token(['customer', 'administrator'])}` };
    const body = await png(4, 4);
    const created = await fetch(`${base}/api/admin/products/p1/images?altText=Foto`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'image/png' }, body: new Uint8Array(body),
    });
    expect(created.status).toBe(201);
    expect(service.upload).toHaveBeenCalledWith('p1', expect.any(Buffer), 'Foto');
    expect(await (await fetch(`${base}/api/admin/products/p1/images`, { headers: auth })).json()).toEqual([image]);
    expect((await fetch(`${base}/api/admin/products/p1/images/${id}`, { method: 'DELETE', headers: auth })).status).toBe(204);
    service.remove.mockResolvedValueOnce(false);
    expect((await fetch(`${base}/api/admin/products/p1/images/${id}`, { method: 'DELETE', headers: auth })).status).toBe(404);
  });

  it('maps validation failures to clear responses', async () => {
    const service = { upload: vi.fn(), list: vi.fn(), remove: vi.fn() };
    const base = await start(service);
    const auth = { Authorization: `Bearer ${token(['administrator'])}` };
    const post = (path: string, type: string, body: BodyInit = 'x') =>
      fetch(`${base}${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': type }, body });
    expect((await post('/api/admin/products/p1/images', 'text/html')).status).toBe(415);
    expect((await post('/api/admin/products/bad%20id/images', 'image/png')).status).toBe(400);
    service.upload.mockRejectedValueOnce(new InvalidImage('unsupported_type'));
    const invalid = await post('/api/admin/products/p1/images', 'image/png');
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ error: 'unsupported_type' });
    service.upload.mockRejectedValueOnce(new ProductNotFound());
    expect((await post('/api/admin/products/p1/images', 'image/png')).status).toBe(404);
    expect((await fetch(`${base}/api/admin/products/p1/images/not-a-uuid`, { method: 'DELETE', headers: auth })).status).toBe(400);
  });
});
