'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { deriveKey, seal, open } = require('../src/crypto');
const { Network } = require('../src/net');
const { Store } = require('../src/store');
const { writeJsonAtomic } = require('../src/util');
const { tempHome } = require('../test-support/helpers');

const key = deriveKey('frame-test-key');

/** Send one already-sealed frame to a node and resolve with its response, or null if it hangs up. */
function sendRaw(port, sealed) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = '';
    socket.on('connect', () => socket.write(sealed.toString('base64') + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
    });
    socket.on('error', () => resolve(null));
    socket.on('close', () => {
      const end = buffer.indexOf('\n');
      resolve(end < 0 ? null : open(key, Buffer.from(buffer.slice(0, end), 'base64')));
    });
  });
}

test('a node accepts a frame only once, only if recent and only if addressed to it', async (t) => {
  const received = [];
  const node = new Network({
    key,
    nodeId: 'n-receiver',
    machine: { id: 'm1', name: 'one' },
    onFrame: async (frame) => {
      received.push(frame.fid);
      return { t: 'ok' };
    },
  });
  await node.startTcp();
  t.after(() => node.stop());
  const frame = (extra) => seal(key, { t: 'r', id: 'r-1', text: 'x', to: 'n-receiver', fid: `f-${Math.random()}`, ts: Date.now(), ...extra });

  const good = frame({ fid: 'f-good' });
  assert.strictEqual((await sendRaw(node.tcpPort, good)).t, 'ok');
  assert.strictEqual(await sendRaw(node.tcpPort, good), null, 'the same frame played back is refused');

  assert.strictEqual(await sendRaw(node.tcpPort, frame({ to: 'n-someone-else' })), null, 'a frame written for another node is refused');
  assert.strictEqual(await sendRaw(node.tcpPort, frame({ to: undefined })), null, 'a frame without recipient is refused');
  assert.strictEqual(await sendRaw(node.tcpPort, frame({ ts: undefined })), null, 'a frame without time is refused');
  assert.strictEqual(await sendRaw(node.tcpPort, frame({ ts: 'now' })), null, 'a frame with a non-numeric time is refused');
  assert.strictEqual(await sendRaw(node.tcpPort, frame({ ts: Date.now() - 3600 * 1000 })), null, 'an old frame is refused');
  assert.strictEqual(await sendRaw(node.tcpPort, seal(deriveKey('other-key'), { t: 'r', to: 'n-receiver', fid: 'f-x', ts: Date.now() })), null, 'a frame sealed with another key is refused');
  assert.deepStrictEqual(received, ['f-good']);
});

test('the state folder and its files are private to the owner', { skip: process.platform === 'win32' }, (t) => {
  const home = path.join(tempHome('perm'), 'state');
  t.after(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));
  const store = new Store(home);
  store.saveSecret('k');
  store.machine();
  store.saveRequest({ id: 'r-000000000001', text: 'secret text', receivedAt: Date.now() });
  writeJsonAtomic(path.join(home, 'opencode', '123', 'inject', 'i-1.json'), { text: 'secret text' });
  const mode = (file) => fs.statSync(file).mode & 0o777;
  assert.strictEqual(mode(home), 0o700);
  assert.strictEqual(mode(path.join(home, 'requests')), 0o700);
  assert.strictEqual(mode(path.join(home, 'opencode', '123', 'inject')), 0o700);
  for (const file of ['key', 'machine.json', 'requests/r-000000000001.json', 'opencode/123/inject/i-1.json']) {
    assert.strictEqual(mode(path.join(home, file)) & 0o077, 0, `${file} is not readable by others`);
  }
});

test('an existing state folder open to others is tightened', { skip: process.platform === 'win32' }, (t) => {
  const home = tempHome('loose');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.chmodSync(home, 0o755);
  new Store(home);
  assert.strictEqual(fs.statSync(home).mode & 0o777, 0o700);
});
