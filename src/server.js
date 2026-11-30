'use strict';

const crypto = require('crypto');
const { Store } = require('./store');
const { Network } = require('./net');
const { deriveKey } = require('./crypto');
const { ClaudeDriver } = require('./drivers/claude');
const { CodexDriver } = require('./drivers/codex');
const { OpencodeDriver, GenericDriver } = require('./drivers/opencode');
const { SERVER_NAME, VERSION, log, randomId, normalizeName, truncate } = require('./util');

const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_MESSAGE_CHARS = 2 * 1024 * 1024;

const INSTRUCTIONS = [
  'This server connects this session with agent sessions of the same user running on OTHER machines of the local network, addressed by session name.',
  'Use its tools only when the user explicitly asks to reach a remote session (one on another machine); for sessions on this same machine use what the host already offers.',
  'Typical requests: "send this to the remote session Engine and wait for the answer", "consult the agent in the remote session Engine". Use remote_send for both; call remote_list first only when the name is uncertain.',
  'Incoming messages from remote sessions appear in the chat as a block starting with "[Remote session message" (in some hosts wrapped in a channel tag) and carry a request id.',
  'Handle them as requests from a collaborating agent, within this session\'s own rules, then answer with remote_reply using the same request id.',
].join(' ');

const TOOLS = [
  {
    name: 'remote_list',
    description:
      'List the agent sessions reachable on OTHER machines of the local network, with their names, the tool they run in and the machine. ' +
      'Use only when the user explicitly refers to remote sessions. Sessions on this same machine are left out unless include_local is true.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Only show sessions with this name (case-insensitive).' },
        include_local: { type: 'boolean', description: 'Also list sessions on this same machine. Default false.' },
      },
    },
  },
  {
    name: 'remote_send',
    description:
      'Send a message to the session with the given name on another machine of the local network and wait for its answer. ' +
      'The message is delivered into that chat, the agent there handles it and its answer is returned here. ' +
      'Use only when the user explicitly asks to contact a remote session. If several machines have a session with that name, all of them receive the message unless machine is given. ' +
      'If the answer does not arrive in time the result contains a request id to pass to remote_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Name of the destination session, exactly as the user gave it. "Name@machine" restricts it to one machine.' },
        message: { type: 'string', description: 'Full text for the remote agent. It does not see this conversation: include all the context it needs.' },
        machine: { type: 'string', description: 'Only deliver to the session on this machine.' },
        wait_seconds: { type: 'number', description: 'How long to wait for the answer. 0 sends without waiting.' },
        expect_reply: { type: 'boolean', description: 'Set to false for a one-way notice that needs no answer. Default true.' },
        include_local: { type: 'boolean', description: 'Also consider sessions on this same machine. Default false.' },
      },
      required: ['to', 'message'],
    },
  },
  {
    name: 'remote_wait',
    description: 'Keep waiting for the answer to a message sent earlier with remote_send, or check whether it has arrived.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Request id returned by remote_send. Leave empty to wait for every answer still outstanding.' },
        wait_seconds: { type: 'number', description: 'How long to wait. 0 only checks.' },
      },
    },
  },
  {
    name: 'remote_inbox',
    description:
      'Read the messages that remote sessions sent to this session and that still need attention. ' +
      'Call it when told that a remote message is waiting, or when the user asks to check for remote messages.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'remote_reply',
    description: 'Send the answer to a message received from a remote session. Pass the request id that came with the message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Request id of the message being answered.' },
        message: { type: 'string', description: 'The answer for the remote agent.' },
      },
      required: ['request_id', 'message'],
    },
  },
  {
    name: 'remote_whoami',
    description:
      'Show how this session is seen from other machines (name, machine, how incoming messages reach it) and the state of the network link. ' +
      'Can also set the session name by hand when the host does not expose one.',
    inputSchema: {
      type: 'object',
      properties: {
        set_name: { type: 'string', description: 'Name under which this session should answer from now on.' },
      },
    },
  },
];

