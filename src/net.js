'use strict';

const dgram = require('dgram');
const net = require('net');
const os = require('os');
const { seal, open } = require('./crypto');
const { log, randomId, sleep } = require('./util');

const DEFAULT_DISCOVERY_PORT = 47821;
const MULTICAST_GROUP = '239.77.21.47';
// Message ports are taken from this many ports following the discovery port.
const TCP_RANGE = 100;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
const SEEN_LIMIT = 4000;

function ipv4Interfaces(includeInternal) {
  const list = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4) continue;
      if (entry.internal && !includeInternal) continue;
      list.push(entry);
    }
  }
  return list;
}

function directedBroadcast(address, netmask) {
  const a = address.split('.').map(Number);
  const m = netmask.split('.').map(Number);
  return a.map((octet, i) => (octet & m[i]) | (~m[i] & 255)).join('.');
}

/**
 * Network node. Discovery questions travel as UDP datagrams (multicast and
 * broadcast, so every node on the LAN hears them); everything else is a single
 * encrypted request/response exchange over TCP.
 */
class Network {
  /**
   * @param {object} options
   * @param {Buffer} options.key frame key derived from the shared secret
   * @param {string} options.nodeId unique id of this process
   * @param {{id:string,name:string}} options.machine
   * @param {(frame:object, remoteAddress:string)=>Promise<object|null>} options.onFrame handler for incoming frames
   */
  constructor(options) {
    this.key = options.key;
    this.nodeId = options.nodeId;
    this.machine = options.machine;
    this.onFrame = options.onFrame;
    this.discoveryPort = Number(process.env.RSC_PORT) || DEFAULT_DISCOVERY_PORT;
    this.staticPeers = (process.env.RSC_PEERS || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    this.tcpPort = null;
    this.listening = false;
    this.seen = new Set();
    this.collectors = new Map();
    this.server = null;
    this.rx = null;
    this.tx = null;
  }

  addresses() {
    return ipv4Interfaces(false).map((i) => i.address);
  }

  // --- replay protection ----------------------------------------------------

  accept(frame) {
    if (!frame || typeof frame !== 'object' || typeof frame.fid !== 'string') return false;
    if (typeof frame.ts !== 'number' || !Number.isFinite(frame.ts)) return false;
    if (Math.abs(Date.now() - frame.ts) > MAX_CLOCK_SKEW_MS) return false;
    if (this.seen.has(frame.fid)) return false;
    this.seen.add(frame.fid);
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      this.seen.delete(oldest);
    }
    return true;
  }

  stamp(frame) {
    return { ...frame, fid: randomId('f'), ts: Date.now() };
  }

  // --- lifecycle ------------------------------------------------------------

  async start() {
    await this.startTcp();
    await this.startUdp();
  }

  /**
   * Listen for messages on the first free port of a fixed range right above
   * the discovery port, so that a firewall rule can name it; fall back to any
   * free port when the whole range is taken.
   */
  async startTcp() {
    const candidates = [];
    for (let i = 1; i <= TCP_RANGE; i++) candidates.push(this.discoveryPort + i);
    candidates.push(0);
    for (const port of candidates) {
      if (port > 65535) continue;
      try {
        await this.listenOn(port);
        return;
      } catch (err) {
        if (port === 0) throw err;
      }
    }
  }

