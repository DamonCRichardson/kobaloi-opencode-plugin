// Focused tests for the one-time startup stale-session sweep. No real network:
// the bridge is stubbed the same way actions.test.ts does it.

import { describe, expect, it } from "vitest";
import type { OpenCodeBridge } from "./actions.js";
import {
  DEFAULT_STALE_SESSION_MS,
  STALE_SESSION_ENV_VAR,
  lastActivityAt,
  staleSessionThresholdFromEnv,
  sweepStaleSessions,
  type StaleSweepLogger,
} from "./stale-sweep.js";

const HOUR = 60 * 60 * 1_000;

function bridge(overrides: Partial<OpenCodeBridge["session"]> = {}): OpenCodeBridge {
  return {
    session: {
      create: async () => ({ id: "ses_1" }),
      prompt: async () => ({ id: "msg_1", type: "user", payload: { text: "" } }),
      interrupt: async () => ({ interrupted: true }),
      context: async () => [],
      get: async () => ({ outcome: "succeeded", time: { busy: 1, idle: 2 } }),
      list: async () => ({ data: [] }),
      active: async () => ({}),
      inbox: { list: async () => [] },
      form: { list: async () => [], reply: async () => undefined },
      ...overrides,
    },
    permission: { list: async () => [], reply: async () => undefined },
    experimental: { session: { wait: async () => undefined } },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          // Tests that never push events just park until the server closes.
          await new Promise(() => undefined);
        },
      }),
    },
  };
}

function logger(): StaleSweepLogger & { infos: string[]; warns: string[] } {
  const infos: string[] = [];
  const warns: string[] = [];
  return { info: (message) => infos.push(message), warn: (message) => warns.push(message), infos, warns };
}

