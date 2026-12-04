/**
 * Patches code-server's browser workbench as it is served (the runtime on disk
 * is never modified):
 * - the Chat session index is mirrored to a server-side file, so every client
 *   lists, opens and continues the same sessions;
 * - a session log is appended only by the client that wrote its current
 *   version; otherwise the whole session is rewritten (last writer wins);
 * - loaded conversations refresh from logs written by other clients, while a
 *   request running on the current client is never replaced;
 * - Chat works with your own models without GitHub setup;
 * - the Code Hub web extension loads in every client;
 * - workspace storage is shared by local and LAN clients.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SHARED_INDEX_FILE = ".vch-shared-index";
export const EXTENSION_PATH = "/_vch/extension";
export const WORKBENCH_FILE =
  "lib/vscode/out/vs/code/browser/workbench/workbench.js";
/** Query marker (`?vch=chat`) for a window that shows only the Chat. */
export const CHAT_MARKER = "chat";
/** Window-only defaults for the chat window; the user's own settings still win. */
export const CHAT_LAYOUT_DEFAULTS = {
  "codeHub.chatOnly": true,
  "workbench.activityBar.location": "hidden",
  "workbench.statusBar.visible": false,
  "workbench.layoutControl.enabled": false,
  "workbench.navigationControl.enabled": false,
  "workbench.startupEditor": "none",
  "workbench.tips.enabled": false,
};
const TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;
/** Chat session type of Agent Hub (hub/harness-extension.js). */
export const HARNESS_TYPE = "vistta-harness";

/**
 * Keeps an open Agent Hub session live. The workbench calls this for each
 * extension-provided chat session; it acts only on harness sessions. Their
 * history comes from the hub, and changes written by any client are fired as
 * `onDidChangeHistory`, which the workbench's session restorer applies in place
 * (it holds them back while a request runs in this window, and skips turns this
 * window sent itself: they carry the same request id).
 * @param {any} session the workbench's contributed chat session
 * @param {new () => { event: Function, fire: (value: any) => void, dispose: () => void }} Emitter
 * @param {{ fetch: typeof fetch, location: { origin: string }, setInterval: Function, clearInterval: Function }} [env]
 * @param {Function} [restoreTools]
 */
export function installHarnessLive(
  session,
  Emitter,
  env = globalThis,
  restoreTools = (_, turn, note) => [
    {
      kind: "markdownContent",
      content: { value: turn.response + note, isTrusted: false },
    },
  ],
) {
  const type = "vistta-harness";
  const resource = session.sessionResource;
  const id =
    resource?.scheme === type ? String(resource.path).replace(/^\//, "") : "";
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  )
    return;
  const changed = new Emitter();
  session.onDidChangeHistory = changed.event;
  let version;
  let busy = false;
  let disposed = false;
  const note = (turn) =>
    turn.status === "running"
      ? "\n\n*Replying…*"
      : turn.status === "failed" || turn.status === "interrupted"
        ? `\n\n*Reply ${turn.status}${turn.error ? ": " + turn.error : ""}.*`
        : turn.status === "cancelled"
          ? "\n\n*Cancelled.*"
          : "";
  const toHistory = (data) =>
    data.turns.flatMap((turn) => [
      {
        type: "request",
        prompt: turn.prompt,
        participant: type,
        id: turn.id,
        ...(turn.agent
          ? {
              modeInstructions: {
                name: turn.agent,
                content: "",
                toolReferences: [],
                isBuiltin: false,
              },
            }
          : {}),
      },
      {
        type: "response",
        participant: type,
        parts: restoreTools(id, turn, note(turn)),
      },
    ]);
  const read = async () => {
    const response = await env.fetch(
      new URL(`/api/harness/sessions/${id}`, env.location.origin).toString(),
      {
        cache: "no-store",
        credentials: "same-origin",
      },
    );
    return response.ok ? response.json() : undefined;
  };
  session.vchHarnessInit = async () => {
    try {
      const data = await read();
      if (!data || disposed) return;
      version = data.version;
      session.title = data.title;
      session.history.length = 0;
      session.history.push(...toHistory(data));
    } catch {
      /* keep the extension's history */
    }
  };
  const timer = env.setInterval(async () => {
    if (busy || disposed || !session._isInitialized) return;
    busy = true;
    try {
      const data = await read();
      if (data && !disposed && data.version !== version) {
        version = data.version;
        changed.fire(toHistory(data));
      }
    } catch {
      /* the hub is restarting or unreachable; try again */
    } finally {
      busy = false;
    }
  }, 1000);
  session.onWillDispose(() => {
    disposed = true;
    env.clearInterval(timer);
    changed.dispose();
  });
}

/**
 * Waits for a tool confirmation in the window that runs an Agent Hub turn, and lets any
 * other client answer it: the pending approval goes to the hub, and an answer found there is
 * applied as if the user clicked Allow or Skip here. The workbench's tool service calls this
 * instead of waiting for the confirmation directly; it changes nothing for other sessions.
 * @param {any} dto the tool invocation (its `context.sessionResource` names the chat session)
 * @param {string} turnId the originating request ID
 * @param {any} invocation the chat's tool invocation that waits for confirmation
 * @param {{ awaitConfirmation: Function, confirmWith: Function, executionConfirmedOrDenied: Function }} tools
 * @param {any} token
 * @param {{ fetch: typeof fetch, location: { origin: string }, setTimeout: Function, atob: typeof atob }} [env]
 */
