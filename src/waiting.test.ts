// Unit tests for the waiting-for-input detection, report, and response. The
// bridge is stubbed the same way actions.test.ts does it; only the two
// pending-ask lists and the reply calls vary.

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { OpenCodeBridge } from "./actions.js";
import { createOpencodeMcpServer } from "./server.js";
import {
  findWaitingInputs,
  formatWaitingInputs,
  respondToWaitingInput,
  type FormAnswer,
  type PermissionDecision,
  type PermissionRequestLike,
  type SessionFormLike,
} from "./waiting.js";

/** A pending question form, as session.form.list returns it. */
const QUESTION_FORM: SessionFormLike = {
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
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ],
    },
  ],
};

/** A pending permission request, as permission.list returns it. */
const PERMISSION_REQUEST: PermissionRequestLike = {
  id: "perm_1",
  sessionID: "ses_1",
  action: "shell",
  resources: ["printf hello"],
  message: "Flagged by policy",
};

function bridge(
  overrides: {
    forms?: readonly SessionFormLike[];
    permissions?: readonly PermissionRequestLike[];
    formError?: Error;
    permissionError?: Error;
    onFormReply?: (input: { sessionID: string; formID: string; answer: FormAnswer }) => void;
    onPermissionReply?: (input: { sessionID: string; requestID: string; decision: PermissionDecision; message?: string }) => void;
  } = {},
): OpenCodeBridge {
  return {
    session: {
      create: async () => ({ id: "ses_1" }),
      prompt: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
      context: async () => [],
      get: async () => ({}),
      list: async () => ({ data: [] }),
      active: async () => ({}),
      inbox: { list: async () => [] },
      form: {
        list: async () => {
          if (overrides.formError) throw overrides.formError;
          return overrides.forms ?? [];
        },
        reply: async (input) => {
          overrides.onFormReply?.(input);
        },
      },
    },
    permission: {
      list: async () => {
        if (overrides.permissionError) throw overrides.permissionError;
        return overrides.permissions ?? [];
      },
      reply: async (input) => {
        overrides.onPermissionReply?.(input);
      },
    },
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

describe("findWaitingInputs", () => {
  it("collects pending question forms and permission requests", async () => {
    const client = bridge({
      forms: [{ id: "frm_1", sessionID: "ses_1", title: "Questions" }],
      permissions: [{ id: "perm_1", sessionID: "ses_1", action: "shell" }],
    });
    const inputs = await findWaitingInputs(client, "ses_1");
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ kind: "question", id: "frm_1" });
    expect(inputs[1]).toMatchObject({ kind: "permission", id: "perm_1" });
  });

  it("reads a failing or missing list as nothing pending instead of throwing", async () => {
    const client = bridge({ formError: new Error("no form endpoint"), permissionError: new Error("no permission endpoint") });
    await expect(findWaitingInputs(client, "ses_1")).resolves.toEqual([]);
  });

  it("skips entries without an id", async () => {
    const client = bridge({
      forms: [{ id: "", sessionID: "ses_1" }],
      permissions: [{ id: "  ", sessionID: "ses_1" }],
    });
    await expect(findWaitingInputs(client, "ses_1")).resolves.toEqual([]);
  });
});

