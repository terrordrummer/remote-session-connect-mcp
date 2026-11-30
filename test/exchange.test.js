'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { McpClient, tempHome, requestIdIn } = require('../test-support/helpers');

// A private discovery port keeps the tests away from real sessions on this network.
const PORT = String(48000 + Math.floor(Math.random() * 1000));
const KEY = 'test-key-for-the-suite';

function machineEnv(home, machineName, sessionName, extra = {}) {
  return {
    RSC_HOME: home,
    RSC_KEY: KEY,
    RSC_PORT: PORT,
    RSC_MACHINE_NAME: machineName,
    RSC_SESSION_NAME: sessionName,
    RSC_DISCOVERY_MS: '700',
    ...extra,
  };
}

test('sessions on different machines exchange a request and its answer', async (t) => {
  const homeA = tempHome('a');
  const homeB = tempHome('b');
  // The direct-peer list makes the relay path run alongside broadcast discovery.
  const alpha = new McpClient({ env: machineEnv(homeA, 'alpha', 'Frontend', { RSC_PEERS: '127.0.0.1' }) });
  const beta = new McpClient({ env: machineEnv(homeB, 'beta', 'Engine') });
  const sibling = new McpClient({ env: machineEnv(homeA, 'alpha', 'Sibling') });
  const stranger = new McpClient({ env: machineEnv(tempHome('x'), 'gamma', 'Engine', { RSC_KEY: 'another-key' }) });
  const clients = [alpha, beta, sibling, stranger];
  t.after(() => {
    for (const client of clients) client.close();
    for (const home of [homeA, homeB]) fs.rmSync(home, { recursive: true, force: true });
  });
  for (const client of clients) {
    await client.initialize();
    await client.ready();
  }

  await t.test('a remote session is listed, the local and the foreign-key ones are not', async () => {
    const listed = await alpha.call('remote_list');
    assert.match(listed, /"Engine" — .* on beta/);
    assert.doesNotMatch(listed, /Sibling/);
    assert.doesNotMatch(listed, /gamma/);
  });

  await t.test('local sessions appear only on request', async () => {
    const listed = await alpha.call('remote_list', { include_local: true });
    assert.match(listed, /"Sibling" — .* on alpha/);
    assert.match(listed, /"Engine" — .* on beta/);
  });

  await t.test('names are matched without regard to case', async () => {
    const listed = await alpha.call('remote_list', { name: 'engine' });
    assert.match(listed, /"Engine"/);
  });

  await t.test('an unknown name sends nothing and says who is reachable', async () => {
    const result = await alpha.call('remote_send', { to: 'Nobody', message: 'hello' });
    assert.match(result, /nothing was sent/);
    assert.match(result, /"Engine" \(beta\)/);
  });

  let requestId;
  await t.test('a message without waiting is stored for the destination', async () => {
    const result = await alpha.call('remote_send', { to: 'Engine', message: 'What is the build status?', wait_seconds: 0 });
    assert.match(result, /sent to 1 of 1/);
    requestId = requestIdIn(result);
    assert.ok(requestId, result);
  });

  await t.test('the destination is told a message is waiting and reads it', async () => {
    const who = await beta.call('remote_whoami');
    assert.match(who, /1 message\(s\) from remote sessions are waiting/);
    const inbox = await beta.call('remote_inbox');
    assert.match(inbox, /What is the build status\?/);
    assert.match(inbox, /session "Frontend"/);
    assert.match(inbox, /machine "alpha"/);
    assert.ok(inbox.includes(requestId));
  });

  await t.test('the answer travels back to the sender', async () => {
    const replied = await beta.call('remote_reply', { request_id: requestId, message: 'Build is green.' });
    assert.match(replied, /Answer delivered to "Frontend" on alpha/);
    const waited = await alpha.call('remote_wait', { request_id: requestId, wait_seconds: 5 });
    assert.match(waited, /Build is green\./);
    assert.match(await beta.call('remote_inbox'), /No remote messages/);
  });

  await t.test('a waiting call returns as soon as the answer arrives', async () => {
    const started = Date.now();
    const sending = alpha.call('remote_send', { to: 'Engine@beta', message: 'ping', wait_seconds: 20 });
    let id = null;
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const inbox = await beta.call('remote_inbox');
      if (/ping/.test(inbox)) id = requestIdIn(inbox);
    }
    assert.ok(id, 'the message reached the destination');
    await beta.call('remote_reply', { request_id: id, message: 'pong' });
    const result = await sending;
    assert.match(result, /answer:\n\s+pong/);
    assert.ok(Date.now() - started < 15000);
  });

  await t.test('a notice needs no answer', async () => {
    const result = await alpha.call('remote_send', { to: 'Engine', message: 'FYI: deploy done', expect_reply: false });
    assert.doesNotMatch(result, /remote_wait/);
    const inbox = await beta.call('remote_inbox');
    assert.match(inbox, /FYI: deploy done/);
    assert.match(inbox, /No reply is expected/);
  });

  await t.test('a machine filter that matches nothing sends nothing', async () => {
    const result = await alpha.call('remote_send', { to: 'Engine', machine: 'delta', message: 'hello' });
    assert.match(result, /nothing was sent/);
  });

  await t.test('no server reported an internal error', () => {
    for (const client of clients) assert.doesNotMatch(client.stderr, /uncaught exception|unhandled rejection|handler failed/);
  });
});

test('without a shared key the tools explain what to do', async (t) => {
  const home = tempHome('nokey');
  const env = { RSC_HOME: home, RSC_PORT: PORT, RSC_KEY: '' };
  const lonely = new McpClient({ env });
  t.after(() => {
    lonely.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await lonely.initialize();
  const result = await lonely.call('remote_list');
  assert.match(result, /no shared key is configured/);
});
