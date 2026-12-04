/** Vistta Code Hub web extension, loaded into every IDE client through the workbench patch. */
import fs from "node:fs";

const command = (name, title, icon) => ({
  command: `codeHub.${name}`,
  title,
  category: "Vistta Code Hub",
  ...(icon ? { icon } : {}),
});

export const extensionManifest = {
  name: "code-hub",
  displayName: "Vistta Code Hub",
  publisher: "vistta",
  version: "0.1.10",
  engines: { vscode: "^1.90.0" },
  browser: "./extension.js",
  extensionKind: ["ui"],
  activationEvents: ["onStartupFinished"],
  contributes: {
    configurationDefaults: {
      "chat.byokUtilityModelDefault": "mainAgent",
      // Logo orange instead of the theme's blue accent; a user's own colorCustomizations replace this.
      "workbench.colorCustomizations": {
        focusBorder: "#ad6d32",
        "button.background": "#ad6d32",
        "button.hoverBackground": "#975c27",
        "button.border": "#ad6d32",
        "extensionButton.prominentBackground": "#ad6d32",
        "extensionButton.prominentHoverBackground": "#975c27",
        "badge.background": "#ad6d32",
        "agentsBadge.background": "#ad6d32",
        "agentsUnreadBadge.background": "#ad6d32",
        "agentsGradient.tintColor": "#ad6d32",
        "testing.coverCountBadgeBackground": "#ad6d32",
        "scmGraph.historyItemHoverDefaultLabelBackground": "#ad6d32",
        "chat.inputWorkingBorderColor1": "#ad6d32",
        "chat.workingProgressStableIconForeground": "#ad6d32",
        "welcomePage.progress.foreground": "#ad6d32",
        "list.highlightForeground": "#d9944f",
        "list.focusHighlightForeground": "#d9944f",
        "editorSuggestWidget.focusHighlightForeground": "#d9944f",
        "editorHoverWidget.highlightForeground": "#d9944f",
        "editorLink.activeForeground": "#d9944f",
        "quickInputList.focusBackground": "#6b4220",
        "menu.selectionBorder": "#ad6d32",
        "tab.activeModifiedBorder": "#ad6d32",
        "statusBarItem.prominentBackground": "#ad6d32",
        "statusBarItem.prominentHoverBackground": "#975c27",
        "progressBar.background": "#ad6d32",
        "activityBar.activeBorder": "#ad6d32",
        "activityBarBadge.background": "#ad6d32",
        "panelTitle.activeBorder": "#ad6d32",
        "inputOption.activeBorder": "#ad6d32",
        "checkbox.selectBorder": "#ad6d32",
        "statusBar.focusBorder": "#ad6d32",
        "statusBar.debuggingBackground": "#ad6d32",
        "statusBarItem.remoteBackground": "#ad6d32",
        "statusBarItem.remoteHoverBackground": "#975c27",
        "statusBarItem.focusBorder": "#ad6d32",
        "notificationLink.foreground": "#d9944f",
        "textLink.foreground": "#d9944f",
        "textLink.activeForeground": "#e0a468",
        // Dragging a panel edge shows a faint neutral line instead of the accent.
        "sash.hoverBorder": "#e0a4684d",
      },
    },
    configuration: {
      title: "Vistta Code Hub",
      properties: {
        "codeHub.shareOnLan": {
          type: "boolean",
          default: false,
          scope: "application",
          order: 1,
          markdownDescription:
            "Share this workspace with paired devices on the local network. Remembered across restarts. [Pair a device](command:codeHub.pairDevice)",
        },
        "codeHub.startAtLogin": {
          type: "boolean",
          default: false,
          scope: "application",
          ignoreSync: true,
          order: 2,
          description:
            "Start Code Hub when you log in to Windows or Linux. Requires the desktop app. The OS registration is the source of truth; this does not run before login.",
        },
        "codeHub.startMinimized": {
          type: "boolean",
          default: false,
          scope: "application",
          ignoreSync: true,
          order: 2.5,
          description:
            "Start the desktop app hidden in the tray on every launch. The hub and IDE keep running; use Show / Hide in the tray to open the IDE.",
        },
        "codeHub.hostName": {
          type: "string",
          default: "",
          scope: "application",
          ignoreSync: true,
          order: 3,
          description: "Name of this Code Hub host.",
        },
        "codeHub.projectsRoot": {
          type: "string",
          default: "",
          scope: "application",
          ignoreSync: true,
          order: 4,
          description: "Root folder for projects on this host.",
        },
        "codeHub.serverPort": {
          type: "integer",
          default: 8181,
          minimum: 1,
          maximum: 65535,
          scope: "application",
          ignoreSync: true,
          order: 5,
          description:
            "Shared HTTP / HTTPS port. Restart the host after changing it.",
        },
        "codeHub.idePort": {
          type: "integer",
          default: 8281,
          minimum: 1,
          maximum: 65535,
          scope: "application",
          ignoreSync: true,
          order: 6,
          description:
            "Loopback port for the IDE. Changing this restarts the IDE and disconnects its sessions.",
        },
        "codeHub.logLevel": {
          type: "string",
          default: "info",
          enum: ["debug", "info", "warn", "error"],
          scope: "application",
          ignoreSync: true,
          order: 7,
          description: "Minimum host log level.",
        },
        "codeHub.workspaceTrust": {
          type: "boolean",
          default: false,
          scope: "application",
          ignoreSync: true,
          order: 8,
          description: "Enable workspace trust in the IDE.",
        },
        // Window default of a `?vch=chat` window (the Android app's Chat action).
        "codeHub.chatOnly": {
          type: "boolean",
          default: false,
          scope: "application",
          ignoreSync: true,
          order: 9,
          description:
            "Show only the Chat in IDE windows: the side bar, panel and editors stay closed. The Android app's Chat action turns this on for its own window.",
        },
        "codeHub.experimentalHarness": {
          type: "boolean",
          default: false,
          scope: "application",
          order: 10,
          tags: ["experimental"],
          markdownDescription:
            "Add the experimental **Agent Hub** chat session type: Code Hub's own agent loop on the model you pick (Copilot, your own keys, Ollama…). Sessions are stored on this host, so every device sees them and can follow a running reply. Reload the window after changing this.",
        },
        "codeHub.harness.allowedTools": {
          type: ["array", "null"],
          items: { type: "string", minLength: 1 },
          default: null,
          scope: "window",
          restricted: true,
          markdownDescription:
            "Limit Agent Hub to these exact tool IDs. `null` adds no restriction; an empty list disables all tools. Workspace and agent selections can narrow the user policy, but cannot add tools it excludes. Native tool confirmations still apply.",
        },
      },
    },
    commands: [
      command("menu", "Show Options", "$(settings-gear)"),
      command("openSettings", "Open Settings", "$(settings-gear)"),
      command("toggleSharing", "Share on LAN (Toggle)", "$(broadcast)"),
      command("pairDevice", "Pair a Device…", "$(device-mobile)"),
      command("computers", "Other Computers", "$(remote-explorer)"),
      command("addComputer", "Add Computer…", "$(add)"),
      command("projects", "Projects", "$(folder)"),
      command("devices", "Paired Devices", "$(device-mobile)"),
      command("extensions", "Extensions", "$(extensions)"),
      command("logs", "Show Logs", "$(output)"),
      command("configure", "Host Settings", "$(settings-gear)"),
      command("openInBrowser", "Open in Browser", "$(link-external)"),
      command("restartIde", "Restart IDE", "$(debug-restart)"),
    ],
  },
};

