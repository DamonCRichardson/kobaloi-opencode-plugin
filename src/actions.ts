// Session calls against a running OpenCode 2.4 server.
// prompt only queues work. wait blocks until that work is idle, then returns text.

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  formatSessionResult,
  sessionStillPending,
  shortError,
  stillRunning,
  type SessionMessageLike,
  type SessionSnapshot,
  type ToolText,
} from "./answer.js";
import { sessionResourceUri } from "./resources.js";
import {
  findWaitingInputs,
  formatWaitingInputs,
  type FormAnswer,
  type PermissionDecision,
  type PermissionRequestLike,
  type SessionFormLike,
} from "./waiting.js";

// Bound each block so one opencode_wait returns quickly with a status the model
// can act on, instead of stalling the whole chat run for minutes. The model can
// call opencode_wait again to keep polling.
export const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_PAUSE_MS = 250;

// A session OpenCode has paused on a question or permission request stays
// execution-active, so experimental.session.wait never resolves on its own.
// The idle wait runs in slices so every slice boundary can re-check the pending
// asks instead of burning the whole budget on a blocked session.
const WAIT_SLICE_MS = 1_000;

/** What the bridge needs from `session.list` to publish session resources. */
export interface SessionListEntry {
  id: string;
  title?: string;
  time?: { archived?: number };
}

/** What the session watcher needs from OpenCode's event stream. */
export interface SessionEventLike {
  type: string;
  // form.created nests the session under data.form; other events carry it directly.
  data?: { sessionID?: string; form?: { sessionID?: string } };
}

