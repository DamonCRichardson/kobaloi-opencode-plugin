// Four tools plus per-session resources. OpenCode's own read, edit, and shell
// stay inside the session.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { abortSession, createSession, promptSession, waitForSession, type OpenCodeBridge } from "./actions.js";
import type { ToolText } from "./answer.js";
import { registerSessionResources } from "./resources.js";
import { respondToWaitingInput } from "./waiting.js";

export const sessionCreateSchema = z.object({
  directory: z
    .string()
    .trim()
    .min(1)
    .describe("Project directory to create the session in. It must already exist. Required; there is no default location."),
});

export const promptSchema = z.object({
  sessionID: z.string().min(1).describe("Session id from opencode_session_create."),
  text: z.string().min(1).describe("Instruction for OpenCode to carry out in that session."),
});

export const sessionIdSchema = z.object({
  sessionID: z.string().min(1).describe("Session id from opencode_session_create."),
});

export const respondSchema = z.object({
  sessionID: z.string().min(1).describe("Session id from opencode_session_create."),
  inputID: z
    .string()
    .min(1)
    .describe(
      "The id of the ask the session is waiting on, exactly as the waiting-for-input report gives it: the question form id or the permission request id.",
    ),
  answer: z
    .string()
    .min(1)
    .optional()
    .describe(
      "For a question: the answer — one of the option values the report lists, or free text. If the question has several fields, pass a JSON object mapping each field key to its value.",
    ),
  decision: z
    .enum(["approve", "deny"])
    .optional()
    .describe("For a permission request: approve it or deny it."),
});

function asText(result: ToolText) {
  return {
    content: [{ type: "text" as const, text: result.text }],
    ...(result.isError ? { isError: true as const } : {}),
  };
}

export function createOpencodeMcpServer(client: OpenCodeBridge): McpServer {
  const server = new McpServer(
    { name: "opencode", version: "0.0.0" },
    // resources.subscribe lets clients put session URIs on their listen
    // filters; listChanged lets the bridge announce new sessions so clients
    // re-sweep and pick up the new URIs.
    { capabilities: { resources: { subscribe: true, listChanged: true } } },
  );

  const sessionResources = registerSessionResources(server, client, (message) => {
    console.error(`[opencode-mcp] ${message}`);
  });

  server.registerTool(
    "opencode_session_create",
    {
      title: "opencode_session_create",
      description:
        "Create an OpenCode session in a project directory that already exists. Returns a sessionID and the session's resource URI. Start a new session for each separate task: a session's resource reflects only its latest run.",
      inputSchema: sessionCreateSchema,
    },
    async ({ directory }) => {
      const result = await createSession(client, directory);
      if (result.sessionID) sessionResources.noteCreatedSession(result.sessionID);
      return asText(result);
    },
  );

  server.registerTool(
    "opencode_prompt",
    {
      title: "opencode_prompt",
      description:
        "Queue a prompt in an OpenCode session. Returns when the prompt is accepted. Subscribe to the returned resource URI, exactly as returned, then stop. The resource updates when the session finishes, or when it pauses to ask a question or request permission; clients that support subscriptions are notified.",
      inputSchema: promptSchema,
    },
    async ({ sessionID, text }) => asText(await promptSession(client, sessionID, text)),
  );

  server.registerTool(
    "opencode_wait",
    {
      title: "opencode_wait",
      description:
        "Use only as a last resort. Blocks up to 60 seconds for an OpenCode session to finish, then returns its final answer text. If the session pauses to ask a question or request permission, it returns that request instead, marked outcome: waiting-for-input; settle it with opencode_respond. Prefer subscribing to the session's resource instead. Do not call this tool repeatedly.",
      inputSchema: sessionIdSchema,
    },
    async ({ sessionID }) => asText(await waitForSession(client, sessionID)),
  );

  server.registerTool(
    "opencode_respond",
    {
      title: "opencode_respond",
      description:
        "Respond to a session that is waiting for input. Answer its question with answer, or approve or deny its permission request with decision, passing the ask's id as inputID exactly as the waiting-for-input report gives it. The session continues once the ask is settled. Errors when the session is not waiting or the id is stale.",
      inputSchema: respondSchema,
    },
    async ({ sessionID, inputID, answer, decision }) =>
      asText(await respondToWaitingInput(client, sessionID, inputID, { answer, decision })),
  );

  server.registerTool(
    "opencode_session_abort",
    {
      title: "opencode_session_abort",
      description: "Use only when a human asks. It stops the session and discards the running work.",
      inputSchema: sessionIdSchema,
    },
    async ({ sessionID }) => asText(await abortSession(client, sessionID)),
  );

  return server;
}
