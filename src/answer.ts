// Turn an OpenCode session transcript into the short text a bot should see.

export interface AssistantPart {
  type: string;
  text?: string;
}

export interface SessionMessageLike {
  type: string;
  content?: readonly AssistantPart[];
  error?: { message?: string };
}

export interface SessionSnapshot {
  outcome?: "succeeded" | "failed" | "interrupted";
  time?: { busy?: number; idle?: number };
}

export interface ToolText {
  text: string;
  isError?: boolean;
}

/** Last assistant text. Reasoning and tool parts stay out of the result. */
export function lastAssistantText(messages: readonly SessionMessageLike[]): { text: string; error?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.type !== "assistant") continue;
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0)
      .map((part) => part.text!.trim())
      .join("\n\n");
    const error = message.error?.message?.trim();
    if (text || error) return { text, error: error || undefined };
  }
  return undefined;
}

export function sessionStillPending(info: SessionSnapshot, inboxCount: number): boolean {
  if (inboxCount > 0) return true;
  const busy = info.time?.busy;
  const idle = info.time?.idle;
  return busy !== undefined && (idle === undefined || busy > idle);
}

export function shortError(err: unknown): string {
  const message = err instanceof Error ? err.message : "OpenCode request failed";
  const oneLine = message.replace(/\s+/g, " ").trim();
  if (!oneLine) return "OpenCode request failed";
  return oneLine.length > 300 ? `${oneLine.slice(0, 300)}…` : oneLine;
}

export function formatSessionResult(
  sessionID: string,
  info: SessionSnapshot,
  messages: readonly SessionMessageLike[],
): ToolText {
  const found = lastAssistantText(messages);
  if (info.outcome === "failed") {
    const message = found?.error || "OpenCode failed.";
    return { isError: true, text: `sessionID: ${sessionID}\noutcome: failed\n${message}` };
  }
  if (info.outcome === "interrupted") {
    return {
      isError: true,
      text: `sessionID: ${sessionID}\noutcome: interrupted\nOpenCode stopped before it finished.`,
    };
  }
  const outcome = info.outcome ?? "succeeded";
  if (!found?.text) {
    return { text: `sessionID: ${sessionID}\noutcome: ${outcome}\nOpenCode finished without a text answer.` };
  }
  return { text: `sessionID: ${sessionID}\noutcome: ${outcome}\n\n${found.text}` };
}

export function stillRunning(sessionID: string): ToolText {
  return {
    text: `sessionID: ${sessionID}\noutcome: running\nOpenCode is still working. Subscribe to the session's resource; the resource updates when the session finishes.`,
  };
}
