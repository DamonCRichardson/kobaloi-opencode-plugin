// Smoke test for the Agent Plugins server bundle (dist/plugin/server.mjs).
//
// The bundle is what plugin clients actually run: they download the
// repository and execute mcp.json's command without npm install or a build,
// so this test verifies the committed, self-contained bundle starts and
// completes a real MCP handshake over stdio, listing its tools.

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";

/** The tools the server must advertise, in stable order. */
const EXPECTED_TOOLS = [
  "opencode_prompt",
  "opencode_respond",
  "opencode_session_abort",
  "opencode_session_create",
  "opencode_wait",
];

async function runSmokeTest(): Promise<void> {
  console.log("Starting plugin bundle smoke test...");

  const transport = new StdioClientTransport({
    command: "node",
    // The server's entry guard compares process.argv[1] against its own module
    // URL, so the bundle path must be absolute — exactly what the plugin
    // runtime provides by expanding ${PLUGIN_ROOT} to the install directory.
    args: [resolve("dist/plugin/server.mjs")],
    // PLUGIN_ROOT is what compliant clients provide to every plugin
    // subprocess. OPENCODE_BASE_URL points at a closed local port so the
    // startup stale-session sweep fails fast instead of reaching a real
    // OpenCode server; the sweep is non-fatal by design.
    env: {
      ...getDefaultEnvironment(),
      PLUGIN_ROOT: resolve(process.cwd()),
      OPENCODE_BASE_URL: "http://127.0.0.1:1",
    },
  });

  const client = new Client({ name: "plugin-smoke-client", version: "1.0.0" }, { capabilities: {} });

  try {
    console.log("Connecting to plugin bundle...");
    await client.connect(transport);
    console.log("Connected!");

    console.log("Testing list_tools...");
    const toolsResult = await client.listTools();
    const names = toolsResult.tools.map((tool) => tool.name).sort();
    console.log(`Tools listed successfully (${names.length} tools).`);
    if (JSON.stringify(names) !== JSON.stringify([...EXPECTED_TOOLS].sort())) {
      throw new Error(`Unexpected tool list: ${JSON.stringify(names)}`);
    }

    console.log("Plugin bundle smoke test passed! ✅");
    await client.close();
    process.exit(0);
  } catch (error) {
    console.error("Plugin bundle smoke test failed! ❌");
    console.error(error);
    process.exit(1);
  }
}

void runSmokeTest();