export async function awaitHarnessApproval(
  dto,
  turnId,
  invocation,
  tools,
  token,
  env = globalThis,
) {
  const waiting = tools.awaitConfirmation(invocation, token);
  const resource = dto?.context?.sessionResource;
  // Harness sessions keep approvals with their turns; Local sessions in the hub's live state.
  const harness = resource?.scheme === "vistta-harness";
  let id = harness ? String(resource.path).replace(/^\//, "") : "";
  if (
    resource?.scheme === "vscode-chat-session" &&
    resource.authority === "local"
  )
    try {
      const b64 = String(resource.path)
        .replace(/^\//, "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      id = env.atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    } catch {
      /* not a local session id */
    }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      id,
    ) ||
    tools.executionConfirmedOrDenied(invocation)
  )
    return waiting;
  const text = (value) =>
    typeof value === "string"
      ? value
      : typeof value?.value === "string"
        ? value.value
        : "";
  const readPrompt = () => {
    const state = invocation.state.get();
    const data = invocation.toolSpecificData;
    const messages = state.confirmationMessages;
    if (
      tools.executionConfirmedOrDenied(invocation) ||
      messages?.customOptions?.length ||
      invocation.presentation === "hidden" ||
      messages?.disclaimer ||
      messages?.approvalReason
    )
      return;
    const title = text(messages?.title);
    if (!title || title.length > 500) return;
    // A plain Allow/Skip confirmation (e.g. reading outside the workspace); other tool-specific cards stay local.
    if (!data) {
      const message = text(messages.message).slice(0, 10_000);
      return {
        display: { title, message, turnId, toolCallId: invocation.toolCallId },
        fingerprint: JSON.stringify([title, message, state.parameters]),
      };
    }
    if (
      data.kind !== "terminal" ||
      !data.commandLine ||
      data.presentationOverrides ||
      data.requestUnsandboxedExecution ||
      data.requestAllowNetwork ||
      data.missingSandboxDependencies?.length ||
      data.sandboxRemediations?.length
    )
      return;
    const prefix = data.confirmation?.cdPrefix ?? "";
    const edited = data.commandLine.userEdited;
    const command =
      (edited?.startsWith(prefix) ? edited.slice(prefix.length) : edited) ??
      data.confirmation?.commandLine ??
      (data.commandLine.toolEdited ?? data.commandLine.original)?.trimStart();
    if (!command || command.length > 10_000) return;
    return {
      display: {
        title,
        command,
        language: text(data.language),
        message: text(messages.message).slice(0, 10_000),
        turnId,
        toolCallId: invocation.toolCallId,
      },
      fingerprint: JSON.stringify([
        title,
        command,
        prefix,
        data.commandLine,
        state.parameters,
        dto.context.workingDirectory,
      ]),
    };
  };
  const base = new URL(
    harness
      ? `/api/harness/sessions/${id}/approvals`
      : `/api/chat/live/${id}/approvals`,
    env.location.origin,
  ).toString();
  /** @type {RequestInit} */
  const write = {
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-vch-request": "1" },
  };
  let url;
  let fingerprint;
  let settled = false;
  const clear = async (target) => {
    const response = await env.fetch(target, { ...write, method: "DELETE" });
    if (!response.ok && response.status !== 404)
      throw new Error(`HTTP ${response.status}`);
  };
  void (async () => {
    while (!settled) {
      try {
        const prompt = readPrompt();
        if (prompt?.fingerprint !== fingerprint || (prompt && !url)) {
          if (url) await clear(url);
          url = undefined;
          fingerprint = prompt?.fingerprint;
          if (!settled && prompt) {
            const response = await env.fetch(base, {
              ...write,
              method: "POST",
              body: JSON.stringify(prompt.display),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            url = `${base}/${(await response.json()).id}`;
            if (settled) await clear(url);
          }
        } else if (url) {
          const response = await env.fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
          });
          if (response.status === 404) url = undefined;
          else {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const { decision } = await response.json();
            if (!settled && readPrompt()?.fingerprint === fingerprint) {
              if (decision === "accept")
                tools.confirmWith(invocation, { type: 4 });
              else if (decision === "skip")
                tools.confirmWith(invocation, { type: 5, source: "user" });
            }
          }
        }
      } catch (error) {
        console.warn("Code Hub could not sync the tool confirmation:", error);
      }
      if (!settled)
        await new Promise((resolve) => env.setTimeout(resolve, 750));
    }
  })();
  try {
    return await waiting;
  } finally {
    settled = true;
    if (url)
      void clear(url).catch((error) =>
        console.warn("Code Hub could not clear the tool confirmation:", error),
      );
  }
}

/**
 * Copies display-only tool parts from the originating request. Text still comes from the harness writer.
 * @param {any} request
 * @param {any} tool
 * @param {{fetch: typeof fetch, location: {origin: string}, setInterval: Function, clearInterval: Function}} [env]
 */
