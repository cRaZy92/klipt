import { describe, expect, it } from 'vitest';
import { slimDetectable, versionOf } from '../src/games/detectable.js';

describe('slimDetectable', () => {
  it('keeps exe patterns, lower-cased with / separators, drops launchers and > patterns', () => {
    const out = slimDetectable([
      {
        id: '1',
        name: 'CS2',
        icon_hash: 'ab',
        third_party_skus: [{ distributor: 'xbox', id: 'X1' }, { distributor: 'steam', id: '730' }],
        executables: [
          { name: 'Win64\\CS2.exe', os: 'win32', is_launcher: false },
          { name: '>javaw.exe', os: 'win32', is_launcher: false },
          { name: 'launcher.exe', os: 'win32', is_launcher: true },
        ],
      },
      { id: '2', name: 'NoExe', icon_hash: null, third_party_skus: [], executables: [] },
      { id: '3', name: 'OnlyLauncher', icon_hash: null, third_party_skus: [], executables: [{ name: 'l.exe', is_launcher: true }] },
    ]);
    expect(out).toEqual([{ n: 'CS2', d: '1', i: 'ab', s: 730, x: ['win64/cs2.exe'] }]);
  });

  it('returns null for something that is not a list', () => {
    expect(slimDetectable({ message: 'x' })).toBeNull();
    expect(slimDetectable(null)).toBeNull();
  });

  it('ignores a non-numeric steam sku and skips malformed entries', () => {
    const out = slimDetectable([
      { id: '1', name: 'A', icon_hash: null, third_party_skus: [{ distributor: 'steam', id: 'abc' }], executables: [{ name: 'a.exe' }] },
      { id: 5, name: 'Bad id', executables: [{ name: 'b.exe' }] },
      { id: '6', name: '', executables: [{ name: 'c.exe' }] },
      'junk',
      { id: '7', name: 'NoList', executables: 'x' },
    ]);
    expect(out).toEqual([{ n: 'A', d: '1', i: null, s: null, x: ['a.exe'] }]);
  });
});

describe('versionOf', () => {
  it('is stable for equal content and changes otherwise', () => {
    expect(versionOf('[1]')).toBe(versionOf('[1]'));
    expect(versionOf('[1]')).not.toBe(versionOf('[2]'));
    expect(versionOf('[1]')).toMatch(/^[0-9a-f]{16}$/);
  });
});
