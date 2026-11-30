'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { deriveKey, seal, open } = require('../src/crypto');

test('a sealed frame opens only with the same key and unmodified', () => {
  const key = deriveKey('secret one');
  const frame = seal(key, { t: 'q', text: 'héllo ✓' });
  assert.deepStrictEqual(open(key, frame), { t: 'q', text: 'héllo ✓' });
  assert.strictEqual(open(deriveKey('secret two'), frame), null);
  const tampered = Buffer.from(frame);
  tampered[tampered.length - 1] ^= 1;
  assert.strictEqual(open(key, tampered), null);
  assert.strictEqual(open(key, Buffer.from('not a frame')), null);
});
