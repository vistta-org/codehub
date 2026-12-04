// Agent Hub chat (experimental): runs in the IDE's Node extension host on the host computer, the same
// host as the model providers (Copilot, BYOK, Ollama…), since `vscode.lm` only reaches models of its own host.
// @ts-ignore - VS Code supplies this module to the extension host at runtime.
const vscode = require("vscode");

const TYPE = "vistta-harness";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTRUCTIONS =
  "You are Agent Hub, a coding agent inside the user's Vistta Code Hub IDE. " +
  "Use the available tools to read, search and change the workspace when the task needs it. " +
  "Answer concisely in Markdown.";
const MAX_ROUNDS = 30;
const MAX_TOOLS = 128;

exports.activate = (context) => {
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration("codeHub.experimentalHarness")) return;
      const choice = await vscode.window.showInformationMessage(
        "Reload the window to apply the Agent Hub chat setting.",
        "Reload Window",
      );
      if (choice) await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }),
  );
  const hub = process.env.VCH_HUB_URL;
  const chat = vscode.chat;
  if (!vscode.workspace.getConfiguration("codeHub").get("experimentalHarness") || !hub) return;
  if (!chat?.createChatSessionItemController || !chat.registerChatSessionContentProvider || !vscode.ChatRequestTurn2) return;

  /** The hub's loopback API: this extension host runs on the host computer. */
  const call = async (path, method = "GET", body) => {
    const response = await fetch(new URL("/api/harness/sessions" + path, hub), {
      method,
      headers: { "x-vch-request": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    if (!response.ok) throw new Error(data.error?.message || `HTTP ${response.status}`);
    return data;
  };
  const resourceOf = (id) => vscode.Uri.from({ scheme: TYPE, path: "/" + id });
  const idOf = (resource) => {
    const id = resource?.path?.replace(/^\//, "");
    return ID.test(id ?? "") ? id : undefined;
  };
  const titleOf = (prompt) => (prompt.trim().split("\n")[0] || "New session").slice(0, 60);
  const statusOf = (status) =>
    ({
      running: vscode.ChatSessionStatus?.InProgress,
      completed: vscode.ChatSessionStatus?.Completed,
      cancelled: vscode.ChatSessionStatus?.Completed,
      failed: vscode.ChatSessionStatus?.Failed,
      interrupted: vscode.ChatSessionStatus?.Failed,
    })[status];
  const endNote = (turn) =>
    turn.status === "failed" || turn.status === "interrupted"
      ? `\n\n*Reply ${turn.status}${turn.error ? ": " + turn.error : ""}.*`
      : turn.status === "cancelled"
        ? "\n\n*Cancelled.*"
        : "";

  const controller = chat.createChatSessionItemController(TYPE, async () => {
    const sessions = await call("");
    controller.items.replace(sessions.map(toItem));
  });
  function toItem(session) {
    const item = controller.createChatSessionItem(resourceOf(session.id), session.title);
    if (session.agent) item.description = session.agent;
    item.status = statusOf(session.status);
    item.timing = {
      created: session.createdAt,
      lastRequestStarted: session.lastRequestStarted,
      lastRequestEnded: session.lastRequestEnded,
    };
    return item;
  }
  const refreshItems = () => controller.refreshHandler({ isCancellationRequested: false }).catch(() => undefined);
  controller.newChatSessionItemHandler = async ({ request }) => {
    const session = await call("", "POST", { title: titleOf(request.prompt) });
    return toItem({ ...session, status: "idle" });
  };

  /**
   * The harness model picker. The Chat shows a model picker for a session type only when models target it
   * (`targetChatSessionType`), so each usable model gets a proxy entry that forwards to it.
   */
  const models = new Map();
  const modelsChanged = new vscode.EventEmitter();
  let refreshing;
  let signature = "";
  // Models of other session types (e.g. Copilot CLI's) only work inside their own sessions.
  const sessionVendors = () =>
    new Set(
      vscode.extensions.all.flatMap((extension) =>
        (extension.packageJSON?.contributes?.chatSessions ?? []).flatMap((entry) => [entry.type, ...(entry.alternativeIds ?? [])]),
      ),
    );
  const refreshModels = () =>
    (refreshing ??= (async () => {
      try {
        const skip = sessionVendors();
        const available = (await vscode.lm.selectChatModels()).filter((model) => !skip.has(model.vendor));
        const next = new Map(available.map((model) => [`${model.vendor}/${model.id}`, model]));
        const nextSignature = [...next.keys()].join("\n");
        models.clear();
        for (const [key, model] of next) models.set(key, model);
        if (nextSignature !== signature) {
          signature = nextSignature;
          modelsChanged.fire();
        }
      } catch {
        /* models resolve again on the next change */
      } finally {
        refreshing = undefined;
      }
    })());
  const realModel = async (model) => {
    if (model && model.vendor !== TYPE) return model;
    if (!models.size) await refreshModels();
    return (model && models.get(model.id)) ?? [...models.values()][0];
  };
  context.subscriptions.push(
    modelsChanged,
    vscode.lm.onDidChangeChatModels(() => void refreshModels()),
    vscode.lm.registerLanguageModelChatProvider(TYPE, {
      onDidChangeLanguageModelChatInformation: modelsChanged.event,
      // Answers from the cache: resolving models here would ask this provider again.
      provideLanguageModelChatInformation: () => {
        if (!models.size) void refreshModels();
        return [...models].map(([key, model]) => ({
          id: key,
          name: model.name,
          family: model.family,
          version: model.version,
          maxInputTokens: model.maxInputTokens,
          maxOutputTokens: 16_384,
          capabilities: { toolCalling: true, imageInput: !!model.capabilities?.supportsImageToText },
          targetChatSessionType: TYPE,
          isUserSelectable: true,
        }));
      },
      provideLanguageModelChatResponse: async (info, messages, options, progress, token) => {
        const model = await realModel({ vendor: TYPE, id: info.id });
        if (!model) throw new Error("The model is no longer available");
        const forwarded = messages.map((message) => new vscode.LanguageModelChatMessage(message.role, message.content, message.name));
        const response = await model.sendRequest(forwarded, { tools: options.tools, modelOptions: options.modelOptions }, token);
        for await (const part of response.stream) progress.report(part);
      },
      provideTokenCount: async (info, text, token) => {
        const model = await realModel({ vendor: TYPE, id: info.id });
        return model ? model.countTokens(text, token) : Math.ceil(String(text).length / 4);
      },
    }),
  );
  void refreshModels();

  const toolIds = (value) => {
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id.trim()))
      throw new Error("Agent Hub tool policy must contain exact tool IDs.");
    return new Set(value);
  };
  const workspacePolicy = () => {
    if (vscode.workspace.isTrusted === false) return [new Set()];
    const policy = vscode.workspace.getConfiguration("codeHub").inspect("harness.allowedTools");
    const { globalValue, workspaceValue } = policy ?? {};
    return [globalValue, workspaceValue].filter((value) => value != null).map(toolIds);
  };
  const requestPolicy = (request) => {
    const metadata = request.modeInstructions2?.metadata;
    const selected = metadata?.vchSelectedTools;
    if (selected !== undefined) return [toolIds(selected)];
    if (request.modeInstructions2 && !request.modeInstructions2.isBuiltin) return [new Set()];
    if (request.tools?.size)
      return [new Set([...request.tools].filter(([, enabled]) => enabled === true).map(([tool]) => tool.name))];
    return [];
  };
  const permits = (policies, id) => policies.every((policy) => policy.has(id));
  // These tools start another agent loop that cannot enforce this request's policy.
  const delegatedTools = new Set(["runSubagent", "search_subagent"]);
  const harnessTools = (policies) =>
    [...vscode.lm.tools].filter((tool) => !delegatedTools.has(tool.name) && permits(policies, tool.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, MAX_TOOLS)
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
  /** Tool results as plain text: many tools return prompt-tsx trees, which only some providers render. */
  const promptText = (node) =>
    !node || typeof node !== "object"
      ? ""
      : node.type === 2
        ? String(node.text ?? "")
        : node.type === 3
          ? "\n"
          : (node.children ?? []).map((child) => {
              const text = promptText(child);
              return child?.type === 1 && text && !text.endsWith("\n") ? text + "\n" : text;
            }).join("");
  const toolText = (content) =>
    content.map((part) =>
      part instanceof vscode.LanguageModelTextPart || !part?.value?.node
        ? part
        : new vscode.LanguageModelTextPart(promptText(part.value.node).trim()),
    );

  /** The harness: the shared history becomes the prompt; the reply streams to this client and to the hub. */
  const handler = async (request, chatContext, stream, token) => {
    let id = idOf(chatContext.chatSessionContext?.chatSessionItem?.resource);
    if (!id) id = (await call("", "POST", { title: titleOf(request.prompt) })).id;
    const model = await realModel(request.model);
    if (!model) {
      stream.markdown("No language model is available. Add one with **Manage Models** in the model picker.");
      return {};
    }
    const session = await call("/" + id);
    // Turns this window still shows: after an edited request, later turns are gone here and must go on the hub too.
    const history = Array.isArray(chatContext.history) ? chatContext.history : undefined;
    const shown = new Set((history ?? []).filter((entry) => typeof entry?.prompt === "string").map((entry) => entry.id));
    const last = session.turns.findLastIndex((turn) => shown.has(turn.id));
    // No shown turn is known to the hub (an unexpected id scheme): keep every turn rather than drop them.
    const trim = !!history && (last !== -1 || !shown.size);
    const kept = trim ? session.turns.slice(0, last + 1) : session.turns;
    const profile = request.modeInstructions2?.isBuiltin === false ? request.modeInstructions2 : undefined;
    const profileName = typeof profile?.name === "string" ? profile.name.slice(0, 200) : undefined;
    const instructions = typeof profile?.content === "string" ? profile.content.trim() : "";
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    const workspace = folders.length
      ? `\n\nThe workspace folders are:\n${folders.map((folder) => `- ${folder}`).join("\n")}\nUse absolute paths inside them.`
      : "";
    const messages = [vscode.LanguageModelChatMessage.User(
      INSTRUCTIONS + workspace + (instructions ? `\n\nInstructions for the selected agent:\n${instructions}` : "") +
        "\n\nThe conversation so far follows.",
    )];
    for (const turn of kept) {
      if (turn.status === "running") continue;
      messages.push(vscode.LanguageModelChatMessage.User(turn.prompt));
      if (turn.response) messages.push(vscode.LanguageModelChatMessage.Assistant(turn.response));
    }
    messages.push(vscode.LanguageModelChatMessage.User(request.prompt));
    const { turn, writer } = await call(`/${id}/turns`, "POST", {
      prompt: request.prompt,
      model: `${model.vendor}/${model.id}`,
      after: trim ? (kept.at(-1)?.id ?? null) : undefined,
      ...(profileName ? { agent: profileName } : {}),
      // The IDE's request id: the client that sent this turn recognises it in the shared history.
      ...(typeof request.id === "string" ? { id: request.id } : {}),
    });
    void refreshItems();
    const path = `/${id}/turns/${turn.id}`;
    let pending = "";
    let sending = Promise.resolve();
    const flush = () => {
      if (pending) {
        const text = pending;
        pending = "";
        sending = sending.then(() => call(path + "/chunks", "POST", { writer, text })).catch(() => undefined);
      }
      return sending;
    };
    const timer = setInterval(flush, 250);
    // A tool that runs long or waits for approval writes nothing; without this the hub reports the reply interrupted.
    const heartbeat = setInterval(() => void call(path + "/heartbeat", "POST", { writer }).catch(() => undefined), 15_000);
    let status = "completed";
    let error;
    try {
      const policies = [...workspacePolicy(), ...requestPolicy(request)];
      const tools = model.capabilities?.supportsToolCalling === false ? [] : harnessTools(policies);
      const offered = new Set(tools.map((tool) => tool.name));
      for (let round = 0; round < MAX_ROUNDS && !token.isCancellationRequested; round++) {
        const response = await model.sendRequest(
          messages,
          { justification: "Agent Hub chat session", ...(tools.length ? { tools } : {}) },
          token,
        );
        let text = "";
        const calls = [];
        for await (const part of response.stream) {
          if (part instanceof vscode.LanguageModelTextPart && part.value) {
            stream.markdown(part.value);
            pending += part.value;
            text += part.value;
          } else if (part instanceof vscode.LanguageModelToolCallPart) calls.push(part);
        }
        if (!calls.length) break;
        messages.push(
          vscode.LanguageModelChatMessage.Assistant([...(text ? [new vscode.LanguageModelTextPart(text)] : []), ...calls]),
        );
        const results = [];
        for (const toolCall of calls) {
          let content;
          try {
            if (!offered.has(toolCall.name) || !permits(workspacePolicy(), toolCall.name))
              throw new Error("This tool is not allowed for this Harness request.");
            const result = await vscode.lm.invokeTool(
              toolCall.name,
              { input: toolCall.input, toolInvocationToken: request.toolInvocationToken },
              token,
            );
            content = toolText(result.content);
          } catch (failure) {
            if (token.isCancellationRequested) throw failure;
            content = [new vscode.LanguageModelTextPart(`Tool ${toolCall.name} failed: ${failure?.message || failure}`)];
          }
          results.push(new vscode.LanguageModelToolResultPart(toolCall.callId, content));
        }
        messages.push(vscode.LanguageModelChatMessage.User(results));
        if (round === MAX_ROUNDS - 1) throw new Error("The Harness reached its tool round limit before finishing.");
      }
      if (token.isCancellationRequested) status = "cancelled";
    } catch (failure) {
      status = token.isCancellationRequested ? "cancelled" : "failed";
      error = failure?.message || String(failure);
      if (status === "failed") stream.markdown(`\n\n*Reply failed: ${error}*`);
    } finally {
      clearInterval(timer);
      clearInterval(heartbeat);
      await flush();
      await call(path + "/end", "POST", { writer, status, error: error?.slice(0, 2000) }).catch(() => undefined);
      void refreshItems();
    }
    return {};
  };

  const participant = chat.createChatParticipant(TYPE, handler);
  context.subscriptions.push(
    controller,
    participant,
    chat.registerChatSessionContentProvider(
      TYPE,
      {
        // The patched workbench replaces this history with the hub's and keeps it live
        // (hub/workbench.js, installHarnessLive); this is the fallback without the patch.
        provideChatSessionContent: async (resource) => {
          const id = idOf(resource);
          const session = id ? await call("/" + id).catch(() => undefined) : undefined;
          const history = [];
          for (const turn of session?.turns ?? []) {
            history.push(
              new vscode.ChatRequestTurn2(turn.prompt, undefined, [], TYPE, [], undefined, turn.id, undefined, undefined),
            );
            const text = turn.status === "running" ? turn.response + "\n\n*Replying…*" : turn.response + endNote(turn);
            history.push(
              new vscode.ChatResponseTurn2([new vscode.ChatResponseMarkdownPart(new vscode.MarkdownString(text))], {}, TYPE),
            );
          }
          return { title: session?.title, history, requestHandler: handler };
        },
      },
      participant,
    ),
  );
  // Sessions started on other devices appear without a reload.
  const timer = setInterval(() => void refreshItems(), 2000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  void refreshItems();
};

exports.deactivate = () => undefined;
