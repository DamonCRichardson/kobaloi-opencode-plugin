// Four tools plus per-session resources. OpenCode's own read, edit, and shell
// stay inside the session.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { abortSession, createSession, promptSession, waitForSession, type OpenCodeBridge } from "./actions.js";
import type { ToolText } from "./answer.js";
import { registerSessionResources } from "./resources.js";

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
        "Use only as a last resort. Blocks up to 60 seconds for an OpenCode session to finish, then returns its final answer text. If the session pauses to ask a question or request permission, it returns that request instead, marked outcome: waiting-for-input. Prefer subscribing to the session's resource instead. Do not call this tool repeatedly.",
      inputSchema: sessionIdSchema,
    },
    async ({ sessionID }) => asText(await waitForSession(client, sessionID)),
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
