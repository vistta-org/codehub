# Chat-only view

Status: **Phase 1 implemented** (Chat in the Android app). Phase 2 is planned.
Phase 3 is redesigned as **Agent Hub**; its spike is implemented behind
`codeHub.experimentalHarness`.

## Goal

On a phone, a user often wants only the IDE's Chat: ask a question, start an
agent task, or check a running session. The full IDE is hard to use on a small
screen. The chat-only view opens the IDE's Chat for a paired computer and hides
everything else.

The chat-only view must keep what the IDE's Chat already has:

- the same chat sessions as the desktop IDE and every other client;
- the same models (including BYOK models such as Ollama) and agent tools;
- the same workspace context (open project, files, terminal).

## Current state

- The Android client opens the full IDE in a pinned, full-screen WebView
  (`openIde(computer, target)` in `client/api.js`). It signs in with a one-time
  ticket. `target` is any IDE path, for example `/?folder=…`. **Chat** uses the
  same flow with a chat marker (Phase 1).
- `hub/workbench.js` already stores the Chat session index and session logs in
  server-side storage. Every client sees the same sessions, and open
  conversations refresh from logs written by other clients.
- Live refresh uses the existing IDE remote-file connection, not a second chat
  engine or hub API. A one-second check detects new host content. The visible
  transcript is rebuilt in place, while the composer and its draft are retained.
  A request running on the current client is not replaced; the host update is
  applied when it finishes.
- A client saves a session as soon as one of its requests starts or finishes
  (the stock workbench saves only on its periodic storage flush, about once a
  minute), so the other clients see the reply right away.
- What a client loads from the log (a refresh, or opening a session) is its
  write baseline. A reply another client is still streaming loads as cancelled;
  that is never written back, so it cannot erase the streaming client's reply.
