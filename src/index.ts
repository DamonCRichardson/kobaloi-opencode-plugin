// Stdio entry for the opencode MCP row. The api and worker spawn this process.

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { fileURLToPath } from "node:url";
import { openCodeClientFromEnv } from "./client.js";
import { createOpencodeMcpServer } from "./server.js";
import { sweepStaleSessions, staleSessionThresholdFromEnv } from "./stale-sweep.js";

export { createOpencodeMcpServer } from "./server.js";

const entry = process.argv[1];
if (entry && fileURLToPath(import.meta.url) === entry) {
  const client = openCodeClientFromEnv();
  // One-time startup sweep: abort sessions OpenCode still marks active whose
  // last activity is stale. Fire-and-forget; it must never block or break the
  // bridge, and an unreachable OpenCode server is logged, not fatal.
  void sweepStaleSessions(client, { thresholdMs: staleSessionThresholdFromEnv() }).catch((err) => {
    console.error("[opencode-mcp] stale-session sweep failed:", err instanceof Error ? err.message : err);
  });
  serveStdio(() => createOpencodeMcpServer(client), {
    onerror: (error) => {
      console.error("[opencode-mcp]", error.message);
    },
  });
}
