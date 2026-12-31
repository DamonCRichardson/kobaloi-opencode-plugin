// Wire-level tests for the session resources and the OpenCode event watcher.
// A real MCP client connects over InMemoryTransport, exactly like the Kobaloi
// client connects to the stdio entry.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { OpenCodeBridge, SessionEventLike } from "./actions.js";
import { readSessionResource, sessionResourceUri } from "./resources.js";
import { createOpencodeMcpServer } from "./server.js";
import type { SessionSnapshot } from "./answer.js";

const ANSWER = "The answer is 42.";

/** A pending question form, as session.form.list returns it. */
const QUESTION_FORM = {
  id: "frm_1",
  sessionID: "ses_1",
  title: "Questions",
  fields: [
    {
      key: "q0",
      title: "Action",
      description: "What should happen?",
      type: "string",
      options: [
        { value: "Yes", label: "Yes" },
        { value: "No", label: "No", description: "skip it" },
      ],
    },
  ],
};

/** A pending permission request, as permission.list returns it. */
const PERMISSION_REQUEST = {
  id: "perm_1",
  sessionID: "ses_1",
  action: "shell",
  resources: ["printf hello"],
  message: "Flagged by policy",
};

/** A real, existing project directory for the wire-level session_create calls. */
let sharedProjectDir: string | undefined;
async function projectDir(): Promise<string> {
  if (!sharedProjectDir) sharedProjectDir = await mkdtemp(join(tmpdir(), "opencode-mcp-wire-"));
  return sharedProjectDir;
}

interface FakeEventStream {
  push(event: SessionEventLike): void;
  end(): void;
  subscribeCalls(): number;
  lastTypes(): readonly string[] | undefined;
}

function makeBridge(
  sessionOverrides: Partial<OpenCodeBridge["session"]> = {},
  permissionOverrides: Partial<OpenCodeBridge["permission"]> = {},
): {
  bridge: OpenCodeBridge;
  stream: FakeEventStream;
} {
  const queue: SessionEventLike[] = [];
  let ended = false;
  let calls = 0;
  let lastTypes: readonly string[] | undefined;
  let wake: (() => void) | undefined;

  const wakeWaiter = (): void => {
    const next = wake;
    wake = undefined;
    next?.();
  };

  const stream: FakeEventStream = {
    push(event) {
      queue.push(event);
      wakeWaiter();
    },
    end() {
      ended = true;
      wakeWaiter();
    },
    subscribeCalls: () => calls,
    lastTypes: () => lastTypes,
  };

  const bridge: OpenCodeBridge = {
    session: {
      create: async () => ({ id: "ses_new" }),
      prompt: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
      context: async () => [{ type: "assistant", content: [{ type: "text", text: ANSWER }] }],
      get: async () => ({ outcome: "succeeded", time: { busy: 1, idle: 2 } }),
      list: async () => ({
        data: [
          { id: "ses_1", title: "First session" },
          { id: "ses_2", title: "Archived session", time: { archived: 5 } },
        ],
      }),
      active: async () => ({}),
      inbox: { list: async () => [] },
      form: { list: async () => [], reply: async () => undefined },
      ...sessionOverrides,
    },
    permission: { list: async () => [], reply: async () => undefined, ...permissionOverrides },
    experimental: { session: { wait: async () => undefined } },
    event: {
      subscribe(input) {
        calls += 1;
        lastTypes = input?.types;
        const signal = input?.signal;
        return {
          async *[Symbol.asyncIterator]() {
            while (true) {
              if (signal?.aborted) return;
              while (queue.length === 0 && !ended && !signal?.aborted) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                  signal?.addEventListener("abort", () => resolve(), { once: true });
                });
              }
              if (signal?.aborted) return;
              if (queue.length === 0) return;
              yield queue.shift()!;
            }
          },
        };
      },
    },
  };
  return { bridge, stream };
}

interface CapturedNotification {
  method: string;
  params?: unknown;
}

async function connectBridge(bridge: OpenCodeBridge): Promise<{ client: Client; notifications: CapturedNotification[] }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createOpencodeMcpServer(bridge);
  await server.connect(serverTransport);
  const notifications: CapturedNotification[] = [];
  const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  // The fallback handler is an instance field, not a constructor option.
  client.fallbackNotificationHandler = async (notification) => {
    notifications.push({ method: notification.method, params: notification.params });
  };
  await client.connect(clientTransport);
  return { client, notifications };
}

