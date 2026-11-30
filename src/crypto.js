'use strict';

const crypto = require('crypto');

const MAGIC = Buffer.from('RSC1');
const SALT = Buffer.from('remote-session-connect/v1');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/**
 * Turn the shared secret into the frame key. scrypt makes guessing a weak
 * passphrase from captured traffic expensive.
 */
function deriveKey(secret) {
  return crypto.scryptSync(Buffer.from(String(secret), 'utf8'), SALT, 32, { N: 16384, r: 8, p: 1 });
}

/** Encrypt and authenticate a JSON-serializable object. */
function seal(key, payload) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** Return the decrypted object, or null when the frame is not ours or was tampered with. */
function open(key, frame) {
  if (!Buffer.isBuffer(frame) || frame.length < MAGIC.length + IV_LENGTH + TAG_LENGTH + 2) return null;
  if (!frame.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  const iv = frame.subarray(MAGIC.length, MAGIC.length + IV_LENGTH);
  const tag = frame.subarray(MAGIC.length + IV_LENGTH, MAGIC.length + IV_LENGTH + TAG_LENGTH);
  const body = frame.subarray(MAGIC.length + IV_LENGTH + TAG_LENGTH);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    return null;
  }
}

function generateSecret() {
  return crypto.randomBytes(24).toString('base64url');
}

module.exports = { deriveKey, seal, open, generateSecret };
