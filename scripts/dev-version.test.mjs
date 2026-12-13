import { test } from 'node:test';
import assert from 'node:assert/strict';
import { devVersion } from './dev-version.mjs';

test('a dev build is the next patch, pre-release numbered by the CI run', () => {
  assert.equal(devVersion('1.15.1', 412), '1.15.2-dev.412');
  assert.equal(devVersion('2.0.9', 1), '2.0.10-dev.1');
});

test("refuses a version that isn't X.Y.Z", () => {
  assert.throws(() => devVersion('1.15', 1));
});
