'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec, execFile, execFileSync } = require('child_process');
const { normalizeName, ancestry, truncate } = require('../util');

const THREAD_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ROLLOUT_FILE = new RegExp(`rollout-.*-${THREAD_ID.source}\\.jsonl$`, 'i');
// Longest message handed to the CLI as a command-line argument; longer ones are
// announced with a short notice and read through the inbox tool.
const INLINE_LIMIT = 48 * 1024;
const SEEN_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Codex. A thread is identified by the id the CLI attaches to every tool call
 * and, where the platform allows it, by the session file its process keeps
 * open. Messages enter the live chat through the CLI's own message queue.
 */
class CodexDriver {
  constructor(context) {
    this.context = context;
    this.product = 'codex';
    this.label = 'Codex';
    this.seen = new Map();
    this.nameCache = { mtime: 0, map: new Map() };
    this.openCache = { at: 0, value: null };
    this.host = undefined;
  }

  home() {
    return process.env.RSC_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  }

  /** The CLI process that launched this server (skipping wrappers such as shells). */
  hostProcess() {
    if (this.host !== undefined) return this.host;
    const chain = ancestry(process.ppid, 4);
    const match = chain.find((p) => /codex/i.test(path.basename(p.exe || '')) || /(^|[\\/])codex(\.exe|\.js)?(\s|"|$)/i.test(p.cmd || ''));
    this.host = match || chain[0] || { pid: process.ppid, exe: null, cmd: null };
    return this.host;
  }

  /** Thread id -> name, from the index the CLI appends to on every rename. */
  names() {
    const file = path.join(this.home(), 'session_index.jsonl');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return this.nameCache.map;
    }
    if (stat.mtimeMs === this.nameCache.mtime) return this.nameCache.map;
    const map = new Map();
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (row.id && row.thread_name) map.set(row.id, { name: row.thread_name, updated: Date.parse(row.updated_at) || 0 });
        } catch {
          // Skip a malformed line.
        }
      }
    } catch {
      return this.nameCache.map;
    }
    this.nameCache = { mtime: stat.mtimeMs, map };
    return map;
  }

  /**
   * Threads whose session file is open in the CLI process, or null when the
   * platform offers no way to look.
   */
  openThreads() {
    if (Date.now() - this.openCache.at < 2000) return this.openCache.value;
    const pid = this.hostProcess().pid;
    let value = null;
    try {
      if (process.platform === 'linux') {
        value = new Set();
        for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
          let target;
          try {
            target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
          } catch {
            continue;
          }
          const match = target.match(ROLLOUT_FILE);
          if (match) value.add(match[1].toLowerCase());
        }
      } else if (process.platform === 'darwin') {
        const out = execFileSync('lsof', ['-Fn', '-p', String(pid)], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
        value = new Set();
        for (const line of out.split('\n')) {
          const match = line.match(ROLLOUT_FILE);
          if (match) value.add(match[1].toLowerCase());
        }
      }
    } catch {
      value = null;
    }
    this.openCache = { at: Date.now(), value };
    return value;
  }

  /** Record the thread that issued a tool call. */
  noteToolCall(meta) {
    const id = threadOf(meta);
    if (id) this.seen.set(id, Date.now());
  }

  /** Working directory recorded in the header of a thread's session file, if it can be found. */
  threadCwd(id) {
    // The id is time-ordered: its first 48 bits are the creation time, which
    // gives the dated folder the session file lives in.
    const ms = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
    if (!Number.isFinite(ms)) return null;
    for (const offset of [0, -1, 1]) {
      const day = new Date(ms + offset * 86400000);
      const dir = path.join(
        this.home(),
        'sessions',
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, '0'),
        String(day.getDate()).padStart(2, '0'),
      );
      let files = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const file = files.find((f) => f.endsWith(`${id}.jsonl`));
      if (!file) continue;
      try {
        const fd = fs.openSync(path.join(dir, file), 'r');
        const chunk = Buffer.alloc(8192);
        const read = fs.readSync(fd, chunk, 0, chunk.length, 0);
        fs.closeSync(fd);
        const match = chunk.subarray(0, read).toString('utf8').match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/);
        return match ? JSON.parse(match[1]) : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async sessions(hintName) {
    const names = this.names();
    const result = new Map();
    const add = (id, confirmed) => {
      const info = names.get(id);
      if (!info || result.has(id)) return;
      result.set(id, { id, name: info.name, cwd: null, status: null, delivery: 'push', confirmed });
    };
    const open = this.openThreads();
    if (open) {
      for (const id of open) add(id, true);
      return [...result.values()];
    }
    // No way to inspect the CLI process: rely on the threads that used this
    // server recently, then on the name the caller is looking for.
    for (const [id, at] of this.seen) {
      if (Date.now() - at < SEEN_TTL_MS) add(id, true);
    }
    const wanted = normalizeName(hintName);
    if (wanted) {
      const here = path.resolve(process.cwd());
      const candidates = [...names.entries()]
        .filter(([, info]) => normalizeName(info.name) === wanted)
        .sort((a, b) => b[1].updated - a[1].updated)
        .slice(0, 3);
      // Only the most recent thread with that name started in this folder.
      for (const [id] of candidates) {
        if (result.has(id)) break;
        const cwd = this.threadCwd(id);
        if (cwd && path.resolve(cwd) !== here) continue;
        add(id, false);
        break;
      }
    }
    return [...result.values()];
  }

  caller(meta) {
    const id = threadOf(meta) || lastKey(this.seen) || firstOf(this.openThreads());
    const info = id ? this.names().get(id) : null;
    return {
      id: id || `node-${this.context.nodeId}`,
      name: this.context.manualName() || (info && info.name) || path.basename(process.cwd()),
      cwd: process.cwd(),
      status: null,
    };
  }

  owns(sessionId, meta) {
    const calling = threadOf(meta);
    if (calling) return calling === sessionId;
    const open = this.openThreads();
    return (open && open.has(sessionId)) || this.seen.has(sessionId);
  }

  /** Path of the CLI executable to run for queueing. */
  binary() {
    if (process.env.RSC_CODEX_BIN) return process.env.RSC_CODEX_BIN;
    const exe = this.hostProcess().exe;
    if (exe && /codex/i.test(path.basename(exe)) && fs.existsSync(exe)) return exe;
    if (process.platform === 'win32') {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        const candidate = path.join(dir, 'codex.exe');
        if (dir && fs.existsSync(candidate)) return candidate;
      }
    }
    return 'codex';
  }

  inject(sessionId, text, meta) {
    const binary = this.binary();
    // A script wrapper on Windows can only be run through the command
    // interpreter, where free text is unsafe: send a fixed notice instead.
    const needsShell = process.platform === 'win32' && !/\.exe$/i.test(binary);
    const inline = !needsShell && Buffer.byteLength(text) <= INLINE_LIMIT;
    const message = inline ? text : notice(meta.request_id);
    const options = { timeout: 30000, windowsHide: true };
    return new Promise((resolve) => {
      const done = (err, stdout, stderr) => {
        if (err) {
          resolve({
            delivery: 'stored',
            detail: `could not queue the message in the session (${truncate(String(stderr || err.message).trim(), 300)}); it will be seen when the session reads its inbox`,
          });
        } else {
          resolve({ delivery: 'pushed' });
        }
      };
      if (!needsShell) {
        execFile(binary, ['queue', '--thread', sessionId, '--message', message], options, done);
      } else if (!new RegExp(`^${THREAD_ID.source}$`, 'i').test(sessionId)) {
        done(new Error('unexpected thread id'), '', '');
      } else {
        // Every part of this command line is fixed text or a checked identifier.
        const program = /\s/.test(binary) ? `"${binary}"` : binary;
        exec(`${program} queue --thread ${sessionId} --message "${message}"`, options, done);
      }
    });
  }
}

function threadOf(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const turn = meta['x-codex-turn-metadata'];
  const id = meta.threadId || meta.sessionId || (turn && (turn.thread_id || turn.session_id));
  return typeof id === 'string' && THREAD_ID.test(id) ? id.toLowerCase() : null;
}

function lastKey(map) {
  let last = null;
  for (const key of map.keys()) last = key;
  return last;
}

function firstOf(set) {
  if (!set) return null;
  for (const value of set) return value;
  return null;
}

/** Fixed text, made only of characters that are safe on any command line. */
function notice(requestId) {
  const id = String(requestId || '').replace(/[^A-Za-z0-9-]/g, '');
  return `Remote session message waiting, request id ${id}. Call the remote_inbox tool of the remote-sessions server now and follow the instructions it returns.`;
}

module.exports = { CodexDriver, threadOf };