export interface OpenCodeBridge {
  session: {
    create(input?: { location?: { directory: string } | null }): Promise<{ id: string }>;
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
    interrupt(input: { sessionID: string }): Promise<{ interrupted: boolean }>;
    context(input: { sessionID: string }): Promise<readonly SessionMessageLike[]>;
    get(input: { sessionID: string }): Promise<SessionSnapshot & { location?: { directory: string } }>;
    list(input?: { limit?: number }): Promise<{ data: readonly SessionListEntry[] }>;
    /** Sessions currently running work, keyed by session id. Global, not per directory. */
    active(): Promise<Record<string, { type: string }>>;
    inbox: {
      list(input: { sessionID: string }): Promise<readonly unknown[]>;
    };
    /** Pending question forms for one session; OpenCode's question tool asks through forms. */
    form: {
      list(input: { sessionID: string }): Promise<readonly SessionFormLike[]>;
      /** Settle a pending question form with one answer per field, keyed by field key. */
      reply(input: { sessionID: string; formID: string; answer: FormAnswer }): Promise<void>;
    };
  };
  /** Pending permission requests for one session. */
  permission: {
    list(input: { sessionID: string }): Promise<readonly PermissionRequestLike[]>;
    /** Settle a pending permission request: allow once, allow always, or reject. */
    reply(input: { sessionID: string; requestID: string; decision: PermissionDecision; message?: string }): Promise<void>;
  };
  experimental: {
    session: {
      wait(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<void>;
    };
  };
  event: {
    subscribe(input?: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<SessionEventLike>;
  };
}

/** createSession's result: the tool text plus the id for resource bookkeeping. */
export interface CreateSessionResult extends ToolText {
  sessionID?: string;
}

export interface WaitOptions {
  timeoutMs?: number;
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Find a session that is already running work in `resolvedDirectory`. OpenCode's
 * session.active is global, so each active id is resolved to its directory and
 * compared after the same normalization createSession applies. Returns the
 * session id, or undefined when the directory has no active writer.
 */
async function activeSessionInDirectory(
  client: OpenCodeBridge,
  resolvedDirectory: string,
): Promise<string | undefined> {
  const active = await client.session.active();
  for (const sessionID of Object.keys(active ?? {})) {
    let directory: string | undefined;
    try {
      const info = await client.session.get({ sessionID });
      directory = info.location?.directory;
    } catch {
      // An unreadable active session is not proof of a collision in this
      // directory; skip it rather than block every create on one bad read.
      continue;
    }
    if (directory && resolve(directory) === resolvedDirectory) return sessionID;
  }
  return undefined;
}

export async function createSession(client: OpenCodeBridge, directory: string): Promise<CreateSessionResult> {
  try {
    const trimmed = directory.trim();
    if (!trimmed) {
      return {
        isError: true,
        text: "A project directory is required; pass an existing directory to create the session in.",
      };
    }
    // The server never creates folders: a session against a missing path
    // would run against nothing. Resolve the same way Node does (absolute
    // paths pass through unchanged) and require an existing directory.
    const resolved = resolve(trimmed);
    const stats = await stat(resolved).catch(() => null);
    if (!stats) {
      return {
        isError: true,
        text: `The directory ${resolved} does not exist; pass an existing project directory.`,
      };
    }
    if (!stats.isDirectory()) {
      return {
        isError: true,
        text: `The path ${resolved} is not a directory; pass an existing project directory.`,
      };
    }
    // One active writer per project directory: refuse when a session is already
    // running there, so parallel writers cannot collide in the same folder.
    const busy = await activeSessionInDirectory(client, resolved);
    if (busy) {
      return {
        isError: true,
        text: `Session ${busy} is already active in ${resolved}. Wait for it to finish, or stop it, before creating another session in this directory.`,
      };
    }
    const session = await client.session.create({ location: { directory: resolved } });
    const lines = [
      `sessionID: ${session.id}`,
      `resource: ${sessionResourceUri(session.id)}`,
      "Use the resource URI exactly as returned.",
      `directory: ${resolved}`,
    ];
    return { text: lines.join("\n"), sessionID: session.id };
  } catch (err) {
    return { isError: true, text: shortError(err) };
  }
}

export async function promptSession(client: OpenCodeBridge, sessionID: string, text: string): Promise<ToolText> {
  try {
    await client.session.prompt({ sessionID, text });
    return {
      text: [
        `sessionID: ${sessionID}`,
        `resource: ${sessionResourceUri(sessionID)}`,
        "status: queued",
        "Subscribe to the resource URI exactly as returned, then stop. The resource updates when the session finishes; clients that support subscriptions are notified.",
      ].join("\n"),
    };
  } catch (err) {
    return { isError: true, text: `sessionID: ${sessionID}\n${shortError(err)}` };
  }
}

export async function abortSession(client: OpenCodeBridge, sessionID: string): Promise<ToolText> {
  try {
    const result = await client.session.interrupt({ sessionID });
    return { text: `sessionID: ${sessionID}\nstatus: ${result.interrupted ? "interrupted" : "idle"}` };
  } catch (err) {
    return { isError: true, text: `sessionID: ${sessionID}\n${shortError(err)}` };
  }
}

/**
 * Block until the session is idle. experimental.session.wait returns immediately
 * when nothing is running, including a prompt that is still queued, so a pending
 * inbox causes another wait instead of an empty answer.
 *
 * A session OpenCode paused on a question or permission request stays
 * execution-active, so session.wait never resolves on its own while it is
 * blocked. The idle wait therefore runs in slices: every slice boundary re-checks
 * the pending asks, so a blocked session is reported as waiting-for-input instead
 * of burning the whole budget and returning "still running".
 */
export async function waitForSession(
  client: OpenCodeBridge,
  sessionID: string,
  options: WaitOptions = {},
): Promise<ToolText> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  const sleep = options.sleep ?? defaultSleep;
  const started = Date.now();
  let waitFailures = 0;

  while (Date.now() - started < timeoutMs) {
    const remaining = timeoutMs - (Date.now() - started);
    const sliceMs = Math.min(WAIT_SLICE_MS, remaining);
    let waitError: unknown;
    let sliceTimedOut = false;
    try {
      await client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(sliceMs) });
    } catch (err) {
      if (isTimeout(err)) {
        sliceTimedOut = true;
      } else {
        waitError = err;
        waitFailures += 1;
      }
    }

    // A slice boundary is the only chance to see an ask on a blocked session:
    // session.wait will not resolve until the ask is answered. Check before
    // deciding whether to keep waiting or report the session as finished.
    const waiting = await findWaitingInputs(client, sessionID);
    if (waiting.length > 0) return formatWaitingInputs(sessionID, waiting);

    if (sliceTimedOut) {
      // The slice expired with the session still active. If the whole budget is
      // spent, report still-running; otherwise slice again.
      if (Date.now() - started >= timeoutMs) return stillRunning(sessionID);
      continue;
    }

    let info: SessionSnapshot;
    let inbox: readonly unknown[];
    try {
      [info, inbox] = await Promise.all([
        client.session.get({ sessionID }),
        client.session.inbox.list({ sessionID }),
      ]);
    } catch (err) {
      return { isError: true, text: `sessionID: ${sessionID}\n${shortError(waitError ?? err)}` };
    }

    if (!sessionStillPending(info, inbox.length)) {
      if (waitError && !info.outcome) {
        return { isError: true, text: `sessionID: ${sessionID}\n${shortError(waitError)}` };
      }
      try {
        const messages = await client.session.context({ sessionID });
        return formatSessionResult(sessionID, info, messages);
      } catch (err) {
        return { isError: true, text: `sessionID: ${sessionID}\n${shortError(err)}` };
      }
    }

    if (waitError && waitFailures >= 2) {
      return { isError: true, text: `sessionID: ${sessionID}\n${shortError(waitError)}` };
    }

    const pause = Math.min(pauseMs, timeoutMs - (Date.now() - started));
    if (pause <= 0) return stillRunning(sessionID);
    await sleep(pause);
  }

  return stillRunning(sessionID);
}
