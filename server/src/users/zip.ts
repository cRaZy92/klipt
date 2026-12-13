import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

/**
 * A ZIP archive written as it is sent, without compression (videos and pictures don't shrink).
 *
 * Each file is read twice: once for its CRC-32, then again into the archive. That keeps every
 * size and checksum in the local header (no data descriptors), which every unzip tool reads,
 * and the archive's whole length is known before the first byte (`zipSize`), so the browser
 * can show real progress. ZIP64 records are added only where an offset or size needs them.
 */

export interface ZipEntry {
  /** The path inside the archive (UTF-8, `/` between folders). */
  name: string;
  /** The file on disk. */
  path: string;
  /** Its size in bytes, from `stat`: the archive's length is worked out from these. */
  size: number;
  /** Shown as the file's date when unpacked. */
  modified: Date;
}

const MAX32 = 0xffffffff;
const LOCAL = 30;
const CENTRAL = 46;
const END = 22;
const END64 = 56;
const LOCATOR64 = 20;
const UTF8 = 1 << 11;

/** The ZIP64 extra field a local header needs: both sizes, only for a file of 4 GiB or more. */
const localExtraLength = (e: ZipEntry) => (e.size >= MAX32 ? 4 + 16 : 0);

/** The central directory's ZIP64 extra: sizes for a huge file, the offset once past 4 GiB. */
function centralExtra(e: ZipEntry, offset: number): Buffer {
  const fields: number[] = [];
  if (e.size >= MAX32) fields.push(e.size, e.size);
  if (offset >= MAX32) fields.push(offset);
  if (!fields.length) return Buffer.alloc(0);
  const b = Buffer.alloc(4 + 8 * fields.length);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(8 * fields.length, 2);
  fields.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
  return b;
}

const WALL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Bratislava',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** `d` on a clock in Slovakia, where the site shows its dates (the server itself runs in UTC). */
export function wallClock(d: Date): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = WALL_CLOCK.formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** "2026-12-13": `d`'s day in Slovakia. */
export function wallDay(d: Date): string {
  const c = wallClock(d);
  return `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
}

/** MS-DOS date and time (local fields, here Slovak time; 2-second steps), clamped to 1980–2107. */
function dosTime(d: Date): { time: number; date: number } {
  const c = wallClock(d);
  const year = Math.min(Math.max(c.year, 1980), 2107);
  if (year !== c.year) return { time: 0, date: ((year - 1980) << 9) | (1 << 5) | 1 };
  return {
    time: (c.hour << 11) | (c.minute << 5) | (c.second >> 1),
    date: ((year - 1980) << 9) | (c.month << 5) | c.day,
  };
}

/** The archive's length in bytes, for `content-length`. */
export function zipSize(entries: ZipEntry[]): number {
  let offset = 0;
  let central = 0;
  for (const e of entries) {
    const name = Buffer.byteLength(e.name);
    central += CENTRAL + name + centralExtra(e, offset).length;
    offset += LOCAL + name + localExtraLength(e) + e.size;
  }
  return offset + central + (needsZip64(entries.length, offset, central) ? END64 + LOCATOR64 : 0) + END;
}

const needsZip64 = (count: number, centralOffset: number, centralSize: number) =>
  count >= 0xffff || centralOffset >= MAX32 || centralSize >= MAX32;

async function fileCrc(path: string): Promise<number> {
  let crc = 0;
  for await (const chunk of createReadStream(path)) crc = crc32(chunk as Buffer, crc);
  return crc;
}

/**
 * The archive, as a stream. A file that changed size since `stat` would break the promised
 * length, so the stream fails instead of sending a damaged archive.
 */
export function zipStream(entries: ZipEntry[]): Readable {
  async function* generate(): AsyncGenerator<Buffer> {
    const central: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name);
      const crc = await fileCrc(e.path);
      const { time, date } = dosTime(e.modified);
      const big = e.size >= MAX32;

      const local = Buffer.alloc(LOCAL + name.length + localExtraLength(e));
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(big ? 45 : 20, 4);
      local.writeUInt16LE(UTF8, 6);
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc >>> 0, 14);
      local.writeUInt32LE(big ? MAX32 : e.size, 18);
      local.writeUInt32LE(big ? MAX32 : e.size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(localExtraLength(e), 28);
      name.copy(local, LOCAL);
      if (big) {
        const at = LOCAL + name.length;
        local.writeUInt16LE(0x0001, at);
        local.writeUInt16LE(16, at + 2);
        local.writeBigUInt64LE(BigInt(e.size), at + 4);
        local.writeBigUInt64LE(BigInt(e.size), at + 12);
      }
      yield local;

      let sent = 0;
      for await (const chunk of createReadStream(e.path)) {
        sent += (chunk as Buffer).length;
        if (sent > e.size) throw new Error(`${e.path} grew while it was being zipped`);
        yield chunk as Buffer;
      }
      if (sent !== e.size) throw new Error(`${e.path} shrank while it was being zipped`);

      const extra = centralExtra(e, offset);
      const entry = Buffer.alloc(CENTRAL + name.length + extra.length);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE((3 << 8) | 45, 4); // made on Unix
      entry.writeUInt16LE(big || offset >= MAX32 ? 45 : 20, 6);
      entry.writeUInt16LE(UTF8, 8);
      entry.writeUInt16LE(0, 10);
      entry.writeUInt16LE(time, 12);
      entry.writeUInt16LE(date, 14);
      entry.writeUInt32LE(crc >>> 0, 16);
      entry.writeUInt32LE(big ? MAX32 : e.size, 20);
      entry.writeUInt32LE(big ? MAX32 : e.size, 24);
      entry.writeUInt16LE(name.length, 28);
      entry.writeUInt16LE(extra.length, 30);
      // comment length, disk, internal attributes: 0
      entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
      entry.writeUInt32LE(offset >= MAX32 ? MAX32 : offset, 42);
      name.copy(entry, CENTRAL);
      extra.copy(entry, CENTRAL + name.length);
      central.push(entry);

      offset += local.length + e.size;
    }

    const dir = Buffer.concat(central);
    yield dir;
    const zip64 = needsZip64(entries.length, offset, dir.length);
    if (zip64) {
      const end64 = Buffer.alloc(END64);
      end64.writeUInt32LE(0x06064b50, 0);
      end64.writeBigUInt64LE(BigInt(END64 - 12), 4);
      end64.writeUInt16LE((3 << 8) | 45, 12);
      end64.writeUInt16LE(45, 14);
      // this disk, disk with the directory: 0
      end64.writeBigUInt64LE(BigInt(entries.length), 24);
      end64.writeBigUInt64LE(BigInt(entries.length), 32);
      end64.writeBigUInt64LE(BigInt(dir.length), 40);
      end64.writeBigUInt64LE(BigInt(offset), 48);
      const locator = Buffer.alloc(LOCATOR64);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(offset + dir.length), 8);
      locator.writeUInt32LE(1, 16);
      yield Buffer.concat([end64, locator]);
    }
    const end = Buffer.alloc(END);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(entries.length, 0xffff), 8);
    end.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
    end.writeUInt32LE(Math.min(dir.length, MAX32), 12);
    end.writeUInt32LE(Math.min(offset, MAX32), 16);
    yield end;
  }
  return Readable.from(generate(), { objectMode: false });
}