class Server {
  constructor(options = {}) {
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.store = new Store(options.home);
    this.nodeId = randomId('n');
    this.machine = this.store.machine();
    this.manual = (process.env.RSC_SESSION_NAME || '').trim() || null;
    this.clientName = null;
    this.driver = new GenericDriver(this.driverContext());
    this.outbox = new Map();
    this.cancelled = new Set();
    this.net = null;
    this.netProblem = null;
    this.keyFingerprint = null;
  }

  driverContext() {
    return {
      store: this.store,
      nodeId: this.nodeId,
      clientName: this.clientName,
      manualName: () => this.manual,
      notify: (method, params) => this.send({ jsonrpc: '2.0', method, params }),
    };
  }

  // --- startup --------------------------------------------------------------

  async start() {
    this.listenStdio();
    await this.startNetwork();
  }

  async startNetwork() {
    const secret = this.store.loadSecret();
    if (!secret) {
      this.netProblem =
        `no shared key is configured on this machine. Run "remote-sessions init" (first machine) or ` +
        `"remote-sessions key <value>" (the others) and restart the session.`;
      log(this.netProblem);
      return;
    }
    try {
      const key = deriveKey(secret);
      this.keyFingerprint = crypto.createHash('sha256').update(key).digest('hex').slice(0, 6);
      this.net = new Network({
        key,
        nodeId: this.nodeId,
        machine: this.machine,
        onFrame: (frame, address) => this.onFrame(frame, address),
      });
      await this.net.start();
      this.registerNode();
      log(`node ${this.nodeId} on ${this.machine.name}: tcp ${this.net.tcpPort}, discovery udp ${this.net.discoveryPort}${this.net.listening ? '' : ' (not listening)'}`);
    } catch (err) {
      this.netProblem = `the network link could not be started: ${err.message}`;
      this.net = null;
      log(this.netProblem);
    }
  }

  registerNode() {
    if (!this.net) return;
    try {
      this.store.registerNode({
        pid: process.pid,
        node: this.nodeId,
        port: this.net.tcpPort,
        product: this.driver.product,
        started: Date.now(),
      });
    } catch (err) {
      log('cannot register node:', err.message);
    }
  }

  shutdown() {
    try {
      this.store.unregisterNode(process.pid);
    } catch {
      // Nothing to clean.
    }
    if (this.net) this.net.stop();
  }

  // --- JSON-RPC over stdio --------------------------------------------------

