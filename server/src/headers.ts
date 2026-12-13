import type { FastifyInstance } from 'fastify';

/**
 * Safety headers on every answer: browsers never guess a file's type (people upload pictures and
 * videos), links out never carry a page's full address (link-only clip ids are secrets), and no
 * other site may show Klipt's pages in a frame (so a hidden page can't trick a click on Delete).
 */
export function safetyHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('text/html')) {
      reply.header('x-frame-options', 'DENY');
      reply.header('content-security-policy', "frame-ancestors 'none'");
    }
    return payload;
  });
}