describe("formatWaitingInputs", () => {
  it("renders a question with its text, the options OpenCode offers, and the form id", () => {
    const result = formatWaitingInputs("ses_1", [
      {
        kind: "question",
        id: "frm_1",
        form: {
          id: "frm_1",
          title: "Questions",
          fields: [
            {
              key: "q0",
              title: "Action",
              description: "What should happen?",
              type: "string",
              options: [
                { value: "yes", label: "Yes" },
                { value: "pg", label: "PostgreSQL", description: "the safe choice" },
                { value: "No" },
              ],
            },
          ],
        },
      },
    ]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("sessionID: ses_1");
    expect(result.text).toContain("outcome: waiting-for-input");
    expect(result.text).toContain("question (form id: frm_1):");
    expect(result.text).toContain("Questions");
    expect(result.text).toContain("Action");
    expect(result.text).toContain("What should happen?");
    expect(result.text).toContain("options:");
    expect(result.text).toContain("- yes: Yes");
    expect(result.text).toContain("- pg: PostgreSQL — the safe choice");
    expect(result.text).toContain("- No");
  });

  it("renders a permission request with what it asks for and the request id", () => {
    const result = formatWaitingInputs("ses_1", [
      {
        kind: "permission",
        id: "perm_1",
        request: { id: "perm_1", action: "shell", resources: ["printf hello", "pwd"], message: "Flagged by policy" },
      },
    ]);
    expect(result.text).toContain("outcome: waiting-for-input");
    expect(result.text).toContain("permission request (id: perm_1):");
    expect(result.text).toContain("action: shell");
    expect(result.text).toContain("resources: printf hello, pwd");
    expect(result.text).toContain("Flagged by policy");
  });

  it("omits request lines that carry nothing", () => {
    const result = formatWaitingInputs("ses_1", [{ kind: "permission", id: "perm_1", request: { id: "perm_1" } }]);
    expect(result.text).toContain("permission request (id: perm_1):");
    expect(result.text).not.toContain("action:");
    expect(result.text).not.toContain("resources:");
  });

  it("lists every pending ask a session is blocked on", () => {
    const result = formatWaitingInputs("ses_1", [
      { kind: "question", id: "frm_1", form: { id: "frm_1", title: "Questions" } },
      { kind: "permission", id: "perm_1", request: { id: "perm_1", action: "edit", resources: ["file.ts"] } },
    ]);
    expect(result.text).toContain("question (form id: frm_1):");
    expect(result.text).toContain("permission request (id: perm_1):");
    expect(result.text.indexOf("question (form id: frm_1):")).toBeLessThan(
      result.text.indexOf("permission request (id: perm_1):"),
    );
  });

  it("names each field's answer key when a question has several fields", () => {
    const result = formatWaitingInputs("ses_1", [
      {
        kind: "question",
        id: "frm_multi",
        form: {
          id: "frm_multi",
          title: "Questions",
          fields: [
            { key: "q0", title: "Runtime", type: "string", options: [{ value: "bun" }] },
            { key: "q1", title: "Goals", type: "multiselect", options: [{ value: "fast" }] },
          ],
        },
      },
    ]);
    expect(result.text).toContain("q0: Runtime");
    expect(result.text).toContain("q1: Goals");
  });
});

describe("respondToWaitingInput", () => {
  it("answers a pending question through session.form.reply", async () => {
    const replies: Array<{ sessionID: string; formID: string; answer: FormAnswer }> = [];
    const client = bridge({ forms: [QUESTION_FORM], onFormReply: (input) => replies.push(input) });
    const result = await respondToWaitingInput(client, "ses_1", "frm_1", { answer: "yes" });
    expect(replies).toEqual([{ sessionID: "ses_1", formID: "frm_1", answer: { q0: "yes" } }]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("sessionID: ses_1");
    expect(result.text).toContain("inputID: frm_1");
    expect(result.text).toContain("status: answered");
    expect(result.text).toContain("no longer waiting for input");
  });

  it("answers a multi-field question with a JSON object keyed by field key", async () => {
    const replies: Array<{ sessionID: string; formID: string; answer: FormAnswer }> = [];
    const client = bridge({
      forms: [
        {
          id: "frm_multi",
          sessionID: "ses_1",
          title: "Questions",
          fields: [
            { key: "q0", title: "Runtime", type: "string", options: [{ value: "bun" }] },
            { key: "q1", title: "Goals", type: "multiselect", options: [{ value: "fast" }] },
          ],
        },
      ],
      onFormReply: (input) => replies.push(input),
    });
    const result = await respondToWaitingInput(client, "ses_1", "frm_multi", {
      answer: JSON.stringify({ q0: "bun", q1: ["fast"] }),
    });
    expect(result.isError).toBeUndefined();
    expect(replies).toEqual([{ sessionID: "ses_1", formID: "frm_multi", answer: { q0: "bun", q1: ["fast"] } }]);
  });

  it("rejects a plain answer for a multi-field question and names the field keys", async () => {
    let replied = 0;
    const client = bridge({
      forms: [
        {
          id: "frm_multi",
          sessionID: "ses_1",
          fields: [
            { key: "q0", title: "Runtime", type: "string" },
            { key: "q1", title: "Goals", type: "string" },
          ],
        },
      ],
      onFormReply: () => {
        replied += 1;
      },
    });
    const result = await respondToWaitingInput(client, "ses_1", "frm_multi", { answer: "bun" });
    expect(replied).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("q0, q1");
    expect(result.text).toContain("JSON object");
  });

  it("approves a pending permission request", async () => {
    const replies: Array<{ sessionID: string; requestID: string; decision: PermissionDecision }> = [];
    const client = bridge({ permissions: [PERMISSION_REQUEST], onPermissionReply: (input) => replies.push(input) });
    const result = await respondToWaitingInput(client, "ses_1", "perm_1", { decision: "approve" });
    expect(replies).toEqual([{ sessionID: "ses_1", requestID: "perm_1", decision: "once" }]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("inputID: perm_1");
    expect(result.text).toContain("status: approved");
    expect(result.text).toContain("no longer waiting for input");
  });

  it("denies a pending permission request", async () => {
    const replies: Array<{ sessionID: string; requestID: string; decision: PermissionDecision }> = [];
    const client = bridge({ permissions: [PERMISSION_REQUEST], onPermissionReply: (input) => replies.push(input) });
    const result = await respondToWaitingInput(client, "ses_1", "perm_1", { decision: "deny" });
    expect(replies).toEqual([{ sessionID: "ses_1", requestID: "perm_1", decision: "reject" }]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("status: denied");
  });

  it("errors clearly when the session is not waiting for input", async () => {
    let replied = 0;
    const client = bridge({
      onFormReply: () => {
        replied += 1;
      },
      onPermissionReply: () => {
        replied += 1;
      },
    });
    const result = await respondToWaitingInput(client, "ses_1", "frm_1", { answer: "yes" });
    expect(replied).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("not waiting for input");
  });

  it("errors clearly when the ask id is stale", async () => {
    let replied = 0;
    const client = bridge({
      forms: [QUESTION_FORM],
      permissions: [PERMISSION_REQUEST],
      onFormReply: () => {
        replied += 1;
      },
      onPermissionReply: () => {
        replied += 1;
      },
    });
    const result = await respondToWaitingInput(client, "ses_1", "frm_old", { answer: "yes" });
    expect(replied).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("frm_old");
    expect(result.text).toContain("stale");
    // The error points at the asks that are actually pending.
    expect(result.text).toContain("frm_1");
    expect(result.text).toContain("perm_1");
  });

  it("requires an answer for a question and a decision for a permission request", async () => {
    const client = bridge({ forms: [QUESTION_FORM], permissions: [PERMISSION_REQUEST] });
    const question = await respondToWaitingInput(client, "ses_1", "frm_1", {});
    expect(question.isError).toBe(true);
    expect(question.text).toContain("question needs an answer");
    const permission = await respondToWaitingInput(client, "ses_1", "perm_1", {});
    expect(permission.isError).toBe(true);
    expect(permission.text).toContain("decision");
  });

  it("surfaces a reply the server rejected", async () => {
    const client = bridge({
      forms: [QUESTION_FORM],
      onFormReply: () => {
        throw new Error("FormInvalidAnswerError: the answer does not match the field");
      },
    });
    const result = await respondToWaitingInput(client, "ses_1", "frm_1", { answer: "yes" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("FormInvalidAnswerError");
  });
});

describe("opencode_respond tool", () => {
  async function withServer(stub: OpenCodeBridge, run: (client: Client) => Promise<void>): Promise<void> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createOpencodeMcpServer(stub);
    await server.connect(serverTransport);
    const client = new Client({ name: "respond-test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      await run(client);
    } finally {
      await client.close();
    }
  }

  it("answers a waiting question over the wire", async () => {
    const replies: Array<{ sessionID: string; formID: string; answer: FormAnswer }> = [];
    const stub = bridge({ forms: [QUESTION_FORM], onFormReply: (input) => replies.push(input) });
    await withServer(stub, async (client) => {
      const result = await client.callTool({
        name: "opencode_respond",
        arguments: { sessionID: "ses_1", inputID: "frm_1", answer: "yes" },
      });
      expect(replies).toEqual([{ sessionID: "ses_1", formID: "frm_1", answer: { q0: "yes" } }]);
      expect(result.isError).toBeFalsy();
      const text = (result.content?.[0] as { text?: string })?.text ?? "";
      expect(text).toContain("status: answered");
    });
  });

  it("reports a stale id as an error over the wire", async () => {
    const stub = bridge({ forms: [QUESTION_FORM] });
    await withServer(stub, async (client) => {
      const result = await client.callTool({
        name: "opencode_respond",
        arguments: { sessionID: "ses_1", inputID: "frm_stale", answer: "yes" },
      });
      expect(result.isError).toBe(true);
      const text = (result.content?.[0] as { text?: string })?.text ?? "";
      expect(text).toContain("stale");
    });
  });
});