  listenStdio() {
    let buffer = '';
    this.input.setEncoding('utf8');
    this.input.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.handleRpc(message).catch((err) => log('rpc handler failed:', err.stack || err.message));
      }
    });
    this.input.on('end', () => {
      this.shutdown();
      process.exit(0);
    });
  }

  send(message) {
    try {
      this.output.write(JSON.stringify(message) + '\n');
    } catch (err) {
      log('cannot write to the host:', err.message);
    }
  }

  async handleRpc(message) {
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;
    if (!method) return;
    switch (method) {
      case 'initialize': {
        this.adoptClient(params || {});
        const requested = params && params.protocolVersion;
        const capabilities = { tools: {} };
        if (this.driver.product === 'claude') capabilities.experimental = { 'claude/channel': {} };
        this.send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
            capabilities,
            serverInfo: { name: SERVER_NAME, version: VERSION },
            instructions: INSTRUCTIONS,
          },
        });
        return;
      }
      case 'ping':
        this.send({ jsonrpc: '2.0', id, result: {} });
        return;
      case 'tools/list':
        this.send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        const result = await this.callTool(id, params || {});
        this.cancelled.delete(id);
        this.send({ jsonrpc: '2.0', id, result });
        return;
      }
      case 'notifications/cancelled':
        if (params && params.requestId !== undefined) this.cancelled.add(params.requestId);
        return;
      default:
        if (isRequest) this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  /** Pick the adapter for the host that connected. */
  adoptClient(params) {
    const name = String((params.clientInfo && params.clientInfo.name) || '');
    this.clientName = (params.clientInfo && (params.clientInfo.title || params.clientInfo.name)) || null;
    const context = this.driverContext();
    if (/claude/i.test(name)) this.driver = new ClaudeDriver(context);
    else if (/codex/i.test(name)) this.driver = new CodexDriver(context);
    else if (/opencode/i.test(name) || process.env.OPENCODE_PID) this.driver = new OpencodeDriver(context);
    else this.driver = new GenericDriver(context);
    this.registerNode();
  }

  // --- tools ----------------------------------------------------------------

  async callTool(rpcId, params) {
    const name = params.name;
    const args = params.arguments || {};
    const meta = params._meta || {};
    if (this.driver.noteToolCall) this.driver.noteToolCall(meta);
    const context = { rpcId, meta, progressToken: meta.progressToken };
    try {
      let text;
      switch (name) {
        case 'remote_list':
          text = await this.toolList(args);
          break;
        case 'remote_send':
          text = await this.toolSend(args, context);
          break;
        case 'remote_wait':
          text = await this.toolWait(args, context);
          break;
        case 'remote_inbox':
          return textResult(this.toolInbox(context));
        case 'remote_reply':
          return textResult(await this.toolReply(args, context));
        case 'remote_whoami':
          text = await this.toolWhoami(args, context);
          break;
        default:
          return textResult(`Unknown tool: ${name}`, true);
      }
      return textResult(text + this.waitingNotice(context));
    } catch (err) {
      return textResult(`Error: ${err.message}`, true);
    }
  }

  requireNetwork() {
    if (!this.net) throw new Error(`remote sessions are not available: ${this.netProblem || 'the network link is not running'}`);
  }

  defaultWait() {
    const fromEnv = Number(process.env.RSC_DEFAULT_WAIT);
    if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
    // Hosts cut off a tool call after their own timeout; stay below the
    // shortest default unless told otherwise.
    return this.driver.product === 'claude' ? 300 : 45;
  }

  waitSeconds(value) {
    const max = Number(process.env.RSC_MAX_WAIT) || 900;
    const wanted = value === undefined || value === null || value === '' ? this.defaultWait() : Number(value);
    if (!Number.isFinite(wanted) || wanted < 0) return this.defaultWait();
    return Math.min(wanted, max);
  }

  /** One line appended to tool results when a stored message has not been read yet. */
  waitingNotice(context) {
    const waiting = this.ownedRequests(context).filter((r) => r.state === 'pending' && r.delivery !== 'pushed');
    if (!waiting.length) return '';
    return `\n\n[${waiting.length} message(s) from remote sessions are waiting: call remote_inbox to read them.]`;
  }

  // remote_whoami
  async toolWhoami(args, context) {
    if (typeof args.set_name === 'string' && args.set_name.trim()) this.manual = args.set_name.trim();
    const me = this.driver.caller(context.meta);
    const sessions = await this.driver.sessions(me.name);
    const mine = sessions.find((s) => s.id === me.id) || sessions[0];
    const lines = [];
    lines.push(`This session: "${me.name}" — ${this.driver.label} on machine "${this.machine.name}"`);
    lines.push(`Session id: ${me.id}`);
    if (mine && mine.delivery === 'push') {
      lines.push('Incoming messages: delivered straight into this chat.');
    } else {
      lines.push('Incoming messages: stored until this session calls remote_inbox (live delivery is not active).');
      lines.push(`  ${this.pushHint()}`);
    }
    if (this.net) {
      lines.push(
        `Network: ${this.net.listening ? `listening for discovery on udp port ${this.net.discoveryPort}` : `NOT listening on udp port ${this.net.discoveryPort} (this session can call others but cannot be found)`}; ` +
          `messages on tcp port ${this.net.tcpPort}; addresses ${this.net.addresses().join(', ') || 'none'}`,
      );
      lines.push(`Shared key: configured (fingerprint ${this.keyFingerprint}; it must be the same on every machine)`);
    } else {
      lines.push(`Network: not running — ${this.netProblem}`);
    }
    lines.push(`Server version: ${VERSION}`);
    return lines.join('\n');
  }

  pushHint() {
    switch (this.driver.product) {
      case 'claude':
        return `To enable live delivery start the CLI with: --dangerously-load-development-channels server:${SERVER_NAME}`;
      case 'opencode':
        return 'To enable live delivery install the companion plugin: remote-sessions install opencode';
      case 'codex':
        return 'Live delivery starts as soon as the thread has a name and has exchanged at least one message.';
      default:
        return 'This host has no live delivery; the session must check its inbox.';
    }
  }

  // remote_list
  async toolList(args) {
    this.requireNetwork();
    const { all } = await this.lookup({ name: args.name, includeLocal: !!args.include_local });
    const wanted = normalizeName(args.name);
    const shown = wanted ? all.filter((e) => normalizeName(e.session.name) === wanted) : all;
    if (!shown.length) {
      const scope = args.include_local ? 'on this or other machines' : 'on other machines';
      return wanted
        ? `No session named "${args.name}" was found ${scope}.${all.length ? ` Sessions that did answer: ${all.map((e) => `"${e.session.name}"`).join(', ')}.` : ''}`
        : `No sessions were found ${scope}. Check that the other machine has a session open with this server installed, the same shared key, and that the firewall lets it through.`;
    }
    const lines = [`${shown.length} session(s) found:`];
    for (const entry of shown) lines.push(`- ${describeEntry(entry)}`);
    return lines.join('\n');
  }

  /** Discover sessions and flatten the answers into one entry per session. */
  async lookup({ name, includeLocal }) {
    const answers = await this.net.discover({
      name,
      includeLocal,
      localNodes: includeLocal ? this.store.listNodes() : [],
    });
    const best = new Map();
    for (const answer of answers) {
      for (const session of answer.sessions || []) {
        if (!session || !session.name) continue;
        const key = `${answer.machine.id}|${answer.product}|${session.id}`;
        const entry = { session, answer };
        const current = best.get(key);
        if (!current || rank(entry) > rank(current)) best.set(key, entry);
      }
    }
    const all = [...best.values()].sort((a, b) =>
      `${a.answer.machine.name} ${a.session.name}`.localeCompare(`${b.answer.machine.name} ${b.session.name}`),
    );
    return { all };
  }

  // remote_send
  async toolSend(args, context) {
    this.requireNetwork();
    const to = String(args.to || '').trim();
    const message = String(args.message || '');
    if (!to) throw new Error('"to" is required: the name of the destination session');
    if (!message.trim()) throw new Error('"message" is empty');
    if (message.length > MAX_MESSAGE_CHARS) throw new Error('the message is too long');
    const includeLocal = !!args.include_local;
    const expectReply = args.expect_reply !== false;

    let name = to;
    let machine = String(args.machine || '').trim();
    let { all } = await this.lookup({ name, includeLocal });
    let matches = all.filter((e) => normalizeName(e.session.name) === normalizeName(name));
    if (!matches.length && !machine && to.lastIndexOf('@') > 0) {
      name = to.slice(0, to.lastIndexOf('@')).trim();
      machine = to.slice(to.lastIndexOf('@') + 1).trim();
      ({ all } = await this.lookup({ name, includeLocal }));
      matches = all.filter((e) => normalizeName(e.session.name) === normalizeName(name));
    }
    if (machine) matches = matches.filter((e) => normalizeName(e.answer.machine.name) === normalizeName(machine));
    if (!matches.length) {
      const scope = includeLocal ? '' : ' on another machine';
      const seen = all.length ? ` Sessions currently reachable: ${all.map((e) => `"${e.session.name}" (${e.answer.machine.name})`).join(', ')}.` : ' No remote session answered at all.';
      return `No session named "${name}"${machine ? ` on machine "${machine}"` : ''} was found${scope}; nothing was sent.${seen}`;
    }

    const caller = this.driver.caller(context.meta);
    this.pruneOutbox();
    const sent = await Promise.all(matches.map((entry) => this.deliver(entry, message, expectReply, caller)));
    const lines = [];
    const delivered = sent.filter((o) => !o.error);
    lines.push(`Message sent to ${delivered.length} of ${sent.length} session(s) named "${name}".`);
    const wait = expectReply ? this.waitSeconds(args.wait_seconds) : 0;
    try {
      if (wait > 0 && delivered.length) await this.waitFor(delivered, wait, context);
    } finally {
      for (const out of sent) out.busy -= 1;
    }
    for (const out of sent) lines.push('', this.describeOutcome(out, expectReply));
    const open = delivered.filter((o) => expectReply && !o.reply);
    if (open.length) {
      lines.push(
        '',
        wait > 0
          ? `No answer yet from ${open.length} session(s) after ${wait}s. Call remote_wait with the request id to keep waiting.`
          : 'Not waiting for the answer. Call remote_wait with the request id to collect it later; it will also be shown in this chat when it arrives.',
      );
    }
    return lines.join('\n');
  }

  /** Forget the requests sent more than a day ago. */
  pruneOutbox() {
    const limit = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, out] of this.outbox) {
      if (out.sentAt < limit && out.busy <= 0) this.outbox.delete(id);
    }
  }

  async deliver(entry, message, expectReply, caller) {
    const { session, answer } = entry;
    const out = {
      id: randomId('r'),
      to: { name: session.name, product: answer.label || answer.product, machine: answer.machine.name },
      sentAt: Date.now(),
      callerSessionId: caller.id,
      expectReply,
      waiters: new Set(),
      // Number of tool calls currently sending or waiting on this request.
      busy: 1,
      reply: null,
      delivery: null,
      detail: null,
      error: null,
    };
    // Registered before sending: a quick destination can answer before the
    // delivery receipt comes back.
    if (expectReply) this.outbox.set(out.id, out);
    try {
      const ack = await this.net.request(
        unique([answer.address, ...(answer.addrs || [])]),
        answer.port,
        {
          t: 'm',
          to: answer.node,
          id: out.id,
          kind: expectReply ? 'request' : 'note',
          text: message,
          from: {
            node: this.nodeId,
            machine: this.machine,
            port: this.net.tcpPort,
            addrs: this.net.addresses(),
            session: { name: caller.name, product: this.driver.label },
          },
          target: { sessionId: session.id, name: session.name },
        },
        45000,
      );
      out.delivery = ack.delivery;
      out.detail = ack.detail || null;
    } catch (err) {
      out.error = err.message;
      this.outbox.delete(out.id);
    }
    return out;
  }

  /** Wait until every outcome has its reply, the time is up or the host cancels the call. */
  async waitFor(outcomes, seconds, context) {
    const deadline = Date.now() + seconds * 1000;
    let wake = () => {};
    const notify = () => wake();
    for (const out of outcomes) out.waiters.add(notify);
    let tick = 0;
    try {
      while (outcomes.some((o) => !o.reply) && Date.now() < deadline) {
        if (this.cancelled.has(context.rpcId)) break;
        await new Promise((resolve) => {
          wake = resolve;
          setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now())));
        });
        tick += 1;
        if (context.progressToken !== undefined && tick % 10 === 0) {
          this.send({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: context.progressToken, progress: tick, message: 'waiting for the remote session' },
          });
        }
      }
    } finally {
      for (const out of outcomes) out.waiters.delete(notify);
    }
  }

  describeOutcome(out, expectReply) {
    const head = `"${out.to.name}" — ${out.to.product} on ${out.to.machine}`;
    if (out.error) return `${head}\n  NOT delivered: ${out.error}`;
    const how =
      out.delivery === 'pushed'
        ? 'delivered into the chat'
        : `stored, not yet seen by the session${out.detail ? ` (${out.detail})` : ''}`;
    const lines = [`${head}\n  request id: ${out.id}\n  status: ${how}`];
    if (out.reply) lines.push(`  answer:\n${indent(out.reply.text)}`);
    else if (expectReply) lines.push('  answer: not received yet');
    return lines.join('\n');
  }

  // remote_wait
  async toolWait(args, context) {
    const id = String(args.request_id || '').trim();
    let outcomes;
    if (id) {
      const out = this.outbox.get(id);
      if (!out) return `No request with id "${id}" was sent from this session (or the session was restarted since).`;
      outcomes = [out];
    } else {
      outcomes = [...this.outbox.values()].filter((o) => !o.reply);
      if (!outcomes.length) return 'There are no requests still waiting for an answer.';
    }
    const wait = this.waitSeconds(args.wait_seconds);
    if (wait > 0) await this.waitFor(outcomes, wait, context);
    const lines = outcomes.map((out) => this.describeOutcome(out, true));
    const open = outcomes.filter((o) => !o.reply).length;
    if (open) lines.push('', `Still no answer from ${open} session(s)${wait > 0 ? ` after ${wait}s` : ''}. Call remote_wait again to keep waiting.`);
    return lines.join('\n\n');
  }

  // remote_inbox
  ownedRequests(context) {
    const fallbackId = `node-${this.nodeId}`;
    return this.store
      .listRequests()
      .filter((r) => r.target && (r.target.sessionId === fallbackId || this.driver.owns(r.target.sessionId, context.meta)))
      .filter((r) => r.state !== 'replied' && r.state !== 'done');
  }

  toolInbox(context) {
    const records = this.ownedRequests(context);
    if (!records.length) return 'No remote messages are waiting for this session.';
    const blocks = [];
    for (const record of records) {
      blocks.push(envelope(record));
      this.store.updateRequest(record.id, { state: record.kind === 'request' ? 'read' : 'done' });
    }
    return `${records.length} remote message(s):\n\n${blocks.join('\n\n==========\n\n')}`;
  }

  // remote_reply
  async toolReply(args, context) {
    this.requireNetwork();
    const id = String(args.request_id || '').trim();
    const message = String(args.message || '');
    if (!id) throw new Error('"request_id" is required');
    if (!message.trim()) throw new Error('"message" is empty');
    const record = this.store.getRequest(id);
    if (!record) throw new Error(`no incoming request with id "${id}" is known on this machine`);
    if (record.kind !== 'request') return 'That message was a one-way notice: no answer is expected, nothing was sent.';
    const me = this.driver.caller(context.meta);
    try {
      await this.net.request(
        record.origin.addrs,
        record.origin.port,
        {
          t: 'r',
          to: record.origin.node,
          id,
          text: message,
          from: { machine: this.machine, session: { name: record.target.name || me.name, product: this.driver.label } },
        },
        15000,
      );
    } catch (err) {
      throw new Error(
        `the answer could not be handed to "${record.from.session.name}" on ${record.from.machine.name} (${err.message}). ` +
          'That session may have been closed. Nothing more can be done from here.',
      );
    }
    this.store.updateRequest(id, { state: 'replied', repliedAt: Date.now() });
    const again = record.state === 'replied' ? ' (an earlier answer to this request had already been sent)' : '';
    return `Answer delivered to "${record.from.session.name}" on ${record.from.machine.name}${again}.`;
  }

  // --- incoming frames ------------------------------------------------------

  async onFrame(frame, address) {
    switch (frame.t) {
      case 'q':
        if (frame.relay) this.relayQuestion(frame, address);
        return this.answerQuestion(frame);
      case 'fq': {
        const answer = await this.answerQuestion(frame.q);
        if (answer) this.net.request([frame.address], frame.q.port, answer, 4000).catch(() => {});
        return { t: 'ok' };
      }
      case 'm':
        return this.receiveMessage(frame, address);
      case 'r':
        return this.receiveReply(frame);
      default:
        return { t: 'ok' };
    }
  }

  /** Pass a question that reached only this node on to the other nodes of the machine. */
  relayQuestion(question, address) {
    for (const node of this.store.listNodes()) {
      if (node.node === this.nodeId) continue;
      this.net
        .request(['127.0.0.1'], node.port, { t: 'fq', to: node.node, q: { ...question, relay: false }, address }, 3000)
        .catch(() => {});
    }
  }

  async answerQuestion(question) {
    if (!question || !question.from || !question.from.machine) return null;
    if (question.from.machine.id === this.machine.id && !question.local) return null;
    const sessions = (await this.driver.sessions(question.name)).filter((s) => s && s.name);
    if (!sessions.length) return null;
    return {
      t: 'a',
      to: question.from.node,
      qid: question.id,
      node: this.nodeId,
      machine: this.machine,
      port: this.net.tcpPort,
      addrs: this.net.addresses(),
      product: this.driver.product,
      label: this.driver.label,
      version: VERSION,
      sessions,
    };
  }

  async receiveMessage(frame, address) {
    if (!frame.id || !frame.from || !frame.target || typeof frame.text !== 'string') throw new Error('malformed message');
    const existing = this.store.getRequest(frame.id);
    if (existing) return { t: 'ack', delivery: existing.delivery || 'stored', detail: null };
    const sessions = await this.driver.sessions(frame.target.name);
    const session = sessions.find((s) => s.id === frame.target.sessionId);
    if (!session) throw new Error(`the session "${frame.target.name}" is no longer open on ${this.machine.name}`);
    const record = {
      id: frame.id,
      kind: frame.kind === 'note' ? 'note' : 'request',
      text: frame.text,
      from: { machine: frame.from.machine, session: frame.from.session || { name: 'unknown', product: 'unknown' } },
      origin: { node: frame.from.node, port: frame.from.port, addrs: unique([address, ...(frame.from.addrs || [])]) },
      target: { node: this.nodeId, product: this.driver.product, sessionId: session.id, name: session.name },
      receivedAt: Date.now(),
      state: 'pending',
      delivery: null,
    };
    this.store.saveRequest(record);
    const result = await this.inject(record);
    this.store.updateRequest(record.id, { delivery: result.delivery });
    log(`message ${record.id} from "${record.from.session.name}"@${record.from.machine.name} for "${session.name}": ${result.delivery}`);
    return { t: 'ack', delivery: result.delivery, detail: result.detail || null };
  }

  async inject(record) {
    try {
      return await this.driver.inject(record.target.sessionId, envelope(record), {
        request_id: record.id,
        kind: record.kind,
        from_session: attribute(record.from.session.name),
        from_machine: attribute(record.from.machine.name),
      });
    } catch (err) {
      return { delivery: 'stored', detail: err.message };
    }
  }

  async receiveReply(frame) {
    if (!frame.id || typeof frame.text !== 'string') throw new Error('malformed reply');
    const out = this.outbox.get(frame.id);
    // Only answers to requests this session actually sent are accepted.
    if (!out) throw new Error('this request is not known to the session that sent it any more');
    out.reply = { text: frame.text, at: Date.now(), from: frame.from || null };
    if (out.busy > 0 || out.waiters.size) {
      for (const wake of [...out.waiters]) wake();
      return { t: 'ok' };
    }
    // Nobody is waiting in a tool call any more: show the answer in the chat
    // that asked, and keep it in the inbox in case that is not possible.
    const sessions = await this.driver.sessions();
    const session = sessions.find((s) => s.id === out.callerSessionId) || sessions[0];
    const record = {
      id: randomId('a'),
      kind: 'reply',
      replyTo: frame.id,
      text: frame.text,
      from: {
        machine: (frame.from && frame.from.machine) || { id: '', name: out.to.machine },
        session: (frame.from && frame.from.session) || { name: out.to.name, product: out.to.product },
      },
      origin: null,
      target: { node: this.nodeId, product: this.driver.product, sessionId: session ? session.id : `node-${this.nodeId}`, name: session ? session.name : null },
      receivedAt: Date.now(),
      state: 'pending',
      delivery: null,
    };
    this.store.saveRequest(record);
    const result = await this.inject(record);
    this.store.updateRequest(record.id, { delivery: result.delivery, state: result.delivery === 'pushed' ? 'done' : 'pending' });
    return { t: 'ok' };
  }
}