  listenOn(port) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        server.on('error', (err) => log('tcp server error:', err.message));
        this.server = server;
        this.tcpPort = server.address().port;
        resolve();
      });
    });
  }

  async startUdp() {
    this.tx = dgram.createSocket({ type: 'udp4' });
    this.tx.on('error', (err) => log('udp send socket error:', err.message));
    await new Promise((resolve) => this.tx.bind(0, () => resolve()));
    try {
      this.tx.setBroadcast(true);
      this.tx.setMulticastTTL(1);
      this.tx.setMulticastLoopback(true);
    } catch (err) {
      log('udp send socket setup:', err.message);
    }

    // Every node on a machine binds the same port; address reuse lets them all
    // receive the multicast and broadcast questions.
    this.rx = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.rx.on('message', (data, rinfo) => this.handleDatagram(data, rinfo));
    await new Promise((resolve) => {
      this.rx.once('error', (err) => {
        log(`cannot listen for discovery on udp port ${this.discoveryPort}: ${err.message}`);
        this.rx = null;
        resolve();
      });
      this.rx.bind(this.discoveryPort, () => {
        this.listening = true;
        this.rx.removeAllListeners('error');
        this.rx.on('error', (err) => log('udp receive socket error:', err.message));
        this.joinGroups();
        resolve();
      });
    });
    // Interfaces come and go (Wi-Fi, VPN, docking); refresh memberships now and then.
    this.groupTimer = setInterval(() => this.joinGroups(), 30000);
    this.groupTimer.unref();
  }

  joinGroups() {
    if (!this.rx) return;
    this.joined = this.joined || new Set();
    for (const iface of ipv4Interfaces(true)) {
      if (this.joined.has(iface.address)) continue;
      try {
        this.rx.addMembership(MULTICAST_GROUP, iface.address);
        this.joined.add(iface.address);
      } catch {
        // Some interfaces do not support multicast; broadcast still covers them.
      }
    }
  }

  stop() {
    clearInterval(this.groupTimer);
    for (const closable of [this.server, this.rx, this.tx]) {
      try {
        if (closable) closable.close();
      } catch {
        // Already closed.
      }
    }
  }

  // --- UDP ------------------------------------------------------------------

  sendDatagram(buffer, port, address, multicastInterface) {
    return new Promise((resolve) => {
      try {
        if (multicastInterface) this.tx.setMulticastInterface(multicastInterface);
        this.tx.send(buffer, port, address, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  /** Send a discovery question everywhere it can be heard. */
  async shout(question) {
    const targets = [];
    for (const iface of ipv4Interfaces(true)) {
      targets.push({ address: MULTICAST_GROUP, via: iface.address });
      if (!iface.internal && iface.netmask) targets.push({ address: directedBroadcast(iface.address, iface.netmask) });
    }
    targets.push({ address: '255.255.255.255' });
    for (const target of targets) {
      await this.sendDatagram(seal(this.key, this.stamp(question)), this.discoveryPort, target.address, target.via);
    }
    // A static peer is reached with a plain datagram that only one node of that
    // machine receives, so it is asked to pass the question on to its siblings.
    for (const peer of this.staticPeers) {
      const [host, port] = peer.split(':');
      await this.sendDatagram(
        seal(this.key, this.stamp({ ...question, relay: true })),
        Number(port) || this.discoveryPort,
        host,
      );
    }
  }

  async handleDatagram(data, rinfo) {
    const frame = open(this.key, data);
    if (!frame || frame.t !== 'q' || !frame.from) return;
    if (frame.from.node === this.nodeId) return;
    // The same question arrives several times (multicast, broadcast, repeats):
    // answer it once.
    const once = `q:${frame.id}`;
    if (this.seen.has(once)) return;
    if (!this.accept(frame)) return;
    this.seen.add(once);
    try {
      const answer = await this.onFrame(frame, rinfo.address);
      if (answer) await this.request([rinfo.address], frame.port, answer, 4000);
    } catch (err) {
      log('discovery answer failed:', err.message);
    }
  }

  // --- TCP ------------------------------------------------------------------

  handleConnection(socket) {
    let buffer = '';
    let done = false;
    socket.setTimeout(20000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', async (chunk) => {
      if (done) return;
      buffer += chunk.toString('latin1');
      if (buffer.length > MAX_FRAME_BYTES * 1.4) {
        socket.destroy();
        return;
      }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      done = true;
      const frame = open(this.key, Buffer.from(buffer.slice(0, end), 'base64'));
      // A frame is valid only for the node it was written for: a copy captured
      // on the network cannot be played back to a different session.
      if (!frame || frame.to !== this.nodeId || !this.accept(frame)) {
        socket.destroy();
        return;
      }
      let response = null;
      try {
        if (frame.t === 'a') {
          const collect = this.collectors.get(frame.qid);
          if (collect) collect(frame, socket.remoteAddress);
          response = { t: 'ok' };
        } else {
          response = (await this.onFrame(frame, cleanAddress(socket.remoteAddress))) || { t: 'ok' };
        }
      } catch (err) {
        response = { t: 'error', message: err.message };
      }
      const sealed = seal(this.key, this.stamp({ ...response, re: frame.fid }));
      socket.end(sealed.toString('base64') + '\n');
    });
  }

  /**
   * Try each address in turn until one accepts the frame; resolve with its
   * response. The frame must name its recipient in `to`.
   */
  async request(addresses, port, frame, timeoutMs = 8000) {
    if (!frame || typeof frame.to !== 'string') throw new Error('frame without a recipient');
    let lastError = new Error('no address to contact');
    for (const address of addresses) {
      try {
        return await this.requestOne(address, port, frame, timeoutMs);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  requestOne(address, port, frame, timeoutMs) {
    return new Promise((resolve, reject) => {
      const stamped = this.stamp(frame);
      const socket = net.createConnection({ host: cleanAddress(address), port });
      let buffer = '';
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };
      socket.setTimeout(timeoutMs, () => finish(new Error(`timeout contacting ${address}:${port}`)));
      socket.on('error', (err) => finish(err));
      socket.on('connect', () => socket.write(seal(this.key, stamped).toString('base64') + '\n'));
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1');
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        const response = open(this.key, Buffer.from(buffer.slice(0, end), 'base64'));
        if (!response || response.re !== stamped.fid || !this.accept(response)) {
          finish(new Error(`invalid response from ${address}:${port}`));
        } else if (response.t === 'error') {
          finish(new Error(response.message || 'remote error'));
        } else {
          finish(null, response);
        }
      });
      socket.on('close', () => finish(new Error(`connection to ${address}:${port} closed without a response`)));
    });
  }

  // --- discovery ------------------------------------------------------------

  /**
   * Ask every node for its sessions and collect the answers for a short while.
   * @param {object} options
   * @param {string} [options.name] session name the caller is looking for (a hint for the nodes)
   * @param {boolean} [options.includeLocal] also ask the nodes of this machine
   * @param {Array<{node:string,port:number}>} [options.localNodes] nodes of this machine, from the shared registry
   */
  async discover(options = {}) {
    const timeoutMs = options.timeoutMs || Number(process.env.RSC_DISCOVERY_MS) || 1500;
    const qid = randomId('q');
    const answers = new Map();
    const collect = (answer, address) => {
      if (!answer || answer.node === this.nodeId || answers.has(answer.node)) return;
      answers.set(answer.node, { ...answer, address: cleanAddress(address) });
    };
    this.collectors.set(qid, collect);
    const question = {
      t: 'q',
      id: qid,
      from: { node: this.nodeId, machine: this.machine },
      port: this.tcpPort,
      name: options.name || null,
      local: !!options.includeLocal,
    };
    if (options.includeLocal) {
      for (const node of options.localNodes || []) {
        if (node.node === this.nodeId) continue;
        this.request(['127.0.0.1'], node.port, { ...question, to: node.node }, timeoutMs)
          .then((answer) => answer && answer.t === 'a' && collect(answer, '127.0.0.1'))
          .catch(() => {});
      }
    }
    await this.shout(question);
    await sleep(Math.min(300, timeoutMs / 3));
    await this.shout(question);
    await sleep(timeoutMs);
    this.collectors.delete(qid);
    let list = [...answers.values()];
    if (!options.includeLocal) list = list.filter((a) => a.machine && a.machine.id !== this.machine.id);
    return list;
  }
}

function cleanAddress(address) {
  return String(address || '').replace(/^::ffff:/, '');
}

module.exports = { Network, DEFAULT_DISCOVERY_PORT, MULTICAST_GROUP, TCP_RANGE };
