import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  abortSession,
  createSession,
  promptSession,
  waitForSession,
  type OpenCodeBridge,
} from "./actions.js";
import { formatSessionResult, lastAssistantText, sessionStillPending, type SessionMessageLike, type SessionSnapshot } from "./answer.js";
import { promptSchema, respondSchema, sessionCreateSchema, sessionIdSchema } from "./server.js";

const ANSWER = "The README says hello.";

function messages(): SessionMessageLike[] {
  return [
    { type: "user", content: [{ type: "text", text: "read the README" }] },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "I will call the read tool and include the diff." },
        { type: "tool", text: "diff --git a/README.md" },
        { type: "text", text: "Looking now." },
      ],
    },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "done" },
        { type: "text", text: ANSWER },
      ],
    },
  ];
}

function bridge(
  overrides: Partial<OpenCodeBridge["session"]> & {
    wait?: OpenCodeBridge["experimental"]["session"]["wait"];
    permission?: Partial<OpenCodeBridge["permission"]>;
  } = {},
): OpenCodeBridge {
  const { wait, permission, ...session } = overrides;
  return {
    session: {
      create: async () => ({ id: "ses_1" }),
      prompt: async () => ({ id: "msg_1", type: "user", payload: { text: "hidden event stream" } }),
      interrupt: async () => ({ interrupted: true }),
      context: async () => messages(),
      get: async () => ({ outcome: "succeeded", time: { busy: 1, idle: 2 } }),
      list: async () => ({ data: [] }),
      active: async () => ({}),
      inbox: { list: async () => [] },
      form: { list: async () => [], reply: async () => undefined },
      ...session,
    },
    permission: { list: async () => [], reply: async () => undefined, ...permission },
    experimental: { session: { wait: wait ?? (async () => undefined) } },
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

describe("OpenCode answer text", () => {
  it("keeps the last assistant text and drops reasoning, tools, and diffs", () => {
    expect(lastAssistantText(messages())).toEqual({ text: ANSWER, error: undefined });
    const formatted = formatSessionResult("ses_1", { outcome: "succeeded" }, messages());
    expect(formatted.isError).toBeUndefined();
    expect(formatted.text).toContain(ANSWER);
    expect(formatted.text).not.toContain("diff");
    expect(formatted.text).not.toContain("reasoning");
  });

  it("returns a short failure and does not include the transcript", () => {
    const formatted = formatSessionResult(
      "ses_1",
      { outcome: "failed" },
      [{ type: "assistant", content: [{ type: "text", text: "partial diff output" }], error: { message: "model unavailable" } }],
    );
    expect(formatted.isError).toBe(true);
    expect(formatted.text).toContain("model unavailable");
    expect(formatted.text).not.toContain("partial diff");
  });

  it("treats a queued inbox or a newer busy timestamp as still running", () => {
    expect(sessionStillPending({ time: { busy: 5, idle: 4 } }, 0)).toBe(true);
    expect(sessionStillPending({ outcome: "succeeded", time: { busy: 4, idle: 5 } }, 1)).toBe(true);
    expect(sessionStillPending({ outcome: "succeeded", time: { busy: 4, idle: 5 } }, 0)).toBe(false);
  });
});

describe("OpenCode session tools", () => {
  it("creates a session in the given directory and returns the id and resource", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-mcp-"));
    let seen: { directory: string } | undefined;
    const client = bridge({
      create: async (input) => {
        seen = input?.location ?? undefined;
        return { id: "ses_new" };
      },
    });
    const result = await createSession(client, dir);
    expect(seen).toEqual({ directory: dir });
    expect(result.sessionID).toBe("ses_new");
    expect(result.text).toBe(
      `sessionID: ses_new\nresource: opencode://session/ses_new\nUse the resource URI exactly as returned.\ndirectory: ${dir}`,
    );
  });

  it("refuses a directory that does not exist without creating a session", async () => {
    let created = 0;
    const client = bridge({
      create: async () => {
        created += 1;
        return { id: "ses_new" };
      },
    });
    const missing = join(tmpdir(), "opencode-mcp-does-not-exist", "circle-of-fifths");
    const result = await createSession(client, missing);
    expect(created).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(missing);
    expect(result.text).toContain("does not exist");
  });

  it("refuses a path that is a file without creating a session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-mcp-"));
    const filePath = join(dir, "notes.txt");
    await writeFile(filePath, "not a directory");
    let created = 0;
    const client = bridge({
      create: async () => {
        created += 1;
        return { id: "ses_new" };
      },
    });
    const result = await createSession(client, filePath);
    expect(created).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(filePath);
    expect(result.text).toContain("not a directory");
  });

  it("names the resolved absolute path for a relative directory", async () => {
    let created = 0;
    const client = bridge({
      create: async () => {
        created += 1;
        return { id: "ses_new" };
      },
    });
    const result = await createSession(client, "no/such/project");
    expect(created).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(resolve("no/such/project"));
  });

  it("rejects a blank directory instead of defaulting to a parent folder", async () => {
    let created = 0;
    const client = bridge({
      create: async () => {
        created += 1;
        return { id: "ses_new" };
      },
    });
    const empty = await createSession(client, "");
    const blank = await createSession(client, "   ");
    expect(created).toBe(0);
    expect(empty.isError).toBe(true);
    expect(blank.isError).toBe(true);
    expect(empty.text).toContain("directory is required");
    // The schema rejects a missing directory outright; only an explicit,
    // non-empty directory is accepted.
    expect(sessionCreateSchema.safeParse({}).success).toBe(false);
    expect(sessionCreateSchema.safeParse({ directory: "  " }).success).toBe(false);
    expect(sessionCreateSchema.safeParse({ directory: "/tmp/project" }).success).toBe(true);
  });

  it("refuses a new session while another session is active in the same directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-mcp-"));
    let created = 0;
    const client = bridge({
      create: async () => {
        created += 1;
        return { id: "ses_new" };
      },
      active: async () => ({ ses_busy: { type: "running" } }),
      get: async ({ sessionID }) =>
        sessionID === "ses_busy"
          ? { time: {}, location: { directory: dir } }
          : { outcome: "succeeded", time: { busy: 1, idle: 2 } },
    });
    const result = await createSession(client, dir);
    expect(created).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("ses_busy");
    expect(result.text).toContain(dir);
  });

  it("allows a new session when the active session is in a different directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-mcp-"));
    const other = await mkdtemp(join(tmpdir(), "opencode-mcp-other-"));
    const client = bridge({
      create: async () => ({ id: "ses_new" }),
      active: async () => ({ ses_busy: { type: "running" } }),
      get: async ({ sessionID }) =>
        sessionID === "ses_busy"
          ? { time: {}, location: { directory: other } }
          : { outcome: "succeeded", time: { busy: 1, idle: 2 } },
    });
    const result = await createSession(client, dir);
    expect(result.isError).toBeUndefined();
    expect(result.sessionID).toBe("ses_new");
  });

  it("allows a new session once the prior session is no longer active", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-mcp-"));
    const client = bridge({
      create: async () => ({ id: "ses_new" }),
      active: async () => ({}),
    });
    const result = await createSession(client, dir);
    expect(result.isError).toBeUndefined();
    expect(result.sessionID).toBe("ses_new");
  });

  it("queues a prompt without returning the admission payload", async () => {
    let seen: { sessionID: string; text: string } | undefined;
    const client = bridge({
      prompt: async (input) => {
        seen = input;
        return { id: "msg_1", payload: { parts: ["event", "diff"] } };
      },
    });
    const result = await promptSession(client, "ses_1", "read the README");
    expect(seen).toEqual({ sessionID: "ses_1", text: "read the README" });
    expect(result.text).toContain("status: queued");
    expect(result.text).toContain("resource: opencode://session/ses_1");
    expect(result.text).toContain("Subscribe to the resource URI exactly as returned, then stop");
    expect(result.text).toContain("The resource updates when the session finishes");
    expect(result.text).not.toContain("diff");
    expect(result.text).not.toContain("payload");
    expect(result.text).not.toContain("woken");
  });

  it("waits again while the prompt is still queued, then returns the final answer", async () => {
    let waits = 0;
    let inbox = 1;
    const client = bridge({
      wait: async () => {
        waits += 1;
        if (waits >= 2) inbox = 0;
      },
      get: async () => ({ outcome: waits >= 2 ? "succeeded" : undefined, time: { busy: 1, idle: 2 } } satisfies SessionSnapshot),
      inbox: { list: async () => (inbox > 0 ? [{}] : []) },
    });
    const result = await waitForSession(client, "ses_1", { timeoutMs: 5_000, pauseMs: 1, sleep: async () => undefined });
    expect(waits).toBe(2);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain(ANSWER);
    expect(result.text).not.toContain("diff");
  });

  it("reports that the session is still running when the wait times out", async () => {
    const client = bridge({
      wait: async (_input, options) => {
        // A busy session keeps session.wait blocked; it only ends when the
        // caller's abort signal fires, which is how a wait slice expires.
        await new Promise<void>((_resolve, reject) => {
          const timeout = () => {
            const err = new Error("timed out");
            err.name = "TimeoutError";
            reject(err);
          };
          if (options?.signal?.aborted) timeout();
          else options?.signal?.addEventListener("abort", timeout, { once: true });
        });
      },
    });
    const result = await waitForSession(client, "ses_1", { timeoutMs: 100, pauseMs: 0, sleep: async () => undefined });
    expect(result.text).toContain("outcome: running");
    expect(result.text).not.toContain(ANSWER);
  });

  it("reports a session waiting on a question as waiting-for-input instead of finished", async () => {
    const client = bridge({
      // The session looks idle, but a question form is pending.
      get: async () => ({ time: { busy: 1, idle: 2 } } satisfies SessionSnapshot),
      form: {
        list: async () => [
          {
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
          },
        ],
        reply: async () => undefined,
      },
    });
    const result = await waitForSession(client, "ses_1", { timeoutMs: 5_000, pauseMs: 1, sleep: async () => undefined });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("outcome: waiting-for-input");
    expect(result.text).toContain("question (form id: frm_1):");
    expect(result.text).toContain("What should happen?");
    expect(result.text).toContain("options:");
    expect(result.text).toContain("- Yes");
    expect(result.text).toContain("- No — skip it");
    expect(result.text).not.toContain(ANSWER);
  });

  it("reports a session waiting on a permission request as waiting-for-input instead of finished", async () => {
    const client = bridge({
      get: async () => ({ time: { busy: 1, idle: 2 } } satisfies SessionSnapshot),
      permission: {
        list: async () => [
          { id: "perm_1", sessionID: "ses_1", action: "shell", resources: ["printf hello"], message: "Flagged by policy" },
        ],
      },
    });
    const result = await waitForSession(client, "ses_1", { timeoutMs: 5_000, pauseMs: 1, sleep: async () => undefined });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("outcome: waiting-for-input");
    expect(result.text).toContain("permission request (id: perm_1):");
    expect(result.text).toContain("action: shell");
    expect(result.text).toContain("resources: printf hello");
    expect(result.text).toContain("Flagged by policy");
    expect(result.text).not.toContain(ANSWER);
  });

  it("reports a session blocked on a question as waiting-for-input even though session.wait never resolves", async () => {
    const client = bridge({
      // A session paused on an ask stays execution-active, so session.wait never
      // resolves; it only ends when the wait slice's abort signal fires. This is
      // the case the sliced wait exists for: without slicing the whole budget
      // would burn and the ask would be missed.
      wait: async (_input, options) => {
        await new Promise<void>((_resolve, reject) => {
          const timeout = () => {
            const err = new Error("timed out");
            err.name = "TimeoutError";
            reject(err);
          };
          if (options?.signal?.aborted) timeout();
          else options?.signal?.addEventListener("abort", timeout, { once: true });
        });
      },
      // The session never goes idle while it is blocked on the ask.
      get: async () => ({ time: { busy: 1 } } satisfies SessionSnapshot),
      form: {
        list: async () => [
          {
            id: "frm_blocked",
            sessionID: "ses_1",
            title: "Questions",
            fields: [
              {
                key: "q0",
                title: "Proceed?",
                description: "The session is paused and needs an answer.",
                type: "string",
                options: [{ value: "yes", label: "Yes" }],
              },
            ],
          },
        ],
        reply: async () => undefined,
      },
    });
    const result = await waitForSession(client, "ses_1", { timeoutMs: 100, pauseMs: 0, sleep: async () => undefined });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("outcome: waiting-for-input");
    expect(result.text).toContain("question (form id: frm_blocked):");
    expect(result.text).toContain("The session is paused and needs an answer.");
    expect(result.text).not.toContain(ANSWER);
  });

  it("interrupts a session", async () => {
    let seen = "";
    const client = bridge({
      interrupt: async ({ sessionID }) => {
        seen = sessionID;
        return { interrupted: true };
      },
    });
    const result = await abortSession(client, "ses_1");
    expect(seen).toBe("ses_1");
    expect(result.text).toContain("status: interrupted");
  });

  it("omits directory from prompt, wait, and abort schemas", () => {
    expect(Object.keys(sessionCreateSchema.shape)).toEqual(["directory"]);
    expect(Object.keys(promptSchema.shape)).toEqual(["sessionID", "text"]);
    expect(Object.keys(sessionIdSchema.shape)).toEqual(["sessionID"]);
  });

  it("gives respond the session, the ask id, and the answer or decision", () => {
    expect(Object.keys(respondSchema.shape)).toEqual(["sessionID", "inputID", "answer", "decision"]);
    // The ask id and the response value are both required at the schema level;
    // which of answer/decision applies depends on the pending ask's kind.
    expect(respondSchema.safeParse({ sessionID: "ses_1", inputID: "frm_1", answer: "yes" }).success).toBe(true);
    expect(respondSchema.safeParse({ sessionID: "ses_1", inputID: "perm_1", decision: "approve" }).success).toBe(true);
    expect(respondSchema.safeParse({ sessionID: "ses_1", inputID: "perm_1", decision: "maybe" }).success).toBe(false);
    expect(respondSchema.safeParse({ sessionID: "ses_1" }).success).toBe(false);
  });
});
