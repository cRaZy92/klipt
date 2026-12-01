import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { parseAppId } from '../web/steamArt.js';
import { createGameIcons } from './icons.js';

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

  // A game's round icon (Steam's, else Discord's) for chips and clip cards. Public: the app's
  // <img> can't send a login, and only games in the list or on a clip are looked up.
  const icons = createGameIcons({ dir: join(app.config.dataDir, 'games'), games: app.games, db: app.db, fetch: app.outgoingFetch });
  app.get('/game-icon', async (req, reply) => {
    const q = req.query as { steam?: unknown; name?: unknown };
    const steam = typeof q.steam === 'string' ? parseAppId(q.steam) : null;
    const name = typeof q.name === 'string' && q.name.trim() && q.name.length <= 200 ? q.name.trim() : null;
    const { url, temporary } = steam !== null || name ? await icons.iconFor({ steam, name }) : { url: null, temporary: false };
    // A stand-in while Steam's icon is being looked up: ask again soon.
    const maxAge = temporary ? 60 : url ? 86400 : 600;
    reply.header('cache-control', `public, max-age=${maxAge}`);
    if (!url) return reply.code(404).send();
    return reply.redirect(url, 302);
  });
}
