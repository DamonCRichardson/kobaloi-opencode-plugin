// A session pauses when OpenCode asks a question or requests permission.
// OpenCode surfaces both through its event stream (form.created,
// permission.asked) and through list endpoints that return only the pending
// items: session.form.list for question forms, permission.list for permission
// requests. This module finds what a waiting session is blocked on, renders it
// as the text a bot should see, and settles it when the bot responds through
// opencode_respond.

import type { OpenCodeBridge } from "./actions.js";
import { shortError, type ToolText } from "./answer.js";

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

/** One value OpenCode accepts for a question form field: text, a number, a boolean, or a list of choices. */
export type FormAnswerValue = string | number | boolean | readonly string[];

/** A question form's answers, keyed by the field key each answer is for. */
export type FormAnswer = Record<string, FormAnswerValue>;

/** What the bridge sends OpenCode for a permission request: allow once, allow always, or reject. */
export type PermissionDecision = "once" | "always" | "reject";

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

/** One question field as bot-facing lines: its prompt, then the choices it offers. With showKeys, the field's answer key leads. */
function fieldLines(field: WaitingFormFieldLike, showKeys: boolean): string[] {
  const lines: string[] = [];
  const title = typeof field.title === "string" ? field.title.trim() : "";
  const description = typeof field.description === "string" ? field.description.trim() : "";
  const key = typeof field.key === "string" ? field.key.trim() : "";
  if (showKeys && key) {
    lines.push(title ? `${key}: ${title}` : key);
  } else if (title) {
    lines.push(title);
  }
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
    "OpenCode paused and needs an answer before it can continue. Settle the ask with opencode_respond, passing its id.",
  ];
  for (const input of inputs) {
    lines.push("");
    if (input.kind === "question") {
      lines.push(`question (form id: ${input.id}):`);
      const title = typeof input.form.title === "string" ? input.form.title.trim() : "";
      if (title) lines.push(title);
      // A form with several fields is answered as one JSON object keyed by
      // field key, so multi-field reports name each field's key.
      const showKeys = (input.form.fields ?? []).length > 1;
      for (const field of input.form.fields ?? []) lines.push(...fieldLines(field, showKeys));
    } else {
      lines.push(`permission request (id: ${input.id}):`);
      lines.push(...permissionLines(input.request));
    }
  }
  return { text: lines.join("\n") };
}

/** What a bot sends to settle a waiting ask: an answer for a question, a decision for a permission request. */
export interface RespondOptions {
  /** The answer for a question: one of the offered option values, or free text. */
  answer?: string;
  /** The decision for a permission request: approve it or deny it. */
  decision?: "approve" | "deny";
}

/**
 * Build the answer record OpenCode expects for a question form: one value per
 * field, keyed by the field's key. A single-field form takes the plain answer
 * string; a multi-field form takes a JSON object mapping each field key to its
 * value, which is what the waiting-for-input report's field keys are for.
 */
function buildFormAnswer(form: SessionFormLike, answer: string): FormAnswer {
  const fields = (form.fields ?? []).filter((field) => field !== undefined && field !== null);
  if (fields.length === 0) {
    throw new Error("The question form carries no fields; there is nothing to answer.");
  }
  if (fields.length === 1) {
    const key = typeof fields[0].key === "string" ? fields[0].key.trim() : "";
    if (!key) {
      throw new Error("The question form's field carries no key; it cannot be answered.");
    }
    return { [key]: answer };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    parsed = undefined;
  }
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as FormAnswer;
  }
  const keys = fields.map((field) => (typeof field.key === "string" && field.key.trim() ? field.key.trim() : "?")).join(", ");
  throw new Error(
    `This question has ${fields.length} fields (${keys}); answer with a JSON object mapping each field key to its value.`,
  );
}

/**
 * Settle the ask a session is waiting on: answer a pending question form via
 * session.form.reply, or approve/deny a pending permission request via
 * permission.reply. The id must be one the waiting-for-input report carries; a
 * session that is not waiting, or an id that is no longer pending, is a clear
 * error instead of a blind call. Once the ask is settled OpenCode resumes the
 * session, and the session's resource stops reporting waiting-for-input.
 */
export async function respondToWaitingInput(
  client: OpenCodeBridge,
  sessionID: string,
  inputID: string,
  options: RespondOptions = {},
): Promise<ToolText> {
  const waiting = await findWaitingInputs(client, sessionID);
  const input = waiting.find((candidate) => candidate.id === inputID);
  if (!input) {
    if (waiting.length === 0) {
      return {
        isError: true,
        text: `sessionID: ${sessionID}\nThe session is not waiting for input: no question or permission request is pending.`,
      };
    }
    const pending = waiting.map((candidate) => `${candidate.kind === "question" ? "form id" : "request id"}: ${candidate.id}`).join(", ");
    return {
      isError: true,
      text: `sessionID: ${sessionID}\nNo pending ask with id ${inputID}; the id is stale. Pending asks — ${pending}.`,
    };
  }

  try {
    if (input.kind === "question") {
      if (options.decision) {
        return {
          isError: true,
          text: `sessionID: ${sessionID}\nThis ask is a question, not a permission request; pass answer, not decision.`,
        };
      }
      if (options.answer === undefined) {
        return {
          isError: true,
          text: `sessionID: ${sessionID}\nA question needs an answer: pass answer with the answer text or one of the option values the report lists.`,
        };
      }
      const answer = buildFormAnswer(input.form, options.answer);
      await client.session.form.reply({ sessionID, formID: input.id, answer });
      return {
        text: [
          `sessionID: ${sessionID}`,
          `inputID: ${input.id}`,
          "status: answered",
          "The question is settled; the session continues and is no longer waiting for input.",
        ].join("\n"),
      };
    }

    if (options.answer !== undefined) {
      return {
        isError: true,
        text: `sessionID: ${sessionID}\nThis ask is a permission request, not a question; pass decision (approve or deny), not answer.`,
      };
    }
    if (!options.decision) {
      return {
        isError: true,
        text: `sessionID: ${sessionID}\nA permission request needs a decision: pass decision as approve or deny.`,
      };
    }
    const decision: PermissionDecision = options.decision === "approve" ? "once" : "reject";
    await client.permission.reply({ sessionID, requestID: input.id, decision });
    return {
      text: [
        `sessionID: ${sessionID}`,
        `inputID: ${input.id}`,
        `status: ${options.decision === "approve" ? "approved" : "denied"}`,
        "The permission request is settled; the session continues and is no longer waiting for input.",
      ].join("\n"),
    };
  } catch (err) {
    return { isError: true, text: `sessionID: ${sessionID}\n${shortError(err)}` };
  }
}