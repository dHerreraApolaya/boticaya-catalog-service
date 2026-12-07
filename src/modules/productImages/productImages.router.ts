import express, { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { verifyAccessToken } from '../orders/accessToken.js';
import { InvalidImage, MAX_UPLOAD_BYTES } from './imageProcessor.js';
import { ProductNotFound, type ProductImagesService } from './productImages.service.js';

const productIdSchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/);
const imageIdSchema = z.uuid();
const altTextSchema = z.string().trim().max(300).optional();

const IMAGE_MESSAGES: Record<InvalidImage['reason'], string> = {
  too_large: 'La imagen supera los 5 MB.',
  unsupported_type: 'Sube una imagen JPG, PNG o WebP.',
  corrupt: 'No pudimos leer la imagen. Prueba con otro archivo.',
};

/**
 * Administrator-only product image management. Uploads are re-encoded server-side
 * before they reach public storage; the client never chooses the stored path or bytes.
 */
export function createProductImagesRouter(service: ProductImagesService, options: { accessTokenSecret: string }) {
  const router = Router();
  const requireAdmin: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    const header = request.get('Authorization');
    const admin = header?.startsWith('Bearer ')
      ? verifyAccessToken(header.slice(7), options.accessTokenSecret, Date.now(), 'administrator')
      : null;
    if (!admin) {
      response.status(header ? 403 : 401).json({ error: 'forbidden', message: 'Necesitas una cuenta de administrador.' });
      return;
    }
    next();
  };

  router.use('/api/admin', requireAdmin);

  router.get('/api/admin/products/:productId/images', async (request, response) => {
    const productId = productIdSchema.safeParse(request.params.productId);
    if (!productId.success) return void response.status(400).json({ error: 'invalid_request' });
    response.json(await service.list(productId.data));
  });

  router.post(
    '/api/admin/products/:productId/images',
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: MAX_UPLOAD_BYTES }),
    async (request, response) => {
      const productId = productIdSchema.safeParse(request.params.productId);
      const altText = altTextSchema.safeParse(request.query.altText);
      if (!productId.success || !altText.success)
        return void response.status(400).json({ error: 'invalid_request', message: 'Revisa los datos enviados.' });
      if (!Buffer.isBuffer(request.body) || request.body.length === 0)
        return void response.status(415).json({ error: 'unsupported_type', message: IMAGE_MESSAGES.unsupported_type });
      try {
        response.status(201).json(await service.upload(productId.data, request.body, altText.data));
      } catch (error) {
        if (error instanceof InvalidImage)
          return void response.status(422).json({ error: error.reason, message: IMAGE_MESSAGES[error.reason] });
        if (error instanceof ProductNotFound)
          return void response.status(404).json({ error: 'product_not_found', message: 'El producto no existe.' });
        throw error;
      }
    },
  );

  router.delete('/api/admin/products/:productId/images/:imageId', async (request, response) => {
    const productId = productIdSchema.safeParse(request.params.productId);
    const imageId = imageIdSchema.safeParse(request.params.imageId);
    if (!productId.success || !imageId.success) return void response.status(400).json({ error: 'invalid_request' });
    const removed = await service.remove(productId.data, imageId.data);
    if (!removed) return void response.status(404).json({ error: 'not_found' });
    response.status(204).end();
  });

  return router;
}
