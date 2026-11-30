'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic, pidAlive } = require('./util');

const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const PRIVATE_DIR = 0o700;

/**
 * Per-machine state shared by every server process of the same user:
 * the shared key, the machine identity, the list of running nodes and the
 * incoming requests that still wait for an answer.
 */
class Store {
  constructor(home) {
    this.home = home || process.env.RSC_HOME || path.join(os.homedir(), '.remote-session-connect');
    // The folder holds the key and the text of pending messages: owner only.
    makePrivateDir(this.home);
  }

  dir(...parts) {
    const full = path.join(this.home, ...parts);
    makePrivateDir(full);
    return full;
  }

  // --- shared key -----------------------------------------------------------

  keyFile() {
    return path.join(this.home, 'key');
  }

  loadSecret() {
    const fromEnv = (process.env.RSC_KEY || '').trim();
    if (fromEnv) return fromEnv;
    try {
      const text = fs.readFileSync(this.keyFile(), 'utf8').trim();
      return text || null;
    } catch {
      return null;
    }
  }

  saveSecret(secret) {
    fs.writeFileSync(this.keyFile(), String(secret).trim() + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(this.keyFile(), 0o600);
    } catch {
      // Not every filesystem supports permission bits.
    }
  }

  // --- machine identity -----------------------------------------------------

  machine() {
    const file = path.join(this.home, 'machine.json');
    let data = readJson(file);
    if (!data || !data.id) {
      // Several sessions can start at the same moment on a fresh machine: the
      // identity must be created by exactly one of them and read by the others.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ id: crypto.randomUUID() }), { mode: 0o600 });
      try {
        fs.linkSync(tmp, file);
      } catch (err) {
        if (err.code !== 'EEXIST') {
          // Filesystems without hard links: create the file exclusively instead.
          try {
            fs.writeFileSync(file, fs.readFileSync(tmp), { flag: 'wx' });
          } catch {
            // Another process created it first.
          }
        }
      }
      fs.rmSync(tmp, { force: true });
      for (let attempt = 0; attempt < 20 && (!data || !data.id); attempt++) data = readJson(file);
      if (!data || !data.id) throw new Error(`cannot create ${file}`);
    }
    const name = (process.env.RSC_MACHINE_NAME || os.hostname() || 'unknown').replace(/\.(local|lan|home)$/i, '');
    return { id: data.id, name };
  }

  // --- running nodes --------------------------------------------------------

  registerNode(info) {
    writeJsonAtomic(path.join(this.dir('nodes'), `${info.pid}.json`), info);
  }

  unregisterNode(pid) {
    fs.rmSync(path.join(this.home, 'nodes', `${pid}.json`), { force: true });
  }

  listNodes() {
    const dir = this.dir('nodes');
    const nodes = [];
    for (const name of safeReaddir(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const info = readJson(file);
      if (!info || !pidAlive(info.pid)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      nodes.push(info);
    }
    return nodes;
  }

  // --- incoming requests ----------------------------------------------------

  requestFile(id) {
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(String(id))) return null;
    return path.join(this.dir('requests'), `${id}.json`);
  }

  saveRequest(record) {
    const file = this.requestFile(record.id);
    if (!file) throw new Error('invalid request id');
    writeJsonAtomic(file, record);
  }

  getRequest(id) {
    const file = this.requestFile(id);
    return file ? readJson(file) : null;
  }

  updateRequest(id, patch) {
    const current = this.getRequest(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.saveRequest(next);
    return next;
  }

  listRequests() {
    const dir = this.dir('requests');
    const now = Date.now();
    const records = [];
    for (const name of safeReaddir(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const record = readJson(file);
      if (!record) continue;
      if (now - (record.receivedAt || 0) > REQUEST_TTL_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      records.push(record);
    }
    return records.sort((a, b) => (a.receivedAt || 0) - (b.receivedAt || 0));
  }
}

/** Create a folder nobody but the owner can enter, tightening it if it already exists. */
function makePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  try {
    if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, PRIVATE_DIR);
  } catch {
    // Permission bits are not available on every filesystem.
  }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

module.exports = { Store };
