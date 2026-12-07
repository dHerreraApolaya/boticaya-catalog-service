import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** Customer identity taken from an Identity-service access token (HS256). */
export interface Customer {
  readonly id: string;
  readonly email: string;
}

const headerSchema = z.object({ alg: z.literal('HS256'), typ: z.literal('JWT').optional() });
const claimsSchema = z.object({
  sub: z.uuid(),
  id: z.uuid(),
  email: z.email().max(254),
  roles: z.array(z.string()).max(20),
  exp: z.number().int(),
  iat: z.number().int().optional(),
});

const decode = (segment: string): unknown =>
  JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));

export function verifyAccessToken(
  token: string,
  secret: string,
  now: number = Date.now(),
  requiredRole: 'customer' | 'administrator' = 'customer',
): Customer | null {
  if (token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  const received = Buffer.from(signature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    if (!headerSchema.safeParse(decode(header)).success) return null;
    const claims = claimsSchema.safeParse(decode(payload));
    if (!claims.success) return null;
    const { sub, id, email, roles, exp } = claims.data;
    if (sub !== id || exp * 1000 <= now || !roles.includes(requiredRole)) return null;
    return { id, email: email.toLowerCase() };
  } catch {
    return null;
  }
}
