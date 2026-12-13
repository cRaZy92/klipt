import type { FastifyInstance } from 'fastify';

/**
 * Whether `value` holds a string with a NUL character, anywhere inside (objects and arrays too).
 * Binary bodies (a GIF, a picture, an upload stream) are not looked into: they are bytes,
 * NULs included, and not stored as text; walking one byte by byte took seconds per MB.
 */
export function hasNul(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (depth > 32 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasNul(v, depth + 1));
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || typeof (value as { pipe?: unknown }).pipe === 'function') return false;
  return Object.entries(value).some(([k, v]) => k.includes('\u0000') || hasNul(v, depth + 1));
}

/**
 * Refuses requests whose path, query or JSON body holds a NUL character. Postgres text can't hold
 * one, so the query would fail and the request end in a 500; an API call gets a 400 instead, and
 * a page the usual "not found".
 */
export function refuseNul(app: FastifyInstance): void {
  app.addHook('preValidation', async (req, reply) => {
    if (!hasNul(req.params) && !hasNul(req.query) && !hasNul(req.body)) return;
    if (req.url.startsWith('/api/')) return reply.code(400).send({ error: 'invalid_request' });
    return reply.callNotFound();
  });
}
