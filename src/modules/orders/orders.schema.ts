import { z } from 'zod';

const productId = z.string().trim().min(1).max(100);

export const cartSchema = z
  .object({
    items: z
      .array(z.object({ productId, quantity: z.number().int().min(1).max(1000) }).strict())
      .max(100),
  })
  .strict()
  .refine((cart) => new Set(cart.items.map((item) => item.productId)).size === cart.items.length, {
    path: ['items'],
    message: 'Duplicate products are not allowed',
  });

/** Today only pickup with cash on collection is offered (no delivery, no card). */
export const checkoutSchema = z
  .object({
    contact: z
      .object({
        fullName: z.string().trim().min(2).max(120),
        phone: z
          .string()
          .trim()
          .regex(/^9[0-9]{8}$/),
      })
      .strict(),
    fulfillment: z.object({ type: z.literal('pickup'), pickupPointId: z.uuid() }).strict(),
    payment: z.object({ method: z.literal('cash_on_pickup') }).strict(),
  })
  .strict();

export const idempotencyKeySchema = z.uuid().transform((value) => value.toLowerCase());
export const orderIdSchema = z.uuid();

export type CartInput = z.infer<typeof cartSchema>;
export type CheckoutInput = z.infer<typeof checkoutSchema>;
