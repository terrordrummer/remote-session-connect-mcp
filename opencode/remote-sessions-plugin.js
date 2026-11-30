// Companion plugin for OpenCode.
//
// A tool server launched by OpenCode is told nothing about the sessions of the
// host and has no way to put a message into a chat. This plugin runs inside
// OpenCode and fills both gaps for the remote-sessions server:
//   - it registers the server, so no configuration file has to be edited;
//   - it publishes the list of sessions in a state file;
//   - it submits to the right session the messages dropped in a folder.
//
// The two placeholders below are replaced by "remote-sessions install opencode".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NODE_BINARY = '__RSC_NODE__';
const SERVER_SCRIPT = '__RSC_SCRIPT__';
const SERVER_NAME = 'remote-sessions';
const PUBLISH_EVERY_MS = 5000;
const DRAIN_EVERY_MS = 400;
const MAX_SESSIONS = 100;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export const RemoteSessions = async ({ client }) => {
  const home = process.env.RSC_HOME || path.join(os.homedir(), '.remote-session-connect');
  const root = path.join(home, 'opencode');
  const dir = path.join(root, String(process.pid));
  const injectDir = path.join(dir, 'inject');
  const doneDir = path.join(dir, 'done');
  // Sessions that showed activity in this process: id -> busy flag.
  const active = new Map();
  let lastActive = null;
  let draining = false;

  try {
    // Message text passes through these folders: owner only.
    fs.mkdirSync(injectDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(doneDir, { recursive: true, mode: 0o700 });
    // Remove what earlier processes left behind.
    for (const name of fs.readdirSync(root)) {
      const pid = Number(name);
      if (Number.isInteger(pid) && pid !== process.pid && !alive(pid)) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    }
  } catch {
    // The state folder is not writable: the server falls back to its inbox.
  }

  async function publish() {
    try {
      const result = await client.session.list();
      const sessions = (result.data || [])
        .filter((s) => !s.parentID)
        .sort((a, b) => ((b.time && b.time.updated) || 0) - ((a.time && a.time.updated) || 0))
        .slice(0, MAX_SESSIONS)
        .map((s) => ({
          id: s.id,
          title: s.title,
          directory: s.directory,
          active: active.has(s.id),
          busy: active.get(s.id) === true,
        }));
      writeJson(path.join(dir, 'state.json'), { pid: process.pid, updated: Date.now(), lastActive, sessions });
    } catch {
      // Try again at the next tick.
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      for (const name of fs.readdirSync(injectDir)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(injectDir, name);
        const job = readJson(file);
        fs.rmSync(file, { force: true });
        if (!job || !job.id || !job.sessionID) continue;
        let outcome = { ok: true };
        try {
          const result = await client.session.promptAsync({
            path: { id: job.sessionID },
            body: { parts: [{ type: 'text', text: String(job.text || '') }] },
          });
          if (result && result.error) outcome = { ok: false, error: JSON.stringify(result.error).slice(0, 300) };
        } catch (err) {
          outcome = { ok: false, error: String((err && err.message) || err).slice(0, 300) };
        }
        writeJson(path.join(doneDir, `${job.id}.json`), outcome);
      }
    } catch {
      // The folder may not exist yet.
    } finally {
      draining = false;
    }
  }

  function track(event) {
    const props = (event && event.properties) || {};
    const info = props.info || {};
    const id = props.sessionID || info.sessionID || (event.type && event.type.startsWith('session.') ? info.id : null);
    if (!id || typeof id !== 'string') return;
    if (info.parentID) return;
    if (event.type === 'session.deleted') {
      active.delete(id);
      return;
    }
    let busy = active.get(id) === true;
    if (event.type === 'session.status') busy = !!(props.status && props.status.type !== 'idle');
    if (event.type === 'session.idle') busy = false;
    const isNew = !active.has(id);
    active.set(id, busy);
    lastActive = id;
    if (isNew) publish();
  }

  const publishTimer = setInterval(publish, PUBLISH_EVERY_MS);
  const drainTimer = setInterval(drain, DRAIN_EVERY_MS);
  if (publishTimer.unref) publishTimer.unref();
  if (drainTimer.unref) drainTimer.unref();
  publish();

  return {
    config: async (config) => {
      if (NODE_BINARY.startsWith('__') || SERVER_SCRIPT.startsWith('__')) return;
      config.mcp = config.mcp || {};
      if (!config.mcp[SERVER_NAME]) {
        config.mcp[SERVER_NAME] = { type: 'local', command: [NODE_BINARY, SERVER_SCRIPT, 'serve'], enabled: true };
      }
    },
    event: async ({ event }) => {
      try {
        track(event);
      } catch {
        // An unexpected event shape must never disturb the host.
      }
    },
    dispose: async () => {
      clearInterval(publishTimer);
      clearInterval(drainTimer);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
};
