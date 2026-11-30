'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic, normalizeName, sleep, randomId } = require('../util');

const BRIDGE_FRESH_MS = 20000;

/**
 * OpenCode. The host gives a tool server no information about its sessions and
 * exposes no way to reach a chat from outside, so a small companion plugin
 * running inside the host does both: it publishes the session list in a state
 * file and submits the messages dropped in a folder.
 */
class OpencodeDriver {
  constructor(context) {
    this.context = context;
    this.product = 'opencode';
    this.label = 'OpenCode';
    this.hostPid = Number(process.env.OPENCODE_PID) || process.ppid;
  }

  bridgeDir() {
    return path.join(this.context.store.home, 'opencode', String(this.hostPid));
  }

  /** State published by the companion plugin, or null when the plugin is not running. */
  bridge() {
    const state = readJson(path.join(this.bridgeDir(), 'state.json'));
    if (!state || Date.now() - (state.updated || 0) > BRIDGE_FRESH_MS) return null;
    return state;
  }

  fallbackSession() {
    return {
      id: `node-${this.context.nodeId}`,
      name: this.context.manualName() || path.basename(process.cwd()),
      cwd: process.cwd(),
      status: null,
    };
  }

  async sessions(hintName) {
    const state = this.bridge();
    if (!state) return [{ ...this.fallbackSession(), delivery: 'pull', confirmed: true }];
    const wanted = normalizeName(hintName);
    return (state.sessions || [])
      .filter((s) => s.active || (wanted && normalizeName(s.title) === wanted))
      .map((s) => ({
        id: s.id,
        name: s.title,
        cwd: s.directory || process.cwd(),
        status: s.busy ? 'busy' : s.active ? 'idle' : null,
        delivery: 'push',
        confirmed: !!s.active,
      }));
  }

  caller() {
    const state = this.bridge();
    const recent = state && state.lastActive && (state.sessions || []).find((s) => s.id === state.lastActive);
    if (recent) return { id: recent.id, name: this.context.manualName() || recent.title, cwd: recent.directory || process.cwd(), status: null };
    return this.fallbackSession();
  }

  owns(sessionId) {
    const state = this.bridge();
    if (state && (state.sessions || []).some((s) => s.id === sessionId)) return true;
    return sessionId === `node-${this.context.nodeId}`;
  }

  async inject(sessionId, text) {
    if (!this.bridge()) {
      return {
        delivery: 'stored',
        detail: 'the companion plugin is not running in that session, so it will see the message only when it reads its inbox',
      };
    }
    const id = randomId('i');
    const resultFile = path.join(this.bridgeDir(), 'done', `${id}.json`);
    writeJsonAtomic(path.join(this.bridgeDir(), 'inject', `${id}.json`), { id, sessionID: sessionId, text });
    for (let waited = 0; waited < 8000; waited += 150) {
      await sleep(150);
      const result = readJson(resultFile);
      if (!result) continue;
      fs.rmSync(resultFile, { force: true });
      if (result.ok) return { delivery: 'pushed' };
      return { delivery: 'stored', detail: `the session did not accept the message (${result.error || 'unknown error'})` };
    }
    return { delivery: 'stored', detail: 'the companion plugin did not confirm the delivery in time' };
  }
}

/** Any other host: no way to push, messages are read through the inbox tool. */
class GenericDriver {
  constructor(context) {
    this.context = context;
    this.product = 'generic';
    this.label = context.clientName || 'MCP client';
  }

  current() {
    return {
      id: `node-${this.context.nodeId}`,
      name: this.context.manualName() || path.basename(process.cwd()),
      cwd: process.cwd(),
      status: null,
    };
  }

  async sessions() {
    return [{ ...this.current(), delivery: 'pull', confirmed: true }];
  }

  caller() {
    return this.current();
  }

  owns(sessionId) {
    return sessionId === this.current().id;
  }

  async inject() {
    return { delivery: 'stored', detail: 'this kind of session reads incoming messages only through its inbox' };
  }
}

module.exports = { OpencodeDriver, GenericDriver };