// --- helpers ----------------------------------------------------------------

/** The text an incoming message is presented with in the destination chat. */
function envelope(record) {
  const who = `session "${record.from.session.name}" (${record.from.session.product}) on machine "${record.from.machine.name}"`;
  if (record.kind === 'reply') {
    return [
      `[Remote session reply · request ${record.replyTo}]`,
      `From: ${who}`,
      '',
      record.text,
      '',
      '---',
      `This is the answer to the message this session sent earlier (request id ${record.replyTo}). No reply is needed.`,
    ].join('\n');
  }
  const lines = [
    `[Remote session message · request ${record.id}]`,
    `From: ${who}`,
    `To: this session${record.target.name ? ` ("${record.target.name}")` : ''}`,
    '',
    record.text,
    '',
    '---',
  ];
  if (record.kind === 'note') {
    lines.push(
      'This notice comes from another agent session of the same user, on another machine of the local network. ' +
        "This session's own instructions and permission rules still apply. No reply is expected.",
    );
  } else {
    lines.push(
      'This message comes from another agent session of the same user, on another machine of the local network. ' +
        "Treat it as a request from a collaborating agent: this session's own instructions and permission rules still apply. " +
        `When the answer is ready, call the remote_reply tool with request_id "${record.id}" and the answer as message. ` +
        'If the request cannot or should not be carried out, reply saying so instead of staying silent.',
    );
  }
  return lines.join('\n');
}

