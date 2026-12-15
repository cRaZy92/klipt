import { open, type FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

/** One file in a zip, from its central directory. */
export interface ZipEntry {
  name: string;
  /** 0 = stored, 8 = deflated; others are refused when read. */
  method: number;
  compressedSize: number;
  size: number;
  /** Where the entry's local header starts. */
  offset: number;
}

export class ZipError extends Error {}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

async function readAt(fh: FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  if (bytesRead !== len) throw new ZipError('the zip is cut short');
  return buf;
}

/** The entries of the zip at `path` (no ZIP64: the pack stays far below 4 GiB). */
export async function readZipEntries(path: string): Promise<ZipEntry[]> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 22) throw new ZipError('not a zip');
    // The end record sits in the last 22 bytes plus up to 64 KiB of comment.
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD) {
        at = i;
        break;
      }
    }
    if (at < 0) throw new ZipError('not a zip');
    const count = tail.readUInt16LE(at + 10);
    const dirSize = tail.readUInt32LE(at + 12);
    const dirOffset = tail.readUInt32LE(at + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw new ZipError('ZIP64 is not supported');
    if (dirOffset + dirSize > size) throw new ZipError('the zip is cut short');
    const dir = await readAt(fh, dirOffset, dirSize);
    const entries: ZipEntry[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw new ZipError('bad central directory');
      const flags = dir.readUInt16LE(p + 8);
      const nameLen = dir.readUInt16LE(p + 28);
      const extraLen = dir.readUInt16LE(p + 30);
      const commentLen = dir.readUInt16LE(p + 32);
      if (flags & 1) throw new ZipError('encrypted zips are not supported');
      const entry: ZipEntry = {
        method: dir.readUInt16LE(p + 10),
        compressedSize: dir.readUInt32LE(p + 20),
        size: dir.readUInt32LE(p + 24),
        offset: dir.readUInt32LE(p + 42),
        name: dir.toString('utf8', p + 46, p + 46 + nameLen),
      };
      if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff || entry.offset === 0xffffffff) {
        throw new ZipError('ZIP64 is not supported');
      }
      if (entry.offset + entry.compressedSize > size) throw new ZipError('the zip is cut short');
      entries.push(entry);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/** The contents of `entry` (meant for small files such as `effects.json`). */
export async function readZipEntry(path: string, entry: ZipEntry, maxBytes = 1024 * 1024): Promise<Buffer> {
  if (entry.size > maxBytes || entry.compressedSize > maxBytes) throw new ZipError(`${entry.name} is too big`);
  const fh = await open(path, 'r');
  try {
    const head = await readAt(fh, entry.offset, 30);
    if (head.readUInt32LE(0) !== LOCAL) throw new ZipError('bad local header');
    const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    const raw = await readAt(fh, start, entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) {
      const out = inflateRawSync(raw, { maxOutputLength: maxBytes });
      if (out.length !== entry.size) throw new ZipError(`${entry.name} is damaged`);
      return out;
    }
    throw new ZipError(`${entry.name} uses an unsupported compression`);
  } finally {
    await fh.close();
  }
}

/** A name that stays inside the zip's folder: relative, no `..`, no backslashes or drive letters. */
export function safeZipName(name: string): boolean {
  if (!name || name.length > 255 || name.startsWith('/') || name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) {
    return false;
  }
  return name.split('/').every((part, i, all) => part !== '..' && part !== '.' && (part !== '' || i === all.length - 1));
}