export const extensionScript = fs.readFileSync(
  new URL("./extension-client.js", import.meta.url),
  "utf8",
);

/**
 * Experimental Agent Hub chat: a Node extension in the IDE's extension host on the host computer,
 * next to the model providers. code-server enables proposed APIs for every extension.
 */
export const harnessManifest = {
  name: "code-hub-harness",
  displayName: "Agent Hub",
  description:
    "Experimental Code Hub agent sessions, shared with every device. Enable codeHub.experimentalHarness.",
  publisher: "vistta",
  version: "0.0.2",
  engines: { vscode: "^1.104.0" },
  main: "./extension.js",
  extensionKind: ["workspace"],
  activationEvents: ["onStartupFinished"],
  enabledApiProposals: [
    "chatSessionsProvider",
    "chatParticipantPrivate",
    "chatProvider",
  ],
  contributes: {
    // Proxy models targeted at the harness session type: they give harness sessions their own model picker.
    languageModelChatProviders: [
      {
        vendor: "vistta-harness",
        displayName: "Agent Hub",
        when: "config.codeHub.experimentalHarness",
      },
    ],
    chatSessions: [
      {
        type: "vistta-harness",
        name: "vistta",
        displayName: "Agent Hub",
        description:
          "Experimental Code Hub agent: shared with every device, runs on any model you choose",
        welcomeTitle: "Agent Hub",
        welcomeMessage:
          "Experimental. Sessions are shared with every paired device and follow a running reply live.",
        inputPlaceholder: "Ask Agent Hub",
        order: 10,
        // Registers the session type's chat agent, which the extension's participant implements.
        canDelegate: true,
        customAgentTarget: "github-copilot",
        // Shows the model picker with the harness's own entries (see the proxy models in harness-extension.js).
        requiresCustomModels: true,
        when: "config.codeHub.experimentalHarness",
      },
    ],
  },
};

export const harnessScript = fs.readFileSync(
  new URL("./harness-extension.js", import.meta.url),
  "utf8",
);
