# Kobaloi OpenCode

An OpenCode integration for AI agents, packaged as an [Agent Plugins](https://agent-plugins.org) 1.1.0 plugin. It connects your agent to a running OpenCode server as an MCP server, so the agent can create sessions in a project directory, queue prompts, wait for results, settle the questions and permission requests a session pauses on, and abort runs.

## What it does

The MCP server exposes five tools and one resource template:

| Tool | Description |
| --- | --- |
| `opencode_session_create` | Create an OpenCode session in an existing project directory. Returns a sessionID and the session's resource URI. One active session per directory. |
| `opencode_prompt` | Queue a prompt in a session. Returns immediately; subscribe to the session's resource URI to be notified when the run finishes. |
| `opencode_wait` | Last resort: blocks up to 60 seconds for a session to finish, then returns its final answer text — or the question or permission request it is blocked on. Prefer subscribing to the resource instead. |
| `opencode_respond` | Answer a session that is waiting for input: answer its question, or approve or deny its permission request, using the id the waiting-for-input report gives. The session continues once the ask is settled; a session that is not waiting, or a stale id, is a clear error. |
| `opencode_session_abort` | Stop a session and discard its running work. Use only when a human asks. |

Every session is published as a resource at `opencode://session/<sessionID>`. Reading one returns the session's current state (outcome plus final answer text) without blocking, and subscribed clients receive `notifications/resources/updated` when a session's state changes — a run finishes, the session pauses to ask a question or request permission, or such a request is settled — and `notifications/resources/list_changed` when the session set changes. A session blocked on an ask reports `outcome: waiting-for-input` with the request's text, the options OpenCode offers, and the id an answer would need; `opencode_respond` settles the ask with that id — an answer for a question, approve or deny for a permission request — and the session continues. On startup the server also runs a one-time sweep that aborts sessions left active by a dead host.

## The skill

The plugin ships an Agent Skill at [`skills/opencode/SKILL.md`](skills/opencode/SKILL.md) that teaches a bot how to use these tools to get coding work done with OpenCode:

- Give OpenCode one small change per prompt, written as the outcome wanted, the boundaries, and how to verify — not how to code it.
- After sending a prompt, subscribe to the session's resource and end the turn; let the `notifications/resources/updated` wake you. Don't poll.
- When woken, read the session's state and last message. If it is waiting for input, or its last message ends with a question instead of a result, settle it yourself — `opencode_respond` for the ask, a follow-up prompt for a closing question — using the original request and your best judgment. Don't wait for a human.
- Never report the work as done until the session has finished and its result has been read. Abort only if the session is clearly stuck.

## How it is packaged

- **Bundled server** — `dist/plugin/server.mjs` is a self-contained esbuild bundle of `src/index.ts` with all runtime dependencies inlined. This is what plugin clients run; no `npm install` or build step happens on the client, only Node.js 20+.
- **`mcp.json`** declares the stdio server: `node ${PLUGIN_ROOT}/dist/plugin/server.mjs`.
- **`plugin.json`** is the Agent Plugins manifest.
- **`src/`** holds the TypeScript source and its tests.

The committed bundle is the source of truth for what clients run. CI fails if `dist/plugin/server.mjs` is stale: regenerate it with `npm run build:plugin` and commit the result.

## Install in an Agent Plugins client

1. Use a client that supports Agent Plugins 1.1.0, with Node.js 20+ available to it as `node`.
2. Install the plugin from this repository in your client — point the client's plugin installer at the repository (Git URL or a local checkout), following your client's install flow.
3. Have an OpenCode server running and reachable from the plugin client (e.g. `opencode serve`).
4. Set the environment settings below in your client's environment configuration for the plugin.
5. Start a chat. The client launches the server and exposes its tools.

The client then downloads the plugin root, validates `plugin.json`, discovers the MCP server in `mcp.json`, and launches:

```text
node ${PLUGIN_ROOT}/dist/plugin/server.mjs
```

with `${PLUGIN_ROOT}` expanded to the plugin's install directory. Per the Agent Plugins specification, the client also provides `PLUGIN_ROOT` and `PLUGIN_DATA` in the server's environment.

## Environment settings

The server reads its configuration from the environment the plugin client provides to the server process. `mcp.json` deliberately contains no `env` entries, and no committed file holds credentials or machine-specific values — configure these where your client configures the environment for a plugin's MCP server.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `OPENCODE_BASE_URL` | no | `http://opencode:4096` | URL of the OpenCode server (`opencode serve`). |
| `OPENCODE_SERVER_USERNAME` | no | `opencode` | Username for the OpenCode server's basic auth. |
| `OPENCODE_SERVER_PASSWORD` | no | (empty) | Password for the OpenCode server's basic auth. Set it whenever the server requires authentication. |
| `MCP_OPENCODE_STALE_SESSION_MS` | no | `1800000` (30 min) | Startup sweep aborts sessions marked active whose last activity is older than this, in milliseconds. Unparseable or non-positive values fall back to the default. |

## Development

```sh
npm ci
npm run typecheck   # tsc --noEmit over source and tests
npm test            # vitest
npm run build       # tsc emit to dist/
npm run build:plugin  # regenerate dist/plugin/server.mjs
npm run smoke       # rebuild the bundle and run the stdio smoke test
```

To run the server by hand (the entry guard needs an absolute script path, the way the plugin runtime provides it):

```sh
OPENCODE_BASE_URL=http://localhost:4096 OPENCODE_SERVER_PASSWORD=... \
  node "$PWD/dist/plugin/server.mjs"
```