- **Local replies are live on every client** (`/api/chat/live`, an in-memory
  hub store in `hub/chat-live.js`). The window that runs a Local reply saves its
  log every second while the reply changes, and sends a heartbeat to the hub
  every 10 seconds. A reply that waits for a confirmation or an answer still
  runs. The running window never reloads its own reply from the log. Other
  windows load that reply as running ("Replying on
  another device…"), not cancelled. Its pending confirmation or question card
  shows there as a native card, and the first answer from any client goes back
  to the running window. A tool row that still runs shows as in progress. While
  the reply runs, other windows do not send into that session; they show a
  message and keep the draft. A window that stops its heartbeat for 30 seconds
  no longer counts as running. A hub restart clears the live state.
- The Code Hub web extension (`hub/extension-client.js`) loads in every client
  and can run workbench commands.
- The chat agent and tools run in the IDE. The hub has no chat API of its own.

## Approach

Reuse the IDE's own Chat. Do not build a second chat engine. A separate engine
would lose agent tools, workspace context and session sharing.

### Phase 1: chat layout in the IDE WebView (implemented)

1. Each computer card in the client has a **Chat** button next to **Open IDE**,
   and each project row has a chat button (`openChat` in `client/api.js`).
2. The client adds `vch=chat` to the IDE target (`chatPath` in
   `client/hosts.js`), for example `/?folder=…&vch=chat`. Without a project,
   code-server opens the last folder and keeps the marker.
3. The workbench patch (`hub/workbench.js`) reads the marker from the page URL.
   A chat window gets window-only `configurationDefaults`
   (`CHAT_LAYOUT_DEFAULTS`): no activity bar, status bar, layout controls or
   startup editor, and `codeHub.chatOnly: true`. The user's own settings still
   win.
4. The Code Hub web extension sees `codeHub.chatOnly` on activation. It closes
   the side bar and the panel, opens the Chat and maximizes the secondary side
   bar.
5. Layout state does not reach other windows. Workbench layout state is in
   shared server storage, and a test showed that a maximized Chat leaked into
   the next normal IDE window. A chat window therefore has
   `remoteStorageEnabled: false`: its UI state stays in the phone's WebView.
   Chat sessions still sync, because the shared session index and the session
   logs are files on the server.
6. `codeHub.chatOnly` is visible in Settings. A hidden setting
   (`included: false`) is not registered, so the extension could not read it.
   If a user turns it on, every IDE window shows only the Chat.

Not done yet: a mobile style for the Chat view (larger touch targets, an input
box that stays above the on-screen keyboard). Check it on a device first.

Result: a phone gets the full Chat with no new hub route and no new security
surface. The pairing, ticket and pinned-CA flow stays the same.

### Phase 2: session list in the app

1. Add `GET /api/chat/sessions` (auth level `device`). It reads the shared
   session index that `hub/workbench.js` writes (`.vch-shared-index`) and
   returns id, title, last message date and workspace.
2. Show a **Chats** node under each computer in the client tree.
3. Tapping a session opens the Phase 1 chat layout with that session
   (for example `&vch=chat&session=<id>`). The extension opens the session by id.
4. Optional: a **New chat** action opens an empty session.

The API is read-only. It does not send messages, so it does not need a model
or an agent on the hub.

### Phase 3: Agent Hub (spike implemented, experimental)

The original plan was a native composer that drives the IDE's own Chat through
an open IDE window. The spike showed a better route: VS Code's chat sessions API
(`chatSessionsProvider`, the API behind Copilot CLI and Cloud sessions) lets
Code Hub add its **own session type** with its own agent loop, while the IDE's
Chat UI, model picker and session list stay the same. The hub stores the
sessions, so they are shared and live on every client, and a native composer
can later use the same hub API.

Turn it on with **Code Hub: Experimental Harness** (`codeHub.experimentalHarness`)
and reload. **Agent Hub** then appears in the Chat's session-type picker,
next to Local, Cloud and Copilot, for a new chat. In an open conversation it
appears under **Continue In**: the conversation continues in a new harness
session whose first message carries its history.

```
IDE Chat (any client: desktop, browser, phone WebView)
  │  session type "vistta-harness"
  ▼
vistta.code-hub-harness (Node extension host on the host computer)
  │  agent loop: shared history → model chosen in the Chat (vscode.lm)
  │  streams the reply to the Chat and mirrors it to the hub
  ▼
hub /api/harness/sessions (hub/harness.js, data/harness/<id>.json)
  ▲  other clients list the sessions and follow a running reply
```

How it works:

1. `hub/harness-extension.js` is installed as the Node extension
   `vistta.code-hub-harness` (`extensionKind: ["workspace"]`). It contributes the
   `vistta-harness` chat session type, a session controller, a content provider
   and the chat participant that runs the loop.
2. **Model picker.** The Chat shows a model picker for a session type only when
   its contribution sets `requiresCustomModels` and models target it. The
   harness registers a model provider (vendor `vistta-harness`, `chatProvider`
   proposal) with one entry per available model, each with
   `targetChatSessionType: "vistta-harness"`, and runs the chosen entry on the
   real model. Any provider works: a Copilot plan, BYOK keys, Ollama or any
   extension that registers models. Models of other session types (vendors that
   are a `chatSessions` type, such as Copilot CLI's) are left out. The harness
   never handles credentials.
3. **Tools.** Harness offers up to 128 registered tools after applying the
   user and workspace allowlists, the selected agent's tools, and the current
   tool-picker selection. It checks the policy again before invoking a tool.
   The harness runs the tool-calling loop (up to 30 rounds): each permitted call goes through
   `vscode.lm.invokeTool` with the request's `toolInvocationToken`, so the Chat
   shows its usual tool progress and confirmations. Results in prompt-tsx form
   (Copilot's tools) are turned into plain text, which every provider reads.
   The workbench shares tool rows in transcript order and uses its native tool
   renderer on other clients. Model context still keeps only the text of earlier
   replies, not the tool results.
   **Approvals from any client.** Other clients show the native confirmation
   card with the same title as the originating window: the terminal card with
   the same command, or a plain Allow/Skip card (for example "Allow reading
   external directory?"). The mirrored command is read-only. **Allow** applies
   once; **Skip** declines the tool. Persistent approval options stay in the
   originating window. The origin rejects a remote answer if the command or the
   tool input has changed. Prompts with custom buttons, sandbox changes, extra
   approval warnings, a display-only command override, or another tool-specific
   card still need a decision in the originating window. A mirrored tool row
   that still waits shows as in progress, not as done.
   **Question cards from any client.** When the model asks questions
   (`vscode_askQuestions`), other clients show the same native question card.
   The first set of answers from any client goes to the running window, as if
   typed there.
   The instructions list the workspace folders, so the model uses real paths
   instead of guessing one outside the workspace.
4. The harness calls the hub on loopback (`VCH_HUB_URL`, set by the hub when it
   starts code-server). Each turn has a `writer` key: only the extension host
   that started the reply can write to it. A turn is stored under the IDE's own
   request id, so the client that sent it recognises it as its own. A new turn
   also names the last turn its window still shows (`after`). When the user edits
   an earlier request, VS Code drops the later turns in that window; the hub
   drops them too, and every other client removes them from its transcript.
   The model context uses only the kept turns.
5. Open harness conversations are live on every client (`installHarnessLive` in
   `hub/workbench.js`). The patched workbench reads a session's history from the
   hub, polls it every second, and hands changes to the workbench's session
   restorer, which applies them in place: a reply streaming on another device
   grows in the transcript (marked *Replying…*), and new messages appear. Changes
   wait while a request runs in the current window. The session list refreshes
   every 2 seconds.
6. A running turn with no writes for 60 seconds is reported as interrupted. The
   harness sends a heartbeat every 15 seconds while a turn runs, so a tool that
   runs long or waits for approval keeps the turn alive; only a client that went
   away is reported.
7. "Continue In" normally lists only built-in agents; a workbench patch adds the
   harness. A request without a model choice (such as that handoff) uses the
   first harness model entry, because the extension host's own fallback accepts
   only a Copilot default model.

Findings from the spike (code-server 4.143.1, VS Code 1.143.1):

- code-server enables proposed APIs for every extension, so no launch flag is
  needed. The extension declares `chatSessionsProvider`, `chatParticipantPrivate`
  and `chatProvider`.
- A session type gets its chat agent only with `canDelegate: true` in its
  `chatSessions` contribution; otherwise `createChatParticipant` fails with
  "Unknown agent".
- `vscode.lm` reaches only models whose provider runs in the **same extension
  host**. The Code Hub web extension (browser worker) therefore cannot use
  Copilot or BYOK models; the harness must be a Node (`workspace`) extension.
  This is also where it should run: on the host, with workspace access.
- code-server keeps the Node extension host for 3 hours after a client
  disconnects (reconnection grace time), so a phone that closes its WebView
  does not end a running reply.
- In agent mode the model picker of a session type lists only models that
  support tool calling.

### Configure Harness permissions and agents

Set `codeHub.harness.allowedTools` in User Settings or Workspace Settings.
Use exact tool IDs, `[]` for no tools, or `null` for no additional restriction.
When both User and Workspace Settings specify a list, a tool must be in both.
The **Configure Tools** picker narrows the current session's tool selection.
These settings do not grant approval to run a tool. VS Code still controls
native confirmations. Untrusted workspaces cannot invoke tools through Harness.

Harness chats show the native **Permissions** picker. **Default permissions**
asks for each confirmation, except where your approval settings already allow
the tool or command. **Allow all** runs the permitted tools without asking.
**Autopilot** approves the same way as Allow all; Harness does not add its own
"continue until done" behavior. To remember an approval, use the options on the
confirmation in the window that runs the reply: **Allow in this Session**, or
the terminal card's options to always allow the same command
(`chat.tools.terminal.autoApprove`).
For example, to restrict a workspace to reading and searching files with the
bundled tools:

```json
{
  "codeHub.harness.allowedTools": ["copilot_readFile", "copilot_findFiles", "copilot_findTextInFiles"]
}
```

In a Harness chat, use the native **Agent** picker to select an existing
`.github/agents/*.agent.md` profile. Harness uses the profile's instructions
and tool selection. The picker can select an available profile-preferred model.
The session list records the last agent used; each window can choose an agent
for its next request. To try a read-only reviewer, create
`.github/agents/reviewer.agent.md` in your workspace:

```markdown
---
name: Reviewer
description: Review code without changing it
tools: ['read', 'search']
---
Review the code. Cite findings with file paths. Do not edit files or run commands.
```

The profile's tool list limits the tools this request may invoke. It is not a
filesystem sandbox. Harness excludes built-in subagent tools because they
cannot enforce the originating request's policy. Device-specific approval
roles are not part of this configuration.

### Not done yet

- Keep tool calls and results in the shared history, so later turns (and other
  clients) know what earlier tools returned; today only reply text is kept.
- Context management (token use): see "Context and token use" below.
- Android native composer on `/api/harness/*`, with the Phase 1 chat window as
  the fallback.
- Replace polling with a hub event stream if many sessions are open at once.
- Subscriptions that are only usable through their own CLI (Claude Code, Codex)
  can become further session types that wrap the official CLI or SDK. Never
  reuse their login tokens in Code Hub's own loop.

### Context and token use (planned)

The harness resends the whole conversation every round, plus up to 128 tool
schemas. Cost grows with history and with how much the tools read. In order of
value:

1. **Keep the prompt cache warm.** Providers cache an unchanged prompt prefix
   (Anthropic, OpenAI, Gemini, DeepSeek; Ollama keeps its KV cache). The harness
   already sends an append-only history after fixed instructions. Keep it that
   way: a stable, sorted tool list, no timestamps or changing text early in the
   prompt, and never rewrite earlier turns.
2. **Fewer tool schemas.** Offer a core set (read, search, edit, terminal) and
   load the rest on demand; 128 schemas can cost more than the conversation.
3. **Trim and compact.** Cap tool results (large file reads, terminal output);
   when the history nears the model's `maxInputTokens`, replace old turns with a
   summary written by a small model. Compact at fixed points, not every turn,
   so the cached prefix survives.
4. **Workspace retrieval (RAG).** A per-project index on the host: code split
   along functions/classes, embedded with a local model (Ollama, e.g.
   `nomic-embed-text`) or a provider's embedding API, stored next to the
   project, and updated from file watches. Expose it as a `search_codebase`
   tool, so the model asks for context instead of reading whole files, and
   combine it with exact text search (ripgrep), which beats embeddings for
   symbols and names. Because the hub owns the index, the phone and every
   window share it.

RAG mainly saves tokens on large repositories and on "where is X" questions; on
small projects, 1-3 save more. Measure first: log prompt, cached and output
tokens per turn (where the provider reports usage) before building the index.

API (`device` level; every write also needs the `x-vch-request: 1` header):

| Route | Purpose |
| ----- | ------- |
| `GET /api/harness/sessions` | Session summaries, newest first. |
| `POST /api/harness/sessions` | Create a session (`{ title }`). |
| `GET /api/harness/sessions/:id` | Session with all turns. |
| `DELETE /api/harness/sessions/:id` | Delete a session. |
| `POST /api/harness/sessions/:id/turns` | Start a turn (`{ prompt, model, agent, id, after }`; `agent`, the IDE request `id` and `after` optional). `after` is the last turn the client still shows (`null`: none); later turns are removed. Returns `{ turn, writer }`. 409 while one runs, or when `after` is not in the session. |
| `POST /api/harness/sessions/:id/turns/:turn/chunks` | Append reply text (`{ writer, text }`). |
| `POST /api/harness/sessions/:id/turns/:turn/end` | End a turn (`{ writer, status, error }`). |
| `POST /api/harness/sessions/:id/turns/:turn/heartbeat` | Keep a quiet running turn alive (`{ writer }`). |
| `POST /api/harness/sessions/:id/turns/:turn/tools` | Mirror display-only tool rows with their offsets in the reply (`{ tools }`). |
| `POST /api/harness/sessions/:id/approvals` | Publish the running turn's pending approval (`{ turnId, toolCallId, title, message, command, language, questions }`; without `command` it is a plain Allow/Skip confirmation, with `questions` a question card); returns it with its `id`. |
| `GET /api/harness/sessions/:id/approvals/:approval` | The approval, with `decision` once answered. 404 when it is no longer pending. |
| `POST /api/harness/sessions/:id/approvals/:approval` | Answer it (`{ decision: "accept" \| "skip", answers }`; `answers` only for an accepted question card). 409 if already answered. |
| `DELETE /api/harness/sessions/:id/approvals/:approval` | Clear it (the running window settled it). |

Local chat live state (`device` level; `:id` is the Local chat session id):

| Route | Purpose |
| ----- | ------- |
| `GET /api/chat/live/:id` | `{ requestId, approval, version }`: the running request and its pending approval, if any. |
| `POST /api/chat/live/:id/heartbeat` | The caller's window runs this request (`{ requestId }`). |
| `POST /api/chat/live/:id/end` | The request ended (`{ requestId }`). |
| `POST /api/chat/live/:id/approvals` | Same body and answers as the Harness approvals; `turnId` is the running request. `GET`, `POST` and `DELETE` on `/approvals/:approval` work the same way. |

## Security

- Phase 1 uses the existing ticket and IDE session cookie. No change.
- Phase 2 adds one `device` route. It must return only metadata, never session
  contents, unless the request has a valid device token or IDE session cookie.
- Revoking a device must end chat access in the same way as IDE access.
- Harness routes are `device` level, so revoking a device ends harness access
  too. Writes need the `x-vch-request` header, which defeats drive-by posts to
  the trusted loopback listener. Session IDs are UUIDs, never file paths.

## Tests

- Client (`tests/client.test.js`): `chatPath` adds the marker to the same IDE
  path and never leaves the computer's origin.
- Workbench (`tests/workbench.test.js`): a `?vch=chat` window gets the chat
  defaults and `remoteStorageEnabled: false`; other windows are unchanged. Live
  refresh tests cover host-written content, transcript rebuilding, writer
  ownership and protection of a locally running request.
- Extension (`tests/extension.test.js`): `codeHub.chatOnly` opens the Chat
  layout; without it the layout is unchanged.
- Harness (`tests/harness.test.js`): one running turn per session, writes only
  by its writer, stale turns become interrupted, a heartbeat keeps a quiet turn
  alive, sessions survive a restart; an approval is answered once and ends with
  its turn, and a tool waiting for approval in one window is answered from
  another; the
  extension replies on the chosen model, mirrors the reply, sends the shared
  history and keeps the IDE request id, and an open session gets the hub's history and every later change. `tests/hub.test.js`
  checks the proof header and the device credential on HTTPS.
- Planned (Phase 2): `/api/chat/sessions` requires a device token on HTTPS,
  reads the shared index, and handles a missing or invalid index file.

## Open questions

- Chat in the editor area or in a maximized side bar: which works better on a
  phone keyboard? Phase 1 uses the maximized secondary side bar.
- Should the desktop app also get a "Chat only" window?
- Which workspace should a chat start in when the computer has several projects?
  Phase 1 uses the chosen project, or the IDE's last folder.
