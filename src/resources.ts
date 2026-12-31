// Per-session resources and the OpenCode event watcher behind them.
//
// Every session is a resource at opencode://session/<sessionID>; reading one
// returns the session's current state (outcome + final answer text) without
// blocking. A watcher on OpenCode's event stream emits
// notifications/resources/updated when a session's state changes — a terminal
// outcome, a new question or permission request, or a settled ask — and
// notifications/resources/list_changed when the session set changes, so
// subscribed clients can be woken instead of polling opencode_wait.

import { ResourceTemplate, type ListResourcesResult, type McpServer } from "@modelcontextprotocol/server";
import {
  formatSessionResult,
  lastAssistantText,
  sessionStillPending,
  shortError,
  stillRunning,
} from "./answer.js";
import type { OpenCodeBridge, SessionEventLike, SessionListEntry } from "./actions.js";
import { findWaitingInputs, formatWaitingInputs } from "./waiting.js";

/** The resource template every OpenCode session is published under. */
export const SESSION_RESOURCE_TEMPLATE = "opencode://session/{sessionId}";

/** The resource URI for one OpenCode session. Session ids are URL-safe. */
export function sessionResourceUri(sessionID: string): string {
  return `opencode://session/${sessionID}`;
}

/** OpenCode events that end a session's execution. */
const TERMINAL_EVENT_TYPES = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

/** OpenCode events that pause a session for user input: a question or a permission request. */
const WAITING_EVENT_TYPES = new Set(["form.created", "permission.asked"]);

/** OpenCode events that settle a pending ask: the session resumes or ends. */
const SETTLED_EVENT_TYPES = new Set(["form.replied", "form.cancelled", "permission.replied"]);

const WATCHED_EVENT_TYPES: readonly string[] = [
  "session.created",
  ...TERMINAL_EVENT_TYPES,
  ...WAITING_EVENT_TYPES,
  ...SETTLED_EVENT_TYPES,
];

/** How many sessions the resource list publishes. */
const SESSION_LIST_LIMIT = 200;

const WATCH_RECONNECT_BASE_MS = 1_000;
const WATCH_RECONNECT_MAX_MS = 30_000;

export interface SessionResourceController {
  /**
   * Start the OpenCode event watcher if it is not running. Idempotent; call
   * from request handlers so the watcher only starts once the server is
   * connected and can deliver notifications.
   */
  ensureWatching(): void;
  /**
   * A session was created through this bridge: register its URI so completion
   * updates reach the caller automatically, and publish a list change so
   * clients re-sweep their subscriptions and pick up the new URI.
   */
  noteCreatedSession(sessionID: string): void;
  /** Stop the watcher. Wired to the server's onclose hook. */
  stop(): void;
}

/**
 * The text behind one session resource: the same shape opencode_wait returns,
 * but never blocking. A session blocked on a question or permission request
 * reports outcome: waiting-for-input with the ask; one with a queued prompt or
 * active work reports "outcome: running"; one that never ran a prompt reports
 * "outcome: idle".
 */
export async function readSessionResource(
  client: OpenCodeBridge,
  sessionID: string,
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const resourceUri = sessionResourceUri(sessionID);
  // A pending ask blocks the session whatever its timestamps say, so it is
  // checked first: the ask is the state a bot must see.
  const waiting = await findWaitingInputs(client, sessionID);
  if (waiting.length > 0) {
    return {
      contents: [
        { uri: resourceUri, mimeType: "text/plain", text: formatWaitingInputs(sessionID, waiting).text },
      ],
    };
  }
  const [info, inbox] = await Promise.all([
    client.session.get({ sessionID }),
    client.session.inbox.list({ sessionID }),
  ]);
  if (sessionStillPending(info, inbox.length)) {
    return { contents: [{ uri: resourceUri, mimeType: "text/plain", text: stillRunning(sessionID).text }] };
  }
  const messages = await client.session.context({ sessionID });
  if (!info.outcome && !lastAssistantText(messages)) {
    return {
      contents: [
        {
          uri: resourceUri,
          mimeType: "text/plain",
          text: `sessionID: ${sessionID}\noutcome: idle\nOpenCode has no finished run for this session yet.`,
        },
      ],
    };
  }
  const result = formatSessionResult(sessionID, info, messages);
  return { contents: [{ uri: resourceUri, mimeType: "text/plain", text: result.text }] };
}

