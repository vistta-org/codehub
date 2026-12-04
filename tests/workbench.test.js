/**
 * Workbench patch: verifies anchors exist (or fail cleanly) and the proxy
 * serves the patched file with an ETag. Needs the installed runtime; skipped
 * elsewhere.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { harnessManifest } from "../hub/extension.js";
import {
  forwardHeaders,
  injectTitlebar,
  LAYOUT_PATH,
  TITLEBAR_PATH,
} from "../hub/proxy.js";
import {
  CHAT_LAYOUT_DEFAULTS,
  adoptLiveResponse,
  installLiveChat,
  patchWorkbench,
} from "../hub/workbench.js";

const runtimeRoot = process.env.VCH_RUNTIME_ROOT_TEST
  ? path.resolve(process.env.VCH_RUNTIME_ROOT_TEST)
  : path.resolve(import.meta.dirname, "..", "runtime");
const workbenchFile = path.join(
  runtimeRoot,
  "code-server",
  "lib",
  "vscode",
  "out",
  "vs",
  "code",
  "browser",
  "workbench",
  "workbench.js",
);
const hasRuntime = fs.existsSync(workbenchFile);
// The installed runtime (`npm run install-runtime`), or another one set for the tests.
const runtimes = [
  runtimeRoot,
  path.resolve(import.meta.dirname, "..", "runtime"),
]
  .map((root) =>
    path.join(
      root,
      "code-server",
      "lib",
      "vscode",
      "out",
      "vs",
      "code",
      "browser",
      "workbench",
      "workbench.js",
    ),
  )
  .filter(
    (file, index, all) => fs.existsSync(file) && all.indexOf(file) === index,
  );

suite("workbench patch", () => {
  test("Agent Hub keeps its picker label without a fallback icon in compact mode", () => {
    if (!hasRuntime) return "skipped: no code-server runtime installed";
    const patched = patchWorkbench(fs.readFileSync(workbenchFile, "utf8"));
    const [method] =
      patched.match(
        /renderLabel\([\w$]+\)\{let [\w$]+=this\._getSelectedSessionType\(\).+?\.ariaLabel=[\w$]+,null\}/,
      ) ?? [];
    assert.ok(method, "the session picker label renderer is present");
    const names = method.match(/\.push\(\.\.\.([\w$]+)\(`\$\(\$\{([\w$]+)\(/);
    const [, labelNode] =
      method.match(/\.push\(([\w$]+)\("span\.chat-input-picker-label"/) ?? [];
    const [, setChildren] =
      method.match(/,([\w$]+)\([\w$]+,\.\.\.[\w$]+\),this\.updateTooltip/) ??
      [];
    assert.ok(names && labelNode && setChildren);
    const [, markup, compactIcon] = names;
    const children = [];
    const render = vm.runInNewContext(`({${method}}).renderLabel`, {
      [markup]: () => assert.fail("Agent Hub must not render an icon"),
      [compactIcon]: () => assert.fail("Agent Hub has no compact icon"),
      [labelNode]: (_tag, _attrs, label) => label,
      [setChildren]: (_element, ...nodes) => children.push(...nodes),
    });
    const [iconMethod] =
      patched.match(
        /_getSessionIcon\(([\w$]+)\)\{if\(\1\.type==="vistta-harness"\)return;[^}]+\}/,
      ) ?? [];
    assert.ok(iconMethod, "the dropdown receives no icon for Agent Hub");
    const element = {
      classList: { toggle: (name, value) => assert.equal(value, false, name) },
    };
    render.call(
      {
        _getSelectedSessionType: () => "vistta-harness",
        _getSessionLabel: () => "Agent Hub",
        _getSessionIcon: vm.runInNewContext(
          `({${iconMethod}})._getSessionIcon`,
        ),
        pickerOptions: { compact: { get: () => true } },
        updateTooltip() {},
      },
      element,
    );
    assert.deepEqual(children, ["Agent Hub"]);
    assert.equal(element.ariaLabel, "Agent Hub");
  });

  test("Agent Hub responses hide their author without hiding user messages or other agents", () => {
    const [session] = harnessManifest.contributes.chatSessions;
    assert.equal(session.displayName, "Agent Hub");
    assert.equal("icon" in session, false);
    if (!hasRuntime) return "skipped: no code-server runtime installed";
    const patched = patchWorkbench(fs.readFileSync(workbenchFile, "utf8"));
    const [
      ,
      statement,
      hidden,
      testResponse,
      item,
      defaultHidden,
      systemInitiated,
    ] =
      patched.match(
        /(let ([\w$]+)=\(([\w$]+)\(([\w$]+)\)&&\4\.sessionResource\?\.scheme==="vistta-harness"\)\|\|([\w$]+)\([^;]+,([\w$]+)\);)(?=[\w$]+\.username\.classList\.toggle\("hidden",\2\))/,
      ) ?? [];
    assert.ok(statement, "the renderer uses the new author visibility rule");
    const hideAuthor = vm
      .runInNewContext(
        `(function(${item},${testResponse},${defaultHidden},${systemInitiated}){${statement}return ${hidden}})`,
      )
      .bind({ environmentService: { isSessionsWindow: false } });
    const hides = (scheme, response) =>
      hideAuthor(
        { sessionResource: { scheme } },
        () => response,
        () => false,
        false,
      );
    assert.equal(hides(session.type, true), true);
    assert.equal(hides(session.type, false), false);
    assert.equal(hides("vscode-chat", true), false);
  });

  test("session sharing applies to every installed runtime; missing chat-UI tweaks are only skipped", () => {
    if (!runtimes.length) return "skipped: no code-server runtime installed";
    for (const file of runtimes) {
      const skipped = [];
      const patched = patchWorkbench(fs.readFileSync(file, "utf8"), {
        onSkip: (label) => skipped.push(label),
      });
      for (const marker of [
        "vchSync",
        "vchOwns",
        "/_vch/extension",
        "__vchLocalAuthority",
        "remoteStorageEnabled:!(",
      ])
        assert.ok(patched.includes(marker), `${marker} in ${file}`);
      assert.ok(
        skipped.every(
          (label) => !/index|session|storage|configuration/.test(label),
        ),
        skipped.join(", "),
      );
    }
  });

  test("live chat applies changed host logs in place and protects local streaming", async () => {
    const log = { toString: () => "session.log" };
    const models = new Map();
    const timers = new Map();
    const events = [];
    const disposables = [];
    let sequence = 0;
    let etag = 1;
    let reads = 0;
    let active = false;
    let owned = false;
    let poll;
    /** @type {(event: { sessionResources: { toString(): string }[] }) => void} */
    let onDispose = () => assert.fail("No session disposal callback registered");
    const model = {
      sessionResource: { toString: () => "session" },
      requestInProgress: { get: () => active },
      getPendingRequests: () => [],
      _requests: [
        {
          id: "old",
          response: {
            id: "old response",
            dispose: () => events.push({ disposed: true }),
          },
        },
      ],
      _onDidChange: { fire: (event) => events.push(event) },
      _deserializeRequest: (request) => ({
        ...request,
        response: { id: "host response" },
      }),
      setCustomTitle: (title) => events.push({ title }),
    };
    models.set(model.sessionResource, model);
    const service = {
      _chatSessionStore: {
        storageRoot: "root",
        fileService: {
          watch: () => ({ dispose() {} }),
          onDidFilesChange: () => ({ dispose() {} }),
          stat: async () => ({ etag: String(etag) }),
        },
        getIndexKey: (resource) => resource.toString(),
        getStorageLocation: () => ({ log }),
        vchIndexUri: () => "index",
        vchSync: async () => undefined,
        vchOwns: async () => owned,
        vchStamp: () => undefined,
        readSession: async () => {
          const read = ++reads;
          return {
            serializer: {
              name: `host serializer ${read}`,
              createInitial: (written) =>
                events.push({ baseline: written.dataSerializer.name }),
            },
            value: {
              customTitle: "From host",
              requests: [{ id: `host-request-${read}` }],
            },
          };
        },
      },
      _sessionModels: { get: () => model, values: () => models.values() },
      onDidDisposeSession: (callback) => (
        (onDispose = callback),
        { dispose() {} }
      ),
      _register: (disposable) => disposables.push(disposable),
      logService: { debug: () => undefined },
    };
    installLiveChat(service, {
      setTimeout: (callback) => (timers.set(++sequence, callback), sequence),
      clearTimeout: (id) => timers.delete(id),
      setInterval: (callback) => ((poll = callback), 99),
      clearInterval() {},
    });
    const changed = () => poll();
    const flush = async () => {
      assert.equal(
        timers.size,
        1,
        `one refresh queued after ${events.length} model events`,
      );
      const [id, callback] = timers.entries().next().value;
      timers.delete(id);
      await callback();
      assert.equal(
        timers.size,
        0,
        `refresh completed after ${events.length} model events`,
      );
    };

    changed();
    await flush();
    assert.deepEqual(
      model._requests.map(({ id }) => id),
      ["host-request-1"],
    );
    assert.equal(model.dataSerializer.name, "host serializer 1");
    assert.ok(
      events.some(({ baseline }) => baseline === "host serializer 1"),
      "the loaded state is the write baseline, so a refresh is never written back",
    );
    assert.equal(
      events.some(({ kind }) => kind === "addRequest"),
      false,
      "the view rebuilds once from the new model",
    );
    assert.ok(
      events.some(
        ({ kind, model: refreshed }) =>
          kind === "initialize" && refreshed === model,
      ),
    );
    assert.ok(events.some(({ disposed }) => disposed));

    owned = true;
    changed();
    await flush();
    assert.equal(
      reads,
      1,
      "the client that wrote the current version does not reread it",
    );
    owned = false;
    active = true;
    etag++;
    changed();
    await flush();
    assert.equal(reads, 1, "a locally running request is not overwritten");
    active = false;
    changed();
    await flush();
    assert.equal(
      reads,
      2,
      "the missed host update is applied when the request finishes",
    );

    changed();
    assert.equal(timers.size, 1);
    onDispose({ sessionResources: [model.sessionResource] });
    assert.equal(
      timers.size,
      0,
      "closing a session cancels its pending refresh",
    );
    assert.equal(disposables.length, 2);
  });

  test("live chat saves a session as soon as a local request starts or finishes", async () => {
    let active = false;
    /** @type {() => void} */
    let poll = () => {
      assert.fail("No polling callback registered");
    };
    const stored = [];
    const model = {
      sessionResource: { toString: () => "session" },
      requestInProgress: { get: () => active },
      getPendingRequests: () => [],
      getRequests: () => (active ? [{}] : []),
    };
    installLiveChat(
      {
        _chatSessionStore: {
          fileService: {},
          storeSessions: async (models) => stored.push(models),
          vchOwns: async () => true,
        },
        _sessionModels: { get: () => model, values: () => [model].values() },
        shouldStoreSession: () => true,
        onDidDisposeSession: () => ({ dispose() {} }),
        _register: () => undefined,
        logService: { debug: () => undefined },
      },
      {
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: (callback) => ((poll = callback), 1),
        clearInterval() {},
      },
    );
    poll();
    assert.equal(stored.length, 0, "the first look only records the state");
    poll();
    assert.equal(stored.length, 0, "nothing changed");
    active = true;
    poll();
    assert.deepEqual(stored, [[model]], "a request started");
    active = false;
    poll();
    assert.equal(stored.length, 2, "the request finished");
  });

  test("live chat: the running window reports its Local reply; others load it as running and do not send into it", async () => {
    const id = "770ba044-3b01-4582-a9f1-2568c8f225b7";
    const resource = {
      scheme: "vscode-chat-session",
      authority: "local",
      path: "/" + btoa(id),
      toString: () => "local",
    };
    const posts = [];
    let active = true;
    let waiting = false;
    /** @type {() => void} */
    let poll = () => {
      assert.fail("No polling callback registered");
    };
    const model = {
      sessionResource: resource,
      requestInProgress: { get: () => active && !waiting },
      hasActiveRequest: { get: () => active },
      getPendingRequests: () => [],
      getRequests: () => [{ id: "request_1" }],
    };
    const env = {
      location: { origin: "http://127.0.0.1:8181" },
      atob,
      fetch: async (url, init) => (
        posts.push([
          new URL(url).pathname,
          init?.body && JSON.parse(init.body),
        ]),
        { ok: true }
      ),
    };
    const sent = [];
    const commands = [];
    const service = {
      _chatSessionStore: { fileService: {}, vchOwns: async () => true },
      _sessionModels: { get: () => model, values: () => [model].values() },
      onDidDisposeSession: () => ({ dispose() {} }),
      _register: () => undefined,
      logService: { debug: () => undefined },
      commandService: {
        executeCommand: async (...args) => commands.push(args),
      },
      sendRequest: async (...args) => (sent.push(args), { kind: "sent" }),
    };
    installLiveChat(
      service,
      {
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: (callback) => ((poll = callback), 1),
        clearInterval() {},
      },
      env,
    );
    poll();
    assert.deepEqual(posts.at(-1), [
      `/api/chat/live/${id}/heartbeat`,
      { requestId: "request_1" },
    ]);
    waiting = true;
    poll();
    assert.equal(
      posts.length,
      1,
      "a reply waiting for a confirmation still runs",
    );
    active = false;
    poll();
    assert.deepEqual(posts.at(-1), [
      `/api/chat/live/${id}/end`,
      { requestId: "request_1" },
    ]);

    env.__vchChatLive.set(id, { requestId: "request_2", version: 3 });
    assert.equal(
      (await service.sendRequest(resource, "Hi")).kind,
      "rejected",
      "another window runs this session",
    );
    assert.equal(sent.length, 0);
    assert.equal(commands[0][0], "codeHub.notify");
    env.__vchChatLive.set(id, { version: 4 });
    assert.equal((await service.sendRequest(resource, "Hi")).kind, "sent");
  });

  test("a Local reply another window runs loads as running, with its pending approval answerable here", () => {
    const id = "770ba044-3b01-4582-a9f1-2568c8f225b7";
    const model = {
      sessionResource: {
        scheme: "vscode-chat-session",
        authority: "local",
        path: "/" + btoa(id),
      },
    };
    const approval = {
      id: "a1",
      title: "Run command?",
      command: "npm test",
      toolCallId: "call-2",
    };
    const env = {
      atob,
      __vchChatLive: new Map([
        [id, { requestId: "request_1", approval, version: 2 }],
      ]),
    };
    const revived = [];
    const revive = (part) => (
      revived.push(part),
      { kind: "toolInvocation", revived: part.kind }
    );
    const data = {
      requestId: "request_1",
      response: [
        {
          kind: "toolInvocationSerialized",
          toolCallId: "call-1",
          invocationMessage: "Reading",
          pastTenseMessage: "Read",
          summary: { kind: "incomplete" },
        },
        {
          kind: "toolInvocationSerialized",
          toolCallId: "call-2",
          toolId: "run_in_terminal",
          invocationMessage: { value: "Running" },
        },
        { kind: "planReview", isUsed: false },
      ],
    };
    const state = adoptLiveResponse(
      model,
      data,
      { value: 0 },
      class {},
      class {},
      revive,
      env,
    );
    assert.equal(state.value, 1, "running elsewhere, not cancelled");
    assert.deepEqual(
      data.response.map((part) => part.isComplete ?? part.revived ?? part.kind),
      [false, "vchApproval", "planReview", "markdownContent"],
    );
    assert.equal(revived[0].approvals, `/api/chat/live/${id}/approvals`);
    assert.equal(revived[0].invocationMessage, "Running");

    const stale = {
      requestId: "request_0",
      response: [{ kind: "questionCarousel", isUsed: false }],
    };
    assert.equal(
      adoptLiveResponse(
        model,
        stale,
        { value: 0 },
        class {},
        class {},
        revive,
        env,
      ).value,
      2,
      "no window runs it: cancelled",
    );
    assert.equal(stale.response[0].isUsed, true);
    assert.deepEqual(
      adoptLiveResponse(
        model,
        { requestId: "request_1" },
        { value: 1 },
        class {},
        class {},
        revive,
        env,
      ),
      { value: 1 },
    );
  });

  test("live chat rebuilds the transcript when a host snapshot arrives", () => {
    if (!runtimes.length) return "skipped: no code-server runtime installed";
    const patched = patchWorkbench(fs.readFileSync(runtimes[0], "utf8"));
    const old = { id: "old", dispose: () => events.push("disposed") };
    // Not every transcript item is disposable; one without dispose must not stop the rebuild.
    const marker = { id: "marker" };
    const events = [];
    const requests = [{ id: "new", response: { id: "new response" } }];
    const viewModel = {
      _items: [old, marker],
      _visibleItemsCache: [old],
      // A DisposableMap in the workbench: cleared with clearAndDisposeAll, not clear.
      _responseDisposables: {
        clearAndDisposeAll: () => events.push("responses cleared"),
      },
      instantiationService: {
        createInstance: (type, request) => ({ type, request }),
      },
      onAddResponse: (response) => events.push({ response: response.id }),
      _onDidChange: { fire: () => events.push("changed") },
    };
    // Exercise the patched branch without evaluating the rest of the workbench.
    const source = patched.match(
      /else if\(([\w$]+)\.kind==="addResponse"\)this\.onAddResponse\(\1\.response\);else if\(\1\.kind==="removeRequest"\)[\s\S]*?let [\w$]+=/,
    )?.[0];
    assert.ok(source);
    const event = source.match(
      /else if\(([\w$]+)\.kind==="addResponse"\)/,
    )?.[1];
    const requestItem = source.match(
      /this\.instantiationService\.createInstance\(([\w$]+),request\)/,
    )?.[1];
    assert.ok(event);
    assert.ok(requestItem);
    const statement = source.slice(0, source.lastIndexOf("let "));
    new Function(event, requestItem, `if (false) {} ${statement}`).call(
      viewModel,
      { kind: "initialize", model: { getRequests: () => requests } },
      class RequestItem {},
    );
    assert.deepEqual(events.slice(0, 3), [
      "disposed",
      "responses cleared",
      { response: "new response" },
    ]);
    assert.equal(viewModel._items[0].request, requests[0]);
    assert.equal(viewModel._visibleItemsCache, undefined);
  });

  test("a ?vch=chat window gets window-only chat defaults and keeps its UI state in its own browser", () => {
    if (!runtimes.length) return "skipped: no code-server runtime installed";
    const patched = patchWorkbench(fs.readFileSync(runtimes[0], "utf8"));
    const [statement, name, settings] =
      /let ([\w$]+)=\{\.\.\.JSON\.parse\(([\w$]+)\),remoteAuthority:location\.host,remoteStorageEnabled:.*?:\{\}\)\}/.exec(
        patched,
      ) ?? [];
    assert.ok(statement, "web configuration statement");
    const configure = (search) =>
      JSON.parse(
        vm.runInNewContext(`${statement};JSON.stringify(${name})`, {
          location: { search, host: "127.0.0.1:8181", protocol: "http:" },
          URLSearchParams,
          JSON,
          [settings]: JSON.stringify({
            configurationDefaults: { "editor.fontSize": 15 },
          }),
        }),
      );
    const chat = configure("?folder=%2Fp&vch=chat");
    assert.equal(chat.remoteStorageEnabled, false);
    assert.deepEqual(chat.configurationDefaults, {
      "editor.fontSize": 15,
      ...CHAT_LAYOUT_DEFAULTS,
    });
    const ide = configure("?folder=%2Fp");
    assert.equal(ide.remoteStorageEnabled, true);
    assert.deepEqual(ide.configurationDefaults, { "editor.fontSize": 15 });
  });

  test("anchors apply to the installed runtime", () => {
    if (!hasRuntime) return "skipped: no code-server runtime installed";
    const source = fs.readFileSync(workbenchFile, "utf8");
    const patched = patchWorkbench(source);
    assert.notEqual(patched, source);
    // The patch is deterministic.
    assert.equal(patchWorkbench(source), patched);
    // The patch injected our marker identifiers.
    assert.ok(patched.includes("vchIndexUri"));
    assert.ok(patched.includes("vchSync"));
    assert.ok(
      patched.includes("vchSharedIndex") || patched.includes("/_vch/extension"),
    );
    assert.ok(patched.includes("function mirrorHarnessTools"));
    assert.ok(patched.includes("function reviveHarnessApproval"));
    assert.ok(patched.includes("function awaitHarnessApproval"));
    assert.ok(patched.includes("function shareHarnessQuestions"));
    assert.ok(
      patched.includes("function adoptLiveResponse"),
      "a Local reply running elsewhere loads as running",
    );
    assert.ok(
      /\.isComplete&&![\w$]+\.vchRemote;/.test(patched),
      "a remote question card stays answerable",
    );
    assert.ok(patched.includes("vchSelectedTools"));
    assert.ok(
      /openPermissionPicker"\}[\s\S]{0,700}?lockedCodingAgentId\.isEqualTo\([\w$.]+\),[\w$]+\.agentSessionType\.isEqualTo\("vistta-harness"\)\)/.test(
        patched,
      ),
      "the Permissions picker shows in harness sessions",
    );
    // Re-applying to the patched output must fail loudly (anchors become ambiguous/missing).
    assert.throws(() => patchWorkbench(patched));
  });

  test("SCM generation calls the commit command without GitHub setup and preserves its arguments", async () => {
    if (!runtimes.length) return "skipped: no code-server runtime installed";
    for (const file of runtimes) {
      const skipped = [];
      const patched = patchWorkbench(fs.readFileSync(file, "utf8"), {
        onSkip: (label) => skipped.push(label),
      });
      assert.equal(
        skipped.includes("SCM commit generation setup"),
        false,
        file,
      );
      const run = patched.match(
        /async run\(([\w$]+),\.\.\.([\w$]+)\)\{let ([\w$]+)=\1\.get\(([\w$]+)\);let ([\w$]+)=([\w$]+)\.defaultChatAgent\?\.generateCommitMessageCommand;\5&&await \3\.executeCommand\(\5,\.\.\.\2\)\}/,
      );
      assert.ok(run, `SCM generation handler in ${file}`);
      const calls = [];
      const command = "github.copilot.git.generateCommitMessage";
      const product = {
        defaultChatAgent: { generateCommitMessageCommand: command },
      };
      const handler = vm.runInNewContext(`({${run[0]}})`, {
        [run[4]]: "commandService",
        [run[6]]: product,
      });
      const services = {
        get: (id) => {
          assert.equal(id, "commandService");
          return { executeCommand: async (...args) => calls.push(args) };
        },
      };
      const repository = { rootUri: "file:///repo" };
      const token = { isCancellationRequested: false };
      await handler.run(services, repository, undefined, token);
      assert.deepEqual(calls, [[command, repository, undefined, token]]);

      product.defaultChatAgent = undefined;
      await handler.run(services, repository);
      assert.equal(
        calls.length,
        1,
        "no command or setup is invoked without a configured chat agent",
      );
    }
  });

  test("title-bar script and layout stylesheet go into the workbench page only, once", () => {
    const page = Buffer.from(
      '<html><head><meta id="vscode-workbench-web-configuration"></head><body></body></html>',
    );
    const injected = injectTitlebar(page).toString();
    assert.equal(injected.match(/\/_vch\/titlebar\.js/g)?.length, 1);
    assert.equal(injected.match(/\/_vch\/layout\.css/g)?.length, 1);
    assert.ok(injected.indexOf(TITLEBAR_PATH) < injected.indexOf("</head>"));
    assert.ok(injected.indexOf(LAYOUT_PATH) < injected.indexOf("</head>"));
    assert.equal(
      injectTitlebar(Buffer.from(injected)).toString(),
      injected,
      "idempotent",
    );
    const other = Buffer.from("<html><head></head><body>webview</body></html>");
    assert.equal(injectTitlebar(other), other, "other HTML is untouched");
  });

  test("title-bar controls sit above VS Code's drag overlay and opt out of dragging", () => {
    // WebView2 honours app-region and `.titlebar-drag-region` covers the whole title bar;
    // without these, real clicks on the buttons start a window drag instead.
    const script = fs.readFileSync(
      path.join(import.meta.dirname, "..", "hub", "titlebar.js"),
      "utf8",
    );
    const rule = script.match(/\.vch-window-controls \{[^}]*\}/)?.[0] ?? "";
    for (const declaration of [
      "position: relative",
      "z-index: 2500",
      "-webkit-app-region: no-drag",
      "app-region: no-drag",
    ])
      assert.ok(rule.includes(declaration), declaration);
  });

  test("proxy header rewriting drops hop-by-hop fields", () => {
    const headers = forwardHeaders(
      {
        connection: "keep-alive",
        "keep-alive": "timeout=5",
        host: "lan:8182",
        accept: "*/*",
        te: "trailers",
      },
      { host: "host:8181", protocol: "http" },
    );
    assert.equal(headers.connection, undefined);
    assert.equal(headers["keep-alive"], undefined);
    assert.equal(headers.te, undefined);
    assert.equal(headers.host, "host:8181");
    assert.equal(headers["x-forwarded-host"], "host:8181");
    assert.equal(headers["x-forwarded-proto"], "http");
    assert.equal(headers.accept, "*/*");
    // WebSocket upgrades must keep the upgrade pair.
    const upgrade = forwardHeaders(
      { connection: "Upgrade", upgrade: "websocket", host: "lan:8182" },
      { host: "host:8181", protocol: "https", keepUpgrade: true },
    );
    assert.equal(upgrade.connection, "Upgrade");
    assert.equal(upgrade.upgrade, "websocket");
  });
});
