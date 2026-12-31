// @kobaloi/opencode-mcp – bot-facing text contract tests.
//
// The guidance bots need (subscribe to the session resource first, one
// session per task) lives in the tool descriptions and the still-running
// reply, and the hard rule is that this package speaks only in MCP terms:
// it never names a host's tools or product, and it never offers waiting or
// polling as an equal option to subscribing. These greps pin all of it.

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

describe("opencode MCP tool descriptions", () => {
  const src = readFileSync(join(__dirname, "server.ts"), "utf-8");
  const answerSrc = readFileSync(join(__dirname, "answer.ts"), "utf-8");
  const actionsSrc = readFileSync(join(__dirname, "actions.ts"), "utf-8");

  it("puts subscribing to the session resource first", () => {
    expect(src).toContain("Subscribe to the returned resource URI, exactly as returned, then stop");
    expect(actionsSrc).toContain("Subscribe to the resource URI exactly as returned, then stop");
    expect(answerSrc).toContain("Subscribe to the session's resource");
  });

  it("describes opencode_wait as a last resort", () => {
    expect(src).toContain("Use only as a last resort");
    expect(src).toContain("Blocks up to 60 seconds");
    expect(src).toContain("Do not call this tool repeatedly");
  });

  it("never offers opencode_wait as an equal option in model-visible text", () => {
    for (const text of [src, answerSrc, actionsSrc]) {
      expect(text).not.toContain("or call opencode_wait");
      expect(text).not.toContain("or you can call opencode_wait");
    }
    // The still-running reply names no wait path at all.
    expect(answerSrc).not.toContain("opencode_wait");
  });

  it("does not promise that the caller will be woken", () => {
    for (const text of [src, answerSrc, actionsSrc]) {
      expect(text).not.toContain("you will be woken");
      expect(text).not.toContain("to be woken");
    }
  });

  it("keeps the host out of model-visible text: no product name, no host tool names", () => {
    const sources = readdirSync(__dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    expect(sources.length).toBeGreaterThan(0);
    for (const file of sources) {
      const text = readFileSync(join(__dirname, file), "utf-8");
      expect(text, file).not.toContain("mcp_resource_");
      expect(text, file).not.toMatch(/kobaloi/i);
    }
  });

  it("tells bots to start a new session per task, since a resource reflects only the latest run", () => {
    expect(src).toContain("Start a new session for each separate task");
    expect(src).toContain("reflects only its latest run");
  });
});