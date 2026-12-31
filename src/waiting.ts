// A session pauses when OpenCode asks a question or requests permission.
// OpenCode surfaces both through its event stream (form.created,
// permission.asked) and through list endpoints that return only the pending
// items: session.form.list for question forms, permission.list for permission
// requests. This module finds what a waiting session is blocked on and renders
// it as the text a bot should see. Answering is deliberately not part of this
// bridge yet: the report carries the id an answer would need, nothing more.

import type { OpenCodeBridge } from "./actions.js";
import type { ToolText } from "./answer.js";

/** One choice a question offers. */
export interface WaitingOptionLike {
  value: string;
  label?: string;
  description?: string;
}

/** One field of a question form: the prompt and the choices it offers. */
export interface WaitingFormFieldLike {
  key?: string;
  title?: string;
  description?: string;
  type?: string;
  options?: readonly WaitingOptionLike[];
}

/** A pending question form, as session.form.list returns it. */
export interface SessionFormLike {
  id: string;
  sessionID?: string;
  title?: string;
  fields?: readonly WaitingFormFieldLike[];
}

/** A pending permission request, as permission.list returns it. */
export interface PermissionRequestLike {
  id: string;
  sessionID?: string;
  action?: string;
  resources?: readonly string[];
  message?: string;
}

/** What one pending ask is: a question form or a permission request. */
export type WaitingInput =
  | { kind: "question"; id: string; form: SessionFormLike }
  | { kind: "permission"; id: string; request: PermissionRequestLike };

/**
 * The asks currently blocking a session: pending question forms first, then
 * pending permission requests. Both list endpoints are scoped to the session
 * and return only pending items. A list that fails (a server without the
 * endpoint, a transient error) reads as "nothing pending" instead of failing
 * the read: the session's other state still describes it.
 */
export async function findWaitingInputs(client: OpenCodeBridge, sessionID: string): Promise<WaitingInput[]> {
  const [forms, permissions] = await Promise.all([
    client.session.form.list({ sessionID }).catch(() => undefined),
    client.permission.list({ sessionID }).catch(() => undefined),
  ]);
  const inputs: WaitingInput[] = [];
  for (const form of forms ?? []) {
    if (form && typeof form.id === "string" && form.id.trim().length > 0) {
      inputs.push({ kind: "question", id: form.id, form });
    }
  }
  for (const request of permissions ?? []) {
    if (request && typeof request.id === "string" && request.id.trim().length > 0) {
      inputs.push({ kind: "permission", id: request.id, request });
    }
  }
  return inputs;
}

/** One option as a bot-facing line body: its value, label when it differs, and description. */
function optionText(option: WaitingOptionLike): string {
  const value = typeof option.value === "string" ? option.value.trim() : "";
  const label = typeof option.label === "string" ? option.label.trim() : "";
  const description = typeof option.description === "string" ? option.description.trim() : "";
  const head = label && label !== value ? `${value}: ${label}` : value || label;
  return description ? `${head} — ${description}` : head;
}

/** One question field as bot-facing lines: its prompt, then the choices it offers. */
function fieldLines(field: WaitingFormFieldLike): string[] {
  const lines: string[] = [];
  const title = typeof field.title === "string" ? field.title.trim() : "";
  const description = typeof field.description === "string" ? field.description.trim() : "";
  if (title) lines.push(title);
  if (description && description !== title) lines.push(description);
  const options = (field.options ?? []).filter(
    (option) => option && (typeof option.value === "string" || typeof option.label === "string"),
  );
  if (options.length > 0) {
    lines.push("options:");
    for (const option of options) lines.push(`- ${optionText(option)}`);
  }
  return lines;
}

/** A permission request as bot-facing lines: what it asks for and why. */
function permissionLines(request: PermissionRequestLike): string[] {
  const lines: string[] = [];
  const action = typeof request.action === "string" ? request.action.trim() : "";
  if (action) lines.push(`action: ${action}`);
  const resources = (request.resources ?? []).filter(
    (resource) => typeof resource === "string" && resource.trim().length > 0,
  );
  if (resources.length > 0) lines.push(`resources: ${resources.join(", ")}`);
  const message = typeof request.message === "string" ? request.message.trim() : "";
  if (message) lines.push(message);
  return lines;
}

/**
 * The waiting-for-input report: the session's status line, then every pending
 * ask with its text, the options OpenCode offers, and the id an answer would
 * need. A session blocked on more than one ask lists each.
 */
export function formatWaitingInputs(sessionID: string, inputs: readonly WaitingInput[]): ToolText {
  const lines = [
    `sessionID: ${sessionID}`,
    "outcome: waiting-for-input",
    "OpenCode paused and needs an answer before it can continue. Answering is not supported by this server yet.",
  ];
  for (const input of inputs) {
    lines.push("");
    if (input.kind === "question") {
      lines.push(`question (form id: ${input.id}):`);
      const title = typeof input.form.title === "string" ? input.form.title.trim() : "";
      if (title) lines.push(title);
      for (const field of input.form.fields ?? []) lines.push(...fieldLines(field));
    } else {
      lines.push(`permission request (id: ${input.id}):`);
      lines.push(...permissionLines(input.request));
    }
  }
  return { text: lines.join("\n") };
}