import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import type { EffectsPackInfo } from '@klipt/shared';
import { requireAdmin, requireUser } from '../auth/plugin.js';
import { checkPack, currentPack, effectsDir, ensureEffectsDir, installPack, MAX_PACK_BYTES, PACK_FILE, PackError, removePack } from './pack.js';

const ZIP_TYPES = ['application/zip', 'application/x-zip-compressed'];

class TooBig extends Error {}

/**
 * The meme effects pack: the admin uploads one zip (website or app), every logged-in user can
 * download it. Its files never leave the server otherwise (they're copyrighted originals).
 */
export async function effectsRoutes(app: FastifyInstance): Promise<void> {
  const { config } = app;
  const dir = effectsDir(config.dataDir);
  await ensureEffectsDir(config.dataDir);
  let uploading = false;

  const current = (): Promise<EffectsPackInfo | null> => currentPack(config.dataDir);

  // The body is streamed to disk by the handler, not buffered: a pack can be up to 1 GiB.
  app.addContentTypeParser(ZIP_TYPES, (_req, _payload, done) => done(null));

  app.get('/api/effects', { preHandler: requireUser }, async (_req, reply) => {
    const info = await current();
    if (!info) return reply.code(204).send();
    return info;
  });

  // Resumable with Range (served by @fastify/static).
  app.get('/api/effects/pack.zip', { preHandler: requireUser }, async (_req, reply) => {
    const info = await current();
    if (!info) return reply.code(404).send({ error: 'not_found' });
    reply.header('etag', `"${info.hash}"`);
    reply.header('cache-control', 'private, no-cache');
    return reply.sendFile(PACK_FILE, dir, { cacheControl: false, etag: false, lastModified: false });
  });

  app.put('/api/admin/effects', { preHandler: requireAdmin }, async (req, reply) => {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!ZIP_TYPES.includes(type)) return reply.code(415).send({ error: 'invalid_request', message: 'Send the pack as a zip.' });
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (declared > MAX_PACK_BYTES) return reply.code(413).send({ error: 'too_big', message: 'The pack can be at most 1 GiB.' });
    if (Number.isFinite(declared) && !(await app.disk.roomFor(declared))) {
      return reply.code(507).send({ error: 'disk_full', message: 'The server is out of space.' });
    }
    if (uploading) return reply.code(409).send({ error: 'busy', message: 'Another pack is being uploaded.' });
    uploading = true;
    const tmp = join(dir, `.upload-${randomUUID()}.zip`);
    try {
      const hash = createHash('sha256');
      let size = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          if (size > MAX_PACK_BYTES) return cb(new TooBig());
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      try {
        await pipeline(req.raw, count, createWriteStream(tmp));
      } catch (e) {
        if (e instanceof TooBig) return reply.code(413).send({ error: 'too_big', message: 'The pack can be at most 1 GiB.' });
        throw e;
      }
      if (size === 0) return reply.code(400).send({ error: 'invalid_request', message: 'The file is empty.' });
      let manifest;
      try {
        manifest = await checkPack(tmp);
      } catch (e) {
        if (e instanceof PackError) return reply.code(422).send({ error: 'invalid_pack', message: `Not a valid effects pack: ${e.message}` });
        throw e;
      }
      const info = await installPack(config.dataDir, tmp, manifest, size, hash.digest('hex'));
      req.log.info({ hash: info.hash, count: info.count, size }, 'effects pack uploaded');
      return info;
    } finally {
      uploading = false;
      await rm(tmp, { force: true });
    }
  });

  app.delete('/api/admin/effects', { preHandler: requireAdmin }, async (_req, reply) => {
    await removePack(config.dataDir);
    return reply.code(204).send();
  });
}
