---
name: opencode
description: "Get coding work done with OpenCode through this plugin's MCP tools: create a session in a project directory, prompt one small change at a time, subscribe to the session resource instead of polling, settle the questions and permission requests the session pauses on, and read the result before reporting done. Use when coding work should be carried out by a running OpenCode server rather than edited by hand."
---

# Getting coding work done with OpenCode

This plugin's MCP server exposes five tools — `opencode_session_create`, `opencode_prompt`, `opencode_wait`, `opencode_respond`, `opencode_session_abort` — and publishes every session as a resource at `opencode://session/<sessionID>`. OpenCode reads, edits, and runs commands inside the session; you drive the session.

## 1. Create a session

Call `opencode_session_create` with the `directory` that already exists. It returns a `sessionID` and the session's `resource:` URI. Start a new session for each separate task: a session's resource reflects only its latest run, and only one active session is allowed per directory.

## 2. Write the prompt as an outcome, not a recipe

Give OpenCode one small change per prompt. Write the prompt as:

- the outcome you want,
- the boundaries (what must not change), and
- how to verify (the check that should pass).

Do not write it as instructions on how to code it — OpenCode decides how. A prompt that bundles several changes or dictates implementation steps is the wrong shape; split it into small prompts.

## 3. Send, subscribe, end the turn

Call `opencode_prompt` with the `sessionID` and the prompt `text`. It queues the work and returns immediately, along with the session's `resource:` URI. Subscribe to that resource URI, exactly as returned, and end your turn. The client receives `notifications/resources/updated` when the session's state changes: a run finishes, the session pauses to ask a question or request permission, or such a request is settled. Let the update wake you.

Do not poll: do not call `opencode_wait` in a loop, and do not re-read the resource on a timer. `opencode_wait` is a last resort for clients that cannot subscribe to resources — it blocks up to 60 seconds and then returns the session's state.

## 4. When woken, read the session and act

Read the session resource. It reports the session's state and its last message. Then:

- **`outcome: waiting-for-input`** — the session paused on a question or permission request. The report names each ask and its id (a question's form id, a permission request's id), its text, and the choices OpenCode offers. Settle it yourself with `opencode_respond`, using the original request and your best judgment; do not wait for a human:
  - Question: pass `inputID` (the form id) and `answer` — one of the option values the report lists, or free text. A question with several fields takes a JSON object mapping each field key to its value.
  - Permission request: pass `inputID` (the request id) and `decision` — `approve` or `deny`.

  The session continues once the ask is settled, and the next update wakes you again.
- **The run finished, but the last message ends with a question instead of a result** — OpenCode asked something rather than delivering the change. Answer it yourself: queue a follow-up `opencode_prompt` in the same session that answers the question using the original request and your best judgment. Do not wait for a human.
- **`outcome: running`** — still working. Stay subscribed, end your turn, and wait for the next update.
- **`outcome: succeeded`, `outcome: failed`, or `outcome: interrupted`** — the run is over. Read the result text.

## 5. Done means read, not sent

Never report the work as done until the session has finished and you have read its result. If the outcome is `failed` or `interrupted`, or the answer does not satisfy the original request, queue the next small prompt — a corrected or follow-up one — and keep going.

## 6. Abort only when clearly stuck

`opencode_session_abort` stops the session and discards its running work. Use it only when the session is clearly stuck — for example, still `outcome: running` long after the work should have finished, with no progress across updates. A slow session is not a stuck one; let it run and keep waiting for its update.