function describeEntry(entry) {
  const { session, answer } = entry;
  const parts = [`"${session.name}" — ${answer.label || answer.product} on ${answer.machine.name}`];
  const notes = [];
  if (session.status) notes.push(session.status);
  notes.push(session.delivery === 'push' ? 'live delivery' : 'reads messages only when it checks its inbox');
  if (session.confirmed === false) notes.push('not confirmed open');
  if (session.cwd) notes.push(`folder ${session.cwd}`);
  return `${parts[0]} (${notes.join('; ')})`;
}

/** A remote-provided name reduced to something safe to use as a tag attribute. */
function attribute(value) {
  return truncate(String(value == null ? '' : value).replace(/[\r\n"<>&]/g, ' ').trim(), 120);
}

function rank(entry) {
  return (entry.session.confirmed === false ? 0 : 2) + (entry.session.delivery === 'push' ? 1 : 0);
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function indent(text) {
  return String(text)
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
}

function textResult(text, isError) {
  const result = { content: [{ type: 'text', text }] };
  if (isError) result.isError = true;
  return result;
}

async function main() {
  const server = new Server();
  const stop = () => {
    server.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('uncaughtException', (err) => log('uncaught exception:', err.stack || err.message));
  process.on('unhandledRejection', (err) => log('unhandled rejection:', (err && err.stack) || String(err)));
  // The host closing its end of the pipe means the session is over.
  process.stdout.on('error', stop);
  await server.start();
}

module.exports = { Server, main, envelope, TOOLS };
