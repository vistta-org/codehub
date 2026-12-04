import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { ChatLiveStore } from "../hub/chat-live.js";
import { harnessManifest, harnessScript } from "../hub/extension.js";
import { HarnessStore } from "../hub/harness.js";
import {
  awaitHarnessApproval,
  installHarnessLive,
  mirrorHarnessTools,
  restoreHarnessTools,
  reviveHarnessApproval,
  shareHarnessQuestions,
} from "../hub/workbench.js";

const tempDir = () => path.join(os.tmpdir(), `vch-harness-${randomUUID()}`);

/** The hub's harness routes, answered by a real store. */
function hubFetch(store) {
  /** @param {string | URL | Request} url @param {RequestInit} [options] */
  return async (url, { method = "GET", body } = {}) => {
    const [id, kind, item, action] = new URL(String(url)).pathname
      .replace(/^\/api\/harness\/sessions\/?/, "")
      .split("/");
    const data = typeof body === "string" ? JSON.parse(body) : {};
    try {
      const value =
        kind === "approvals"
          ? !item
            ? store.requestApproval(id, data)
            : method === "GET"
              ? store.getApproval(id, item)
              : method === "DELETE"
                ? store.clearApproval(id, item)
                : store.answerApproval(id, item, data)
          : method === "GET"
            ? id
              ? store.get(id)
              : store.list()
            : !id
              ? store.create(data)
              : !item
                ? store.startTurn(id, data)
                : action === "chunks"
                  ? store.append(id, item, data)
                  : action === "heartbeat"
                    ? store.heartbeat(id, item, data)
                    : action === "tools"
                      ? store.mirrorTools(id, item, data)
                      : store.end(id, item, data);
      return Response.json(value);
    } catch (error) {
      return Response.json(
        { error: { message: error.message } },
        { status: error.status },
      );
    }
  };
}