describe("session resources", () => {
  it("advertises resource subscribe and listChanged capabilities", async () => {
    const { bridge } = makeBridge();
    const { client } = await connectBridge(bridge);
    const caps = client.getServerCapabilities();
    expect(caps?.resources?.subscribe).toBe(true);
    expect(caps?.resources?.listChanged).toBe(true);
    await client.close();
  });

  it("lists live sessions as resources and skips archived ones", async () => {
    const { bridge } = makeBridge();
    const { client } = await connectBridge(bridge);
    const list = await client.listResources();
    expect(list.resources.map((resource) => resource.uri)).toEqual([sessionResourceUri("ses_1")]);
    expect(list.resources[0]?.name).toBe("First session");
    await client.close();
  });

  it("reads a finished session's answer without blocking", async () => {
    const { bridge } = makeBridge();
    const { client } = await connectBridge(bridge);
    const read = await client.readResource({ uri: sessionResourceUri("ses_1") });
    const first = read.contents[0];
    expect(first).toMatchObject({ uri: sessionResourceUri("ses_1"), mimeType: "text/plain" });
    expect("text" in first && first.text).toContain(ANSWER);
    await client.close();
  });

  it("reads a running session as outcome: running", async () => {
    const { bridge } = makeBridge({
      get: async () => ({ time: { busy: 5, idle: 4 } }) satisfies SessionSnapshot,
    });
    const { client } = await connectBridge(bridge);
    const read = await client.readResource({ uri: sessionResourceUri("ses_1") });
    const first = read.contents[0];
    expect("text" in first && first.text).toContain("outcome: running");
    await client.close();
  });

  it("reads a session that never ran a prompt as idle", async () => {
    const { bridge } = makeBridge({
      get: async () => ({}) satisfies SessionSnapshot,
      context: async () => [],
    });
    const { client } = await connectBridge(bridge);
    const read = await client.readResource({ uri: sessionResourceUri("ses_1") });
    const first = read.contents[0];
    expect("text" in first && first.text).toContain("outcome: idle");
    await client.close();
  });

  it("reads a session waiting on a question as waiting-for-input", async () => {
    const { bridge } = makeBridge({
      // The timestamps look idle; the pending form is what blocks the session.
      get: async () => ({ time: { busy: 1, idle: 2 } }) satisfies SessionSnapshot,
      form: { list: async () => [QUESTION_FORM], reply: async () => undefined },
    });
    const result = await readSessionResource(bridge, "ses_1");
    const text = result.contents[0]?.text ?? "";
    expect(text).toContain("outcome: waiting-for-input");
    expect(text).toContain("question (form id: frm_1):");
    expect(text).toContain("What should happen?");
    expect(text).toContain("options:");
    expect(text).toContain("- No — skip it");
    expect(text).not.toContain(ANSWER);
  });

  it("reads a session waiting on a permission request as waiting-for-input", async () => {
    const { bridge } = makeBridge(
      { get: async () => ({ time: { busy: 1, idle: 2 } }) satisfies SessionSnapshot },
      { list: async () => [PERMISSION_REQUEST] },
    );
    const result = await readSessionResource(bridge, "ses_1");
    const text = result.contents[0]?.text ?? "";
    expect(text).toContain("outcome: waiting-for-input");
    expect(text).toContain("permission request (id: perm_1):");
    expect(text).toContain("action: shell");
    expect(text).toContain("resources: printf hello");
    expect(text).toContain("Flagged by policy");
    expect(text).not.toContain(ANSWER);
  });

  it("reads a waiting session over the wire without blocking", async () => {
    const { bridge } = makeBridge({ form: { list: async () => [QUESTION_FORM], reply: async () => undefined } });
    const { client } = await connectBridge(bridge);
    const read = await client.readResource({ uri: sessionResourceUri("ses_1") });
    const first = read.contents[0];
    expect(first).toMatchObject({ uri: sessionResourceUri("ses_1"), mimeType: "text/plain" });
    expect("text" in first && first.text).toContain("outcome: waiting-for-input");
    await client.close();
  });
});

describe("readSessionResource", () => {
  it("returns the formatted answer text for a finished session", async () => {
    const { bridge } = makeBridge();
    const result = await readSessionResource(bridge, "ses_1");
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0]?.text).toContain(ANSWER);
  });

  it("throws when the session cannot be read", async () => {
    const { bridge } = makeBridge({
      get: async () => {
        throw new Error("session not found");
      },
    });
    await expect(readSessionResource(bridge, "ses_missing")).rejects.toThrow("session not found");
  });
});

