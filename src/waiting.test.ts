// Unit tests for the waiting-for-input detection and report. The bridge is
// stubbed the same way actions.test.ts does it; only the two pending-ask
// lists vary.

import { describe, expect, it } from "vitest";
import type { OpenCodeBridge } from "./actions.js";
import {
  findWaitingInputs,
  formatWaitingInputs,
  type PermissionRequestLike,
  type SessionFormLike,
} from "./waiting.js";

function bridge(
  overrides: {
    forms?: readonly SessionFormLike[];
    permissions?: readonly PermissionRequestLike[];
    formError?: Error;
    permissionError?: Error;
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
      },
    },
    permission: {
      list: async () => {
        if (overrides.permissionError) throw overrides.permissionError;
        return overrides.permissions ?? [];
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
});