export function registerSessionResources(
  server: McpServer,
  client: OpenCodeBridge,
  log: (message: string) => void,
): SessionResourceController {
  // The notification senders live on the inner Server instance: McpServer only
  // forwards list-changed fire-and-forget, and has no resource-updated sender.
  const emitUpdated = (uri: string): void => {
    server.server.sendResourceUpdated({ uri }).catch((err: unknown) => {
      log(`resource updated notification failed: ${shortError(err)}`);
    });
  };
  const emitListChanged = (): void => {
    server.server.sendResourceListChanged().catch((err: unknown) => {
      log(`resource list changed notification failed: ${shortError(err)}`);
    });
  };

  // Track which session URIs have been subscribed to, so we can gate emissions.
  // Seeded from listSessionResources (a client listing = interest in all
  // published URIs), auto-registered on create, added idempotently by
  // resources/subscribe, removed by resources/unsubscribe.
  const subscribedUris = new Set<string>();

  // --- watcher -------------------------------------------------------------

  let watching = false;
  let stopped = false;
  let abortController: AbortController | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const sleepWithAbort = async (ms: number): Promise<void> => {
    const signal = abortController?.signal;
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => {
      reconnectTimer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          resolve();
        },
        { once: true },
      );
    });
    reconnectTimer = undefined;
  };

  const handleSessionEvent = (event: SessionEventLike): void => {
    // permission.asked and the form events carry the session id directly;
    // form.created nests it under data.form.
    const sessionID = event.data?.sessionID ?? event.data?.form?.sessionID;
    if (typeof sessionID !== "string" || sessionID.length === 0) return;
    if (event.type === "session.created") {
      // The session set changed: clients re-sweep and pick up the new URI.
      // Sessions created through this bridge also trigger this from the
      // create tool; this leg covers sessions created elsewhere.
      emitListChanged();
      return;
    }
    // A terminal outcome, a new ask, or a settled ask all change what the
    // resource says; wake subscribed clients so they read the new state.
    if (
      TERMINAL_EVENT_TYPES.has(event.type) ||
      WAITING_EVENT_TYPES.has(event.type) ||
      SETTLED_EVENT_TYPES.has(event.type)
    ) {
      const uri = sessionResourceUri(sessionID);
      // Gate emission on subscription: only emit if the URI is tracked.
      if (subscribedUris.has(uri)) {
        emitUpdated(uri);
      }
    }
  };

  const watchOpenCodeEvents = async (): Promise<void> => {
    let backoffMs = WATCH_RECONNECT_BASE_MS;
    while (!stopped) {
      abortController = new AbortController();
      try {
        const stream = client.event.subscribe({ types: WATCHED_EVENT_TYPES, signal: abortController.signal });
        for await (const event of stream) {
          backoffMs = WATCH_RECONNECT_BASE_MS;
          handleSessionEvent(event);
        }
      } catch (err) {
        if (stopped) return;
        log(`OpenCode event stream failed: ${shortError(err)}`);
      }
      if (stopped) return;
      // The stream ended or failed. Reconnect with backoff so a dropped
      // stream cannot silently stop the wakes.
      await sleepWithAbort(backoffMs);
      if (stopped) return;
      backoffMs = Math.min(backoffMs * 2, WATCH_RECONNECT_MAX_MS);
    }
  };

  const ensureWatching = (): void => {
    if (watching || stopped) return;
    watching = true;
    void watchOpenCodeEvents();
  };

  const stop = (): void => {
    stopped = true;
    abortController?.abort();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  // --- resources -----------------------------------------------------------

  const listSessionResources = async (): Promise<ListResourcesResult> => {
    // Clients list resources right after connecting; start the watcher here so
    // wakes begin as early as possible without needing a tool call first.
    ensureWatching();
    let sessions: readonly SessionListEntry[];
    try {
      const response = await client.session.list({ limit: SESSION_LIST_LIMIT });
      sessions = response.data;
    } catch (err) {
      throw new Error(`OpenCode session list failed: ${shortError(err)}`);
    }
    const resources = sessions
      .filter((session) => session.time?.archived === undefined)
      .map((session) => ({
        uri: sessionResourceUri(session.id),
        name: session.title?.trim() || session.id,
        mimeType: "text/plain",
      }));
    // A client listing = interest in all published URIs. Seed the subscription
    // tracker so completion updates are emitted for these sessions.
    for (const resource of resources) {
      subscribedUris.add(resource.uri);
    }
    return { resources };
  };

  server.registerResource(
    "opencode_session",
    new ResourceTemplate(SESSION_RESOURCE_TEMPLATE, { list: listSessionResources }),
    {
      title: "OpenCode session",
      description:
        "An OpenCode session's current state: its outcome and final answer text. Subscribe to this resource; it updates when the session finishes, pauses to ask a question or request permission, or settles such a request. Reading never blocks; a running session reports outcome: running, and one blocked on an ask reports outcome: waiting-for-input with the request.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const raw = variables.sessionId;
      const sessionID = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
      if (!sessionID) throw new Error(`Resource ${uri.toString()} carries no sessionId`);
      return readSessionResource(client, sessionID);
    },
  );

  // Legacy-era (2025) connections subscribe per resource; modern-era clients
  // subscribe through subscriptions/listen, whose filters the stdio entry
  // enforces — those connections never reach these handlers (the codec
  // rejects the requests first). The handlers keep legacy clients
  // protocol-happy; delivery on legacy connections is unsolicited anyway.
  server.server.setRequestHandler("resources/subscribe", (request) => {
    // Parse the URI from the request and add it to the subscription tracker.
    // Idempotent: adding an already-tracked URI is a no-op.
    const uri = (request.params as { uri?: string }).uri;
    if (typeof uri === "string" && uri.length > 0) {
      subscribedUris.add(uri);
    }
    return {};
  });
  server.server.setRequestHandler("resources/unsubscribe", (request) => {
    // Remove the URI from the subscription tracker.
    const uri = (request.params as { uri?: string }).uri;
    if (typeof uri === "string" && uri.length > 0) {
      subscribedUris.delete(uri);
    }
    return {};
  });

  // When the transport closes (the client went away), stop the watcher so the
  // process can exit instead of holding the OpenCode event stream open.
  server.server.onclose = () => stop();

  return {
    ensureWatching,
    noteCreatedSession: (sessionID: string) => {
      ensureWatching();
      // Auto-register the session URI so completion updates reach the caller
      // without requiring a separate resources/subscribe call.
      const uri = sessionResourceUri(sessionID);
      subscribedUris.add(uri);
      emitListChanged();
    },
    stop,
  };
}