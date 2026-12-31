// @opencode/client 2.4.4 speaks to opencode serve. The password stays in the header.

import { OpenCode } from "@opencode/client";
import type { OpenCodeBridge } from "./actions.js";

export function openCodeClientFromEnv(env: NodeJS.ProcessEnv = process.env): OpenCodeBridge {
  const baseUrl = env.OPENCODE_BASE_URL || "http://opencode:4096";
  const user = env.OPENCODE_SERVER_USERNAME || "opencode";
  const password = env.OPENCODE_SERVER_PASSWORD ?? "";
  const credentials = Buffer.from(`${user}:${password}`).toString("base64");
  return OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${credentials}` },
  }) as unknown as OpenCodeBridge;
}
