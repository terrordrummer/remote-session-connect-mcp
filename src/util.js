'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SERVER_NAME = 'remote-sessions';
const VERSION = require('../package.json').version;

let logFile = process.env.RSC_LOG || null;

function log(...parts) {
  const line = `[${SERVER_NAME} ${new Date().toISOString()}] ` + parts.map((p) => (typeof p === 'string' ? p : safeStringify(p))).join(' ');
  try {
    process.stderr.write(line + '\n');
  } catch {
    // stderr may be closed by the host; nothing else to do.
  }
  if (logFile) {
    try {
      fs.appendFileSync(logFile, line + '\n');
    } catch {
      logFile = null;
    }
  }
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function randomId(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Session names are compared case-insensitively, ignoring surrounding and repeated spaces. */
function normalizeName(name) {
  return String(name == null ? '' : name).trim().replace(/\s+/g, ' ').toLowerCase();
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write through a temporary file so readers never see a half-written document. */
function writeJsonAtomic(file, value) {
  // State files can contain message text: readable by the owner only.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // On Windows a rename over a file that is being read can fail; retry once.
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err.code === 'EPERM';
  }
}

const procCache = new Map();

/**
 * Best-effort description of a process: parent pid, executable and command line.
 * Returns null when the platform gives no answer. Results are cached because the
 * ancestry of a running process does not change.
 */
function procInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const cached = procCache.get(pid);
  // A failed lookup is retried after a minute: on some systems it is slow.
  if (cached && (cached.info || Date.now() - cached.at < 60000)) return cached.info;
  let info = null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`).toString().replace(/\0/g, ' ').trim();
      let exe = null;
      try {
        exe = fs.readlinkSync(`/proc/${pid}/exe`);
      } catch {
        exe = null;
      }
      info = { pid, ppid: Number(fields[1]), cmd, exe };
    } else if (process.platform === 'win32') {
      const script =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
        'if ($p) { "$($p.ParentProcessId)|$($p.ExecutablePath)|$($p.CommandLine)" }';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 10000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
      if (out) {
        const first = out.indexOf('|');
        const second = out.indexOf('|', first + 1);
        info = {
          pid,
          ppid: Number(out.slice(0, first)),
          exe: out.slice(first + 1, second) || null,
          cmd: out.slice(second + 1),
        };
      }
    } else {
      const out = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], {
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();
      const match = out.match(/^\s*(\d+)\s+([\s\S]*?)\s*$/);
      if (match) {
        let exe = null;
        try {
          exe = execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
            .toString()
            .trim();
        } catch {
          exe = null;
        }
        info = { pid, ppid: Number(match[1]), cmd: match[2], exe: exe || null };
      }
    }
  } catch {
    info = null;
  }
  procCache.set(pid, { info, at: Date.now() });
  return info;
}

/** Walk up the process tree starting from `pid` and return the chain (nearest first). */
function ancestry(pid, maxDepth = 5) {
  const chain = [];
  let current = pid;
  for (let i = 0; i < maxDepth && Number.isInteger(current) && current > 1; i++) {
    const info = procInfo(current);
    if (!info) {
      chain.push({ pid: current, ppid: null, cmd: null, exe: null });
      break;
    }
    chain.push(info);
    current = info.ppid;
  }
  return chain;
}

function truncate(text, max) {
  const s = String(text);
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

module.exports = {
  SERVER_NAME,
  VERSION,
  log,
  randomId,
  sleep,
  normalizeName,
  readJson,
  writeJsonAtomic,
  pidAlive,
  procInfo,
  ancestry,
  truncate,
};
