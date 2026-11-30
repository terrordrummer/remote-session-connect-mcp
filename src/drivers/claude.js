'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, pidAlive, ancestry } = require('../util');

/**
 * Claude Code. The session is identified through the per-process registry the
 * CLI keeps in its configuration directory; messages are pushed into the live
 * chat with channel events, which the CLI accepts only when it was started with
 * the channel option naming this server.
 */
class ClaudeDriver {
  constructor(context) {
    this.context = context;
    this.product = 'claude';
    this.label = 'Claude Code';
    this.hostPid = null;
    this.lastSearch = 0;
    this.channel = null;
  }

  configDir() {
    return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  }

  /** Registry entry of the CLI process that launched this server, or null. */
  registryEntry() {
    const dir = path.join(this.configDir(), 'sessions');
    if (this.hostPid) {
      const entry = readJson(path.join(dir, `${this.hostPid}.json`));
      if (entry) return entry;
      this.hostPid = null;
    }
    // The registry file appears a moment after the CLI starts, so keep looking,
    // but not on every single call.
    if (Date.now() - this.lastSearch < 3000) return null;
    this.lastSearch = Date.now();

    const direct = readJson(path.join(dir, `${process.ppid}.json`));
    if (direct) {
      this.hostPid = process.ppid;
      return direct;
    }
    // The server may have been started through a wrapper (a shell, a package runner).
    for (const proc of ancestry(process.ppid, process.platform === 'win32' ? 3 : 5).slice(1)) {
      const entry = readJson(path.join(dir, `${proc.pid}.json`));
      if (entry) {
        this.hostPid = proc.pid;
        return entry;
      }
    }
    const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
    if (sessionId) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        names = [];
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const entry = readJson(path.join(dir, name));
        if (entry && entry.sessionId === sessionId && pidAlive(entry.pid)) {
          this.hostPid = entry.pid;
          return entry;
        }
      }
    }
    return null;
  }

  /** Whether the CLI was started with channels enabled, so pushed messages reach the chat. */
  channelEnabled() {
    const forced = (process.env.RSC_CLAUDE_CHANNEL || '').toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(forced)) return true;
    if (['0', 'false', 'no', 'off'].includes(forced)) return false;
    if (this.channel !== null) return this.channel;
    const chain = ancestry(this.hostPid || process.ppid, 3);
    if (!chain.length || chain.every((p) => p.cmd === null)) return false;
    this.channel = chain.some((p) => /--(dangerously-load-development-)?channels(\s|=|$)/.test(p.cmd || ''));
    return this.channel;
  }

  current() {
    const entry = this.registryEntry();
    const manual = this.context.manualName();
    if (entry) {
      return {
        id: entry.sessionId,
        name: manual || entry.name || path.basename(entry.cwd || process.cwd()),
        cwd: entry.cwd || process.cwd(),
        status: entry.status || null,
      };
    }
    return {
      id: process.env.CLAUDE_CODE_SESSION_ID || `node-${this.context.nodeId}`,
      name: manual || path.basename(process.cwd()),
      cwd: process.cwd(),
      status: null,
    };
  }

  async sessions() {
    const session = this.current();
    return [{ ...session, delivery: this.channelEnabled() ? 'push' : 'pull', confirmed: true }];
  }

  /** Session on whose behalf a tool call is made. */
  caller() {
    return this.current();
  }

  owns(sessionId) {
    return sessionId === this.current().id || sessionId === process.env.CLAUDE_CODE_SESSION_ID;
  }

  async inject(sessionId, text, meta) {
    // The event is silently ignored by the CLI when channels are off, so it is
    // always sent; the message also stays in the inbox until it is answered.
    this.context.notify('notifications/claude/channel', { content: text, meta });
    if (this.channelEnabled()) return { delivery: 'pushed' };
    return {
      delivery: 'stored',
      detail: 'the session was not started with the channel option, so it will see the message only when it reads its inbox',
    };
  }
}

module.exports = { ClaudeDriver };
