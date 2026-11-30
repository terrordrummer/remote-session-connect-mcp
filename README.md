# remote-sessions

An MCP server that lets agent sessions running on **different machines of the same local network** talk to each other, addressed by **session name**.

It works with Claude Code, Codex and OpenCode, in any combination and with any model, on macOS, Linux and Windows.

```
  machine A (e.g. Windows)                         machine B (e.g. Linux)
┌──────────────────────────┐                    ┌──────────────────────────┐
│ session "Frontend"       │   1. who has       │ session "Engine"         │
│  "ask the remote session │      "Engine"? ───▶│                          │
│   Engine ... and wait"   │   2. message ─────▶│  message appears in the  │
│                          │                    │  chat, the agent works   │
│  answer shown here  ◀────│── 3. answer ───────│  and answers             │
└──────────────────────────┘                    └──────────────────────────┘
```

In a session you say, in your own words:

> Ask the remote session **Engine** which commit the build is on, and wait for the answer.

> Consult the agent in the remote session **Engine** about the best way to expose this API.

The message is delivered into the chat named *Engine* on the other machine, the agent there handles it, and its answer comes back to the session that asked.

## How it works

- Each session starts its own copy of the server. There is no central service to run.
- To find a session, the server sends a question on the local network (multicast and broadcast); every server that has a session with that name answers.
- The message goes straight to that machine and is put **into the live chat**, with instructions to answer through the server. The answer is routed back by request id.
- Everything on the wire is encrypted and authenticated with a **shared key** that you copy to your machines. Machines without the key are ignored and cannot read anything.
- It is meant for **remote** sessions: sessions on the same machine are left out unless you explicitly ask for them (`include_local`).

## Requirements