describe("session watcher", () => {
  it("starts on the first tool call and subscribes to session events", async () => {
    const { bridge, stream } = makeBridge();
    const { client } = await connectBridge(bridge);
    expect(stream.subscribeCalls()).toBe(0);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    expect(stream.subscribeCalls()).toBe(1);
    expect(stream.lastTypes()).toContain("session.execution.succeeded");
    expect(stream.lastTypes()).toContain("session.created");
    // The ask events and their settlements are watched so waiting-for-input
    // reaches subscribed clients.
    expect(stream.lastTypes()).toContain("form.created");
    expect(stream.lastTypes()).toContain("permission.asked");
    expect(stream.lastTypes()).toContain("form.replied");
    expect(stream.lastTypes()).toContain("permission.replied");
    await client.close();
  });

  it("emits resources/updated when a session reaches a terminal outcome", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    // Explicitly subscribe to ses_1 so the gated emitter will fire for it.
    await client.subscribeResource({ uri: sessionResourceUri("ses_1") });
    stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(1);
    });
    const updated = notifications.find((n) => n.method === "notifications/resources/updated");
    expect(updated?.params).toMatchObject({ uri: sessionResourceUri("ses_1") });
    await client.close();
  });

  it("emits resources/updated for failed and interrupted outcomes too", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    // Subscribe to both sessions so the gated emitter will fire for them.
    await client.subscribeResource({ uri: sessionResourceUri("ses_f") });
    await client.subscribeResource({ uri: sessionResourceUri("ses_i") });
    stream.push({ type: "session.execution.failed", data: { sessionID: "ses_f" } });
    stream.push({ type: "session.execution.interrupted", data: { sessionID: "ses_i" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(2);
    });
    const uris = notifications
      .filter((n) => n.method === "notifications/resources/updated")
      .map((n) => (n.params as { uri: string }).uri);
    expect(uris).toEqual([sessionResourceUri("ses_f"), sessionResourceUri("ses_i")]);
    await client.close();
  });

  it("emits resources/updated when a session starts waiting on a question", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    // Explicitly subscribe to ses_1 so the gated emitter will fire for it.
    await client.subscribeResource({ uri: sessionResourceUri("ses_1") });
    // form.created nests the session under data.form.
    stream.push({ type: "form.created", data: { form: { sessionID: "ses_1" } } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(1);
    });
    const updated = notifications.find((n) => n.method === "notifications/resources/updated");
    expect(updated?.params).toMatchObject({ uri: sessionResourceUri("ses_1") });
    await client.close();
  });

  it("emits resources/updated when a session starts waiting on a permission request", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    await client.subscribeResource({ uri: sessionResourceUri("ses_1") });
    stream.push({ type: "permission.asked", data: { sessionID: "ses_1" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(1);
    });
    const updated = notifications.find((n) => n.method === "notifications/resources/updated");
    expect(updated?.params).toMatchObject({ uri: sessionResourceUri("ses_1") });
    await client.close();
  });

  it("emits resources/updated when a pending ask is settled", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    await client.subscribeResource({ uri: sessionResourceUri("ses_1") });
    await client.subscribeResource({ uri: sessionResourceUri("ses_2") });
    stream.push({ type: "form.replied", data: { sessionID: "ses_1" } });
    stream.push({ type: "permission.replied", data: { sessionID: "ses_2" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(2);
    });
    const uris = notifications
      .filter((n) => n.method === "notifications/resources/updated")
      .map((n) => (n.params as { uri: string }).uri);
    expect(uris).toEqual([sessionResourceUri("ses_1"), sessionResourceUri("ses_2")]);
    await client.close();
  });

  it("ignores events without a session id", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    stream.push({ type: "session.execution.succeeded" });
    stream.push({ type: "message.part.updated", data: { sessionID: "ses_1" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(0);
    await client.close();
  });

  it("emits resources/list_changed when a session is created through the bridge", async () => {
    const { bridge } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/list_changed")).toHaveLength(1);
    });
    await client.close();
  });

  it("emits resources/list_changed when the event stream reports a new session", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    notifications.length = 0;
    stream.push({ type: "session.created", data: { sessionID: "ses_elsewhere" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/list_changed")).toHaveLength(1);
    });
    await client.close();
  });

  it("reconnects the event stream after it drops", async () => {
    vi.useFakeTimers();
    try {
      const { bridge, stream } = makeBridge();
      const { client } = await connectBridge(bridge);
      await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
      expect(stream.subscribeCalls()).toBe(1);
      stream.end();
      // The watcher backs off 1s before reconnecting; fake timers keep the
      // test instant. Advance past the backoff, then let the microtasks settle.
      await vi.advanceTimersByTimeAsync(1_100);
      expect(stream.subscribeCalls()).toBe(2);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);

  it("auto-subscribes a newly created session and emits its resource update on completion", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    const createResult = await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    // Extract the session ID from the create result.
    const text = (createResult.content?.[0] as { text?: string })?.text ?? "";
    const match = text.match(/sessionID:\s*(ses_\w+)/);
    expect(match).toBeTruthy();
    const sessionID = match![1];
    // Push a terminal event for the auto-subscribed session.
    stream.push({ type: "session.execution.succeeded", data: { sessionID } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(1);
    });
    const updated = notifications.find((n) => n.method === "notifications/resources/updated");
    expect(updated?.params).toMatchObject({ uri: sessionResourceUri(sessionID) });
    await client.close();
  });

  it("explicit subscribe is idempotent", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    const uri = sessionResourceUri("ses_1");
    // Subscribe twice; the second should be a no-op.
    await client.subscribeResource({ uri });
    await client.subscribeResource({ uri });
    stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    await vi.waitFor(() => {
      expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(1);
    });
    await client.close();
  });

  it("does not emit for untracked sessions", async () => {
    const { bridge, stream } = makeBridge();
    const { client, notifications } = await connectBridge(bridge);
    await client.callTool({ name: "opencode_session_create", arguments: { directory: await projectDir() } });
    // Push a terminal event for a session that was never subscribed to.
    stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_untracked" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notifications.filter((n) => n.method === "notifications/resources/updated")).toHaveLength(0);
    await client.close();
  });
});