export function mirrorHarnessTools(request, tool, env = globalThis) {
  const resource = request.session.sessionResource;
  if (
    resource.scheme !== "vistta-harness" ||
    tool.kind !== "toolInvocation" ||
    request.vchToolMirror
  )
    return;
  request.vchToolMirror = true;
  const url = `/api/harness/sessions${resource.path}/turns/${encodeURIComponent(request.id)}/tools`;
  const text = (value) =>
    typeof value === "string"
      ? value
      : typeof value?.value === "string"
        ? value.value
        : "";
  let last;
  let busy = false;
  const timer = env.setInterval(async () => {
    if (busy) return;
    busy = true;
    const complete = request.response?.isComplete;
    try {
      let offset = 0;
      const tools = [];
      for (const item of request.response?.entireResponse.value ?? []) {
        if (item.kind === "markdownContent")
          offset += item.content.value.length;
        if (item.kind !== "toolInvocation" || item.presentation === "hidden")
          continue;
        const part = item.toJSON();
        if (
          item.presentation === "hiddenAfterComplete" &&
          part.summary?.kind !== "incomplete"
        )
          continue;
        const data = part.toolSpecificData;
        tools.push({
          offset,
          part: {
            kind: "toolInvocationSerialized",
            toolId: part.toolId,
            toolCallId: part.toolCallId,
            invocationMessage: text(part.invocationMessage),
            pastTenseMessage: text(part.pastTenseMessage) || undefined,
            isConfirmed: part.isConfirmed?.type,
            isComplete: part.summary?.kind !== "incomplete",
            resultError: Boolean(part.resultError),
            command:
              data?.kind === "terminal"
                ? (data.commandLine?.userEdited ??
                  data.commandLine?.toolEdited ??
                  data.commandLine?.original)
                : undefined,
            language: data?.kind === "terminal" ? data.language : undefined,
          },
        });
      }
      const body = JSON.stringify({ tools });
      if (body !== last) {
        const response = await env.fetch(new URL(url, env.location.origin), {
          method: "POST",
          headers: { "content-type": "application/json", "x-vch-request": "1" },
          body,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        last = body;
      }
    } catch (error) {
      console.warn("Code Hub could not sync tool rows:", error);
    } finally {
      busy = false;
      if (complete) env.clearInterval(timer);
    }
  }, 750);
}

/**
 * Shares a question card (`vscode_askQuestions`) of a running harness turn, so any client can answer it.
 * An answer from the hub reaches the waiting tool as an external answer, like an answer typed here.
 * @param {any} chat the chat service
 * @param {any} request
 * @param {any} carousel
 * @param {{fetch: typeof fetch, location: {origin: string}, setTimeout: Function, atob: typeof atob}} [env]
 */
export function shareHarnessQuestions(
  chat,
  request,
  carousel,
  env = globalThis,
) {
  const resource = request.session?.sessionResource;
  const harness = resource?.scheme === "vistta-harness";
  let id = harness ? String(resource.path).replace(/^\//, "") : "";
  if (
    resource?.scheme === "vscode-chat-session" &&
    resource.authority === "local"
  )
    try {
      const b64 = String(resource.path)
        .replace(/^\//, "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      id = env.atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    } catch {
      /* not a local session id */
    }
  if (
    carousel?.kind !== "questionCarousel" ||
    carousel.isUsed ||
    typeof carousel.resolveId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  )
    return;
  const text = (value) =>
    typeof value === "string"
      ? value
      : typeof value?.value === "string"
        ? value.value
        : "";
  const questions = (carousel.questions ?? []).map((question) => ({
    id: question.id,
    type: question.type,
    title: text(question.title),
    message: text(question.message) || undefined,
    detailedMessage: text(question.detailedMessage)
      ? { value: text(question.detailedMessage), isTrusted: false }
      : undefined,
    required: question.required,
    defaultValue: question.defaultValue,
    allowFreeformInput: question.allowFreeformInput,
    options: question.options?.map((option) => ({
      id: option.id,
      label: text(option.label),
      value: option.value,
    })),
  }));
  const body = JSON.stringify({
    turnId: request.id,
    toolCallId: carousel.resolveId,
    questions,
    title: (text(carousel.message) || questions[0]?.title || "Questions").slice(
      0,
      500,
    ),
    message: text(carousel.message).slice(0, 10_000) || undefined,
  });
  const base = new URL(
    harness
      ? `/api/harness/sessions/${id}/approvals`
      : `/api/chat/live/${id}/approvals`,
    env.location.origin,
  ).toString();
  /** @type {RequestInit} */
  const write = {
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-vch-request": "1" },
  };
  let url;
  let settled = false;
  void Promise.resolve(carousel.completion?.p).then(() => {
    settled = true;
    if (url)
      void env
        .fetch(url, { ...write, method: "DELETE" })
        .catch(() => undefined);
  });
  void (async () => {
    while (!settled && !carousel.isUsed) {
      try {
        if (!url) {
          const response = await env.fetch(base, {
            ...write,
            method: "POST",
            body,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          url = `${base}/${(await response.json()).id}`;
          if (settled)
            void env
              .fetch(url, { ...write, method: "DELETE" })
              .catch(() => undefined);
        } else {
          const response = await env.fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
          });
          if (response.status === 404) url = undefined;
          else {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const { decision, answers } = await response.json();
            if (decision && !carousel.isUsed) {
              const value = decision === "accept" ? (answers ?? {}) : undefined;
              chat.notifyQuestionCarouselAnswer?.(
                request.id,
                carousel.resolveId,
                value,
              );
              if (!carousel.isUsed) carousel.dismiss(value);
            }
          }
        }
      } catch (error) {
        console.warn("Code Hub could not sync the questions:", error);
      }
      if (!settled)
        await new Promise((resolve) => env.setTimeout(resolve, 750));
    }
  })();
}

/**
 * Restores display-only tool rows and a native terminal card whose answer goes back to the originating request.
 * @param {string} id
 * @param {any} turn
 * @param {string} note
 */
export function restoreHarnessTools(id, turn, note) {
  const parts = [];
  const markdown = (value) => {
    if (value)
      parts.push({
        kind: "markdownContent",
        content: { value, isTrusted: false },
      });
  };
  const approval = turn.status === "running" ? turn.approval : undefined;
  const terminal = (command, language) => ({
    kind: "terminal",
    commandLine: { original: command },
    language,
    editable: false,
  });
  let offset = 0;
  for (const { offset: at, part } of turn.tools ?? []) {
    markdown(turn.response.slice(offset, at));
    offset = Math.max(offset, at);
    const {
      toolCallId,
      toolId,
      invocationMessage,
      pastTenseMessage,
      isConfirmed,
      isComplete,
      command,
      language,
      resultError,
    } = part;
    const matchesApproval = approval && toolCallId === approval.toolCallId;
    const pending = turn.status === "running" && isComplete === false;
    if (matchesApproval && !approval.decision && !approval.questions) {
      parts.push({
        kind: "vchApproval",
        approvals: `/api/harness/sessions/${id}/approvals`,
        toolId,
        toolCallId,
        invocationMessage,
        approval,
      });
    } else {
      parts.push({
        kind: "toolInvocationSerialized",
        toolCallId,
        toolId,
        invocationMessage,
        pastTenseMessage: pending ? undefined : pastTenseMessage,
        isComplete: !pending,
        isConfirmed: {
          type:
            isConfirmed ??
            (matchesApproval && approval.decision === "skip" ? 5 : 1),
        },
        resultError,
        toolSpecificData:
          typeof command === "string" ? terminal(command, language) : undefined,
      });
      if (matchesApproval && !approval.decision)
        parts.push({
          kind: "vchQuestions",
          approvals: `/api/harness/sessions/${id}/approvals`,
          approval,
        });
    }
  }
  // A running tool row shows the progress itself; text after it would fold it into the step group.
  const last = parts.at(-1);
  const busy =
    turn.response.length === offset &&
    last?.kind === "toolInvocationSerialized" &&
    !last.isComplete;
  markdown(
    turn.response.slice(offset) +
      ((approval && !approval.decision) || busy ? "" : note),
  );
  return parts;
}

/**
 * @param {any} part @param {any} Tool @param {{fetch: typeof fetch, location: {origin: string}}} [env]
 * @param {any} [Carousel] the workbench's question card class
 */
export function reviveHarnessApproval(
  part,
  Tool,
  env = globalThis,
  Carousel = undefined,
) {
  if (part.kind === "vchQuestions") {
    const { approvals, approval } = part;
    if (!Carousel)
      return {
        kind: "markdownContent",
        content: {
          value: "*Answer the questions in the window that runs this reply.*",
          isTrusted: false,
        },
      };
    // No resolveId: the card belongs to this transcript only; its answer goes to the hub.
    const card = new Carousel(
      approval.questions,
      true,
      undefined,
      undefined,
      false,
      approval.message
        ? { value: approval.message, isTrusted: false }
        : undefined,
    );
    // Mirrored replies show as complete here; the patched widget keeps a remote card answerable anyway.
    card.vchRemote = true;
    const completion = /** @type {Promise<{ answers?: Record<string, unknown> } | undefined>} */ (card.completion.p);
    void completion.then(async ({ answers } = {}) => {
      try {
        const response = await env.fetch(
          new URL(`${approvals}/${approval.id}`, env.location.origin),
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-vch-request": "1",
            },
            body: JSON.stringify(
              answers ? { decision: "accept", answers } : { decision: "skip" },
            ),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch (error) {
        console.warn("Code Hub could not send the answers:", error);
      }
    });
    return card;
  }
  if (part.kind !== "vchApproval") return part;
  const { approvals, toolId, toolCallId, invocationMessage, approval } = part;
  const tool = new Tool(
    {
      invocationMessage,
      confirmationMessages: {
        title: approval.title,
        message: { value: approval.message ?? "", isTrusted: false },
      },
      toolSpecificData:
        typeof approval.command === "string"
          ? {
              kind: "terminal",
              commandLine: { original: approval.command },
              language: approval.language,
              editable: false,
            }
          : undefined,
    },
    {
      id: toolId,
      displayName: invocationMessage,
      source: { type: "internal", label: "Agent Hub" },
    },
    toolCallId,
    undefined,
    {},
  );
  tool.vchApprovalId = approval.id;
  let submitting = false;
  tool.state.get().confirm = async (reason) => {
    if (
      submitting ||
      (reason.type !== 4 && reason.type !== 5) ||
      reason.selectedButton
    )
      return;
    submitting = true;
    try {
      const response = await env.fetch(
        new URL(`${approvals}/${approval.id}`, env.location.origin),
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-vch-request": "1" },
          body: JSON.stringify({
            decision: reason.type === 4 ? "accept" : "skip",
          }),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      console.warn("Code Hub could not send the tool decision:", error);
      submitting = false;
    }
  };
  return tool;
}

/**
 * Loads one request of a Local session log. The stock loader shows a reply still streaming as cancelled.
 * If the hub's live state says another window is running it, it is shown as running instead,
 * with that window's pending approval or question card answerable here.
 * Returns the response's model state.
 * @param {any} model the chat model being restored
 * @param {any} data the serialized request (its `response` parts are adjusted in place)
 * @param {{ value: number }} state the serialized model state
 * @param {any} Tool @param {any} Carousel the workbench's tool invocation and question card classes
 * @param {Function} revive `reviveHarnessApproval`
 * @param {any} [env]
 */
export function adoptLiveResponse(
  model,
  data,
  state,
  Tool,
  Carousel,
  revive,
  env = globalThis,
) {
  const running = state.value === 0 || state.value === 4;
  const resource = model.sessionResource;
  let id = "";
  if (
    resource?.scheme === "vscode-chat-session" &&
    resource.authority === "local"
  )
    try {
      const b64 = String(resource.path)
        .replace(/^\//, "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      id = env.atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    } catch {
      /* not a local session id */
    }
  const live = id ? env.__vchChatLive?.get(id) : undefined;
  const used = (part) => {
    if (
      part &&
      typeof part === "object" &&
      (part.kind === "questionCarousel" || part.kind === "planReview")
    )
      part.isUsed = true;
    return part;
  };
  if (!running || !live?.requestId || live.requestId !== data.requestId) {
    for (const part of data.response ?? []) used(part);
    return running ? { value: 2, completedAt: Date.now() } : state;
  }
  const text = (value) =>
    typeof value === "string"
      ? value
      : typeof value?.value === "string"
        ? value.value
        : "";
  const approval =
    live.approval && !live.approval.decision ? live.approval : undefined;
  const approvals = `/api/chat/live/${id}/approvals`;
  data.response = (data.response ?? []).map((part) => {
    if (!part || typeof part !== "object") return part;
    if (part.kind === "toolInvocationSerialized") {
      if (
        approval &&
        !approval.questions &&
        part.toolCallId === approval.toolCallId
      )
        return revive(
          {
            kind: "vchApproval",
            approvals,
            toolId: part.toolId,
            toolCallId: part.toolCallId,
            invocationMessage: text(part.invocationMessage),
            approval,
          },
          Tool,
          env,
          Carousel,
        );
      // A tool still waiting or running is saved as complete; show it in progress.
      return part.summary?.kind === "incomplete"
        ? { ...part, isComplete: false, pastTenseMessage: undefined }
        : part;
    }
    if (
      part.kind === "questionCarousel" &&
      !part.isUsed &&
      approval?.questions &&
      part.resolveId === approval.toolCallId
    )
      return revive(
        { kind: "vchQuestions", approvals, approval },
        Tool,
        env,
        Carousel,
      );
    return used(part);
  });
  data.response.push({
    kind: "markdownContent",
    content: { value: "\n\n*Replying on another device…*", isTrusted: false },
  });
  return { value: 1, completedAt: Date.now() };
}

/**
 * Keeps already-loaded chat models in sync with logs written by other clients.
 * The workbench calls this with its ChatService; tests can provide the same
 * small internal surface. No external module or browser-only class is needed.
 * Local sessions also share their live state through the hub (`/api/chat/live`): the window that
 * runs a reply reports it, and other windows show it as running and do not send into it.
 * @param {any} service
 * @param {{
 *   setInterval: (callback: () => void, delay: number) => number,
 *   clearInterval: (handle: number) => void,
 *   setTimeout: (callback: () => void, delay: number) => number,
 *   clearTimeout: (handle: number) => void,
 * }} [timers]
 * @param {any} [env] `fetch`, `location`, `atob` and the shared `__vchChatLive` cache; without `location`, no live state
 */
export function installLiveChat(
  service,
  timers = globalThis,
  env = globalThis,
) {
  const store = service._chatSessionStore;
  const files = store.fileService;
  const state = { pending: new Map(), running: new Set(), again: new Set() };
  const key = (model) => model.sessionResource.toString();
  // Local sessions this window runs: it reports them to the hub every 10 seconds, until they end.
  const beats = new Map();
  /** @type {Set<string>} request IDs this window ran */
  const ran = new Set();
  // `requestInProgress` is false while a reply waits for a confirmation; `hasActiveRequest` is not.
  const active = (model) =>
    !!(model.hasActiveRequest?.get() ?? model.requestInProgress.get());
  const usable = (model) =>
    service._sessionModels.get(model.sessionResource) === model &&
    !active(model) &&
    !beats.has(localId(model.sessionResource)) &&
    !model.getPendingRequests().length;
  /** @type {Map<string, { requestId?: string, approval?: any, version: number }>} session id → hub live state */
  const live = (env.__vchChatLive ??= new Map());
  const origin = env.location?.origin;
  const localId = (resource) => {
    if (
      !origin ||
      resource?.scheme !== "vscode-chat-session" ||
      resource.authority !== "local"
    )
      return;
    try {
      const b64 = String(resource.path)
        .replace(/^\//, "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      const id = env.atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        id,
      )
        ? id
        : undefined;
    } catch {
      return undefined;
    }
  };
  const hub = (path, body) =>
    env.fetch(
      new URL(`/api/chat/live/${path}`, origin),
      body === undefined
        ? { cache: "no-store", credentials: "same-origin" }
        : {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "content-type": "application/json",
              "x-vch-request": "1",
            },
            body: JSON.stringify(body),
          },
    );
  /** Reads the hub's live state; true when it differs from what this window last applied. */
  const readLive = async (model) => {
    const id = localId(model.sessionResource);
    if (!id) return false;
    try {
      const response = await hub(id);
      if (!response.ok) return false;
      const next = await response.json();
      const previous = live.get(id);
      live.set(id, next);
      // Changes for a reply this window ran are already in its model.
      if (ran.has(next.requestId ?? previous?.requestId)) return false;
      return previous ? previous.version !== next.version : !!next.requestId;
    } catch {
      return false;
    }
  };

  const refresh = async (model) => {
    try {
      if (!usable(model)) return;
      const id = store.getIndexKey(model.sessionResource);
      const location = store.getStorageLocation(id);
      if (!location.log) return;
      const liveChanged = await readLive(model);
      const before = await files.stat(location.log);
      const current = await store.vchOwns(location.log);
      if ((current && !liveChanged) || !usable(model)) return;
      const data = await store.readSession(id);
      const after = await files.stat(location.log);
      if (!usable(model)) return;
      if (before.etag !== after.etag) {
        state.again.add(key(model));
        return;
      }
      store.vchStamp(location.log, after);
      if (data) {
        const previous = model._requests;
        model.dataSerializer = data.serializer;
        model._requests = data.value.requests.map((request) =>
          model._deserializeRequest(request),
        );
        if (model.customTitle !== data.value.customTitle)
          model.setCustomTitle(data.value.customTitle);
        model._onDidChange.fire({ kind: "initialize", model });
        for (const request of previous) request.response?.dispose();
        // Loading marks a reply another client is still streaming as cancelled. That is a view of
        // the log, not a local change: never write it back over the streaming client's session.
        data.serializer?.createInitial?.(model);
      }
    } catch (error) {
      service.logService.debug(
        "Vistta Code Hub: live chat refresh failed",
        error,
      );
    }
  };

  const schedule = (model) => {
    const id = key(model);
    if (state.running.has(id)) return void state.again.add(id);
    if (state.pending.has(id)) return;
    const timer = timers.setTimeout(async () => {
      if (state.pending.get(id) !== timer) return;
      state.pending.delete(id);
      state.running.add(id);
      try {
        await refresh(model);
      } finally {
        state.running.delete(id);
      }
      if (state.again.delete(id)) schedule(model);
    }, 150);
    state.pending.set(id, timer);
  };

  service._register(
    service.onDidDisposeSession(({ sessionResources }) => {
      for (const resource of sessionResources) {
        const id = resource.toString();
        const timer = state.pending.get(id);
        if (timer !== undefined) timers.clearTimeout(timer);
        state.pending.delete(id);
        state.again.delete(id);
      }
    }),
  );
  // The stock service saves sessions only on the periodic storage flush (about a minute) or at
  // shutdown. Save a session as soon as a request starts or finishes, and every second while its
  // reply changes, so other clients see the reply grow.
  const saved = new WeakMap();
  const save = (model) => {
    const running = active(model);
    const response = running
      ? model.getRequests?.().at(-1)?.response
      : undefined;
    const progress = response
      ? `|${response.response?.value?.length ?? 0}|${String(response.response ?? "").length}|${!!response.isPendingConfirmation?.get?.()}`
      : "";
    const signature = `${model.getRequests?.().length ?? 0}|${running}${progress}`;
    const last = saved.get(model);
    saved.set(model, signature);
    if (
      last === undefined ||
      last === signature ||
      service._saveModelsEnabled === false
    )
      return;
    if (service.shouldStoreSession && !service.shouldStoreSession(model))
      return;
    store
      .storeSessions?.([model])
      ?.catch?.((error) =>
        service.logService.debug("Vistta Code Hub: chat save failed", error),
      );
  };
  const heartbeat = (model) => {
    const id = localId(model.sessionResource);
    if (!id) return;
    const request = active(model)
      ? model.getRequests?.().at(-1)?.id
      : undefined;
    const last = beats.get(id);
    if (request) {
      if (last?.requestId === request && Date.now() - last.at < 10_000) return;
      beats.set(id, { requestId: request, at: Date.now() });
      ran.add(request);
      void hub(`${id}/heartbeat`, { requestId: request }).catch(
        () => undefined,
      );
    } else if (last) {
      beats.delete(id);
      void hub(`${id}/end`, { requestId: last.requestId }).catch(
        () => undefined,
      );
    }
  };
  // A reply running in another window is shown read-only here; sending into it would fork the session log.
  const send = service.sendRequest;
  if (typeof send === "function")
    service.sendRequest = function (resource, ...rest) {
      const id = localId(resource);
      const model = id && service._sessionModels.get(resource);
      if (model && live.get(id)?.requestId && !active(model)) {
        const reason =
          "A reply is running on another device. Send your message when it finishes.";
        void service.commandService
          ?.executeCommand("codeHub.notify", reason)
          .catch(() => undefined);
        return Promise.resolve({ kind: "rejected", reason });
      }
      return send.call(this, resource, ...rest);
    };
  const timer = timers.setInterval(() => {
    for (const model of service._sessionModels.values()) {
      save(model);
      heartbeat(model);
      schedule(model);
    }
  }, 1000);
  service._register({ dispose: () => timers.clearInterval(timer) });
}

function capture(source, pattern, label) {
  const match = pattern.exec(source);
  if (!match) throw new Error(`workbench anchor not found: ${label}`);
  if (pattern.exec(source.slice(match.index + match[0].length)))
    throw new Error(`workbench anchor is ambiguous: ${label}`);
  return match;
}

function replaceOnce(source, pattern, label, replacement) {
  const match = capture(source, pattern, label);
  return (
    source.slice(0, match.index) +
    replacement(match) +
    source.slice(match.index + match[0].length)
  );
}

/**
 * @param {string} source
 * @param {{ onSkip?: (label: string, error: Error) => void }} [options] optional
 *   chat-UI tweaks whose code is gone in this code-server version are skipped
 *   and reported here; the session-sharing patches always apply or throw.
 */
export function patchWorkbench(source, { onSkip } = {}) {
  capture(
    source,
    /async flushIndex\(\)\{let ([\w$]+)=this\.internalGetIndex\(\);try\{this\.storageService\.store\([\w$]+,\1,this\.getIndexStorageScope\(\),1\)/,
    "flushIndex",
  );
  const [, joinPath] = capture(
    source,
    /this\.storageRoot=[\w$]+\?([\w$]+)\(this\.userDataProfilesService\.defaultProfile\.globalStorageHome,"emptyWindowChatSessions"\)/,
    "storageRoot",
  );
  const [, buffer] = capture(
    source,
    /await this\.fileService\.writeFile\([\w$]+\.flat,([\w$]+)\.fromString\(/,
    "VSBuffer",
  );

  const methods =
    `vchIndexUri(){return ${joinPath}(this.storageRoot,${JSON.stringify(SHARED_INDEX_FILE)})}` +
    `async vchSync(){try{let u=this.vchIndexUri(),l=this.internalGetIndex(),x="",s={entries:{},deleted:{}};` +
    `try{x=(await this.fileService.readFile(u)).value.toString();let p=JSON.parse(x);p&&typeof p.entries=="object"&&(s={entries:p.entries||{},deleted:p.deleted||{}})}catch{}` +
    `let n=Date.now(),d=s.deleted,t=v=>v?.lastMessageDate??0,m={},o={};` +
    `for(let k of this.vchDeleted??[])d[k]=n;this.vchDeleted=void 0;` +
    `for(let k of new Set([...Object.keys(s.entries),...Object.keys(l.entries)])){let a=l.entries[k],b=s.entries[k],v=a?b&&t(b)>t(a)?b:a:b;` +
    `v&&!(d[k]>=t(v))&&(m[k]=v,v.isExternal||(o[k]=v))}` +
    `for(let k of Object.keys(d))n-d[k]>${TOMBSTONE_MS}&&delete d[k];l.entries=m;` +
    `let y=JSON.stringify({version:1,entries:o,deleted:d});y!==x&&await this.fileService.writeFile(u,${buffer}.fromString(y))}` +
    `catch(e){this.logService.warn("Vistta Code Hub: shared chat index sync failed",e)}}` +
    `async vchOwns(u){try{let s=await this.fileService.stat(u);return(this.vchStamps??=new Map).get(u.toString())===s.etag}catch{return!1}}` +
    `vchStamp(u,s){(this.vchStamps??=new Map).set(u.toString(),s?.etag)}`;

  const liveChat = `;(${installLiveChat.toString()})(this)`;
  let out = source;
  out = replaceOnce(
    out,
    /getChatStorageFolder\(\)\{return this\.storageRoot\}/,
    "getChatStorageFolder",
    ([all]) => methods + all,
  );
  out = replaceOnce(
    out,
    /async getIndex\(\)\{return this\.storeQueue\.queue\(async\(\)=>this\.internalGetIndex\(\)\.entries\)\}/,
    "getIndex",
    () =>
      "async getIndex(){return this.storeQueue.queue(async()=>(await this.vchSync(),this.internalGetIndex().entries))}",
  );
  out = replaceOnce(
    out,
    /async flushIndex\(\)\{/,
    "flushIndex",
    ([all]) => `${all}await this.vchSync();`,
  );
  out = replaceOnce(
    out,
    /async internalDeleteSession\(([\w$]+)\)\{/,
    "internalDeleteSession",
    ([all, id]) => `${all}(this.vchDeleted??=new Set).add(${id});`,
  );
  out = replaceOnce(
    out,
    /([\w$]+)\.byteLength>0&&await this\.fileService\.writeFile\(([\w$]+)\.log,\1,\{append:([\w$]+)==="append"\}\),([\w$]+)\.dataSerializer\.confirmWrite\(\)/,
    "session log write",
    ([, data, location, op, model]) =>
      `if(${op}==="append"&&${data}.byteLength>0&&!await this.vchOwns(${location}.log)){${model}.dataSerializer._clearPending();${data}=${model}.dataSerializer.createInitial(${model});${op}="replace"}` +
      `${data}.byteLength>0&&this.vchStamp(${location}.log,await this.fileService.writeFile(${location}.log,${data},{append:${op}==="append"})),${model}.dataSerializer.confirmWrite()`,
  );
  // The stock chat service loads a persisted session only once. Watch the shared logs and apply
  // remote writes to loaded models in place, without replacing the widget or the user's draft.
  out = replaceOnce(
    out,
    /this\.requestInProgressObs=([\w$]+)\(([\w$]+)=>\{let ([\w$]+)=this\._sessionModels\.observable\.read\(\2\)\.values\(\);return ([\w$]+)\.some\(\3,([\w$]+)=>\5\.requestInProgress\.read\(\2\)\)\}\)/,
    "live chat installation",
    ([all]) => all + liveChat,
  );
  // Same for a session opened from disk: what was loaded is the written state, so a reply another
  // client is still streaming (restored as cancelled) is not saved back as this client's change.
  out = replaceOnce(
    out,
    /return ([\w$]+)\?(this\._sessionModels\.acquireOrCreate\(\{initialData:\1,[^}]*\},[\w$]+\?\?"ChatService#acquireOrRestoreLocalSession"\)):void 0\}/,
    "restored session baseline",
    ([, data, acquire]) =>
      `return ${data}?(r=>(r?.object&&r.object.dataSerializer===${data}.serializer&&${data}.serializer?.createInitial?.(r.object),r))(${acquire}):void 0}`,
  );
  // `initialize` normally fires only when a view model is first created. When a remote snapshot
  // arrives later, the existing view must rebuild its items instead of retaining old response rows.
  const [, requestItem] = capture(
    out,
    /let [\w$]+=this\.instantiationService\.createInstance\(([\w$]+),[\w$]+\.request\)/,
    "live chat item classes",
  );
  out = replaceOnce(
    out,
    /else ([\w$]+)\.kind==="addResponse"\?this\.onAddResponse\(\1\.response\):\1\.kind==="removeRequest"&&this\.removeRequest\(\1\.requestId,\1\.responseId\);/,
    "live chat transcript reset",
    ([, event]) =>
      `else if(${event}.kind==="addResponse")this.onAddResponse(${event}.response);else if(${event}.kind==="removeRequest")this.removeRequest(${event}.requestId,${event}.responseId);else if(${event}.kind==="initialize"&&${event}.model){this._visibleItemsCache=void 0;for(let item of this._items)item.dispose?.();this._items.length=0;(d=>(d.clearAndDisposeAll??d.clear)?.call(d))(this._responseDisposables);for(let request of ${event}.model.getRequests()){this._items.push(this.instantiationService.createInstance(${requestItem},request)),request.response&&this.onAddResponse(request.response)}}`,
  );
  // UI state (chat session list, model choices, workspace state) goes to the server's storage
  // channel instead of each browser's IndexedDB, so every client sees the same state.
  // A `?vch=chat` window gets chat-only defaults and keeps its UI state in its own browser,
  // so its layout never reaches other windows; its sessions still sync through the shared index.
  const chatWindow = `new URLSearchParams(location.search).get("vch")===${JSON.stringify(CHAT_MARKER)}`;
  out = replaceOnce(
    out,
    /let ([\w$]+)=\{\.\.\.JSON\.parse\(([\w$]+)\),remoteAuthority:location\.host\}/,
    "web configuration",
    ([, config, settings]) =>
      `let ${config}={...JSON.parse(${settings}),remoteAuthority:location.host,remoteStorageEnabled:!(${chatWindow}),` +
      `additionalBuiltinExtensions:[...(JSON.parse(${settings}).additionalBuiltinExtensions||[]),{scheme:location.protocol.slice(0,-1),authority:location.host,path:${JSON.stringify(EXTENSION_PATH)}}],` +
      `...(${chatWindow}?{configurationDefaults:{...JSON.parse(${settings}).configurationDefaults,...${JSON.stringify(CHAT_LAYOUT_DEFAULTS)}}}:{})}`,
  );
  // Workspace storage IDs hash the folder URI, whose authority is the address the client used.
  // Hash it as the host's loopback address so LAN and local clients share storage and chat sessions.
  out = replaceOnce(
    out,
    /function ([\w$]+)\(([\w$]+)\)\{return ([\w$]+)\(\2\.toString\(\)\)\.toString\(16\)\}/,
    "workspace storage id",
    ([, name, uri, hashFn]) =>
      `function ${name}(${uri}){if(${uri}.scheme==="vscode-remote"&&${uri}.authority===location.host&&window.__vchLocalAuthority)${uri}=${uri}.with({authority:window.__vchLocalAuthority});return ${hashFn}(${uri}.toString()).toString(16)}`,
  );
  // --- optional chat-UI tweaks: VS Code rewrites this code often ------------ //
  /** @param {string} label @param {(current: string) => string} apply */
  const optional = (label, apply) => {
    try {
      out = apply(out);
    } catch (error) {
      onSkip?.(label, /** @type {Error} */ (error));
    }
  };
  // The SCM sparkle otherwise opens GitHub setup before calling the commit generator.
  optional("SCM commit generation setup", (current) =>
    replaceOnce(
      current,
      /if\(!await ([\w$]+)\.executeCommand\(([\w$]+),\{telemetrySource:"scm"\}\)\)return;let ([\w$]+)=([\w$]+)\.defaultChatAgent\?\.generateCommitMessageCommand;/,
      "SCM commit generation setup",
      ([, , , command, product]) =>
        `let ${command}=${product}.defaultChatAgent?.generateCommitMessageCommand;`,
    ),
  );
  // Own model providers (BYOK) are always allowed, so Manage Models never depends on a GitHub entitlement.
  optional("BYOK availability", (current) =>
    replaceOnce(
      current,
      /function ([\w$]+)\(([\w$]+)\)\{return \2\.clientByokEnabled\|\|\2\.hasByokModels\|\|/,
      "BYOK availability",
      ([all]) => all.replace("{return", "{return!0||"),
    ),
  );
  optional("model picker sign-in", (current) => {
    const icons = new Set(
      [
        ...current.matchAll(
          /\{item:[\w$]+\.manageModelsAction,kind:"action",label:[\w$]+\.manageModelsAction\.label,group:\{title:"",icon:([\w$]+)\.blank\}/g,
        ),
      ].map((match) => match[1]),
    );
    if (icons.size !== 1)
      throw new Error("workbench anchor not found: manage models icon");
    const [icon] = icons;
    return replaceOnce(
      current,
      /if\(([\w$]+)\)\{let [\w$]+=!!([\w$]+)\.actions\.onRequestSetup,/,
      "model picker sign-in",
      ([all, setup, picker]) =>
        `if(${setup}&&${picker}.manageModelsAction)return[{item:${picker}.manageModelsAction,kind:"action",label:${picker}.manageModelsAction.label,group:{title:"",icon:${icon}.gear},hideIcon:!1}];${all}`,
    );
  });
  // Deprecated providers (e.g. built-in Ollama) are replaced by bundled extensions.
  optional("deprecated model providers", (current) =>
    replaceOnce(
      current,
      /deprecation:([\w$]+)\.deprecation,when:\1\.when,/,
      "deprecated model providers",
      ([, vendor]) =>
        `deprecation:${vendor}.deprecation,when:${vendor}.deprecation?"false":${vendor}.when,`,
    ),
  );
  // Chat never needs GitHub setup: only disabled AI or an untrusted workspace stop a request.
  optional("chat setup requirement", (current) =>
    replaceOnce(
      current,
      /function ([\w$]+)\(([\w$]+)\)\{return!\2\.completed&&!\2\.hasByokModels\|\|\2\.disabled\|\|\2\.untrusted\|\|[^}]*\}/,
      "chat setup requirement",
      ([, name, arg]) =>
        `function ${name}(${arg}){return!!${arg}.disabled||!!${arg}.untrusted}`,
    ),
  );
  // The built-in chat extension provides the chat agents for own models, so a new profile must not disable it before setup.
  optional("chat extension enablement", (current) =>
    replaceOnce(
      current,
      /let ([\w$]+)=this\.chatEntitlementService\.context;if\(\1\)if\(\1\.value\.state\.completed\)/,
      "chat extension enablement",
      ([all, context]) =>
        all.replace(`if(${context}.value.state.completed)`, "if(!0)"),
    ),
  );
  optional("Agent Hub picker icon", (current) => {
    const next = replaceOnce(
      current,
      /_getSessionIcon\(([\w$]+)\)\{(?=let [\w$]+=[\w$]+\(\1\.type\);)/,
      "session picker icon",
      ([all, item]) =>
        `${all}if(${item}.type===${JSON.stringify(HARNESS_TYPE)})return;`,
    );
    return replaceOnce(
      next,
      /(,([\w$]+)=this\._getSessionIcon\(\{type:[\w$]+,label:[\w$]+,hoverDescription:"",commandId:""\}\),([\w$]+)=\[\];)(\3\.push\([^;]+\);)let ([\w$]+)=this\.pickerOptions\.compact\.get\(\);/,
      "session picker label",
      ([, declarations, icon, , renderIcon, compact]) =>
        `${declarations}if(${icon})${renderIcon}let ${compact}=!!${icon}&&this.pickerOptions.compact.get();`,
    );
  });
  optional("Agent Hub response author", (current) =>
    replaceOnce(
      current,
      /let ([\w$]+)=([\w$]+)\(([\w$]+)\.username,\3\.sessionResource,([\w$]+)\(\3\),this\.environmentService\.isSessionsWindow,([\w$]+)\);(?=[\w$]+\.username\.classList\.toggle\("hidden",\1\))/,
      "Agent Hub response author",
      ([, hidden, defaultHidden, item, isResponse, systemInitiated]) =>
        `let ${hidden}=(${isResponse}(${item})&&${item}.sessionResource?.scheme===${JSON.stringify(HARNESS_TYPE)})||` +
        `${defaultHidden}(${item}.username,${item}.sessionResource,${isResponse}(${item}),this.environmentService.isSessionsWindow,${systemInitiated});`,
    ),
  );
  // Agent Hub sessions stay live: their history comes from the hub and changes are pushed into open views.
  optional("live harness sessions", (current) => {
    const [, emitter] = capture(
      current,
      /this\._onWillDispose=new ([\w$]+);this\.onWillDispose=this\._onWillDispose\.event;this\._pendingProgressChunks=new Map;/,
      "harness session emitter",
    );
    const [, tool] = capture(
      current,
      /([\w$]+)=class [\w$]+\{constructor\([^)]*\)\{this\.toolCallId=[\w$]+;this\.kind="toolInvocation";/,
      "native tool invocation",
    );
    const [, carousel] = capture(
      current,
      /([\w$]+)=class\{constructor\([\w$,]*\)\{this\.questions=[\w$]+;this\.allowSkip=[\w$]+;/,
      "native question card",
    );
    let next = replaceOnce(
      current,
      /(this\.history=\[\],this\._proxy=[\w$]+,this\._providerHandle=[\w$]+,this\._logService=[\w$]+,this\._dialogService=[\w$]+)\}get options\(\)/,
      "harness session constructor",
      ([, body]) =>
        `${body};(${installHarnessLive.toString()})(this,${emitter},globalThis,${restoreHarnessTools.toString()})}get options()`,
    );
    next = replaceOnce(
      next,
      /this\._isInitialized=!0;let ([\w$]+)=([\w$]+)\.hasActiveResponseCallback/,
      "harness session history",
      ([all]) => `await this.vchHarnessInit?.();${all}`,
    );
    next = replaceOnce(
      next,
      /appendProgress\(([\w$]+),([\w$]+)\)\{(let [\w$]+=this\._sessionModels\.get\(\1\.session\.sessionResource\);if\(!\(\1 instanceof [\w$]+\)\)throw new [\w$]+\("Can only append progress to requests of type ChatRequestModel"\);[\w$]+\?\.acceptResponseProgress\(\1,\2\))\}/,
      "mirror native tool rows",
      ([, request, progress, body]) =>
        `appendProgress(${request},${progress}){${body};(${mirrorHarnessTools.toString()})(${request},${progress});` +
        `(${shareHarnessQuestions.toString()})(this,${request},${progress})}`,
    );
    next = replaceOnce(
      next,
      /\b([\w$]+)=this\.configurationService\.getValue\([\w$]+\.EnableAutoApprove\)===!0&&\(![\w$]+\|\|[\w$]+\.autoApproveRuleResolvable===!0\)/,
      "remote approval is once-only",
      ([all, flag]) =>
        `${flag}=!this.toolInvocation.vchApprovalId&&${all.slice(flag.length + 1)}`,
    );
    next = replaceOnce(
      next,
      /(\*_applyHistorySteps\([\w$,]+\)\{[^{}]{0,40}for\(let [\w$]+ of [\w$]+\)\{[^{}]*\{[^{}]*\}for\(let ([\w$]+) of [\w$]+\.parts\)yield,this\._lastRequest&&this\._model\.acceptResponseProgress\(this\._lastRequest,)\2\)/,
      "restore native terminal approval",
      ([, before, part]) =>
        `${before}this._model.sessionResource.scheme==="vistta-harness"?(${reviveHarnessApproval.toString()})(${part},${tool},globalThis,${carousel}):${part})`,
    );
    return replaceOnce(
      next,
      /(this\._chatService\.appendProgress\(([\w$]+),([\w$]+)\)[\s\S]{1,950}?if\([\w$]+\?\.confirmationMessages\?\.title\)\{!([\w$]+)\.executionConfirmedOrDenied\(\3\)&&![\w$]+&&this\.playAccessibilitySignal\(\[\3\],([\w$]+)\.context\?\.sessionResource\);let [\w$]+=await )\4\.awaitConfirmation\(\3,([\w$]+)\)/,
      "harness remote approval",
      ([, before, request, invocation, tools, dto, token]) =>
        `${before}(${awaitHarnessApproval.toString()})(${dto},${request}.id,${invocation},${tools},${token})`,
    );
  });
  // A Local reply another window is still running loads as running, not cancelled (hub live state).
  optional("live local replies", (current) => {
    const [, tool] = capture(
      current,
      /([\w$]+)=class [\w$]+\{constructor\([^)]*\)\{this\.toolCallId=[\w$]+;this\.kind="toolInvocation";/,
      "native tool invocation",
    );
    const [, carousel] = capture(
      current,
      /([\w$]+)=class\{constructor\([\w$,]*\)\{this\.questions=[\w$]+;this\.allowSkip=[\w$]+;/,
      "native question card",
    );
    return replaceOnce(
      current,
      /if\(\(([\w$]+)\.value===0\|\|\1\.value===4\)&&\(\1=\{value:2,completedAt:Date\.now\(\)\}\),([\w$]+)\.response\)for\(let ([\w$]+) of \2\.response\)[\w$]+\(\3,\{kind:!0\}\)&&\(\3\.kind==="questionCarousel"\|\|\3\.kind==="planReview"\)&&\(\3\.isUsed=!0\);/,
      "restored running reply",
      ([, state, data]) =>
        `${state}=(${adoptLiveResponse.toString()})(this,${data},${state},${tool},${carousel},${reviveHarnessApproval.toString()});`,
    );
  });
  // A question card mirrored from the window that runs a reply stays answerable in a transcript shown as complete.
  optional("remote question card", (current) =>
    replaceOnce(
      current,
      /let ([\w$]+)=!!this\._context&&[\w$]+\(this\._context\.element\)&&this\._context\.element\.isComplete;if\(([\w$]+)\.isUsed\|\|\1\)\{this\._isSkipped=!0,this\.domNode\.classList\.add\("chat-question-carousel-used"\)/,
      "remote question card",
      // @ts-ignore
      ([all, , card]) =>
        all.replace(`.isComplete;`, `.isComplete&&!${card}.vchRemote;`),
    ),
  );
  // "Continue In" offers only built-in agents; let an open conversation continue in the harness,
  // through the built-in path that opens a new session of that type with a summary of the conversation.
  optional("harness handoff", (current) => {
    let next = replaceOnce(
      current,
      /function ([\w$]+)\(([\w$]+)\)\{(switch\(\2\)\{case ([\w$]+)\.Local:return!1;case \4\.Background:case \4\.Cloud:case \4\.AgentHostCopilot:return!0;)/,
      "harness handoff target",
      ([, name, type, body]) =>
        `function ${name}(${type}){if(${type}===${JSON.stringify(HARNESS_TYPE)})return!0;${body}`,
    );
    next = replaceOnce(
      next,
      /if\(\(([\w$]+)\|\|([\w$]+)\(([\w$]+)\)\|\|!!([\w$]+)&&\2\(\4\)\)&&\4&&\4!==\3\)\{/,
      "harness handoff delegation",
      ([, flag, isHost, target, source]) =>
        `if((${flag}||${target}===${JSON.stringify(HARNESS_TYPE)}||${isHost}(${target})||!!${source}&&${isHost}(${source}))&&${source}&&${source}!==${target}){`,
    );
    return next;
  });
  // A harness request with no model choice (e.g. a handoff from another conversation) would fall back to a
  // Copilot-only default and fail; use the model of this window's last request, or the first usable model.
  optional("harness request model", (current) =>
    replaceOnce(
      current,
      /(\{sessionResource:([\w$]+)\.sessionResource,requestId:[\w$]+\.id,agentId:[\s\S]{0,700}?)userSelectedModelId:([\w$]+)\?\.userSelectedModelId,modelConfiguration:([\w$]+),userSelectedTools:\3\?\.userSelectedTools\?\.get\(\),modeInstructions:/,
      "harness request model",
      ([, before, model, options, config]) =>
        `${before}userSelectedModelId:${options}?.userSelectedModelId?(globalThis.__vchModel=${options}.userSelectedModelId):` +
        `${model}.sessionResource.scheme===${JSON.stringify(HARNESS_TYPE)}?(m=>m.find(i=>this.languageModelsService.lookupLanguageModel(i)?.targetChatSessionType===${JSON.stringify(HARNESS_TYPE)})??globalThis.__vchModel??m.find(i=>{let d=this.languageModelsService.lookupLanguageModel(i);return d&&d.isUserSelectable!==!1&&!d.targetChatSessionType}))(this.languageModelsService.getLanguageModelIds()):void 0,` +
        `modelConfiguration:${config},userSelectedTools:${options}?.userSelectedTools?.get(),modeInstructions:`,
    ),
  );
  optional("harness agent and tool selection", (current) => {
    let next = replaceOnce(
      current,
      /(get currentModeInfo\(\)\{let ([\w$]+)=this\._currentModeObservable\.get\(\),[\w$]+=\2\.isBuiltin\?this\.currentModeKind:"custom",([\w$]+)=\2\.modeInstructions\?\.get\(\);)(return\{kind:this\.currentModeKind,isBuiltin:\2\.isBuiltin,modeInstructions:)\3\?(\{uri:\2\.uri\?\.get\(\),name:\2\.name\.get\(\),content:\3\.content,toolReferences:this\.toolService\.toToolReferences\(\3\.toolReferences\),allowedSubagents:\2\.agents\?\.get\(\),metadata:)\3\.metadata/,
      "harness selected tool metadata",
      ([, before, mode, instructions, result, fields]) =>
        `${before}let vchHarness=this.getCurrentSessionType()==="vistta-harness",vchTools;` +
        `if(vchHarness){let ids=this.selectedToolsModel.userSelectedTools.get(),profile=${mode}.customTools?.get(),` +
        `allowed=profile&&new Set([...this.toolService.toToolAndToolSetEnablementMap(profile,this.selectedLanguageModel.get()?.metadata)]` +
        `.filter(([k,on])=>on&&this.toolService.getTool(k.id)?.id===k.id).map(([k])=>k.id));` +
        `vchTools=Object.keys(ids).filter(k=>ids[k]===true&&(!allowed||allowed.has(k)));${instructions}??={content:"",toolReferences:[]}}` +
        `${result}${instructions}?${fields}vchHarness?{...${instructions}.metadata,vchSelectedTools:vchTools}:${instructions}.metadata`,
    );
    next = replaceOnce(
      next,
      /(id:[\w$]+\.ID,title:[\s\S]{1,250}?when:([\w$]+)\.and\(([\w$]+)\.chatModeKind\.isEqualTo\("agent"\),)\3\.lockedToCodingAgent\.negate\(\)(\),id:[\w$]+\.ChatInput,group:"navigation",order:100)/,
      "harness tool picker visibility",
      ([, before, expr, keys, after]) =>
        `${before}${expr}.or(${keys}.lockedToCodingAgent.negate(),${keys}.agentSessionType.isEqualTo("vistta-harness"))${after}`,
    );
    next = replaceOnce(
      next,
      /(\{entriesScope:([\w$]+),entriesMap:[\w$]+\}=([\w$]+)\.input\.selectedToolsModel;)switch\(\2\)([\s\S]{0,800}?&&\3\.input\.selectedToolsModel\.set\([\w$]+,)!1\)/,
      "harness tool picker session scope",
      ([, before, scope, widget, tail]) =>
        `${before}let vchHarness=${widget}.input.getCurrentSessionType()==="vistta-harness";switch(vchHarness?1:${scope})${tail}vchHarness)`,
    );
    return replaceOnce(
      next,
      /(switchModelByQualifiedName\(([\w$]+)\)\{let [\w$]+=this\.getModels\(\);for\(let ([\w$]+) of \2\)\{let [\w$]+=[\w$]+\.find\(([\w$]+)=>)([\w$]+)\.matchesQualifiedName\(\3,\4\.metadata\)\)/,
      "harness agent model preference",
      ([, before, , qualified, entry, model]) =>
        `${before}${model}.matchesQualifiedName(${qualified},${entry}.metadata)||(${entry}.metadata.vendor==="vistta-harness"&&` +
        `${model}.matchesQualifiedName(${qualified},{...${entry}.metadata,vendor:${entry}.metadata.id.split("/")[0]})))`,
    );
  });
  // The Permissions picker (Default / Assisted / Allow all) is hidden in sessions locked to an agent; harness
  // tool confirmations run in this workbench, which reads the level from the request, so it applies as-is.
  optional("harness permission picker", (current) =>
    replaceOnce(
      current,
      /(this\.ID="workbench\.action\.chat\.openPermissionPicker"\}[\s\S]{0,600}?([\w$]+)\.or\(([\w$]+)\.lockedToCodingAgent\.negate\(\),\3\.lockedCodingAgentId\.isEqualTo\([\w$.]+\))\)/,
      "harness permission picker visibility",
      ([, before, , keys]) =>
        `${before},${keys}.agentSessionType.isEqualTo(${JSON.stringify(HARNESS_TYPE)}))`,
    ),
  );
  return out;
}

/**
 * Serves the patched workbench, re-patching when the runtime file changes.
 * @param {string} runtimeDirectory
 * @param {string} localAuthority loopback `host:port` every client hashes storage as
 * @param {import("../core/logger.js").Logger} logger
 */
export function createWorkbenchLoader(
  runtimeDirectory,
  localAuthority,
  logger,
) {
  let cached;
  return () => {
    const file = path.join(runtimeDirectory, WORKBENCH_FILE);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    const stamp = `${stat.size}:${stat.mtimeMs}:${localAuthority}`;
    if (cached?.stamp === stamp) return cached;
    const source = fs.readFileSync(file, "utf8");
    let body = source;
    let patched = false;
    try {
      const skipped = [];
      body = `window.__vchLocalAuthority=${JSON.stringify(localAuthority)};\n${patchWorkbench(
        source,
        {
          onSkip: (label) => skipped.push(label),
        },
      )}`;
      patched = true;
      logger.info("app", "IDE workbench patched: shared chat sessions");
      if (skipped.length)
        logger.warn(
          "app",
          `Chat UI tweaks not available in this code-server version: ${skipped.join(", ")}`,
        );
    } catch (error) {
      logger.error(
        "app",
        `Shared chat sessions unavailable for this code-server version (${error.message}); serving the stock workbench`,
      );
    }
    const buffer = Buffer.from(body);
    cached = {
      stamp,
      body: buffer,
      etag: `"${createHash("sha256").update(buffer).digest("base64url")}"`,
      patched,
    };
    return cached;
  };
}