/** @returns {Record<string, any>} the registered controller, handler and provider, plus test helpers */
function activateHarness(
  store,
  { available = [], policy = {}, trusted = true } = {},
) {
  /** @type {Record<string, any>} */
  const registered = { invoked: [] };
  const TextPart = class {
    constructor(value) {
      this.value = value;
    }
  };
  const ToolCallPart = class {
    constructor(callId, name, input) {
      Object.assign(this, { callId, name, input });
    }
  };
  const ToolResultPart = class {
    constructor(callId, content) {
      Object.assign(this, { callId, content });
    }
  };
  const ChatMessage = class {
    constructor(role, content) {
      Object.assign(this, { role, content });
    }
    static User = (content) => new ChatMessage("user", content);
    static Assistant = (content) => new ChatMessage("assistant", content);
  };
  const vscode = {
    workspace: {
      getConfiguration: () => ({
        get: (key) => key === "experimentalHarness",
        inspect: () => policy,
      }),
      isTrusted: trusted,
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    window: { showInformationMessage: async () => undefined },
    commands: { executeCommand: async () => undefined },
    Uri: { from: ({ scheme, path }) => ({ scheme, path }) },
    extensions: {
      all: [
        {
          packageJSON: {
            contributes: { chatSessions: [{ type: "vistta-harness" }] },
          },
        },
        {
          packageJSON: {
            contributes: { chatSessions: [{ type: "copilotcli" }] },
          },
        },
        { packageJSON: {} },
      ],
    },
    EventEmitter: class {
      event = () => ({ dispose() {} });
      fire() {}
      dispose() {}
    },
    ChatSessionStatus: { Failed: 0, Completed: 1, InProgress: 2 },
    ChatRequestTurn2: class {
      constructor(prompt) {
        this.prompt = prompt;
      }
    },
    ChatResponseTurn2: class {
      constructor(parts) {
        this.parts = parts;
      }
    },
    ChatResponseMarkdownPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    MarkdownString: class {
      constructor(value) {
        this.value = value;
      }
    },
    LanguageModelTextPart: TextPart,
    LanguageModelToolCallPart: ToolCallPart,
    LanguageModelToolResultPart: ToolResultPart,
    LanguageModelChatMessage: ChatMessage,
    lm: {
      selectChatModels: async () => available,
      onDidChangeChatModels: () => ({ dispose() {} }),
      registerLanguageModelChatProvider: (vendor, provider) => (
        (registered.models = provider),
        { dispose() {} }
      ),
      tools: [
        {
          name: "read_file",
          description: "Reads a file",
          inputSchema: { type: "object" },
        },
        {
          name: "search_files",
          description: "Searches files",
          inputSchema: { type: "object" },
        },
        {
          name: "run_in_terminal",
          description: "Runs a command",
          inputSchema: { type: "object" },
        },
        {
          name: "runSubagent",
          description: "Delegates to another agent",
          inputSchema: { type: "object" },
        },
      ],
      invokeTool: async (name, options) => {
        registered.invoked.push({ name, options });
        // Like Copilot's tools: a prompt-tsx tree, not text.
        return {
          content: [
            {
              value: {
                node: {
                  type: 1,
                  children: [
                    { type: 2, text: `contents of ${options.input.path}` },
                  ],
                },
              },
            },
          ],
        };
      },
    },
    chat: {
      createChatSessionItemController: (type, refreshHandler) => {
        const controller = {
          refreshHandler,
          items: { replace: (items) => (controller.list = items) },
          createChatSessionItem: (resource, label) => ({ resource, label }),
          dispose() {},
        };
        return (registered.controller = controller);
      },
      createChatParticipant: (id, handler) => (
        (registered.handler = handler),
        { dispose() {} }
      ),
      registerChatSessionContentProvider: (scheme, provider) => (
        (registered.provider = provider),
        { dispose() {} }
      ),
    },
  };
  const exports = {};
  vm.runInNewContext(harnessScript, {
    exports,
    require: () => vscode,
    process: { env: { VCH_HUB_URL: "http://127.0.0.1:8181" } },
    fetch: hubFetch(store),
    URL,
    setTimeout,
    setInterval: () => 0,
    clearInterval() {},
  });
  exports.activate({ subscriptions: [] });
  /** Each argument is one round of the reply: text, `{ call, input }` tool calls, or an Error. */
  const model = (...rounds) => {
    const seen = [];
    return {
      seen,
      vendor: "test",
      id: "test-model",
      name: "Test Model",
      sendRequest: async (messages, options) => {
        seen.push({ messages: [...messages], options });
        const round = rounds[Math.min(seen.length - 1, rounds.length - 1)];
        if (round instanceof Error) throw round;
        return {
          stream: (async function* () {
            for (const part of round)
              yield typeof part === "string"
                ? new TextPart(part)
                : new ToolCallPart(
                    `call-${seen.length}`,
                    part.call,
                    part.input,
                  );
          })(),
        };
      },
    };
  };
  return {
    ...registered,
    model,
    ToolResultPart,
    resource: (id) =>
      vscode.Uri.from({ scheme: "vistta-harness", path: "/" + id }),
  };
}

const collector = () => {
  const out = [];
  return { out, stream: { markdown: (text) => out.push(text) } };
};
const token = { isCancellationRequested: false };

suite("harness", () => {
  test("store: one running turn, writes only by its writer, interrupted when the writer goes quiet", () => {
    const dir = tempDir();
    let now = 1000;
    try {
      const store = new HarnessStore(dir, { now: () => now, staleMs: 5000 });
      const { id } = store.create({ title: "Plan" });
      const { turn, writer } = store.startTurn(id, {
        prompt: "Hi",
        model: "m",
      });
      assert.throws(() => store.startTurn(id, { prompt: "Again" }), {
        code: "busy",
      });
      assert.throws(
        () => store.append(id, turn.id, { writer: "other", text: "x" }),
        { code: "not_writer" },
      );
      store.append(id, turn.id, { writer, text: "Hel" });
      store.append(id, turn.id, { writer, text: "lo" });
      store.flush();
      const reloaded = new HarnessStore(dir, { now: () => now, staleMs: 5000 });
      assert.equal(reloaded.get(id).turns[0].response, "Hello");
      assert.equal(reloaded.list()[0].status, "running");
      now += 6000;
      assert.equal(store.get(id).turns[0].status, "interrupted");
      assert.throws(() => store.append(id, turn.id, { writer, text: "late" }), {
        code: "ended",
      });
      assert.throws(() => store.get("../config"), { code: "not_found" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("store: a heartbeat keeps a quiet turn running; an approval is answered once and ends with the turn", () => {
    const dir = tempDir();
    let now = 1000;
    try {
      const store = new HarnessStore(dir, { now: () => now, staleMs: 5000 });
      const { id } = store.create({});
      assert.throws(() => store.requestApproval(id, { title: "Run?" }), {
        code: "not_running",
      });
      const { turn, writer } = store.startTurn(id, { prompt: "Hi" });
      assert.throws(() => store.heartbeat(id, turn.id, { writer: "other" }), {
        code: "not_writer",
      });
      now += 4000;
      store.heartbeat(id, turn.id, { writer });
      now += 4000;
      assert.equal(
        store.get(id).turns[0].status,
        "running",
        "8 seconds quiet, but alive",
      );

      const approval = store.requestApproval(id, {
        title: "Run `pwsh` command?",
        command: "Get-Date",
        turnId: turn.id,
        toolCallId: "tool-1",
      });
      assert.deepEqual(
        store.get(id).turns[0].approval,
        approval,
        "every client sees it",
      );
      assert.throws(
        () => store.answerApproval(id, approval.id, { decision: "maybe" }),
        { code: "invalid_request" },
      );
      assert.throws(
        () => store.answerApproval(id, "other", { decision: "accept" }),
        { code: "not_found" },
      );
      store.answerApproval(id, approval.id, { decision: "accept" });
      assert.throws(
        () => store.answerApproval(id, approval.id, { decision: "skip" }),
        { code: "answered" },
      );
      assert.equal(store.getApproval(id, approval.id).decision, "accept");
      store.clearApproval(id, approval.id);
      assert.equal(store.get(id).turns[0].approval, undefined);

      store.requestApproval(id, {
        title: "Again?",
        command: "Get-Date",
        turnId: turn.id,
        toolCallId: "tool-2",
      });
      store.end(id, turn.id, { writer, status: "completed" });
      assert.equal(
        store.get(id).turns[0].approval,
        undefined,
        "an ended turn waits for nothing",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: replies on the chosen model, mirrors the reply to the hub, and sends the shared history", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const harness = activateHarness(store);
      assert.deepEqual(
        harnessManifest.extensionKind,
        ["workspace"],
        "runs next to the model providers",
      );
      const item = await harness.controller.newChatSessionItemHandler({
        request: { prompt: "First question" },
      });
      const context = { chatSessionContext: { chatSessionItem: item } };
      const first = harness.model(["Hel", "lo"]);
      const { out, stream } = collector();
      await harness.handler(
        { id: "request_1", prompt: "First question", model: first },
        context,
        stream,
        token,
      );
      assert.equal(out.join(""), "Hello");
      const [id] = store.list().map((session) => session.id);
      assert.equal(store.get(id).title, "First question");
      assert.deepEqual(
        store
          .get(id)
          .turns.map(({ id, prompt, model, response, status }) => ({
            id,
            prompt,
            model,
            response,
            status,
          })),
        [
          {
            id: "request_1",
            prompt: "First question",
            model: "test/test-model",
            response: "Hello",
            status: "completed",
          },
        ],
        "the turn keeps the IDE's request id",
      );

      const second = harness.model(new Error("quota exceeded"));
      await harness.handler(
        { prompt: "Second", model: second },
        context,
        collector().stream,
        token,
      );
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(
            second.seen[0].messages
              .slice(1)
              .map(({ role, content }) => [role, content]),
          ),
        ),
        [
          ["user", "First question"],
          ["assistant", "Hello"],
          ["user", "Second"],
        ],
      );
      assert.equal(store.get(id).turns[1].status, "failed");
      assert.equal(store.get(id).turns[1].error, "quota exceeded");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: an edited request removes the later turns from the hub and from the model's context", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const harness = activateHarness(store);
      const item = await harness.controller.newChatSessionItemHandler({
        request: { prompt: "One" },
      });
      const [id] = store.list().map((session) => session.id);
      const send = (requestId, prompt, history) =>
        harness.handler(
          { id: requestId, prompt, model: harness.model([prompt + "!"]) },
          { chatSessionContext: { chatSessionItem: item }, history },
          collector().stream,
          token,
        );
      const asked = (requestId) => ({ prompt: "x", id: requestId });
      await send("request_1", "One", []);
      await send("request_2", "Two", [asked("request_1"), { response: [] }]);
      await send("request_3", "Three", [
        asked("request_1"),
        {},
        asked("request_2"),
        {},
      ]);
      await send("request_2b", "Two again", [asked("request_1"), {}]);
      assert.deepEqual(
        store.get(id).turns.map((turn) => turn.id),
        ["request_1", "request_2b"],
      );

      const edited = harness.model(["Fresh"]);
      await harness.handler(
        { id: "request_new", prompt: "Start over", model: edited },
        { chatSessionContext: { chatSessionItem: item }, history: [] },
        collector().stream,
        token,
      );
      assert.deepEqual(
        store.get(id).turns.map((turn) => turn.id),
        ["request_new"],
        "editing the first request starts over",
      );
      assert.deepEqual(
        edited.seen[0].messages.slice(1).map(({ content }) => content),
        ["Start over"],
      );

      await send("request_x", "Unknown ids", [asked("other_window")]);
      assert.deepEqual(
        store.get(id).turns.map((turn) => turn.id),
        ["request_new", "request_x"],
        "unknown ids drop nothing",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: runs tools the model calls, with the request's token, until the model answers", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const harness = activateHarness(store);
      const agent = harness.model(
        [{ call: "read_file", input: { path: "README.md" } }],
        ["It is a hub."],
      );
      const { out, stream } = collector();
      const toolInvocationToken = { sessionResource: "session" };
      await harness.handler(
        {
          id: "request_t",
          prompt: "What is this?",
          model: agent,
          toolInvocationToken,
        },
        {},
        stream,
        token,
      );
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(agent.seen[0].options.tools.map(({ name }) => name)),
        ),
        ["read_file", "run_in_terminal", "search_files"],
      );
      assert.deepEqual(
        harness.invoked.map(({ name, options }) => [
          name,
          options.input.path,
          options.toolInvocationToken,
        ]),
        [["read_file", "README.md", toolInvocationToken]],
      );
      const [assistant, results] = agent.seen[1].messages.slice(-2);
      assert.equal(
        assistant.content[0].name,
        "read_file",
        "the tool call is part of the conversation",
      );
      assert.ok(results.content[0] instanceof harness.ToolResultPart);
      assert.equal(
        results.content[0].content[0].value,
        "contents of README.md",
      );
      assert.equal(out.join(""), "It is a hub.");
      const [session] = store.list();
      assert.equal(
        store.get(session.id).turns[0].response,
        "It is a hub.",
        "tool rows are not duplicated as Markdown",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: a reviewer cannot offer or invoke tools outside the intersected policy", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const policy = {
        globalValue: ["read_file", "search_files"],
        workspaceValue: ["read_file", "search_files", "run_in_terminal"],
      };
      const harness = activateHarness(store, { policy });
      const agent = harness.model(
        [
          { call: "run_in_terminal", input: {} },
          { call: "search_files", input: {} },
          { call: "read_file", input: { path: "README.md" } },
        ],
        ["Review complete."],
      );
      await harness.handler(
        {
          prompt: "Review this project",
          model: agent,
          modeInstructions2: {
            isBuiltin: false,
            name: "Reviewer",
            content: "Review without editing.",
            metadata: { vchSelectedTools: ["read_file", "run_in_terminal"] },
          },
        },
        {},
        collector().stream,
        token,
      );
      assert.deepEqual(
        Array.from(agent.seen[0].options.tools, ({ name }) => name),
        ["read_file"],
      );
      assert.match(agent.seen[0].messages[0].content, /Review without editing/);
      assert.deepEqual(
        harness.invoked.map(({ name }) => name),
        ["read_file"],
      );
      assert.match(
        agent.seen[1].messages.at(-1).content[0].content[0].value,
        /not allowed/,
      );
      assert.equal(store.list()[0].agent, "Reviewer");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: an empty workspace allowlist does not fall back to all tools", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const harness = activateHarness(store, {
        policy: { workspaceValue: [] },
      });
      const model = harness.model(
        [{ call: "read_file", input: {} }],
        ["No tools available."],
      );
      await harness.handler(
        { prompt: "Read a file", model },
        {},
        collector().stream,
        token,
      );
      assert.equal(model.seen[0].options.tools, undefined);
      assert.equal(harness.invoked.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension: every model gets a harness picker entry that forwards to it", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const real = {
        vendor: "ollama",
        id: "qwen",
        name: "Qwen",
        family: "qwen",
        maxInputTokens: 32_000,
        capabilities: {},
      };
      const harness = activateHarness(store, {
        available: [
          real,
          { vendor: "vistta-harness", id: "loop" },
          { vendor: "copilotcli", id: "auto" },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const entries = harness.models.provideLanguageModelChatInformation();
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(
            entries.map(({ id, name, targetChatSessionType }) => ({
              id,
              name,
              targetChatSessionType,
            })),
          ),
        ),
        [
          {
            id: "ollama/qwen",
            name: "Qwen",
            targetChatSessionType: "vistta-harness",
          },
        ],
        "neither the harness's own entries nor models of other session types are offered",
      );
      const forwarded = harness.model(["proxied"]);
      Object.assign(real, { sendRequest: forwarded.sendRequest });
      const reported = [];
      await harness.models.provideLanguageModelChatResponse(
        { id: "ollama/qwen" },
        [{ role: 1, content: [] }],
        {},
        { report: (part) => reported.push(part.value) },
        token,
      );
      assert.deepEqual(reported, ["proxied"]);
      const { out, stream } = collector();
      await harness.handler(
        {
          prompt: "Hi",
          model: { vendor: "vistta-harness", id: "ollama/qwen" },
        },
        {},
        stream,
        token,
      );
      assert.equal(
        out.join(""),
        "proxied",
        "a picker entry runs on the real model",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("workbench: an open harness session gets its history from the hub and every change after it", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const { id } = store.create({ title: "Live" });
      const { turn, writer } = store.startTurn(id, {
        prompt: "Hi",
        id: "request_a",
      });
      store.append(id, turn.id, { writer, text: "Hel" });
      const fetch = hubFetch(store);
      /** @type {{poll?: () => Promise<void>, onDispose?: () => void}} */
      const callbacks = {};
      const fired = [];
      class Emitter {
        event = (listener) => (this.listener = listener);
        fire(value) {
          fired.push(value);
          this.listener?.(value);
        }
        dispose() {}
      }
      const session = {
        sessionResource: { scheme: "vistta-harness", path: "/" + id },
        history: [{ type: "request", prompt: "from the extension" }],
        onWillDispose: (listener) => (callbacks.onDispose = listener),
      };
      installHarnessLive(session, Emitter, {
        fetch: (url, options) => fetch(url, { ...options, method: "GET" }),
        location: { origin: "http://127.0.0.1:8181" },
        setInterval: (callback) => ((callbacks.poll = callback), 1),
        clearInterval: () => (callbacks.poll = undefined),
      });
      await session.vchHarnessInit();
      assert.deepEqual(
        session.history.map((item) => item.id ?? item.parts[0].content.value),
        ["request_a", "Hel\n\n*Replying…*"],
        "history is the hub's, with the IDE's request id",
      );
      session._isInitialized = true;
      assert.ok(callbacks.poll);
      assert.ok(callbacks.onDispose);
      await callbacks.poll();
      assert.equal(fired.length, 0, "nothing changed");
      store.append(id, turn.id, { writer, text: "lo" });
      store.end(id, turn.id, { writer, status: "completed" });
      await callbacks.poll();
      assert.equal(fired.length, 1);
      assert.equal(fired[0][1].parts[0].content.value, "Hello");
      callbacks.onDispose();
      assert.equal(
        callbacks.poll,
        undefined,
        "closing the session stops polling",
      );

      const local = {
        sessionResource: { scheme: "vscode-chat-session", path: "/x" },
        history: [],
      };
      installHarnessLive(local, Emitter);
      assert.equal(
        local.onDidChangeHistory,
        undefined,
        "other sessions are left alone",
      );
      assert.throws(
        () => store.startTurn(id, { prompt: "Again", id: "request_a" }),
        { code: "duplicate" },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("workbench: a tool waiting for approval in one window is answered from another", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const { id } = store.create({});
      const { turn, writer } = store.startTurn(id, {
        prompt: "Check the port",
        id: "request_1",
      });
      store.append(id, turn.id, { writer, text: "Checking." });
      const fetch = hubFetch(store);
      const env = { fetch, atob, location: { origin: "http://127.0.0.1:8181" } };
      const callbacks = [];
      const row = (index) => ({
        kind: "toolInvocation",
        toJSON: () => ({
          toolCallId: `tool-${index}`,
          invocationMessage: "Run command",
        }),
      });
      const first = row(0);
      mirrorHarnessTools(
        {
          id: turn.id,
          session: {
            sessionResource: { scheme: "vistta-harness", path: "/" + id },
          },
          response: {
            entireResponse: {
              value: [
                first,
                { kind: "markdownContent", content: { value: "Checking." } },
                row(1),
              ],
            },
          },
        },
        first,
        {
          ...env,
          setInterval: (callback) => callbacks.push(callback),
          clearInterval() {},
        },
      );
      await callbacks[0]();
      const pollers = [];
      const reason = Promise.withResolvers();
      const tools = {
        awaitConfirmation: () => reason.promise,
        confirmWith: (_, decision) => reason.resolve(decision),
        executionConfirmedOrDenied: () => false,
      };
      const invocation = {
        toolCallId: "tool-1",
        state: {
          get: () => ({
            confirmationMessages: { title: "Run pwsh command within project?" },
          }),
        },
        toolSpecificData: {
          kind: "terminal",
          language: "powershell",
          commandLine: {
            original: "cd project; Get-Date",
            userEdited: "cd project; Get-Location",
          },
          confirmation: { commandLine: "Get-Date", cdPrefix: "cd project; " },
        },
      };
      const dto = {
        context: {
          sessionResource: { scheme: "vistta-harness", path: "/" + id },
        },
      };
      const waiting = awaitHarnessApproval(
        dto,
        turn.id,
        invocation,
        tools,
        token,
        {
          ...env,
          setTimeout: (callback) => pollers.push(callback),
        },
      );
      const readParts = () =>
        restoreHarnessTools(id, store.get(id).turns[0], "");
      const tick = async (poll = true) => {
        if (poll) pollers.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
      };
      await tick(false);
      const parts = readParts();
      assert.deepEqual(
        parts.map(({ kind }) => kind),
        ["toolInvocationSerialized", "markdownContent", "vchApproval"],
      );
      class Tool {
        constructor(prepared) {
          this.prepared = prepared;
        }
        state = { get: () => this };
        confirm = async () => {};
      }
      const old = reviveHarnessApproval(parts[2], Tool, env);
      assert.equal(
        old.prepared.toolSpecificData.commandLine.original,
        "Get-Location",
      );
      assert.equal(old.prepared.toolSpecificData.editable, false);
      invocation.toolSpecificData.commandLine.userEdited =
        "cd project; Get-ChildItem";
      await old.confirm({ type: 4 });
      await tick();
      const current = reviveHarnessApproval(readParts()[2], Tool, env);
      assert.equal(
        current.prepared.toolSpecificData.commandLine.original,
        "Get-ChildItem",
      );
      await current.confirm({ type: 5 });
      await tick();
      assert.deepEqual(
        await waiting,
        { type: 5, source: "user" },
        "only the current prompt can be answered",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("chat live: a Local reply runs until its window ends it or goes quiet; its approval is answered once", () => {
    let now = 1000;
    const live = new ChatLiveStore({ now: () => now, staleMs: 5000 });
    const id = randomUUID();
    assert.deepEqual(
      live.get(id),
      { version: 0 },
      "an unknown session is idle and not stored",
    );
    assert.throws(() => live.get("../x"), { code: "not_found" });
    live.heartbeat(id, { requestId: "request_1" });
    assert.equal(live.get(id).requestId, "request_1");
    const approval = live.requestApproval(id, {
      turnId: "request_1",
      toolCallId: "call-1",
      title: "Questions",
      questions: [{ id: "call-1:0", type: "text", title: "Why?" }],
    });
    assert.throws(
      () =>
        live.answerApproval(id, approval.id, { decision: "skip", answers: {} }),
      { code: "invalid_request" },
    );
    live.answerApproval(id, approval.id, {
      decision: "accept",
      answers: { "call-1:0": { freeformValue: "Because" } },
    });
    assert.throws(
      () => live.answerApproval(id, approval.id, { decision: "accept" }),
      { code: "answered" },
    );
    assert.deepEqual(live.getApproval(id, approval.id).answers, {
      "call-1:0": { freeformValue: "Because" },
    });
    live.end(id, { requestId: "other" });
    assert.equal(
      live.get(id).requestId,
      "request_1",
      "only the running request ends it",
    );
    now += 6000;
    assert.equal(live.get(id).requestId, undefined, "its window went away");
    assert.equal(live.get(id).approval, undefined);
  });

  test("workbench: a question card in one window is answered from another", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const { id } = store.create({});
      const { turn } = store.startTurn(id, {
        prompt: "Impress me",
        id: "request_1",
      });
      store.mirrorTools(id, turn.id, {
        tools: [
          {
            offset: 0,
            part: {
              kind: "toolInvocationSerialized",
              toolId: "vscode_askQuestions",
              toolCallId: "call-1",
              invocationMessage: "Asking 2 questions",
              isComplete: false,
            },
          },
        ],
      });
      const env = {
        fetch: hubFetch(store),
        atob,
        location: { origin: "http://127.0.0.1:8181" },
      };
      const pollers = [];
      const done = Promise.withResolvers();
      const carousel = {
        kind: "questionCarousel",
        resolveId: "call-1",
        isUsed: false,
        completion: { p: done.promise },
        questions: [
          {
            id: "call-1:0",
            type: "text",
            title: "What impresses you?",
            message: "Pick one",
          },
        ],
        dismiss(answers) {
          this.isUsed = true;
          done.resolve({ answers });
        },
      };
      const notified = [];
      shareHarnessQuestions(
        { notifyQuestionCarouselAnswer: (...args) => notified.push(args) },
        {
          id: turn.id,
          session: {
            sessionResource: { scheme: "vistta-harness", path: "/" + id },
          },
        },
        carousel,
        { ...env, setTimeout: (callback) => pollers.push(callback) },
      );
      await new Promise((resolve) => setImmediate(resolve));
      const parts = restoreHarnessTools(id, store.get(id).turns[0], "");
      assert.deepEqual(
        parts.map(({ kind }) => kind),
        ["toolInvocationSerialized", "vchQuestions"],
      );
      assert.equal(parts[0].isComplete, false);

      class Carousel {
        constructor(questions, allowSkip, resolveId) {
          Object.assign(this, { questions, allowSkip, resolveId });
          const completion = Promise.withResolvers();
          this.completion = { ...completion, p: completion.promise };
        }
      }
      const card = reviveHarnessApproval(parts[1], class {}, env, Carousel);
      assert.equal(
        card.resolveId,
        undefined,
        "the mirrored card is never auto-skipped by its own window",
      );
      assert.equal(card.questions[0].title, "What impresses you?");
      card.completion.resolve({
        answers: { "call-1:0": { freeformValue: "Speed" } },
      });
      await new Promise((resolve) => setImmediate(resolve));
      pollers.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual((await done.promise).answers, {
        "call-1:0": { freeformValue: "Speed" },
      });
      assert.deepEqual(notified[0], [
        "request_1",
        "call-1",
        { "call-1:0": { freeformValue: "Speed" } },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        store.get(id).turns[0].approval,
        undefined,
        "the answered card is cleared on the hub",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("workbench: a plain confirmation is answered from another window; a waiting row stays pending", async () => {
    const dir = tempDir();
    try {
      const store = new HarnessStore(dir);
      const { id } = store.create({});
      const { turn } = store.startTurn(id, {
        prompt: "List it",
        id: "request_1",
      });
      const fetch = hubFetch(store);
      const env = { fetch, atob, location: { origin: "http://127.0.0.1:8181" } };
      const callbacks = [];
      const row = {
        kind: "toolInvocation",
        toJSON: () => ({
          toolCallId: "tool-1",
          invocationMessage: "Reading /workspace",
          pastTenseMessage: "Read /workspace",
          summary: { kind: "incomplete" },
        }),
      };
      mirrorHarnessTools(
        {
          id: turn.id,
          session: {
            sessionResource: { scheme: "vistta-harness", path: "/" + id },
          },
          response: { entireResponse: { value: [row] } },
        },
        row,
        {
          ...env,
          setInterval: (callback) => callbacks.push(callback),
          clearInterval() {},
        },
      );
      await callbacks[0]();
      const pollers = [];
      const reason = Promise.withResolvers();
      const tools = {
        awaitConfirmation: () => reason.promise,
        confirmWith: (_, decision) => reason.resolve(decision),
        executionConfirmedOrDenied: () => false,
      };
      const invocation = {
        toolCallId: "tool-1",
        state: {
          get: () => ({
            confirmationMessages: {
              title: "Allow reading external directory?",
              message: { value: "/workspace is outside." },
            },
            parameters: { path: "/workspace" },
          }),
        },
      };
      const dto = {
        context: {
          sessionResource: { scheme: "vistta-harness", path: "/" + id },
        },
      };
      const waiting = awaitHarnessApproval(
        dto,
        turn.id,
        invocation,
        tools,
        token,
        {
          ...env,
          setTimeout: (callback) => pollers.push(callback),
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      const [card] = restoreHarnessTools(id, store.get(id).turns[0], "");
      assert.equal(card.kind, "vchApproval");
      class Tool {
        constructor(prepared) {
          this.prepared = prepared;
        }
        state = { get: () => this };
        confirm = async () => {};
      }
      const revived = reviveHarnessApproval(card, Tool, env);
      assert.equal(
        revived.prepared.toolSpecificData,
        undefined,
        "a plain Allow/Skip card, not a terminal card",
      );
      assert.equal(
        revived.prepared.confirmationMessages.message.value,
        "/workspace is outside.",
      );
      await revived.confirm({ type: 4 });
      pollers.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await waiting, { type: 4 });

      const pending = restoreHarnessTools(
        id,
        { ...store.get(id).turns[0], approval: undefined },
        "",
      )[0];
      assert.equal(
        pending.isComplete,
        false,
        "a row still waiting does not show as done",
      );
      assert.equal(pending.pastTenseMessage, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
