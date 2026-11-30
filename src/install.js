'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { SERVER_NAME } = require('./util');

const SCRIPT = path.resolve(__dirname, '..', 'bin', 'remote-sessions.js');
const NODE = stableNodePath();

/**
 * Path of the node executable to write in the host configurations. The running
 * binary often sits in a versioned folder that disappears at the next upgrade,
 * so a stable entry of the search path pointing to it is preferred.
 */
function stableNodePath() {
  let running;
  try {
    running = fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    // Per-shell folders created by version managers do not outlive the shell.
    if (!dir || /multishell/i.test(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.realpathSync(candidate) === running) return candidate;
      } catch {
        // Not there.
      }
    }
  }
  return process.execPath;
}

function backup(file) {
  const copy = `${file}.bak-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  fs.copyFileSync(file, copy);
  return copy;
}

function quote(arg) {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** Claude Code: register the server with the CLI's own command. */
function installClaude(options) {
  const lines = [];
  const args = ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', NODE, SCRIPT, 'serve'];
  const manual = `claude ${args.map(quote).join(' ')}`;
  const windows = process.platform === 'win32';
  const result = windows
    ? spawnSync(manual, { shell: true, encoding: 'utf8' })
    : spawnSync('claude', args, { encoding: 'utf8' });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.error || result.status !== 0) {
    if (/already exists/i.test(output)) {
      lines.push(`Claude Code: the server "${SERVER_NAME}" is already registered.`);
    } else {
      lines.push('Claude Code: automatic registration failed. Run this command yourself:');
      lines.push(`  ${manual}`);
      if (output) lines.push(`  (reported: ${output.split('\n')[0]})`);
    }
  } else {
    lines.push(`Claude Code: server "${SERVER_NAME}" registered for every project.`);
  }
  if (options.allow) lines.push(allowClaudeTools());
  lines.push(
    'Claude Code: to have incoming messages appear in the chat, start it with:',
    `  claude --dangerously-load-development-channels server:${SERVER_NAME}`,
    '  (without that option the session still works, but reads incoming messages only when it checks its inbox)',
  );
  return lines;
}

/** Let the tools of this server run without a permission prompt. */
function allowClaudeTools() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
  const rule = `mcp__${SERVER_NAME}`;
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return `Claude Code: ${file} could not be read as JSON; add "${rule}" to permissions.allow by hand.`;
    }
  }
  settings.permissions = settings.permissions || {};
  const allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  if (allow.includes(rule)) return `Claude Code: the tools of "${SERVER_NAME}" are already allowed without prompting.`;
  settings.permissions.allow = [...allow, rule];
  const saved = fs.existsSync(file) ? backup(file) : null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return `Claude Code: tools of "${SERVER_NAME}" allowed without prompting${saved ? ` (previous settings saved as ${path.basename(saved)})` : ''}.`;
}

/** Codex: append the server table to the configuration file. */
function installCodex(options) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'config.toml');
  const table = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(NODE)}`,
    `args = [${JSON.stringify(SCRIPT)}, "serve"]`,
    '# Waiting for a remote answer takes longer than the default tool timeout.',
    'tool_timeout_sec = 660',
  ];
  // Running the tools without approval is a choice left to the owner of the machine.
  if (options.allow) {
    table.push(
      '# Lets the session answer remote messages without asking for approval each time.',
      'default_tools_approval_mode = "approve"',
    );
  }
  const block = [...table, '', `[mcp_servers.${SERVER_NAME}.env]`, 'RSC_DEFAULT_WAIT = "600"', ''].join('\n');
  const approvalHint =
    `Codex: its sessions ask for approval before using the tools of "${SERVER_NAME}". To let them answer remote messages ` +
    `on their own, add default_tools_approval_mode = "approve" under [mcp_servers.${SERVER_NAME}] in ${file}.`;
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const header = new RegExp(`^\\s*\\[mcp_servers\\.(${SERVER_NAME}|"${SERVER_NAME}")\\]`, 'm');
  if (header.test(current)) {
    const lines = [`Codex: the server "${SERVER_NAME}" is already present in ${file}.`];
    if (options.allow && !/default_tools_approval_mode/.test(current.slice(current.search(header)))) lines.push(approvalHint);
    return lines;
  }
  const saved = current ? backup(file) : null;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}\n${block}`);
  return [
    `Codex: server "${SERVER_NAME}" added to ${file}${saved ? ` (previous file saved as ${path.basename(saved)})` : ''}.`,
    'Codex: incoming messages enter a thread once it has a name (/rename) and at least one exchange.',
    options.allow ? `Codex: tools of "${SERVER_NAME}" allowed without asking for approval.` : approvalHint,
  ];
}

/** OpenCode: drop the companion plugin in the global plugin folder; it registers the server itself. */
function installOpencode() {
  const config = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
  const target = path.join(config, 'plugins', 'remote-sessions.js');
  const template = fs.readFileSync(path.resolve(__dirname, '..', 'opencode', 'remote-sessions-plugin.js'), 'utf8');
  const content = template
    .replace("'__RSC_NODE__'", JSON.stringify(NODE))
    .replace("'__RSC_SCRIPT__'", JSON.stringify(SCRIPT));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return [
    `OpenCode: companion plugin written to ${target}.`,
    'OpenCode: the plugin registers the server and delivers incoming messages into the chat; restart OpenCode to load it.',
  ];
}

function install(targets, options = {}) {
  const wanted = targets.includes('all') || !targets.length ? ['claude', 'codex', 'opencode'] : targets;
  const lines = [];
  for (const target of wanted) {
    try {
      if (target === 'claude') lines.push(...installClaude(options));
      else if (target === 'codex') lines.push(...installCodex(options));
      else if (target === 'opencode') lines.push(...installOpencode());
      else lines.push(`Unknown target "${target}" (use claude, codex, opencode or all).`);
    } catch (err) {
      lines.push(`${target}: installation failed: ${err.message}`);
    }
    lines.push('');
  }
  return lines;
}

module.exports = { install, SCRIPT, NODE };