describe("stale session sweep", () => {
  it("aborts an active session whose last activity is older than the threshold", async () => {
    const interrupts: string[] = [];
    const log = logger();
    const now = 1_000_000_000;
    const client = bridge({
      active: async () => ({ ses_stale: { type: "running" } }),
      get: async () => ({ outcome: "succeeded", time: { busy: now - 2 * HOUR, idle: 2 } }),
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { now: () => now, log });

    expect(interrupts).toEqual(["ses_stale"]);
    expect(summary.aborted).toEqual(["ses_stale"]);
    expect(summary.failed).toEqual([]);
    expect(log.infos.join("\n")).toContain("ses_stale");
  });

  it("leaves an active session with recent activity alone", async () => {
    const interrupts: string[] = [];
    const now = 1_000_000_000;
    const client = bridge({
      active: async () => ({ ses_fresh: { type: "running" } }),
      get: async () => ({ outcome: "succeeded", time: { busy: now - 1_000, idle: 2 } }),
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { now: () => now });

    expect(interrupts).toEqual([]);
    expect(summary.aborted).toEqual([]);
    expect(summary.checked).toBe(1);
  });

  it("never touches sessions that are not in the active set", async () => {
    const gets: string[] = [];
    const interrupts: string[] = [];
    const client = bridge({
      active: async () => ({}),
      get: async ({ sessionID }) => {
        gets.push(sessionID);
        return { outcome: "succeeded", time: { busy: 1, idle: 2 } };
      },
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { now: () => 1_000_000_000 });

    expect(gets).toEqual([]);
    expect(interrupts).toEqual([]);
    expect(summary.checked).toBe(0);
  });

  it("treats a session exactly at the threshold as fresh, and one past it as stale", async () => {
    const threshold = 60_000;
    const now = 1_000_000_000;
    const interrupts: string[] = [];
    const client = bridge({
      active: async () => ({ ses_edge: { type: "running" }, ses_over: { type: "running" } }),
      get: async ({ sessionID }) => ({
        outcome: "succeeded",
        time: { busy: now - threshold - (sessionID === "ses_over" ? 1 : 0), idle: 2 },
      }),
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { thresholdMs: threshold, now: () => now });

    expect(interrupts).toEqual(["ses_over"]);
    expect(summary.aborted).toEqual(["ses_over"]);
  });

  it("never aborts a session it cannot read", async () => {
    const interrupts: string[] = [];
    const client = bridge({
      active: async () => ({ ses_bad: { type: "running" } }),
      get: async () => {
        throw new Error("session gone");
      },
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { now: () => 1_000_000_000 });

    expect(interrupts).toEqual([]);
    expect(summary.checked).toBe(1);
    expect(summary.aborted).toEqual([]);
  });

  it("records a failed interrupt and keeps going", async () => {
    const log = logger();
    const now = 1_000_000_000;
    const client = bridge({
      active: async () => ({ ses_a: { type: "running" }, ses_b: { type: "running" } }),
      get: async () => ({ outcome: "succeeded", time: { busy: now - 2 * HOUR, idle: 2 } }),
      interrupt: async ({ sessionID }) => {
        if (sessionID === "ses_a") throw new Error("boom");
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { now: () => now, log });

    expect(summary.failed).toEqual(["ses_a"]);
    expect(summary.aborted).toEqual(["ses_b"]);
    expect(log.warns.join("\n")).toContain("ses_a");
  });

  it("does not count a no-op interrupt as an abort", async () => {
    const client = bridge({
      active: async () => ({ ses_race: { type: "running" } }),
      get: async () => ({ outcome: "succeeded", time: { busy: 1, idle: 2 } }),
      interrupt: async () => ({ interrupted: false }),
    });

    const summary = await sweepStaleSessions(client, { now: () => 1_000_000_000 });

    expect(summary.aborted).toEqual([]);
    expect(summary.failed).toEqual([]);
  });

  it("warns and returns cleanly when OpenCode is unreachable", async () => {
    const log = logger();
    const interrupts: string[] = [];
    const client = bridge({
      active: async () => {
        throw new Error("ECONNREFUSED");
      },
      interrupt: async ({ sessionID }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    });

    const summary = await sweepStaleSessions(client, { log });

    expect(summary).toEqual({ checked: 0, aborted: [], failed: [] });
    expect(interrupts).toEqual([]);
    expect(log.warns.join("\n")).toContain("unreachable");
  });
});

describe("stale sweep threshold", () => {
  it("defaults to 30 minutes", () => {
    expect(DEFAULT_STALE_SESSION_MS).toBe(30 * 60 * 1_000);
    expect(staleSessionThresholdFromEnv({})).toBe(DEFAULT_STALE_SESSION_MS);
  });

  it("reads the override from the environment", () => {
    expect(staleSessionThresholdFromEnv({ [STALE_SESSION_ENV_VAR]: "5000" })).toBe(5_000);
  });

  it("falls back to the default for unparseable or non-positive values", () => {
    expect(staleSessionThresholdFromEnv({ [STALE_SESSION_ENV_VAR]: "abc" })).toBe(DEFAULT_STALE_SESSION_MS);
    expect(staleSessionThresholdFromEnv({ [STALE_SESSION_ENV_VAR]: "0" })).toBe(DEFAULT_STALE_SESSION_MS);
    expect(staleSessionThresholdFromEnv({ [STALE_SESSION_ENV_VAR]: "-1" })).toBe(DEFAULT_STALE_SESSION_MS);
    expect(staleSessionThresholdFromEnv({ [STALE_SESSION_ENV_VAR]: "  " })).toBe(DEFAULT_STALE_SESSION_MS);
  });
});

describe("lastActivityAt", () => {
  it("takes the newest of the session timestamps", () => {
    expect(lastActivityAt({ created: 1, updated: 5, busy: 3, idle: 2 })).toBe(5);
    expect(lastActivityAt({ created: 1, busy: 9 })).toBe(9);
    expect(lastActivityAt({})).toBeUndefined();
    expect(lastActivityAt(undefined)).toBeUndefined();
  });
});
