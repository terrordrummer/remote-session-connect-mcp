'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'bin', 'remote-sessions.js');

/** Minimal MCP client driving one server process over its standard streams. */
class McpClient {
  constructor(options = {}) {
    this.pending = new Map();
    this.notifications = [];
    this.nextId = 1;
    this.stderr = '';
    this.child = spawn(process.execPath, [SCRIPT, 'serve'], {
      cwd: options.cwd || os.tmpdir(),
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined && this.pending.has(message.id)) {
          this.pending.get(message.id)(message);
          this.pending.delete(message.id);
        } else {
          this.notifications.push(message);
        }
      }
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async initialize(clientName = 'test-client') {
    const response = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0.0' },
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return response.result;
  }

  /** Call a tool and return its text. */
  async call(name, args = {}, meta) {
    const params = { name, arguments: args };
    if (meta) params._meta = meta;
    const response = await this.request('tools/call', params);
    if (response.error) throw new Error(response.error.message);
    return response.result.content.map((c) => c.text).join('\n');
  }

  /** Wait until the server reports that its network link is up. */
  async ready(timeoutMs = 8000) {
    const start = Date.now();
    while (!/discovery udp/.test(this.stderr)) {
      if (Date.now() - start > timeoutMs) throw new Error(`server did not start its network link:\n${this.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

function tempHome(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rsc-${label}-`));
}

function requestIdIn(text) {
  const match = text.match(/\b(r-[0-9a-f]{12})\b/);
  return match ? match[1] : null;
}

module.exports = { McpClient, tempHome, requestIdIn, SCRIPT };
