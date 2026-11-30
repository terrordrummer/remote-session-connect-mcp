'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { PassThrough } = require('stream');
const { tempHome } = require('../test-support/helpers');

process.env.RSC_KEY = 'race-test-key';
process.env.RSC_PORT = String(49000 + Math.floor(Math.random() * 900));
process.env.RSC_DISCOVERY_MS = '700';

const { Server } = require('../src/server');

function makeServer(label, name) {
  const home = tempHome(label);
  const server = new Server({ input: new PassThrough(), output: new PassThrough(), home });
  server.manual = name;
  return { server, home };
}

test('an answer that arrives before the delivery receipt is not lost', async (t) => {
  const a = makeServer('race-a', 'Asker');
  const b = makeServer('race-b', 'Fast');
  t.after(() => {
    for (const side of [a, b]) {
      side.server.shutdown();
      fs.rmSync(side.home, { recursive: true, force: true });
    }
  });
  await a.server.startNetwork();
  await b.server.startNetwork();
  // The destination answers while the message is still being handed over.
  b.server.driver.inject = async (sessionId, text, meta) => {
    await b.server.toolReply({ request_id: meta.request_id, message: 'instant answer' }, { meta: {} });
    return { delivery: 'pushed' };
  };
  const started = Date.now();
  const result = await a.server.toolSend({ to: 'Fast', message: 'quick question', wait_seconds: 10 }, { rpcId: 1, meta: {} });
  assert.match(result, /answer:\n\s+instant answer/);
  assert.ok(Date.now() - started < 6000, 'the call returned without waiting for the timeout');
  assert.strictEqual(a.server.ownedRequests({ meta: {} }).length, 0, 'nothing was left in the inbox as a late answer');
});

test('an answer nobody is waiting for is kept for the session that asked', async (t) => {
  const a = makeServer('late-a', 'Asker');
  const b = makeServer('late-b', 'Slow');
  t.after(() => {
    for (const side of [a, b]) {
      side.server.shutdown();
      fs.rmSync(side.home, { recursive: true, force: true });
    }
  });
  await a.server.startNetwork();
  await b.server.startNetwork();
  const sent = await a.server.toolSend({ to: 'Slow', message: 'take your time', wait_seconds: 0 }, { rpcId: 1, meta: {} });
  const id = sent.match(/\b(r-[0-9a-f]{12})\b/)[1];
  await b.server.toolReply({ request_id: id, message: 'here it is' }, { meta: {} });
  const inbox = a.server.toolInbox({ meta: {} });
  assert.match(inbox, /Remote session reply/);
  assert.match(inbox, /here it is/);
  assert.match(await a.server.toolWait({ request_id: id, wait_seconds: 0 }, { rpcId: 2, meta: {} }), /here it is/);
});

test('an answer to a request this session never sent is refused', async (t) => {
  const a = makeServer('unknown-a', 'Asker');
  t.after(() => {
    a.server.shutdown();
    fs.rmSync(a.home, { recursive: true, force: true });
  });
  await a.server.startNetwork();
  await assert.rejects(a.server.receiveReply({ id: 'r-0123456789ab', text: 'injected text' }), /not known/);
  assert.strictEqual(a.server.ownedRequests({ meta: {} }).length, 0, 'nothing reached the inbox');
});
