import { describe, expect, it } from 'vitest';
import { hasNul } from '../src/nulChars.js';

describe('hasNul', () => {
  it('finds a NUL in strings, keys, and nested objects and arrays', () => {
    expect(hasNul('a\u0000b')).toBe(true);
    expect(hasNul({ a: ['ok', { b: 'x\u0000' }] })).toBe(true);
    expect(hasNul({ ['k\u0000']: 1 })).toBe(true);
    expect(hasNul({ a: ['ok', { b: 'x' }], n: 0, z: null })).toBe(false);
  });

  it('leaves binary bodies alone, and quickly: a GIF or picture is all bytes, NULs included', () => {
    const body = Buffer.alloc(15 * 1024 * 1024); // all zero bytes, as large as a GIF may be
    const start = performance.now();
    expect(hasNul(body)).toBe(false);
    expect(hasNul(new Uint8Array(1024))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
