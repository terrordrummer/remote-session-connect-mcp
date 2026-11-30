#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const path = require('path');

const { Store } = require('../src/store');
const { deriveKey, generateSecret } = require('../src/crypto');
const { Network } = require('../src/net');
const { VERSION, SERVER_NAME, randomId } = require('../src/util');

const HELP = `remote-sessions ${VERSION}
Connects agent sessions running on different machines of the same local network.

Usage:
  remote-sessions serve                 Run the MCP server on standard input/output (what the hosts launch).
  remote-sessions init                  Create the shared key on this machine and print it.
  remote-sessions key [value]           Print the key fingerprint, or store the key created on another machine.
  remote-sessions install <target...>   Register the server in claude, codex, opencode or all.
                                        --allow  (claude, codex) let its tools run without asking for approval
  remote-sessions list [--local]        Look for sessions on the network and print them.
  remote-sessions doctor                Check the configuration of this machine.

Environment:
  RSC_KEY            Shared key (instead of the key file).
  RSC_HOME           State folder (default: ~/.remote-session-connect).
  RSC_PORT           UDP discovery port (default: 47821).
  RSC_PEERS          Comma-separated addresses to ask directly when broadcast does not pass.
  RSC_MACHINE_NAME   Name of this machine as shown to the others (default: host name).
  RSC_SESSION_NAME   Fixed name for the session, when the host does not provide one.
  RSC_DEFAULT_WAIT   Seconds to wait for an answer when the caller does not say.
`;

function fingerprint(secret) {
  return crypto.createHash('sha256').update(deriveKey(secret)).digest('hex').slice(0, 6);
}

function print(lines) {
  process.stdout.write((Array.isArray(lines) ? lines.join('\n') : lines) + '\n');
}

async function findSessions(store, includeLocal) {
  const secret = store.loadSecret();
  if (!secret) throw new Error('no shared key on this machine: run "remote-sessions init" or "remote-sessions key <value>"');
  const network = new Network({
    key: deriveKey(secret),
    nodeId: randomId('n'),
    machine: store.machine(),
    onFrame: async () => null,
  });
  await network.start();
  const answers = await network.discover({ includeLocal, localNodes: includeLocal ? store.listNodes() : [], timeoutMs: 2000 });
  network.stop();
  return { answers, network };
}

async function commandList(store, args) {
  const includeLocal = args.includes('--local');
  const { answers } = await findSessions(store, includeLocal);
  const rows = [];
  for (const answer of answers) {
    for (const session of answer.sessions || []) {
      rows.push(
        `"${session.name}" — ${answer.label || answer.product} on ${answer.machine.name} (${answer.address}; ` +
          `${session.delivery === 'push' ? 'live delivery' : 'inbox only'}${session.confirmed === false ? '; not confirmed open' : ''})`,
      );
    }
  }
  if (!rows.length) {
    print(`No sessions found ${includeLocal ? 'on this or other machines' : 'on other machines'}.`);
    return;
  }
  print([...new Set(rows)].sort());
}

async function commandDoctor(store) {
  const lines = [`remote-sessions ${VERSION} — node ${process.version} on ${process.platform}`];
  const machine = store.machine();
  lines.push(`State folder: ${store.home}`, `Machine name: ${machine.name}`);
  const secret = store.loadSecret();
  if (!secret) {
    lines.push('Shared key: MISSING. Run "remote-sessions init" here, or "remote-sessions key <value>" with the key of another machine.');
    print(lines);
    return;
  }
  lines.push(`Shared key: present, fingerprint ${fingerprint(secret)} (must match on every machine)`);
  const nodes = store.listNodes();
  lines.push(`Sessions with the server running on this machine: ${nodes.length}`);
  try {
    const { answers, network } = await findSessions(store, false);
    lines.push(
      `Discovery: ${network.listening ? `udp port ${network.discoveryPort} open` : `udp port ${network.discoveryPort} NOT available`}; addresses ${network.addresses().join(', ') || 'none'}`,
    );
    const machines = [...new Set(answers.map((a) => a.machine.name))];
    lines.push(
      machines.length
        ? `Other machines that answered: ${machines.join(', ')}`
        : 'Other machines that answered: none. Check that a session is open there, that the key matches and that the firewall allows node on the local network.',
    );
  } catch (err) {
    lines.push(`Discovery failed: ${err.message}`);
  }
  print(lines);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command && process.stdin.isTTY) {
    print(HELP);
    return;
  }
  switch (command || 'serve') {
    case 'serve':
      await require('../src/server').main();
      return;
    case 'init': {
      const store = new Store();
      let secret = store.loadSecret();
      if (secret) {
        print('A shared key already exists on this machine.');
      } else {
        secret = generateSecret();
        store.saveSecret(secret);
        print(`Shared key created in ${store.keyFile()}`);
      }
      print([
        '',
        `  ${secret}`,
        '',
        `Fingerprint: ${fingerprint(secret)}`,
        'On every other machine run:',
        `  node ${path.resolve(__dirname, 'remote-sessions.js')} key ${secret}`,
        '(adjust the path to where the project is on that machine). Keep the key private:',
        'whoever has it can send instructions to your sessions.',
      ]);
      return;
    }
    case 'key': {
      const store = new Store();
      if (args[0]) {
        store.saveSecret(args[0]);
        print(`Shared key stored in ${store.keyFile()} (fingerprint ${fingerprint(args[0])}). Restart the open sessions to use it.`);
      } else {
        const secret = store.loadSecret();
        print(secret ? `Shared key present, fingerprint ${fingerprint(secret)}.` : 'No shared key on this machine.');
      }
      return;
    }
    case 'install': {
      const { install } = require('../src/install');
      const targets = args.filter((a) => !a.startsWith('--'));
      print(install(targets, { allow: args.includes('--allow') }));
      const store = new Store();
      if (!store.loadSecret()) print('Next step: create or copy the shared key ("remote-sessions init" / "remote-sessions key <value>").');
      return;
    }
    case 'list':
      await commandList(new Store(), args);
      return;
    case 'doctor':
      await commandDoctor(new Store());
      return;
    case 'help':
    case '--help':
    case '-h':
      print(HELP);
      return;
    case 'version':
    case '--version':
    case '-v':
      print(VERSION);
      return;
    default:
      print(`Unknown command "${command}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`${SERVER_NAME}: ${err.message}\n`);
  process.exitCode = 1;
});
