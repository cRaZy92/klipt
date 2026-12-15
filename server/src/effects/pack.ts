import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { EffectsManifest, EffectsPackInfo } from '@klipt/shared';
import { readZipEntries, readZipEntry, safeZipName, ZipError } from './zip.js';

/** The biggest pack the admin can upload. */
export const MAX_PACK_BYTES = 1024 * 1024 * 1024;

export const effectsDir = (dataDir: string) => join(dataDir, 'effects');
export const PACK_FILE = 'pack.zip';
const INFO_FILE = 'pack.json';

const fileName = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/)
  .refine((n) => !n.includes('..'));

const entrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    name: z.string().trim().min(1).max(80),
    clip: z.enum(['play', 'freeze', 'replace']),
    durationMs: z.number().int().min(100).max(60_000),
    overlay: fileName.optional(),
    video: fileName.optional(),
    sound: fileName.optional(),
    thumb: fileName.optional(),
    tint: z.enum(['sepia']).optional(),
  })
  .refine((e) => e.clip !== 'replace' || e.video, { message: 'a replace effect needs a video' })
  .refine((e) => e.clip === 'replace' || !e.video, { message: 'only a replace effect has a video' })
  .refine((e) => !e.tint || e.clip === 'freeze', { message: 'only a freeze effect has a tint' })
  .refine((e) => e.clip !== 'play' || e.overlay || e.sound, { message: 'a play effect needs an overlay or a sound' });

const manifestSchema = z.object({ version: z.literal(1), effects: z.array(entrySchema).min(1).max(500) });

export class PackError extends Error {}

/** Checks the zip at `path`: safe names, a valid `effects.json`, and every file it names. */
export async function checkPack(path: string): Promise<EffectsManifest> {
  let entries;
  try {
    entries = await readZipEntries(path);
  } catch (e) {
    if (e instanceof ZipError) throw new PackError(e.message);
    throw e;
  }
  const bad = entries.find((e) => !safeZipName(e.name));
  if (bad) throw new PackError(`unsafe path in the zip: ${bad.name}`);
  const names = new Set(entries.map((e) => e.name));
  const manifestEntry = entries.find((e) => e.name === 'effects.json');
  if (!manifestEntry) throw new PackError('effects.json is missing');
  let json: unknown;
  try {
    json = JSON.parse((await readZipEntry(path, manifestEntry)).toString('utf8'));
  } catch (e) {
    throw new PackError(`effects.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new PackError(`effects.json: ${issue.path.join('.')}: ${issue.message}`);
  }
  const seen = new Set<string>();
  for (const e of parsed.data.effects) {
    if (seen.has(e.id)) throw new PackError(`effects.json: the id ${e.id} is used twice`);
    seen.add(e.id);
    for (const f of [e.overlay, e.video, e.sound, e.thumb]) {
      if (f && !names.has(`${e.id}/${f}`)) throw new PackError(`${e.id}/${f} is missing`);
    }
  }
  return parsed.data as EffectsManifest;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** The current pack's info, or null without one. */
export async function packInfo(dataDir: string): Promise<EffectsPackInfo | null> {
  try {
    return JSON.parse(await readFile(join(effectsDir(dataDir), INFO_FILE), 'utf8')) as EffectsPackInfo;
  } catch {
    return null;
  }
}

/** Makes the checked zip at `tmp` (in the effects folder) the pack, replacing any earlier one. */
export async function installPack(dataDir: string, tmp: string, manifest: EffectsManifest, size: number, hash: string): Promise<EffectsPackInfo> {
  const dir = effectsDir(dataDir);
  const info: EffectsPackInfo = {
    hash,
    size,
    count: manifest.effects.length,
    uploadedAt: new Date().toISOString(),
    effects: manifest.effects.map((e) => ({ id: e.id, name: e.name })),
  };
  // The info goes first: a pack.json without its zip reads as "no pack" (see packRoutes).
  await rm(join(dir, INFO_FILE), { force: true });
  await rename(tmp, join(dir, PACK_FILE));
  await writeFile(join(dir, `${INFO_FILE}.tmp`), JSON.stringify(info));
  await rename(join(dir, `${INFO_FILE}.tmp`), join(dir, INFO_FILE));
  return info;
}

/** The pack's info, only while its zip is really there. */
export async function currentPack(dataDir: string): Promise<EffectsPackInfo | null> {
  const info = await packInfo(dataDir);
  return info && existsSync(join(effectsDir(dataDir), PACK_FILE)) ? info : null;
}

export async function removePack(dataDir: string): Promise<void> {
  const dir = effectsDir(dataDir);
  await rm(join(dir, INFO_FILE), { force: true });
  await rm(join(dir, PACK_FILE), { force: true });
}

export async function ensureEffectsDir(dataDir: string): Promise<void> {
  await mkdir(effectsDir(dataDir), { recursive: true });
}
