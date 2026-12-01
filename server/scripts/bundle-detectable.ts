/**
 * Refreshes the copy of Discord's game list built into the desktop app (its offline/first-start
 * fallback): `pnpm --filter @klipt/server bundle-detectable`.
 */
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { slimDetectable, versionOf } from '../src/games/detectable.js';
import { DISCORD_DETECTABLE } from '../src/games/store.js';

const OUT = new URL('../../desktop/src-tauri/src/games/', import.meta.url);

const res = await fetch(DISCORD_DETECTABLE, { headers: { 'user-agent': 'Klipt', accept: 'application/json' } });
if (!res.ok) throw new Error(`Discord answered ${res.status}`);
const games = slimDetectable(await res.json());
if (!games?.length) throw new Error('Discord sent something that is not a game list');
const json = JSON.stringify(games);
await writeFile(new URL('detectable.json.gz', OUT), gzipSync(json, { level: 9 }));
await writeFile(new URL('detectable.version', OUT), versionOf(json));
console.log(`${games.length} games, version ${versionOf(json)}`);