- Node.js 18 or newer on every machine. No other dependency.
- The machines on the same local network, able to exchange UDP on port 47821 and TCP on ports 47822–47921 (see [Firewall](#firewall)).

## Installation

Do this on **every machine**.

### 1. Get the code

```sh
git clone https://github.com/terrordrummer/remotesessionconnectmcp.git
cd remotesessionconnectmcp
```

The commands below use `node bin/remote-sessions.js`; run them from this folder.

### 2. Set the shared key

On the **first** machine:

```sh
node bin/remote-sessions.js init
```

It prints the key. On **every other** machine, store that same key:

```sh
node bin/remote-sessions.js key <the key printed by init>
```

`node bin/remote-sessions.js key` (no value) prints a short fingerprint: it must be identical on all machines.

### 3. Register the server in the tools you use

```sh
node bin/remote-sessions.js install all            # or: claude, codex, opencode
node bin/remote-sessions.js install claude --allow # also lets its tools run without a permission prompt
```

What the command does, and how to do it by hand:

<details>
<summary><b>Claude Code</b></summary>

Registers the server for all projects:

```sh
claude mcp add --scope user remote-sessions -- node /absolute/path/to/remotesessionconnectmcp/bin/remote-sessions.js serve
```

With `--allow` it also adds `"mcp__remote-sessions"` to `permissions.allow` in `~/.claude/settings.json`, so the session can answer remote messages without a permission prompt (needed if nobody is sitting at that machine).

**To receive messages in the live chat, start Claude Code with the channel option:**

```sh
claude --dangerously-load-development-channels server:remote-sessions
```

Claude Code asks for a confirmation at each start (press Enter). The option is needed because pushing messages into a chat is a preview feature of Claude Code reserved to approved servers; the long name is how it lets you load your own. Put it in an alias or in your launcher script. Without the option the session can still *send* messages and receive answers; incoming messages wait until the session reads its inbox.

The session name is the one given with `claude -n <name>` or `/rename <name>`.
</details>

<details>
<summary><b>Codex</b></summary>

Appends this to `~/.codex/config.toml`:

```toml
[mcp_servers.remote-sessions]
command = "node"
args = ["/absolute/path/to/remotesessionconnectmcp/bin/remote-sessions.js", "serve"]
# Waiting for a remote answer takes longer than the default tool timeout.
tool_timeout_sec = 660
# Lets the session answer remote messages without asking for approval each time.
default_tools_approval_mode = "approve"

[mcp_servers.remote-sessions.env]
RSC_DEFAULT_WAIT = "600"
```

No start-up option is needed: messages enter the chat through Codex's own message queue (`codex queue`).

The session name is the thread name: set it with `/rename <name>`. A thread exists, and can be reached, after its first exchange.
</details>

<details>
<summary><b>OpenCode</b></summary>

Copies a small companion plugin to `~/.config/opencode/plugins/remote-sessions.js`. The plugin registers the server (no configuration file to edit) and delivers incoming messages into the chat. OpenCode does not need to be started with a network port.

Restart OpenCode after installing. The session name is the session title.

Without the plugin you can still add the server by hand under `mcp` in `opencode.json`:

```json
"remote-sessions": { "type": "local", "command": ["node", "/absolute/path/to/remotesessionconnectmcp/bin/remote-sessions.js", "serve"] }
```

but then incoming messages wait until the session reads its inbox, and the name must be set with `RSC_SESSION_NAME` or `remote_whoami`.
</details>

### 4. Check

Open a named session on two machines, then on either one:

```sh
node bin/remote-sessions.js doctor   # configuration of this machine and which machines answer
node bin/remote-sessions.js list     # sessions visible on the other machines
```

Sessions that were already open when you installed must be restarted.

## Using it

Always say that the session is **remote**: the tools are described to the agent as meant only for that case, so they do not get in the way of what each tool already does for sessions on the same machine.

| You say | What happens |
|---|---|
| "Which remote sessions are there?" | lists names, tool and machine |
| "Send to the remote session Engine: … and wait for the answer" | message into that chat, answer returned here |
| "Consult the agent in the remote session Engine about …" | same; the agent can go back and forth several times |
| "Tell the remote session Engine that the deploy is done, no answer needed" | one-way notice |
| "Send it to Engine on machine linux-ws" / `Engine@linux-ws` | only that machine, when the name exists on several |

If several machines have a session with that name, all of them receive the message and each answer is reported separately.

If the answer does not arrive within the waiting time, the agent gets a request id and can keep waiting; an answer that arrives when nobody is waiting any more is shown in the chat that asked.

### Tools exposed to the agent

| Tool | Purpose |
|---|---|
| `remote_list` | sessions reachable on other machines |
| `remote_send` | send a message to a named session and wait for the answer |
| `remote_wait` | keep waiting for an answer |
| `remote_inbox` | read the messages received from remote sessions |
| `remote_reply` | answer a received message |
| `remote_whoami` | how this session is seen by the others, state of the link; can set the name by hand |

### How messages reach each tool

| Tool | Live delivery into the chat | Session name comes from |
|---|---|---|
| Claude Code | channel event, when started with the channel option | `-n` / `/rename` |
| Codex | Codex message queue | thread name (`/rename`) |
| OpenCode | companion plugin | session title |
| any other MCP client | no: the session must call `remote_inbox` | `RSC_SESSION_NAME` or `remote_whoami` |

When live delivery is not available the message is stored; the session is told about it at its next call to any tool of this server and reads it with `remote_inbox`. `remote_list` shows which sessions have live delivery.

## Configuration

Environment variables, all optional:

| Variable | Meaning | Default |
|---|---|---|
| `RSC_KEY` | shared key, instead of the key file | key file |
| `RSC_HOME` | state folder (key, machine identity, pending requests) | `~/.remote-session-connect` |
| `RSC_PORT` | UDP discovery port; message ports are the 100 ports after it | `47821` |
| `RSC_PEERS` | comma-separated addresses to ask directly when broadcast does not pass (VPN, separate subnets) | none |
| `RSC_MACHINE_NAME` | name of this machine shown to the others | host name |
| `RSC_SESSION_NAME` | fixed session name, for tools that do not provide one | — |
| `RSC_DEFAULT_WAIT` | seconds to wait for an answer when the agent does not say | 300 in Claude Code, 45 elsewhere |
| `RSC_MAX_WAIT` | longest wait an agent can ask for, in seconds | `900` |
| `RSC_CLAUDE_CHANNEL` | `1`/`0` to state whether the Claude Code channel option is active, instead of detecting it | detected |
| `RSC_CODEX_BIN` | path of the `codex` executable to use for queueing | detected |
| `RSC_LOG` | file to append the server log to | none |

## Firewall

Each machine must accept, from the local network:

- **UDP 47821** (discovery),
- **TCP 47822–47921** (messages; each session takes the first free port of the range).

- **Windows**: at the first start Windows asks whether to allow Node.js on private networks: allow it. To add the rule by hand, from an administrator prompt: `netsh advfirewall firewall add rule name="remote-sessions" dir=in action=allow program="C:\Program Files\nodejs\node.exe" profile=private`
- **macOS**: if the firewall is on, allow incoming connections for `node` when asked.
- **Linux** (ufw): `sudo ufw allow proto udp from 192.168.1.0/24 to any port 47821` and `sudo ufw allow proto tcp from 192.168.1.0/24 to any port 47822:47921` (adjust the network).

If the machines are on different subnets or behind a VPN, where broadcast does not pass, set `RSC_PEERS` to the addresses of the other machines.

## Security

- A message from a remote session is an instruction to an agent that may be able to run commands. For this reason **nothing works without the shared key**, and only machines holding it can find sessions, send or read messages. Treat the key like a password; `RSC_HOME/key` is created readable only by you.
- Frames are encrypted and authenticated (AES-256-GCM, key derived with scrypt), time-stamped, accepted once and valid only for the session they were written for, so captured traffic cannot be read, replayed, or redirected to another session. An answer is accepted only by the session that sent the matching request.
- The state folder (key, pending messages) is created accessible to its owner only; an existing folder open to other users of the machine is tightened at start-up.
- An incoming message is presented to the agent as a request from a collaborating agent: the receiving session keeps its own rules and permission settings.
- Letting the tools run without prompts (`--allow` in Claude Code, `default_tools_approval_mode` in Codex) only concerns the tools of this server; whatever the agent does to fulfil a request still goes through the normal permissions of that session.

## Troubleshooting

- **A session is not found** — run `doctor` on both machines: same key fingerprint? Is a session open there, started after the installation? Does `list` on the other machine see this one? If neither sees the other it is the firewall or the network (try `RSC_PEERS`).
- **The message is "stored, not yet seen"** — live delivery is not active on the destination: Claude Code was started without the channel option, or OpenCode without the plugin. Ask that session to check its remote inbox, or restart it properly.
- **Codex: "not confirmed open"** — on Windows the server cannot see which thread a Codex window has open until that thread uses one of its tools; the message is queued for the most recent thread with that name in the same folder.
- **No answer** — the remote agent may be busy or waiting for a permission prompt on its machine. The request id lets you keep waiting.
- **Clocks** — frames older than ten minutes are refused: keep the machines' clocks roughly in sync.

## Limits

- Claude Code needs the channel option at each start for live delivery (a restriction of the tool, see above).
- A Codex thread is reachable once it has a name and at least one exchange. A message queued for a thread that is closed is processed when that thread is opened again.
- OpenCode gives a tool server no way to know which of its sessions is calling: when a session sends a message, the sender name is the most recently active session of that window.
- Tested with real sessions on macOS and, for the network part, on Linux; the Windows code paths follow the same design but have not been run on a Windows machine yet.

## Development

```sh
npm test
```

runs the test suite: several servers started as separate "machines" on one host exchange requests and answers over the real network code.
