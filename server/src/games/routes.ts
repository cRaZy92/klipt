import type { FastifyInstance } from 'fastify';

export async function gameRoutes(app: FastifyInstance): Promise<void> {
  // The game list the desktop app matches running programs against. Public: the app keeps it
  // fresh while logged out too, and the data is Discord's public list.
  app.get('/api/games/detectable', async (req, reply) => {
    const list = app.games.current();
    if (!list) return reply.code(503).header('cache-control', 'no-store').send({ error: 'not_ready' });
    const etag = `"${list.version}"`;
    reply.header('etag', etag).header('cache-control', 'public, max-age=300');
    const asked = req.headers['if-none-match'];
    if (asked && asked.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) return reply.code(304).send();
    return reply.header('content-type', 'application/json').header('content-encoding', 'gzip').send(list.gzip);
  });
}
