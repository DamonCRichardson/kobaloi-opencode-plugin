// One-time startup sweep for abandoned sessions.
//
// OpenCode keeps a session marked active while its last run is in flight. When
// a host dies mid-run, the session stays "active" with a frozen activity
// timestamp, and a later resume can pick it up and redo dead work. This sweep
// runs once when the bridge starts: it aborts active sessions whose last
// activity is older than the staleness threshold and leaves everything else —
// fresh work, idle sessions, sessions it cannot read — alone. It never polls.

import type { OpenCodeBridge } from "./actions.js";
import { shortError } from "./answer.js";

/** Abort active sessions whose last activity is older than this. */
export const DEFAULT_STALE_SESSION_MS = 30 * 60 * 1_000;

/** Environment variable that overrides the threshold, in milliseconds. */
export const STALE_SESSION_ENV_VAR = "MCP_OPENCODE_STALE_SESSION_MS";

export interface StaleSweepLogger {
  info(message: string): void;
  warn(message: string): void;
}

const stderrLogger: StaleSweepLogger = {
  info: (message) => console.error(`[opencode-mcp] ${message}`),
  warn: (message) => console.error(`[opencode-mcp] ${message}`),
};

export interface StaleSweepOptions {
  thresholdMs?: number;
  now?: () => number;
  log?: StaleSweepLogger;
}

export interface StaleSweepSummary {
  /** Active sessions examined. */
  checked: number;
  /** Session ids interrupted. */
  aborted: string[];
  /** Session ids whose interrupt call failed. */
  failed: string[];
}

/** The session timestamps the sweep reads. OpenCode's session info carries more. */
export interface SessionTimestamps {
  created?: number;
  updated?: number;
  busy?: number;
  idle?: number;
}

/** The newest known activity across a session's timestamps, or undefined. */
export function lastActivityAt(time: SessionTimestamps | undefined): number | undefined {
  if (!time) return undefined;
  let last: number | undefined;
  for (const value of [time.created, time.updated, time.busy, time.idle]) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (last === undefined || value > last) last = value;
  }
  return last;
}

/** Threshold from the environment; unparseable or non-positive values fall back to the default. */
export function staleSessionThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[STALE_SESSION_ENV_VAR];
  if (raw === undefined || raw.trim() === "") return DEFAULT_STALE_SESSION_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_STALE_SESSION_MS;
  return parsed;
}

/**
 * Abort sessions OpenCode still marks active whose last activity is older than
 * the threshold. Runs once per process start and never throws: an unreachable
 * OpenCode server is logged and the sweep ends quietly, so the bridge always
 * starts. Sessions whose age cannot be read are left alone.
 */
export async function sweepStaleSessions(
  client: OpenCodeBridge,
  options: StaleSweepOptions = {},
): Promise<StaleSweepSummary> {
  const thresholdMs = options.thresholdMs ?? DEFAULT_STALE_SESSION_MS;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? stderrLogger;
  const summary: StaleSweepSummary = { checked: 0, aborted: [], failed: [] };

  let active: Record<string, { type: string }> | undefined;
  try {
    active = await client.session.active();
  } catch (err) {
    log.warn(`stale-session sweep skipped, OpenCode is unreachable: ${shortError(err)}`);
    return summary;
  }

  for (const sessionID of Object.keys(active ?? {})) {
    summary.checked += 1;
    let snapshot: { time?: SessionTimestamps };
    try {
      snapshot = await client.session.get({ sessionID });
    } catch {
      // Unreadable age: never abort a session we cannot read.
      continue;
    }
    const lastActivity = lastActivityAt(snapshot.time);
    if (lastActivity === undefined) continue;
    const age = now() - lastActivity;
    if (age <= thresholdMs) continue;
    try {
      const result = await client.session.interrupt({ sessionID });
      if (result.interrupted) {
        summary.aborted.push(sessionID);
        log.info(`aborted stale session ${sessionID} (last activity ${age}ms ago)`);
      }
    } catch (err) {
      summary.failed.push(sessionID);
      log.warn(`failed to abort stale session ${sessionID}: ${shortError(err)}`);
    }
  }
  return summary;
}
