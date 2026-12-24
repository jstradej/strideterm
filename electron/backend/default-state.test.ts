import { describe, expect, test } from "vitest";
import {
  createAccessToken,
  createDefaultState,
  normalizeWorkspace,
  normalizeState,
  normalizeWorkspaceGrid,
  TELEGRAM_QUESTION_FORWARD_MIGRATION,
} from "./default-state.js";
import { resolveRemoteBindHost } from "../../config/app-config.js";

describe("default state", () => {
  test("the agent topic setting defaults on and preserves an explicit opt-out", () => {
    expect(createDefaultState().settings.notifications.agentTopic).toBe(true);
    expect(normalizeState({ settings: { notifications: {} } }).settings.notifications.agentTopic).toBe(true);
    const optedOut = normalizeState({ settings: { notifications: { agentTopic: false } } });
    expect(optedOut.settings.notifications.agentTopic).toBe(false);
    expect(normalizeState(normalizeState(optedOut)).settings.notifications.agentTopic).toBe(false);
  });

  test("OSC 7501 program status defaults on and preserves an explicit opt-out", () => {
    expect(createDefaultState().settings.notifications.programStatus).toBe(true);
    expect(normalizeState({ settings: { notifications: {} } }).settings.notifications.programStatus).toBe(true);
    const optedOut = normalizeState({ settings: { notifications: { programStatus: false } } });
    expect(optedOut.settings.notifications.programStatus).toBe(false);
    expect(normalizeState(optedOut).settings.notifications.programStatus).toBe(false);
  });

  test("background activity interruptions require an opt-in and survive normalization", () => {
    expect(createDefaultState().settings.notifications.notifyOnActivity).toBe(false);
    expect(normalizeState({ settings: { notifications: {} } }).settings.notifications.notifyOnActivity).toBe(false);
    const configured = normalizeState({ settings: { notifications: { notifyOnActivity: true } } });
    expect(normalizeState(configured).settings.notifications.notifyOnActivity).toBe(true);
  });

  test("createAccessToken returns a non-trivial token", () => {
    const token = createAccessToken();
    // 32 random bytes base64url-encoded = 43 chars (no padding). Anything
    // shorter than that would mean we have downgraded the entropy budget.
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test("default state ships with remote access disabled and empty workspaces", () => {
    // Remote access binds the LAN port the moment the app launches. Defaulting
    // to disabled keeps the auth-protected endpoint off the network until the
    // user opts in via Settings.
    const state = createDefaultState();
    expect(state.settings.remoteAccess.enabled).toBe(false);
    expect(state.workspaces).toEqual([]);
  });

  test("Jira normalization preserves APIM header and client certificate metadata across persistence rounds", () => {
    const connection = {
      id: "jira-apim-test",
      profileId: "profile-a",
      label: "Gateway Jira",
      enabled: true,
      deployment: "data-center",
      webUrl: "https://jira.example.test",
      apiBaseUrl: "https://gateway.example.test/jira-prefix",
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      clientCertificatePath: "C:\\test-fixtures\\client.pfx",
      auth: { kind: "dc-apim", secretRef: "jira:test:key", passphraseRef: "jira:test:passphrase" },
      accountPurpose: "technical",
    };
    const once = normalizeState({ settings: { integrations: { jira: { connections: [connection] } } } });
    const twice = normalizeState(JSON.parse(JSON.stringify(once)));

    for (const state of [once, twice]) {
      expect(state.settings.integrations.jira.connections[0]).toMatchObject({
        subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
        clientCertificatePath: "C:\\test-fixtures\\client.pfx",
        auth: { kind: "dc-apim", secretRef: "jira:test:key", passphraseRef: "jira:test:passphrase" },
      });
    }
  });

  test("Jira poll intervals are kept between 15 minutes and 1 hour", () => {
    const base = {
      enabled: true,
      deployment: "data-center",
      webUrl: "https://jira.example.test",
      auth: { kind: "dc-pat", secretRef: "jira:test:pat" },
    };
    const state = normalizeState({
      settings: {
        integrations: {
          jira: {
            connections: [
              { ...base, id: "fast", label: "Fast", pollSeconds: 120 },
              { ...base, id: "slow", label: "Slow", pollSeconds: 7200 },
              { ...base, id: "unset", label: "Unset" },
            ],
          },
        },
      },
    });
    expect(state.settings.integrations.jira.connections.map((connection) => connection.pollSeconds)).toEqual([
      900, 3600, 900,
    ]);
    expect(normalizeState({}).settings.integrations.jira.defaultPollSeconds).toBe(900);
  });

  test("Jira normalization keeps a Cloud API token connection and drops a removed auth kind without throwing", () => {
    const base = {
      profileId: "profile-a",
      enabled: true,
      deployment: "cloud",
      webUrl: "https://example.atlassian.net",
      apiBaseUrl: "https://example.atlassian.net",
      accountPurpose: "personal",
    };
    const persisted = {
      settings: {
        integrations: {
          jira: {
            connections: [
              {
                ...base,
                id: "jira-token",
                label: "Token",
                cloudId: "cloud-1",
                auth: { kind: "cloud-api-token", secretRef: "jira:jira-token:api-token", email: "me@example.com" },
              },
              { ...base, id: "jira-removed", label: "Removed", auth: { kind: "oauth-3lo", brokerGrantRef: "grant" } },
            ],
          },
        },
      },
    };
    const once = normalizeState(persisted);
    const twice = normalizeState(JSON.parse(JSON.stringify(once)));
    for (const state of [once, twice]) {
      expect(state.settings.integrations.jira.connections.map((item) => item.id)).toEqual(["jira-token"]);
      expect(state.settings.integrations.jira.connections[0]).toMatchObject({
        cloudId: "cloud-1",
        auth: { kind: "cloud-api-token", secretRef: "jira:jira-token:api-token", email: "me@example.com" },
      });
    }
  });

  test("Jira normalization preserves valid persisted connection health and drops malformed values", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          jira: {
            connections: [
              {
                id: "jira-health",
                profileId: "profile-a",
                label: "Jira",
                enabled: true,
                deployment: "data-center",
                webUrl: "https://jira.example.test",
                apiBaseUrl: "https://jira.example.test",
                auth: { kind: "dc-pat", secretRef: "jira:health" },
                accountPurpose: "personal",
                status: "unavailable",
                health: { state: "permission-denied", checkedAt: "2026-10-28T12:00:00Z", retryAfterMs: 3000 },
              },
              {
                id: "jira-invalid-health",
                profileId: "profile-a",
                label: "Jira invalid",
                enabled: true,
                deployment: "data-center",
                webUrl: "https://jira.example.test",
                apiBaseUrl: "https://jira.example.test",
                auth: { kind: "dc-pat", secretRef: "jira:invalid" },
                accountPurpose: "personal",
                status: "broken",
                health: { state: "secret", checkedAt: {} },
              },
            ],
          },
        },
      },
    });

    expect(state.settings.integrations.jira.connections[0]).toMatchObject({
      status: "unavailable",
      health: { state: "permission-denied", checkedAt: "2026-10-28T12:00:00Z", retryAfterMs: 3000 },
    });
    expect(state.settings.integrations.jira.connections[1]).not.toHaveProperty("status");
    expect(state.settings.integrations.jira.connections[1]).not.toHaveProperty("health");
  });

  test("respects removing built-in tab templates, including an empty list, on subsequent saves and reloads", () => {
    const initial = normalizeState({});
    const onlyCustom = [{ id: "my-tab", title: "My tab", command: "echo hello", icon: "T" }];
    expect(normalizeState({ ...initial, tabTemplates: onlyCustom }).tabTemplates).toEqual(onlyCustom);
    expect(normalizeState({ ...initial, tabTemplates: [] }).tabTemplates).toEqual([]);
  });

  test("normalizeState migrates legacy tabTemplates by adding copilot after gemini", () => {
    // Simulate a pre-Copilot user whose state was saved before the provider was added.
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "", icon: "\u{1F4BB}" },
        { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
        { id: "codex", title: "Codex", command: "codex", icon: "\u{1F9E0}" },
        { id: "gemini", title: "Gemini CLI", command: "gemini", icon: "\u2728" },
        { id: "devserver", title: "Dev Server", command: "npm run dev", icon: "\u{1F680}" },
      ],
    });

    const ids = state.tabTemplates.map((t) => t.id);
    expect(ids).toContain("copilot");
    // Must sit right after the last built-in agent (gemini) for a tidy group
    const geminiIdx = ids.indexOf("gemini");
    const copilotIdx = ids.indexOf("copilot");
    expect(copilotIdx).toBe(geminiIdx + 1);

    const copilot = state.tabTemplates[copilotIdx];
    expect(copilot).toMatchObject({ id: "copilot", title: "GitHub Copilot", command: "copilot" });
  });

  test("normalizeState does not duplicate copilot template if user already has one", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "copilot", title: "My Copilot", command: "copilot --model gpt-5.4" },
      ],
    });
    const copilotEntries = state.tabTemplates.filter((t) => t.id === "copilot" || t.command?.startsWith("copilot"));
    expect(copilotEntries).toHaveLength(1);
    // User's customized entry is preserved — not clobbered by the default
    expect(copilotEntries[0].title).toBe("My Copilot");
  });

  test("normalizeState falls back to appending copilot when no agent anchors exist", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "devserver", title: "Dev Server", command: "npm run dev" },
      ],
    });
    // No claude/codex/gemini anchor — copilot should still be added (appended).
    const ids = state.tabTemplates.map((t) => t.id);
    expect(ids).toContain("copilot");
  });

  test("normalizeState migrates legacy tabTemplates by adding opencode right after copilot", () => {
    // Copilot already migrated in; opencode's anchor list must prefer "copilot"
    // over gemini/codex/claude, otherwise it would land in the wrong slot.
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
        { id: "codex", title: "Codex", command: "codex", icon: "\u{1F9E0}" },
        { id: "gemini", title: "Gemini CLI", command: "gemini", icon: "✨" },
        { id: "copilot", title: "GitHub Copilot", command: "copilot", icon: "\u{1F419}" },
        { id: "devserver", title: "Dev Server", command: "npm run dev", icon: "\u{1F680}" },
      ],
    });

    const ids = state.tabTemplates.map((t) => t.id);
    expect(ids).toContain("opencode");
    const copilotIdx = ids.indexOf("copilot");
    const opencodeIdx = ids.indexOf("opencode");
    expect(opencodeIdx).toBe(copilotIdx + 1);

    const opencode = state.tabTemplates[opencodeIdx];
    expect(opencode).toMatchObject({ id: "opencode", title: "OpenCode", command: "opencode" });
  });

  test("normalizeState places opencode after the last built-in agent when copilot is absent", () => {
    // No copilot anchor present — opencode should fall back to the same
    // gemini/codex/claude anchor order copilot itself uses.
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
        { id: "codex", title: "Codex", command: "codex", icon: "\u{1F9E0}" },
        { id: "gemini", title: "Gemini CLI", command: "gemini", icon: "✨" },
        { id: "devserver", title: "Dev Server", command: "npm run dev", icon: "\u{1F680}" },
      ],
    });

    const ids = state.tabTemplates.map((t) => t.id);
    const geminiIdx = ids.indexOf("gemini");
    // copilot is migrated in first (per anchor list gemini/codex/claude), so
    // opencode ends up right after it.
    const copilotIdx = ids.indexOf("copilot");
    expect(copilotIdx).toBe(geminiIdx + 1);
    const opencodeIdx = ids.indexOf("opencode");
    expect(opencodeIdx).toBe(copilotIdx + 1);
  });

  test("normalizeState does not duplicate opencode template if user already has one", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "opencode", title: "My OpenCode", command: "opencode --profile work" },
      ],
    });
    const opencodeEntries = state.tabTemplates.filter((t) => t.id === "opencode" || t.command?.startsWith("opencode"));
    expect(opencodeEntries).toHaveLength(1);
    // User's customized entry is preserved — not clobbered by the default
    expect(opencodeEntries[0].title).toBe("My OpenCode");
  });

  test("default tab templates include every built-in agent provider", () => {
    const state = createDefaultState();
    const ids = state.tabTemplates.map((tpl) => tpl.id);
    expect(ids).toContain("claude");
    expect(ids).toContain("codex");
    expect(ids).toContain("gemini");
    expect(ids).toContain("copilot");

    const copilot = state.tabTemplates.find((tpl) => tpl.id === "copilot");
    expect(copilot).toMatchObject({ title: "GitHub Copilot", command: "copilot" });
    expect(copilot!.icon).toBeTruthy();
  });

  test("default tab templates include PowerShell right after Shell", () => {
    const state = createDefaultState();
    const ids = state.tabTemplates.map((tpl) => tpl.id);
    const shellIdx = ids.indexOf("shell");
    const psIdx = ids.indexOf("powershell");
    expect(shellIdx).toBeGreaterThanOrEqual(0);
    expect(psIdx).toBe(shellIdx + 1);

    const ps = state.tabTemplates[psIdx];
    expect(ps).toMatchObject({ id: "powershell", title: "PowerShell", command: "powershell" });
    expect(ps.icon).toBeTruthy();
  });

  const isWindows = process.platform === "win32";

  test.runIf(isWindows)("normalizeState on Windows adds powershell/pwsh/git-bash/wsl after shell", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "", icon: "\u{1F4BB}" },
        { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
      ],
    });
    const ids = state.tabTemplates.map((t) => t.id);
    expect(ids).toContain("powershell");
    expect(ids).toContain("pwsh");
    expect(ids).toContain("git-bash");
    expect(ids).toContain("wsl");
  });

  test.runIf(isWindows)("normalizeState does not duplicate powershell template if user already has one", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "" },
        { id: "powershell", title: "PS 7", command: "pwsh -NoLogo" },
      ],
    });
    const psEntries = state.tabTemplates.filter((t) => t.id === "powershell");
    expect(psEntries).toHaveLength(1);
    expect(psEntries[0].title).toBe("PS 7");
  });

  test.runIf(!isWindows)("normalizeState on non-Windows adds bash/zsh/fish after shell", () => {
    const state = normalizeState({
      tabTemplates: [
        { id: "shell", title: "Shell", command: "", icon: "\u{1F4BB}" },
        { id: "claude", title: "Claude Code", command: "claude", icon: "\u{1F916}" },
      ],
    });
    const ids = state.tabTemplates.map((t) => t.id);
    expect(ids).toContain("bash");
    expect(ids).toContain("zsh");
    expect(ids).toContain("fish");
    expect(ids).not.toContain("powershell");
    expect(ids).not.toContain("wsl");
  });

  test("normalizeState preserves the platforms field on templates", () => {
    const state = normalizeState({
      tabTemplates: [{ id: "custom", title: "Win-only", command: "foo", platforms: ["win32"] }],
    });
    const custom = state.tabTemplates.find((t) => t.id === "custom");
    expect(custom?.platforms).toEqual(["win32"]);
  });

  test("automation pause defaults to false and survives normalization", () => {
    expect(normalizeState({}).settings.automations.paused).toBe(false);
    expect(normalizeState({ settings: { automations: { paused: true } } }).settings.automations.paused).toBe(true);
    expect(normalizeState({ settings: { automations: { paused: false } } }).settings.automations.paused).toBe(false);
  });

  test("invalid automation definitions remain visible and disabled", () => {
    const workspace = normalizeWorkspace({
      id: "automation-1",
      kind: "automation",
      automation: { parentWorkspaceId: "parent", enabled: true, prompt: "preserve me" },
      internalMcpEnabled: true,
      jiraMcpEnabled: true,
      sshMcpEnabled: true,
      sandboxEnabled: true,
    });
    expect(workspace.kind).toBe("automation");
    expect(workspace.automation).toMatchObject({
      parentWorkspaceId: "parent",
      prompt: "preserve me",
      enabled: false,
      disabledReason: "invalid-definition",
    });
    expect(workspace.internalMcpEnabled).toBe(false);
    expect(workspace.jiraMcpEnabled).toBe(true);
    expect(workspace.sshMcpEnabled).toBe(true);
    expect(workspace.sandboxEnabled).toBe(true);
  });

  test("normalizeWorkspace preserves explicit launch config", () => {
    const workspace = normalizeWorkspace({
      id: "docker",
      kind: "docker",
      panels: [
        {
          id: "logs",
          title: "Logs",
          launch: {
            file: "wsl.exe",
            args: ["-e", "sh", "-lc", "docker logs -f api"],
          },
        },
      ],
    });

    const logsPanel = workspace.panels.find((panel) => panel.id === "logs");
    expect(logsPanel!.launch!.file).toBe("wsl.exe");
    expect(logsPanel!.launch!.args![3]).toContain("docker logs -f api");
  });

  test("normalizeWorkspace keeps an SSH tab's remote directory and drops an unusable one", () => {
    const workspace = normalizeWorkspace({
      id: "ws",
      panels: [
        { id: "a", title: "A", launch: { kind: "ssh", sshHostId: "h1", remoteCwd: "  ~/projects/app " } },
        { id: "b", title: "B", launch: { kind: "ssh", sshHostId: "h1", remoteCwd: "/srv\nid" } },
        { id: "c", title: "C", launch: { kind: "ssh", sshHostId: "h1", remoteCwd: "" } },
      ],
    });
    const [a, b, c] = workspace.panels;
    expect(a.launch).toEqual({ kind: "ssh", sshHostId: "h1", remoteCwd: "~/projects/app" });
    expect(b.launch).not.toHaveProperty("remoteCwd");
    expect(c.launch).not.toHaveProperty("remoteCwd");
  });

  test("normalizeWorkspace preserves exact tmux targets and retains damaged attachment intent", () => {
    const workspace = normalizeWorkspace({
      id: "ws",
      panels: [
        {
          id: "saved",
          title: "Saved",
          launch: { kind: "ssh", sshHostId: "h1", tmux: { name: " l'été ", readOnly: true } },
        },
        {
          id: "inline",
          title: "Inline",
          launch: { kind: "ssh", sshInline: { host: "example.test" }, tmux: { name: "$7" } },
        },
        { id: "damaged", title: "Damaged", launch: { kind: "ssh", sshHostId: "h1", tmux: { name: "broken\n" } } },
      ],
    });
    const [saved, inline, damaged] = JSON.parse(JSON.stringify(workspace)).panels;
    expect(saved.launch).toEqual({ kind: "ssh", sshHostId: "h1", tmux: { name: " l'été ", readOnly: true } });
    expect(inline.launch).toMatchObject({ kind: "ssh", sshInline: { host: "example.test" }, tmux: { name: "$7" } });
    expect(damaged.launch.tmux).toEqual({ name: "" });
  });

  // normalizePanel rebuilds panels from a fixed field list, so anything not
  // named there is dropped on every save. Tab notes went missing exactly that
  // way before the field was added — keep it pinned.
  test("normalizeWorkspace preserves per-tab notes", () => {
    const workspace = normalizeWorkspace({
      id: "ws-a",
      panels: [
        { id: "p1", title: "Bug Jana", notes: "waiting on review" },
        { id: "p2", title: "Plain" },
      ],
    });

    expect(workspace.panels.find((panel) => panel.id === "p1")!.notes).toBe("waiting on review");
    // Panels that never got a note normalize to the empty string, not undefined.
    expect(workspace.panels.find((panel) => panel.id === "p2")!.notes).toBe("");
  });

  test("normalizeWorkspace keeps hostedBy and defaults it to the empty string", () => {
    const workspace = normalizeWorkspace({
      id: "ws-hosted",
      panels: [
        { id: "files1", title: "Files", command: "__files__" },
        { id: "t1", title: "Hosted", hostedBy: "files:files1" },
        { id: "t2", title: "Plain" },
        { id: "t3", title: "Bad", hostedBy: 7 },
      ],
    });

    const hostedBy = (id: string) => workspace.panels.find((panel) => panel.id === id)!.hostedBy;
    expect(hostedBy("t1")).toBe("files:files1");
    expect(hostedBy("t2")).toBe("");
    expect(hostedBy("t3")).toBe("");
  });

  test("an SFTP browser tab keeps what it browses, and nothing else gets an sftp field", () => {
    const workspace = normalizeWorkspace({
      id: "ws-sftp",
      panels: [
        {
          id: "sftp1",
          title: "Files · box",
          command: "__sftp__",
          sftp: { sourcePanelId: "ssh1", sshHostId: "h1", path: "/srv/app", junk: true },
        },
        { id: "sftp2", title: "Bad", command: "__sftp__", sftp: { sourcePanelId: 7, path: "relative", sshInline: 3 } },
        { id: "sftp3", title: "None", command: "__sftp__" },
        { id: "ssh1", title: "box", command: "", sftp: { path: "/x" } },
      ],
    });

    const panel = (id: string) => workspace.panels.find((item) => item.id === id) as { sftp?: unknown };
    expect(panel("sftp1").sftp).toEqual({ sourcePanelId: "ssh1", sshHostId: "h1", path: "/srv/app" });
    expect(panel("sftp2").sftp).toEqual({});
    expect(panel("sftp3").sftp).toEqual({});
    expect(panel("ssh1").sftp).toBeUndefined();
  });

  test("an SFTP view id survives a layout normalize like the other virtual tabs", () => {
    const workspace = normalizeWorkspace({
      id: "ws-sftp-layout",
      panels: [
        { id: "t1", title: "Shell", command: "" },
        { id: "sftp1", title: "Files", command: "__sftp__" },
      ],
      splitLayout: "cols",
      splitViewIds: ["ws-sftp-layout:t1", "ws-sftp-layout:sftp1"],
    });
    expect(workspace.splitViewIds).toEqual(["ws-sftp-layout:t1", "sftp:sftp1"]);
  });

  test("normalizes per-tab SSH MCP opt-in to false and preserves an explicit opt-in", () => {
    const workspace = normalizeWorkspace({
      id: "ws-ssh-mcp",
      panels: [
        { id: "ordinary", title: "Ordinary", command: "claude" },
        { id: "enabled", title: "Enabled", command: "codex", sshMcpEnabled: true },
      ],
    });

    expect(workspace.panels.find((panel) => panel.id === "ordinary")!.sshMcpEnabled).toBe(false);
    expect(workspace.panels.find((panel) => panel.id === "enabled")!.sshMcpEnabled).toBe(true);
  });

  // normalizeState runs on every store.mutate, so anything it doesn't recognise
  // is stripped within milliseconds of being written. The companion loop's
  // borrowed Primary is drawn under a virtual view id that matches no panel of
  // the task workspace; dropping it left the workspace persisting a three-slot
  // layout with two panes, and the split fell apart on the next activation.
  test("normalizeWorkspace keeps a companion Primary alias that names this workspace", () => {
    const workspace = normalizeWorkspace({
      id: "ws-task",
      kind: "task",
      panels: [
        { id: "dash", title: "Dashboard", command: "__task-dashboard__" },
        { id: "companion", title: "Reviewer", command: "codex" },
      ],
      activePanelId: "companion",
      activeViewId: "attached-primary:ws-task",
      splitLayout: "top-split",
      splitViewIds: ["task-dashboard:dash", "attached-primary:ws-task", "ws-task:companion"],
    });

    expect(workspace.activeViewId).toBe("attached-primary:ws-task");
    expect(workspace.splitLayout).toBe("top-split");
    expect(workspace.splitViewIds).toEqual(["task-dashboard:dash", "attached-primary:ws-task", "ws-task:companion"]);
  });

  // A workspace only ever hosts the alias that names it — anything else would
  // draw another workspace's conversation, so it stays invalid.
  test("normalizeWorkspace drops a companion Primary alias naming another workspace", () => {
    const workspace = normalizeWorkspace({
      id: "ws-task",
      kind: "task",
      panels: [
        { id: "dash", title: "Dashboard", command: "__task-dashboard__" },
        { id: "companion", title: "Reviewer", command: "codex" },
      ],
      activePanelId: "companion",
      activeViewId: "attached-primary:ws-other",
      splitLayout: "top-split",
      splitViewIds: ["task-dashboard:dash", "attached-primary:ws-other", "ws-task:companion"],
    });

    expect(workspace.activeViewId).toBe("ws-task:companion");
    expect(workspace.splitViewIds).toEqual(["task-dashboard:dash", "ws-task:companion"]);
  });

  test("normalizeWorkspace preserves plugin workspace metadata", () => {
    const workspace = normalizeWorkspace({
      id: "system-monitor",
      kind: "terminal",
      source: "plugin",
      pluginId: "system-monitor",
      panels: [{ id: "monitor", title: "Monitor", command: "btm" }],
    });

    expect(workspace.source).toBe("plugin");
    expect(workspace.pluginId).toBe("system-monitor");
  });

  test("normalizeState keeps configured remote token", () => {
    const state = normalizeState({
      settings: {
        remoteAccess: {
          token: "custom-token",
          customPublicUrl: "https://strideterm.example.com",
          cloudflaredPath: "C:/Tools/cloudflared.exe",
        },
      },
    });

    expect(state.settings.remoteAccess.token).toBe("custom-token");
    expect(state.settings.remoteAccess.customPublicUrl).toBe("https://strideterm.example.com");
    expect(state.settings.remoteAccess.cloudflaredPath).toBe("C:/Tools/cloudflared.exe");
  });

  describe("remoteAccess.token", () => {
    test("a persisted empty string stays empty (the secret lives in the credential store)", () => {
      const state = normalizeState({ settings: { remoteAccess: { token: "" } } });
      expect(state.settings.remoteAccess.token).toBe("");
      // ...and stays empty across a second pass, as after every store mutation.
      expect(normalizeState(state).settings.remoteAccess.token).toBe("");
    });

    test("a missing or non-string token gets a generated one", () => {
      for (const remoteAccess of [{}, { token: null }, { token: 42 }]) {
        const state = normalizeState({ settings: { remoteAccess } });
        expect(typeof state.settings.remoteAccess.token).toBe("string");
        expect(state.settings.remoteAccess.token.length).toBeGreaterThanOrEqual(43);
      }
    });

    test("a brand-new default state gets a generated token", () => {
      expect(createDefaultState().settings.remoteAccess.token.length).toBeGreaterThanOrEqual(43);
      expect(normalizeState({}).settings.remoteAccess.token.length).toBeGreaterThanOrEqual(43);
    });
  });

  describe("remoteAccess.networkAccess", () => {
    test("a new install and an existing state without the key both get networkAccess: true", () => {
      expect(createDefaultState().settings.remoteAccess.networkAccess).toBe(true);
      const existing = normalizeState({ settings: { remoteAccess: { enabled: true, host: "0.0.0.0" } } });
      expect(existing.settings.remoteAccess.networkAccess).toBe(true);
    });

    test("a stored false survives repeated normalizeState()", () => {
      let state = normalizeState({ settings: { remoteAccess: { enabled: true, networkAccess: false } } });
      for (let i = 0; i < 3; i++) state = normalizeState(JSON.parse(JSON.stringify(state)));
      expect(state.settings.remoteAccess.networkAccess).toBe(false);
    });

    test("host 127.0.0.1 is no longer rewritten to 0.0.0.0", () => {
      const state = normalizeState({ settings: { remoteAccess: { host: "127.0.0.1" } } });
      expect(state.settings.remoteAccess.host).toBe("127.0.0.1");
    });

    test("the untouched default binds the same address as before (0.0.0.0)", () => {
      const state = normalizeState({});
      expect(resolveRemoteBindHost(state.settings.remoteAccess, null)).toBe("0.0.0.0");
    });
  });

  describe("remote access session lifetimes", () => {
    test("defaults to a 24-hour idle and 7-day absolute lifetime", () => {
      expect(createDefaultState().settings.remoteAccess).toMatchObject({
        sessionIdleTtlMinutes: 1440,
        sessionAbsoluteTtlMinutes: 10080,
      });
    });

    test("normalizes out-of-range values and caps idle at the absolute lifetime", () => {
      expect(
        normalizeState({
          settings: { remoteAccess: { sessionIdleTtlMinutes: 1, sessionAbsoluteTtlMinutes: 200000 } },
        }).settings.remoteAccess,
      ).toMatchObject({ sessionIdleTtlMinutes: 1440, sessionAbsoluteTtlMinutes: 10080 });
      expect(
        normalizeState({
          settings: { remoteAccess: { sessionIdleTtlMinutes: 5000, sessionAbsoluteTtlMinutes: 3000 } },
        }).settings.remoteAccess,
      ).toMatchObject({ sessionIdleTtlMinutes: 3000, sessionAbsoluteTtlMinutes: 3000 });
    });
  });

  test("default state includes Azure DevOps integration settings", () => {
    const state = createDefaultState();
    expect(state.settings.integrations.azureDevops.enabled).toBe(true);
    expect(state.settings.integrations.azureDevops.connections).toEqual([]);
  });

  test("normalizeWorkspace preserves review metadata", () => {
    const workspace = normalizeWorkspace({
      id: "review-1",
      name: "Review",
      cwd: "C:/work/review",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      review: {
        provider: "azure-devops",
        prKey: "ado-main:repo-1:123",
        connectionId: "ado-main",
        orgUrl: "https://dev.azure.com/acme",
        parentWorkspaceId: "azure-root",
        automationRun: { workspaceId: "automation-1", runId: "run-1" },
        project: { id: "project-1", name: "Platform" },
        repository: { id: "repo-1", name: "web-app", remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app" },
        pullRequest: {
          id: 123,
          title: "Fix login redirect",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        },
        checkout: { mode: "managed-worktree", rootPath: "C:/work/review", cacheRepoPath: "C:/cache/repo" },
      },
    });

    expect(workspace.review!.prKey).toBe("ado-main:repo-1:123");
    expect(workspace.review!.parentWorkspaceId).toBe("azure-root");
    expect(workspace.review!.checkout!.cacheRepoPath).toBe("C:/cache/repo");
    expect(workspace.review!.sourceBaselineSha).toBeUndefined();
    expect(workspace.review!.automationRun).toEqual({ workspaceId: "automation-1", runId: "run-1" });
    expect(workspace.review).not.toHaveProperty("writable");
  });

  test("normalizeWorkspace drops the retired review.writable flag and keeps a valid source baseline", () => {
    const workspace = normalizeWorkspace({
      id: "review-1",
      name: "Review",
      cwd: "C:/work/review",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      review: {
        provider: "azure-devops",
        prKey: "ado-main:repo-1:123",
        writable: true,
        sourceBaselineSha: "A".repeat(40),
        sourceRepository: { id: "repo-1", remoteUrl: "https://example.com/r.git", sameAsTarget: true },
      },
    });

    expect(workspace.review).not.toHaveProperty("writable");
    expect(workspace.review!.sourceBaselineSha).toBe("a".repeat(40));
    expect(workspace.review!.sourceRepository).toEqual({
      id: "repo-1",
      name: "",
      fullName: "",
      remoteUrl: "https://example.com/r.git",
      sameAsTarget: true,
      canPush: null,
    });
  });

  test("normalizeWorkspace discards a malformed source baseline", () => {
    const workspace = normalizeWorkspace({
      id: "review-2",
      name: "Review",
      cwd: "C:/work/review",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      review: { provider: "github", prKey: "gh:1", sourceBaselineSha: "not-a-sha" },
    });

    expect(workspace.review!.sourceBaselineSha).toBeUndefined();
  });

  test("normalizeWorkspace keeps a quickfix's recorded branch and valid baseline, and leaves an older quickfix without them", () => {
    const base = {
      id: "qf-1",
      name: "fix/login",
      cwd: "C:/work/qf",
      panels: [{ id: "shell", title: "Shell", command: "" }],
    };
    const quickfix = { connectionId: "conn-1", remoteUrl: "https://example.com/r.git", baseBranch: "main" };
    const recorded = normalizeWorkspace({
      ...base,
      quickfix: { ...quickfix, branchName: " fix/login ", sourceBaselineSha: "A".repeat(40) },
    });
    expect(recorded.quickfix).toMatchObject({ branchName: "fix/login", sourceBaselineSha: "a".repeat(40) });

    const older = normalizeWorkspace({ ...base, quickfix });
    expect(older.quickfix!.branchName).toBe("");
    expect(older.quickfix!.sourceBaselineSha).toBeUndefined();
    expect(
      normalizeWorkspace({ ...base, quickfix: { ...quickfix, sourceBaselineSha: "nope" } }).quickfix!.sourceBaselineSha,
    ).toBeUndefined();
  });

  test("normalizeWorkspace preserves the verified GitLab issue identity outside a quickfix", () => {
    const source = {
      connectionId: "gl-1",
      projectId: 101,
      projectPath: "acme/platform/payments",
      iid: 5,
      origin: "https://gitlab.example.test/prefix",
      accountFingerprint: "a".repeat(64),
      accountIdentity: "id:27",
      webUrl: "https://gitlab.example.test/prefix/acme/platform/payments/-/work_items/5",
      title: "Retry failed payments safely",
    };
    const workspace = normalizeWorkspace({
      id: "gitlab-issue-workspace",
      kind: "gitlab",
      quickfix: null,
      gitlabIssueSource: source,
    });
    expect(workspace.gitlabIssueSource).toEqual(source);
    expect(normalizeWorkspace({ id: "bad-source", gitlabIssueSource: { ...source, projectId: 0 } })).not.toHaveProperty(
      "gitlabIssueSource",
    );
  });

  test("normalizeState preserves Azure connection config", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          azureDevops: {
            reviewRoot: "C:/reviews",
            connections: [
              {
                id: "ado-main",
                label: "Acme",
                orgUrl: "https://dev.azure.com/acme",
                login: "me@example.com",
                tokenRef: "cred:ado-main",
                projectFilters: ["Platform"],
                repositoryFilters: ["repo-1"],
                pollSeconds: 45,
              },
            ],
          },
        },
      },
    });

    expect(state.settings.integrations.azureDevops.reviewRoot).toBe("C:/reviews");
    expect(state.settings.integrations.azureDevops.connections[0]).toMatchObject({
      id: "ado-main",
      tokenRef: "cred:ado-main",
      pollSeconds: 45,
    });
  });

  test("normalizeState preserves GitHub connection config", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          github: {
            reviewRoot: "C:/gh-reviews",
            connections: [
              {
                id: "gh-main",
                label: "Acme",
                hostUrl: "https://github.example.com",
                currentUserLogin: "me",
                tokenRef: "cred:gh-main",
                ownerFilters: ["acme"],
                repositoryFilters: ["repo-1"],
                pollSeconds: 30,
              },
            ],
          },
        },
      },
    });

    expect(state.settings.integrations.github.reviewRoot).toBe("C:/gh-reviews");
    expect(state.settings.integrations.github.connections[0]).toMatchObject({
      id: "gh-main",
      hostUrl: "https://github.example.com",
      tokenRef: "cred:gh-main",
      pollSeconds: 30,
    });
  });

  test("normalizeState defaults GitHub connection fields when omitted", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          github: {
            connections: [{}],
          },
        },
      },
    });

    expect(state.settings.integrations.github.connections[0]).toMatchObject({
      id: "gh-1",
      hostUrl: "https://github.com",
      enabled: true,
      ownerFilters: [],
      repositoryFilters: [],
    });
  });

  test("normalizeState preserves Telegram connection config", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          telegram: {
            connections: [
              {
                id: "tg-main",
                label: "Team channel",
                botTokenRef: "cred:tg-main",
                chatId: "-100123",
                pollSeconds: 20,
                profileId: "profile-1",
                forwardKinds: ["agent"],
              },
            ],
          },
        },
      },
    });

    expect(state.settings.integrations.telegram.connections[0]).toMatchObject({
      id: "tg-main",
      botTokenRef: "cred:tg-main",
      chatId: "-100123",
      pollSeconds: 20,
      profileId: "profile-1",
      forwardKinds: ["agent"],
    });
  });

  test("normalizeState backfills notifications.autoApprovePermissions to false", () => {
    // Persisted state predating the feature must NOT come back with the
    // permission bypass armed.
    expect(normalizeState({}).settings.notifications.autoApprovePermissions).toBe(false);
    expect(normalizeState({ settings: { notifications: {} } }).settings.notifications.autoApprovePermissions).toBe(
      false,
    );
    // A non-boolean stored value falls back to the default rather than being coerced.
    expect(
      normalizeState({ settings: { notifications: { autoApprovePermissions: "yes" } } }).settings.notifications
        .autoApprovePermissions,
    ).toBe(false);
  });

  test("normalizeState preserves an explicitly enabled autoApprovePermissions", () => {
    expect(
      normalizeState({ settings: { notifications: { autoApprovePermissions: true } } }).settings.notifications
        .autoApprovePermissions,
    ).toBe(true);
  });

  test("normalizeState migrates an explicit waiting filter to also include question", () => {
    // Before the waiting/question split, a filter listing "waiting" delivered
    // permission prompts. Without this migration the user would silently stop
    // receiving the single most important alert they had asked for.
    const state = normalizeState({
      settings: {
        integrations: {
          telegram: {
            connections: [{ id: "tg-1", forwardKinds: ["waiting"] }],
          },
        },
      },
    });

    expect(state.settings.integrations.telegram.connections[0].forwardKinds).toEqual(["waiting", "question"]);
    // The marker is what makes it a migration rather than a standing rule.
    expect(state.settings.appliedMigrations).toContain(TELEGRAM_QUESTION_FORWARD_MIGRATION);
  });

  test("Telegram automatic notification forwarding defaults on and preserves an explicit off choice", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          telegram: {
            connections: [
              { id: "tg-legacy" },
              { id: "tg-muted", notificationsEnabled: false },
              { id: "tg-enabled", notificationsEnabled: true },
            ],
          },
        },
      },
    });

    expect(
      state.settings.integrations.telegram.connections.map((connection) => connection.notificationsEnabled),
    ).toEqual([true, false, true]);
  });

  test("normalizeState forwardKinds migration leaves other filters alone", () => {
    const run = (forwardKinds: string[]) =>
      normalizeState({
        settings: { integrations: { telegram: { connections: [{ id: "tg-1", forwardKinds }] } } },
      }).settings.integrations.telegram.connections[0].forwardKinds;

    // Already migrated — no duplicate.
    expect(run(["waiting", "question"])).toEqual(["waiting", "question"]);
    // Empty means "everything", so it already includes questions.
    expect(run([])).toEqual([]);
    // A filter that never asked for waiting must not start receiving questions.
    expect(run(["completed"])).toEqual(["completed"]);
  });

  test("the forwardKinds migration runs ONCE — a later waiting-only choice survives", () => {
    // normalizeState runs after every mutation, so "add question when waiting
    // is present" is not a migration, it is a rule the user can never undo.
    // Once the marker is recorded, an explicit waiting-only filter stays.
    const migrated = normalizeState({
      settings: { integrations: { telegram: { connections: [{ id: "tg-1", forwardKinds: ["waiting"] }] } } },
    });
    expect(migrated.settings.integrations.telegram.connections[0].forwardKinds).toEqual(["waiting", "question"]);

    // The user unticks "question" in Settings and saves.
    const optedOut = normalizeState({
      ...migrated,
      settings: {
        ...migrated.settings,
        integrations: {
          ...migrated.settings.integrations,
          telegram: {
            ...migrated.settings.integrations.telegram,
            connections: [{ id: "tg-1", forwardKinds: ["waiting"] }],
          },
        },
      },
    });
    expect(optedOut.settings.integrations.telegram.connections[0].forwardKinds).toEqual(["waiting"]);

    // And it stays that way across further normalizations.
    const again = normalizeState(optedOut);
    expect(again.settings.integrations.telegram.connections[0].forwardKinds).toEqual(["waiting"]);
  });

  test("appliedMigrations defaults to an empty list and keeps unknown ids", () => {
    expect(normalizeState({}).settings.appliedMigrations).toEqual([
      `tab-template-defaults-${process.platform}-v1`,
      TELEGRAM_QUESTION_FORWARD_MIGRATION,
      "ssh-secure-storage-v1",
      "ssh-client-default-v1",
      "ssh-port-override-v1",
    ]);
    const withOther = normalizeState({ settings: { appliedMigrations: ["some-future-migration"] } });
    expect(withOther.settings.appliedMigrations).toEqual([
      "some-future-migration",
      `tab-template-defaults-${process.platform}-v1`,
      TELEGRAM_QUESTION_FORWARD_MIGRATION,
      "ssh-secure-storage-v1",
      "ssh-client-default-v1",
      "ssh-port-override-v1",
    ]);
  });

  test("SSH inline launch normalization preserves supported and hidden fields", () => {
    const advanced = {
      launchVia: "system-ssh",
      portOverride: true,
      command: "uptime",
      env: { LANG: "C" },
      algorithms: { serverHostKey: ["ssh-ed25519"] },
      customFutureField: { keep: true },
      wsl: { distro: "Ubuntu", user: "dev", exec: "ssh-custom" },
    };
    const auth = { methods: ["publickey", "keyboard-interactive"], keyRef: "key-1", customAuthField: "preserve" };
    const state = normalizeState({
      projects: [
        {
          id: "ssh-inline",
          name: "SSH",
          kind: "terminal",
          cwd: "C:/",
          profileId: "default",
          panels: [
            {
              id: "ssh",
              title: "SSH",
              command: "",
              launch: {
                kind: "ssh",
                sshInline: { host: "alias", port: 22, auth, advanced },
              },
            },
          ],
        },
      ],
      settings: { appliedMigrations: ["ssh-port-override-v1", "ssh-client-default-v1"] },
    });
    const inline = state.workspaces[0]?.panels[0]?.launch?.sshInline;
    expect(inline?.port).toBe(22);
    expect(inline?.auth).toMatchObject(auth);
    expect(inline?.advanced).toMatchObject(advanced);
    expect(inline?.advanced?.portOverride).toBe(true);
  });

  test("SSH migrations preserve legacy client/port behavior and safely migrate storage opt-out once", () => {
    const migrated = normalizeState({
      ssh: {
        hosts: [
          { id: "old-22", host: "a", port: 22, advanced: {} },
          { id: "old-port", host: "b", port: 2222, advanced: {} },
          { id: "already-system", host: "c", port: 22, advanced: { launchVia: "system-ssh" } },
        ],
      },
      settings: { ssh: { requireEncryptedStorage: false } },
    });
    expect(
      migrated.ssh.hosts.map((host) => ({
        launchVia: host.advanced?.launchVia,
        portOverride: host.advanced?.portOverride,
      })),
    ).toEqual([
      { launchVia: "ssh2", portOverride: false },
      { launchVia: "ssh2", portOverride: true },
      { launchVia: "system-ssh", portOverride: false },
    ]);
    expect(migrated.settings.ssh.requireEncryptedStorage).toBe(true);
    expect(migrated.settings.ssh.storagePolicyMigrationNotice).toBe(true);

    const later = normalizeState({
      ...migrated,
      settings: {
        ...migrated.settings,
        ssh: { ...migrated.settings.ssh, requireEncryptedStorage: false, storagePolicyMigrationNotice: false },
      },
    });
    expect(later.settings.ssh.requireEncryptedStorage).toBe(false);
    expect(later.settings.ssh.storagePolicyMigrationNotice).toBe(false);
  });

  test("normalizeState defaults Telegram connection fields when omitted", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          telegram: {
            connections: [{}],
          },
        },
      },
    });

    expect(state.settings.integrations.telegram.connections[0]).toMatchObject({
      id: "tg-1",
      enabled: true,
      profileId: "",
      forwardKinds: [],
    });
  });

  describe("mobile integration settings", () => {
    test("createDefaultState ships mobile disabled, with no devices and no relay", () => {
      const state = createDefaultState();
      expect(state.settings.integrations.mobile).toEqual({
        enabled: false,
        devices: [],
        relay: { enabled: false, requireE2e: true },
      });
    });

    test("normalizeState backfills a missing mobile settings block for pre-mobile persisted state", () => {
      const state = normalizeState({ settings: { theme: "dark" } });
      expect(state.settings.integrations.mobile).toEqual({
        enabled: false,
        devices: [],
        relay: { enabled: false, requireE2e: true },
      });
    });

    test("a persisted device record that still carries the removed provider usage opt-in loads without it", () => {
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: {
              enabled: true,
              devices: [
                {
                  deviceId: "dev-1",
                  pairId: "pair-1",
                  state: "active",
                  capabilities: ["status.read"],
                  shareProviderUsage: true,
                },
                { deviceId: "dev-2", pairId: "pair-2", state: "active", capabilities: [], shareProviderUsage: false },
              ],
            },
          },
        },
      });
      const devices = state.settings.integrations.mobile.devices;
      expect(devices.map((device) => device.deviceId)).toEqual(["dev-1", "dev-2"]);
      for (const device of devices) expect(device).not.toHaveProperty("shareProviderUsage");
      expect(devices[0]?.capabilities).toEqual(["status.read"]);
    });

    test("a persisted state that predates the relay backfills to off, even with mobile already on", () => {
      // An upgrade must not acquire a new outbound connection on the user's behalf. The mobile
      // integration being on says nothing about whether they want a relay.
      const state = normalizeState({ settings: { integrations: { mobile: { enabled: true, devices: [] } } } });
      expect(state.settings.integrations.mobile.relay).toEqual({ enabled: false, requireE2e: true });
    });

    test("an explicitly enabled relay survives normalization, and a malformed one does not enable itself", () => {
      const enabled = normalizeState({
        settings: { integrations: { mobile: { enabled: true, devices: [], relay: { enabled: true } } } },
      });
      expect(enabled.settings.integrations.mobile.relay).toEqual({ enabled: true, requireE2e: true });

      for (const malformed of ["yes", 1, {}, null]) {
        const state = normalizeState({
          settings: { integrations: { mobile: { enabled: true, devices: [], relay: { enabled: malformed } } } },
        });
        expect(state.settings.integrations.mobile.relay).toEqual({ enabled: false, requireE2e: true });
      }
    });

    // Security review 3.5. `normalizeState()` runs on load AND after every mutation, so this is not
    // a one-shot migration: the assertion that matters is that an explicit `false` is never re-asserted
    // back to `true`, i.e. the user's opt-out survives.
    test("a persisted relay that predates requireE2e backfills it to true, and an explicit false survives", () => {
      const legacy = normalizeState({
        settings: { integrations: { mobile: { enabled: true, devices: [], relay: { enabled: true } } } },
      });
      expect(legacy.settings.integrations.mobile.relay.requireE2e).toBe(true);

      const optedOut = normalizeState({
        settings: {
          integrations: { mobile: { enabled: true, devices: [], relay: { enabled: true, requireE2e: false } } },
        },
      });
      expect(optedOut.settings.integrations.mobile.relay.requireE2e).toBe(false);
      // And again, the way every mutation re-normalizes the state it just wrote.
      expect(normalizeState(optedOut).settings.integrations.mobile.relay.requireE2e).toBe(false);

      for (const malformed of ["no", 0, null, {}]) {
        const state = normalizeState({
          settings: {
            integrations: { mobile: { enabled: true, devices: [], relay: { enabled: true, requireE2e: malformed } } },
          },
        });
        expect(state.settings.integrations.mobile.relay.requireE2e).toBe(true);
      }
    });

    test("normalizeState keeps a device's relayE2eSeenAt latch, and leaves the field absent when it was never set", () => {
      const device = {
        deviceId: "dev-1",
        uid: "uid-1",
        pairId: "pair-1",
        platform: "android",
        label: "Pixel 8",
        fingerprint: "AB:CD",
        publicKey: "pub",
        sessionKeyVersion: 1,
        capabilities: ["remote.webSession"],
        profileAllowlist: ["default"],
        createdAt: 1000,
        lastSeenAt: 1000,
        revoked: false,
        revokedAt: null,
        state: "active",
      };
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: {
              enabled: true,
              devices: [
                { ...device, relayE2eSeenAt: 7777 },
                { ...device, deviceId: "dev-2" },
              ],
            },
          },
        },
      });
      const [latched, plain] = state.settings.integrations.mobile.devices;
      expect(latched?.relayE2eSeenAt).toBe(7777);
      expect(plain).not.toHaveProperty("relayE2eSeenAt");
      // Survives the re-normalize that follows every mutation.
      expect(normalizeState(state).settings.integrations.mobile.devices[0]?.relayE2eSeenAt).toBe(7777);
    });

    test("normalizeState preserves an existing paired device record", () => {
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: {
              enabled: true,
              devices: [
                {
                  deviceId: "dev-1",
                  uid: "uid-1",
                  pairId: "desktop-1",
                  platform: "android",
                  label: "Pixel 8",
                  fingerprint: "AB:CD:EF",
                  publicKey: "base64key",
                  capabilities: ["task.control"],
                  profileAllowlist: ["default"],
                  createdAt: 1000,
                  lastSeenAt: 2000,
                  revoked: false,
                  revokedAt: null,
                  notificationFilter: { minPriority: "high", mutedKinds: ["info"] },
                  notificationFeatures: ["review-comment-target-v1", "unknown-feature", "review-comment-target-v1"],
                },
              ],
            },
          },
        },
      });

      expect(state.settings.integrations.mobile.enabled).toBe(true);
      expect(state.settings.integrations.mobile.devices[0]).toMatchObject({
        deviceId: "dev-1",
        platform: "android",
        capabilities: ["task.control"],
        profileAllowlist: ["default"],
        revoked: false,
        notificationFilter: { minPriority: "high", mutedKinds: ["info"] },
        notificationFeatures: ["review-comment-target-v1"],
      });
    });

    test("normalizeState defaults a malformed/partial device record's fields safely", () => {
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: { enabled: true, devices: [{ deviceId: "dev-2" }] },
          },
        },
      });

      expect(state.settings.integrations.mobile.devices[0]).toMatchObject({
        deviceId: "dev-2",
        uid: "",
        platform: "android",
        capabilities: [],
        profileAllowlist: [],
        revoked: false,
        revokedAt: null,
        notificationFilter: { minPriority: "low", mutedKinds: [] },
        notificationFeatures: [],
      });
    });

    test("normalizeState keeps an iOS device on ios", () => {
      // The platform field used to be normalized as "ios or else android", so a phone that is not
      // an iPhone was indistinguishable from a record the normalizer had given up on — and Settings
      // renders this value verbatim. Both members of the enum are data, neither is the default.
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: { enabled: true, devices: [{ deviceId: "dev-3", platform: "ios", label: "iPhone 15" }] },
          },
        },
      });
      expect(state.settings.integrations.mobile.devices[0].platform).toBe("ios");
    });

    test("normalizeState falls back to android for a platform outside the enum", () => {
      const state = normalizeState({
        settings: {
          integrations: {
            mobile: { enabled: true, devices: [{ deviceId: "dev-4", platform: "symbian" }] },
          },
        },
      });
      expect(state.settings.integrations.mobile.devices[0].platform).toBe("android");
    });

    test("normalizeState drops a non-array devices field back to an empty list", () => {
      const state = normalizeState({
        settings: { integrations: { mobile: { enabled: true, devices: "not-an-array" } } },
      });
      expect(state.settings.integrations.mobile.devices).toEqual([]);
    });
  });

  test("normalizeState migrates legacy docker project into docker manager mode", () => {
    const state = normalizeState({
      projects: [
        {
          id: "docker",
          name: "Docker Ops",
          kind: "terminal",
          activePanelId: "lazydocker",
          panels: [{ id: "lazydocker", title: "Lazydocker", command: "lazydocker" }],
        },
      ],
    });

    expect(state.workspaces[0].kind).toBe("docker");
    expect(state.workspaces[0].panels.some((panel) => panel.id === "lazydocker")).toBe(false);
  });

  test("normalizeState preserves integrated lazydocker panel with launch config", () => {
    const state = normalizeState({
      projects: [
        {
          id: "docker",
          name: "Docker Ops",
          kind: "docker",
          activePanelId: "lazydocker",
          panels: [
            {
              id: "lazydocker",
              title: "Lazydocker",
              command: "lazydocker",
              launch: {
                file: "wsl.exe",
                args: ["-e", "sh", "-lc", "lazydocker"],
              },
            },
          ],
        },
      ],
    });

    expect(state.workspaces[0].panels.some((panel) => panel.id === "lazydocker")).toBe(true);
    expect(state.workspaces[0].activePanelId).toBe("lazydocker");
  });

  test("normalizeState groups worktrees right after their parent", () => {
    const state = normalizeState({
      workspaces: [
        { id: "orders", name: "orders" },
        { id: "ide", name: "IDE" },
        { id: "billing", name: "Billing" },
        { id: "ide-meta", name: "IDE / metaterm", notes: "Worktree of IDE" },
      ],
    });

    const names = state.workspaces.map((w) => w.name);
    expect(names).toEqual(["orders", "IDE", "IDE / metaterm", "Billing"]);
  });

  test("normalizeState groups worktrees under same-profile parent when duplicates exist", () => {
    const state = normalizeState({
      profiles: [
        { id: "profile-a", name: "A" },
        { id: "profile-b", name: "B" },
      ],
      workspaces: [
        { id: "st-other", name: "strideterm", profileId: "profile-a", cwd: "C:/work/strideterm" },
        {
          id: "st-child1",
          name: "strideterm / filemanager",
          notes: "Worktree of strideterm",
          profileId: "profile-b",
          cwd: "C:/work/strideterm/.strideterm/tree/filemanager",
        },
        { id: "ide-other", name: "IDE", profileId: "profile-a", cwd: "C:/work/strideterm" },
        {
          id: "ide-child1",
          name: "IDE / metaterm",
          notes: "Worktree of IDE",
          profileId: "profile-b",
          cwd: "C:/work/strideterm/.strideterm/tree/metaterm",
        },
        { id: "admin", name: "Admin FE", profileId: "profile-b", cwd: "C:/work/admin" },
        { id: "st-parent", name: "strideterm", profileId: "profile-b", cwd: "C:/work/strideterm" },
      ],
    });

    const names = state.workspaces.map((w) => w.name);
    // Children must follow their same-profile parent via cwd matching, not the other-profile duplicate
    expect(names).toEqual([
      "strideterm", // st-other (profile-a)
      "IDE", // ide-other (profile-a)
      "Admin FE", // admin (profile-b)
      "strideterm", // st-parent (profile-b)
      "strideterm / filemanager", // cwd-matched to st-parent (same profile)
      "IDE / metaterm", // cwd-matched to st-parent (same profile, no IDE in profile-b)
    ]);
  });

  test("normalizeState groups managed Azure review workspaces under the Azure parent", () => {
    const state = normalizeState({
      settings: {
        integrations: {
          azureDevops: {
            reviewRoot: "C:/reviews",
          },
        },
      },
      workspaces: [
        { id: "backend", name: "Backend" },
        { id: "azure-root", name: "Azure DevOps", kind: "azure", cwd: "" },
        {
          id: "review-1",
          name: "web-app PR #123",
          cwd: "C:/reviews/reviews/ado-main/pr-123",
          panels: [{ id: "shell", title: "Shell", command: "" }],
          review: {
            provider: "azure-devops",
            parentWorkspaceId: "azure-root",
            checkout: { mode: "managed-worktree" },
          },
        },
      ],
    });

    expect(state.workspaces.map((workspace) => workspace.id)).toEqual(["backend", "azure-root", "review-1"]);
    expect(state.workspaces.find((workspace) => workspace.id === "azure-root")?.cwd).toBe("C:/reviews");
  });

  test("normalizeState removes legacy empty git panel from terminal workspaces", () => {
    const state = normalizeState({
      projects: [
        {
          id: "frontend",
          kind: "terminal",
          activePanelId: "git",
          panels: [
            { id: "shell", title: "Shell", command: "npm run dev" },
            { id: "git", title: "Git", command: "" },
          ],
        },
      ],
    });

    expect(state.workspaces[0].panels.some((panel) => panel.id === "git")).toBe(false);
    expect(state.workspaces[0].activePanelId).toBe("shell");
  });

  test("normalizeState repairs mojibake icons and panel titles from persisted state", () => {
    const state = normalizeState({
      tabTemplates: [
        {
          id: "claude",
          title: "Claude Code",
          command: "claude",
          icon: "\u0111\u017A\u00A4\u2013",
        },
      ],
      workspaces: [
        {
          id: "ide",
          name: "IDE",
          icon: "\u00E2\u015B\u00A8",
          panels: [
            {
              id: "claude",
              title: "\u0111\u017A\u00A4\u2013 Claude Code",
              command: "claude",
            },
          ],
        },
      ],
    });

    expect(state.tabTemplates[0].icon).toBe("\u{1F916}");
    expect(state.workspaces[0].icon).toBe("\u2728");
    expect(state.workspaces[0].panels[0].title).toBe("\u{1F916} Claude Code");
  });

  test("normalizeWorkspace preserves task runtime properties through store.mutate()", () => {
    const workspace = normalizeWorkspace({
      id: "task-ws",
      kind: "task",
      panels: [
        { id: "dash", title: "Dashboard", command: "__task-dashboard__" },
        { id: "worker", title: "Worker", command: "claude" },
        { id: "judge", title: "Judge", command: "claude" },
      ],
      task: {
        taskId: "test-task-id",
        description: "test task",
        workerPanelId: "worker",
        judgePanelId: "judge",
        state: "running",
        currentRound: 2,
        // Runtime-only properties set by task runner during execution
        promptSent: true,
        pausedFromState: "evaluating",
        showerResumePrompt: "Resume: continue working on the task",
      },
    });

    expect(workspace.task!.promptSent).toBe(true);
    expect(workspace.task!.pausedFromState).toBe("evaluating");
    expect(workspace.task!.showerResumePrompt).toBe("Resume: continue working on the task");
  });

  test("normalizeWorkspace defaults task runtime properties to safe values", () => {
    const workspace = normalizeWorkspace({
      id: "task-ws",
      kind: "task",
      panels: [{ id: "worker", title: "Worker", command: "claude" }],
      task: {
        taskId: "test-task-id",
        description: "test",
        // Runtime properties NOT set (undefined) — should default safely
      },
    });

    expect(workspace.task!.promptSent).toBe(false);
    expect(workspace.task!.pausedFromState).toBe("");
    expect(workspace.task!.showerResumePrompt).toBe("");
  });

  test("normalizeWorkspace removes an inert task marker from an ordinary workspace", () => {
    const workspace = normalizeWorkspace({
      id: "terminal-ws",
      kind: "terminal",
      panels: [{ id: "claude", title: "Claude Code", command: "claude" }],
      task: {
        taskId: "",
        description: "",
        parentWorkspaceId: "",
        worktreeBase: "",
        worktreeBranch: "",
        workerPanelId: "",
        judgePanelId: "",
        state: "idle",
        currentRound: 0,
        rounds: [],
        mode: "standard",
      },
    });

    expect(workspace.kind).toBe("terminal");
    expect(workspace.task).toBeNull();
  });

  test("normalizeWorkspace preserves real task evidence when the kind marker was lost", () => {
    const workspace = normalizeWorkspace({
      id: "damaged-task-ws",
      kind: "terminal",
      panels: [{ id: "worker", title: "Worker", command: "claude" }],
      task: {
        taskId: "task-1",
        description: "Do work",
        workerPanelId: "worker",
        judgePanelId: "judge",
        state: "paused",
      },
    });

    expect(workspace.kind).toBe("terminal");
    expect(workspace.task).toMatchObject({ taskId: "task-1", workerPanelId: "worker", state: "paused" });
  });

  test("workspace with gitRoots round-trips through normalize", () => {
    const workspace = normalizeWorkspace({
      id: "monorepo",
      name: "Monorepo",
      cwd: "C:/work/monorepo",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      gitRoots: ["C:/work/monorepo/web", "C:/work/monorepo/api", "C:/work/monorepo/infra"],
    });

    // Paths are normalized to forward slashes and sorted alphabetically
    expect(workspace.gitRoots).toEqual(["C:/work/monorepo/api", "C:/work/monorepo/infra", "C:/work/monorepo/web"]);
    expect(workspace.gitRoots.length).toBe(3);
  });

  test("missing gitRoots normalizes to []", () => {
    const workspace = normalizeWorkspace({
      id: "single-repo",
      name: "Single Repo",
      cwd: "C:/work/app",
      panels: [{ id: "shell", title: "Shell", command: "" }],
    });

    expect(workspace.gitRoots).toEqual([]);
  });

  test("azure workspace gitRoots forced to []", () => {
    const workspace = normalizeWorkspace({
      id: "azure-root",
      kind: "azure",
      name: "Azure",
      gitRoots: ["C:/work/repo1", "C:/work/repo2"],
    });

    expect(workspace.gitRoots).toEqual([]);
  });

  test("panel cwd is preserved", () => {
    const workspace = normalizeWorkspace({
      id: "ws1",
      name: "WS1",
      cwd: "C:/work/parent",
      panels: [
        { id: "api", title: "API", command: "", cwd: "C:/work/parent/api" },
        { id: "web", title: "Web", command: "" },
      ],
    });

    const apiPanel = workspace.panels.find((p) => p.id === "api");
    const webPanel = workspace.panels.find((p) => p.id === "web");
    expect(apiPanel!.cwd).toBe("C:/work/parent/api");
    expect(webPanel!.cwd).toBe("");
  });

  test("activeRootPath is preserved in workspace uiState", () => {
    const workspace = normalizeWorkspace({
      id: "ws-multi",
      name: "Multi",
      cwd: "C:/work/ms",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      activeRootPath: "C:/work/ms/api",
    });

    expect(workspace.activeRootPath).toBe("C:/work/ms/api");
  });

  test("Git view preferences are normalized to supported view ids", () => {
    const workspace = normalizeWorkspace({
      id: "ws-git-views",
      name: "Git views",
      cwd: "C:/work/repo",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      gitViewPreferences: {
        "default::ws-git-views::root::no-review": "history",
        invalid: "checkout",
      },
    });
    expect(workspace.gitViewPreferences).toEqual({ "default::ws-git-views::root::no-review": "history" });
  });

  test("normalizeState indexes gitRoots in byCwd so worktree children find multi-repo parent", () => {
    const state = normalizeState({
      workspaces: [
        {
          id: "parent",
          name: "monorepo",
          cwd: "C:/work/monorepo",
          gitRoots: ["C:/work/monorepo/api", "C:/work/monorepo/web"],
        },
        {
          id: "child-task",
          name: "monorepo / feature",
          notes: "Worktree of monorepo",
          cwd: "C:/work/monorepo/.strideterm/tree/feature",
        },
      ],
    });

    const ids = state.workspaces.map((w) => w.id);
    // Child should be grouped right after parent
    expect(ids.indexOf("child-task")).toBe(ids.indexOf("parent") + 1);
  });

  test("normalizes, validates and groups saved Jira board workspaces under same-profile Jira inboxes", () => {
    const state = normalizeState({
      profiles: [
        { id: "default", name: "Default" },
        { id: "other", name: "Other" },
      ],
      workspaces: [
        { id: "jira-inbox", name: "Jira", kind: "jira", profileId: "default", panels: [] },
        {
          id: "board-child",
          name: "Platform",
          kind: "jira-board",
          profileId: "default",
          cwd: "C:/must-not-be-created",
          panels: [{ id: "shell", title: "Shell", command: "dangerous" }],
          internalMcpEnabled: true,
          jiraMcpEnabled: true,
          jiraMcpCommentDrafts: [
            {
              id: "draft",
              ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "ENG-1" },
              body: "comment",
              sourceWorkspaceId: "jira-inbox",
              createdAt: "now",
            },
          ],
          jiraBoard: {
            parentWorkspaceId: "jira-inbox",
            connectionId: "jira-1",
            boardId: 7,
            boardName: "Platform",
            projectKeys: ["ops", "APP", "BAD;KEY"],
          },
        },
        {
          id: "duplicate-board",
          name: "Platform copy",
          kind: "jira-board",
          profileId: "default",
          jiraBoard: { parentWorkspaceId: "jira-inbox", connectionId: "jira-1", boardId: "7", boardName: "Platform" },
        },
        {
          id: "foreign-board",
          name: "Foreign board",
          kind: "jira-board",
          profileId: "other",
          jiraBoard: { parentWorkspaceId: "jira-inbox", connectionId: "jira-2", boardId: "9", boardName: "Foreign" },
        },
      ],
    });
    const board = state.workspaces.find((workspace) => workspace.id === "board-child")!;
    expect(state.workspaces.map((workspace) => workspace.id).slice(0, 2)).toEqual(["jira-inbox", "board-child"]);
    expect(board).toMatchObject({
      kind: "jira-board",
      cwd: "",
      panels: [],
      internalMcpEnabled: false,
      jiraMcpEnabled: false,
      jiraMcpCommentDrafts: [],
      jiraBoard: {
        parentWorkspaceId: "jira-inbox",
        connectionId: "jira-1",
        boardId: "7",
        boardName: "Platform",
        projectKeys: ["APP", "OPS"],
      },
    });
    expect(state.workspaces.some((workspace) => workspace.id === "duplicate-board")).toBe(false);
    expect(state.workspaces.find((workspace) => workspace.id === "foreign-board")?.jiraBoard?.parentWorkspaceId).toBe(
      "",
    );
  });

  describe("terminalFontSize settings", () => {
    test("createDefaultState sets both font size keys to 13", () => {
      const state = createDefaultState();
      expect(state.settings.terminalFontSizeLocal).toBe(13);
      expect(state.settings.terminalFontSizeRemote).toBe(13);
    });

    test("normalizeState backfills missing font size keys to 13", () => {
      const state = normalizeState({ settings: { theme: "dark" } });
      expect(state.settings.terminalFontSizeLocal).toBe(13);
      expect(state.settings.terminalFontSizeRemote).toBe(13);
    });

    test("normalizeState preserves valid font size values", () => {
      const state = normalizeState({
        settings: { terminalFontSizeLocal: 18, terminalFontSizeRemote: 20 },
      });
      expect(state.settings.terminalFontSizeLocal).toBe(18);
      expect(state.settings.terminalFontSizeRemote).toBe(20);
    });

    test("normalizeState clamps values below 8 up to 8", () => {
      const state = normalizeState({
        settings: { terminalFontSizeLocal: 4, terminalFontSizeRemote: 0 },
      });
      expect(state.settings.terminalFontSizeLocal).toBe(8);
      expect(state.settings.terminalFontSizeRemote).toBe(8);
    });

    test("normalizeState clamps values above 32 down to 32", () => {
      const state = normalizeState({
        settings: { terminalFontSizeLocal: 100, terminalFontSizeRemote: 999 },
      });
      expect(state.settings.terminalFontSizeLocal).toBe(32);
      expect(state.settings.terminalFontSizeRemote).toBe(32);
    });

    test("normalizeState falls back to 13 for non-numeric values", () => {
      const state = normalizeState({
        settings: { terminalFontSizeLocal: "big", terminalFontSizeRemote: null },
      });
      expect(state.settings.terminalFontSizeLocal).toBe(13);
      expect(state.settings.terminalFontSizeRemote).toBe(13);
    });
  });

  describe("clipboardImagePasteDir setting", () => {
    test("createDefaultState leaves clipboardImagePasteDir empty (OS default at use site)", () => {
      const state = createDefaultState();
      expect(state.settings.clipboardImagePasteDir).toBe("");
    });

    test("normalizeState backfills missing clipboardImagePasteDir to empty string", () => {
      const state = normalizeState({ settings: { theme: "dark" } });
      expect(state.settings.clipboardImagePasteDir).toBe("");
    });

    test("normalizeState preserves a string value", () => {
      const state = normalizeState({
        settings: { clipboardImagePasteDir: "~/Pictures/shots" },
      });
      expect(state.settings.clipboardImagePasteDir).toBe("~/Pictures/shots");
    });

    test("normalizeState falls back to empty string for non-string values", () => {
      const state = normalizeState({
        settings: { clipboardImagePasteDir: 42 },
      });
      expect(state.settings.clipboardImagePasteDir).toBe("");
    });
  });

  describe("clipboardImagePasteEnabled setting", () => {
    test("createDefaultState turns clipboardImagePasteEnabled on", () => {
      const state = createDefaultState();
      expect(state.settings.clipboardImagePasteEnabled).toBe(true);
    });

    test("normalizeState backfills missing key to true (pre-feature state files keep the new behaviour)", () => {
      const state = normalizeState({ settings: { theme: "dark" } });
      expect(state.settings.clipboardImagePasteEnabled).toBe(true);
    });

    test("normalizeState preserves an explicit false", () => {
      const state = normalizeState({ settings: { clipboardImagePasteEnabled: false } });
      expect(state.settings.clipboardImagePasteEnabled).toBe(false);
    });

    test("normalizeState falls back to true for non-boolean values", () => {
      const state = normalizeState({ settings: { clipboardImagePasteEnabled: "yes" } });
      expect(state.settings.clipboardImagePasteEnabled).toBe(true);
    });
  });

  describe("workspace lastWorkedAt", () => {
    test("normalizeWorkspace preserves a valid ISO timestamp", () => {
      const workspace = normalizeWorkspace({ id: "w1", lastWorkedAt: "2024-01-15T12:00:00.000Z" });
      expect(workspace.lastWorkedAt).toBe("2024-01-15T12:00:00.000Z");
    });

    test("normalizeWorkspace drops an invalid lastWorkedAt instead of fabricating history", () => {
      const workspace = normalizeWorkspace({ id: "w1", lastWorkedAt: "not-a-date" });
      expect(workspace.lastWorkedAt).toBeUndefined();
    });

    test("normalizeWorkspace leaves lastWorkedAt absent when never set (no backfill)", () => {
      const workspace = normalizeWorkspace({ id: "w1" });
      expect(workspace.lastWorkedAt).toBeUndefined();
    });

    test("normalizeWorkspace drops a non-string lastWorkedAt", () => {
      const workspace = normalizeWorkspace({ id: "w1", lastWorkedAt: 12345 });
      expect(workspace.lastWorkedAt).toBeUndefined();
    });

    // V2 plan: the legacy field conflated navigation with work, and the two
    // cannot be told apart after the fact. Normalising drops it from the next
    // state write instead of migrating it into lastWorkedAt, which would show
    // up to 24 hours of false "recently worked" rows after an upgrade.
    test("normalizeWorkspace drops the legacy lastUsedAt and never backfills from it", () => {
      const workspace = normalizeWorkspace({ id: "w1", lastUsedAt: "2024-01-15T12:00:00.000Z" });
      expect((workspace as unknown as Record<string, unknown>).lastUsedAt).toBeUndefined();
      expect(workspace.lastWorkedAt).toBeUndefined();
    });
  });

  describe("profile sidebarWorkspaceViewMode", () => {
    test("createDefaultState's seed profile defaults to tree", () => {
      const state = createDefaultState();
      expect(state.profiles[0].sidebarWorkspaceViewMode).toBe("tree");
    });

    test("normalizeState backfills a missing mode to tree", () => {
      const state = normalizeState({ profiles: [{ id: "p1", name: "P1" }] });
      expect(state.profiles.find((p) => p.id === "p1")?.sidebarWorkspaceViewMode).toBe("tree");
    });

    test("normalizeState preserves an explicit recent", () => {
      const state = normalizeState({ profiles: [{ id: "p1", name: "P1", sidebarWorkspaceViewMode: "recent" }] });
      expect(state.profiles.find((p) => p.id === "p1")?.sidebarWorkspaceViewMode).toBe("recent");
    });

    test("normalizeState falls back to tree for an invalid value", () => {
      const state = normalizeState({ profiles: [{ id: "p1", name: "P1", sidebarWorkspaceViewMode: "bogus" }] });
      expect(state.profiles.find((p) => p.id === "p1")?.sidebarWorkspaceViewMode).toBe("tree");
    });

    test("the mode survives a second normalizeState pass unchanged", () => {
      const first = normalizeState({ profiles: [{ id: "p1", name: "P1", sidebarWorkspaceViewMode: "recent" }] });
      const second = normalizeState(first);
      expect(second.profiles.find((p) => p.id === "p1")?.sidebarWorkspaceViewMode).toBe("recent");
    });
  });
});

describe("workspace Jira work items", () => {
  test("a workspace keeps the Jira issues it is linked to and drops malformed entries", () => {
    const state = normalizeState({
      workspaces: [
        {
          id: "ws-branch",
          name: "feature/ABC-1",
          kind: "terminal",
          workItems: [
            {
              ref: { provider: "jira", connectionId: "jira-a", issueId: "1001", issueKey: "ABC-1" },
              summary: "Fix",
              status: "Open",
            },
            { ref: { connectionId: "jira-a", issueId: "", issueKey: "ABC-2" }, summary: "No id" },
            { summary: "No ref" },
          ],
        },
        { id: "ws-plain", name: "Plain", kind: "terminal", workItems: "nope" },
      ],
    });
    expect(state.workspaces.find((workspace) => workspace.id === "ws-branch")?.workItems).toEqual([
      {
        ref: { provider: "jira", connectionId: "jira-a", issueId: "1001", issueKey: "ABC-1" },
        summary: "Fix",
        status: "Open",
      },
    ]);
    expect(state.workspaces.find((workspace) => workspace.id === "ws-plain")).not.toHaveProperty("workItems");
  });
});

describe("normalizeWorkspaceGrid", () => {
  const ws = (id: string, profileId = "default") =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ({ id, profileId, name: id, command: "", panels: [], icon: "" }) as any;

  test("returns null for null/non-object input", () => {
    expect(normalizeWorkspaceGrid(null, [], "default")).toBeNull();
    expect(normalizeWorkspaceGrid(undefined, [], "default")).toBeNull();
    expect(normalizeWorkspaceGrid("cols", [], "default")).toBeNull();
  });

  test("returns null for invalid layout", () => {
    expect(normalizeWorkspaceGrid({ layout: "unknown", cellWorkspaceIds: ["a"] }, [ws("a")], "default")).toBeNull();
  });

  test("returns null when all cells are null after normalisation", () => {
    expect(normalizeWorkspaceGrid({ layout: "cols", cellWorkspaceIds: [null, null] }, [], "default")).toBeNull();
  });

  test("filters out workspace IDs not in the active profile", () => {
    const result = normalizeWorkspaceGrid(
      { layout: "cols", cellWorkspaceIds: ["ws1", "ws2"] },
      [ws("ws1", "profile-a"), ws("ws2", "profile-b")],
      "profile-a",
    );
    expect(result).not.toBeNull();
    expect(result!.cellWorkspaceIds).toEqual(["ws1", null]);
  });

  test("removes duplicate IDs — keeps first occurrence, nulls subsequent", () => {
    const result = normalizeWorkspaceGrid(
      { layout: "grid", cellWorkspaceIds: ["ws1", "ws1", "ws2", "ws1"] },
      [ws("ws1"), ws("ws2")],
      "default",
    );
    expect(result).not.toBeNull();
    expect(result!.cellWorkspaceIds).toEqual(["ws1", null, "ws2", null]);
  });

  test("trims cellWorkspaceIds to the number of slots for the layout", () => {
    const result = normalizeWorkspaceGrid(
      { layout: "cols", cellWorkspaceIds: ["ws1", "ws2", "ws3", "ws4"] },
      [ws("ws1"), ws("ws2"), ws("ws3"), ws("ws4")],
      "default",
    );
    expect(result).not.toBeNull();
    expect(result!.cellWorkspaceIds).toHaveLength(2);
    expect(result!.cellWorkspaceIds).toEqual(["ws1", "ws2"]);
  });

  test("pads missing slots with null", () => {
    const result = normalizeWorkspaceGrid({ layout: "cols", cellWorkspaceIds: ["ws1"] }, [ws("ws1")], "default");
    expect(result).not.toBeNull();
    expect(result!.cellWorkspaceIds).toEqual(["ws1", null]);
  });

  test("returns a valid result for all supported layouts", () => {
    const workspaces = ["a", "b", "c", "d"].map((id) => ws(id));
    for (const layout of ["cols", "rows", "top-split", "left-split", "grid"]) {
      const result = normalizeWorkspaceGrid({ layout, cellWorkspaceIds: ["a", "b", "c", "d"] }, workspaces, "default");
      expect(result).not.toBeNull();
      expect(result!.layout).toBe(layout);
    }
  });
});

describe("normalizeState — profile lastActive restore id validation", () => {
  test("keeps valid lastActiveWorkspaceId and lastActiveSessionId", () => {
    const state = normalizeState({
      profiles: [
        {
          id: "pa",
          name: "A",
          color: "#a",
          workspaceIds: ["ws-a"],
          lastActiveWorkspaceId: "ws-a",
          lastActiveSessionId: "ws-a:shell",
        },
      ],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    });
    const profile = state.profiles.find((p) => p.id === "pa");
    expect(profile?.lastActiveWorkspaceId).toBe("ws-a");
    expect(profile?.lastActiveSessionId).toBe("ws-a:shell");
  });

  test("clears lastActiveWorkspaceId that belongs to another profile", () => {
    const state = normalizeState({
      profiles: [
        {
          id: "pa",
          name: "A",
          color: "#a",
          workspaceIds: ["ws-a"],
          lastActiveWorkspaceId: "ws-b",
          lastActiveSessionId: "ws-b:shell",
        },
        { id: "pb", name: "B", color: "#b", workspaceIds: ["ws-b"] },
      ],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-b",
          name: "B",
          kind: "terminal",
          profileId: "pb",
          cwd: "/tmp/b",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    });
    const profileA = state.profiles.find((p) => p.id === "pa");
    expect(profileA?.lastActiveWorkspaceId).toBeUndefined();
    expect(profileA?.lastActiveSessionId).toBeUndefined();
  });

  test("clears lastActiveSessionId whose panel does not exist in the workspace", () => {
    const state = normalizeState({
      profiles: [
        {
          id: "pa",
          name: "A",
          color: "#a",
          workspaceIds: ["ws-a"],
          lastActiveWorkspaceId: "ws-a",
          lastActiveSessionId: "ws-a:missing-panel",
        },
      ],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    });
    const profile = state.profiles.find((p) => p.id === "pa");
    expect(profile?.lastActiveWorkspaceId).toBe("ws-a");
    expect(profile?.lastActiveSessionId).toBeUndefined();
  });

  test("valid lastActiveSessionId keeps lastActiveWorkspaceId consistent with the session workspace", () => {
    const state = normalizeState({
      profiles: [
        {
          id: "pa",
          name: "A",
          color: "#a",
          workspaceIds: ["ws-a", "ws-b"],
          lastActiveWorkspaceId: "ws-a",
          lastActiveSessionId: "ws-b:shell",
        },
      ],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-b",
          name: "B",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/b",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    });
    const profile = state.profiles.find((p) => p.id === "pa");
    expect(profile?.lastActiveWorkspaceId).toBe("ws-b");
    expect(profile?.lastActiveSessionId).toBe("ws-b:shell");
  });

  test("seeds lastActiveWorkspaceId from matching WindowSlot when no existing restore ids", () => {
    const state = normalizeState({
      profiles: [{ id: "pa", name: "A", color: "#a", workspaceIds: ["ws-a"] }],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [{ id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a", activeSessionId: "ws-a:shell" }],
    });
    const profile = state.profiles.find((p) => p.id === "pa");
    expect(profile?.lastActiveWorkspaceId).toBe("ws-a");
    expect(profile?.lastActiveSessionId).toBe("ws-a:shell");
  });

  test("does not overwrite existing lastActiveWorkspaceId with WindowSlot value", () => {
    // Profile already has a saved restore id — the slot should not overwrite it.
    const state = normalizeState({
      profiles: [{ id: "pa", name: "A", color: "#a", workspaceIds: ["ws-a", "ws-b"], lastActiveWorkspaceId: "ws-a" }],
      projects: [
        {
          id: "ws-a",
          name: "A",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a",
          panels: [{ id: "sh", title: "Shell", command: "" }],
        },
        {
          id: "ws-b",
          name: "B",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/b",
          panels: [],
        },
      ],
      windowSlots: [
        // Slot points to ws-b — must NOT overwrite the saved ws-a.
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-b", activeSessionId: "" },
      ],
    });
    const profile = state.profiles.find((p) => p.id === "pa");
    expect(profile?.lastActiveWorkspaceId).toBe("ws-a");
  });
});

describe("normalizeWindowSlots — viewer model (multiple windows per profile)", () => {
  function makeBaseState() {
    return {
      profiles: [
        { id: "pa", name: "A", color: "#a", workspaceIds: ["ws-a1", "ws-a2"] },
        { id: "pb", name: "B", color: "#b", workspaceIds: ["ws-b1"] },
      ],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "pa",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-b1",
          name: "B1",
          kind: "terminal",
          profileId: "pb",
          cwd: "/tmp/b1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    };
  }

  test("duplicate windowSlots with the same profileId survive normalize", () => {
    const state = normalizeState({
      ...makeBaseState(),
      windowSlots: [
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a1", activeSessionId: "" },
        { id: "slot-2", profileId: "pa", activeWorkspaceId: "ws-a2", activeSessionId: "" },
        { id: "slot-3", profileId: "pb", activeWorkspaceId: "ws-b1", activeSessionId: "" },
      ],
    });
    expect(state.windowSlots).toHaveLength(3);
    expect(state.windowSlots.filter((s) => s.profileId === "pa")).toHaveLength(2);
    expect(state.windowSlots.find((s) => s.id === "slot-1")?.activeWorkspaceId).toBe("ws-a1");
    expect(state.windowSlots.find((s) => s.id === "slot-2")?.activeWorkspaceId).toBe("ws-a2");
  });

  test("cross-profile activeWorkspaceId in a slot is repaired to a profile workspace", () => {
    const state = normalizeState({
      ...makeBaseState(),
      windowSlots: [
        // Slot claims profile pa but points at pb's workspace — must be repaired.
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-b1", activeSessionId: "ws-b1:shell" },
      ],
    });
    const slot = state.windowSlots.find((s) => s.id === "slot-1");
    expect(slot?.activeWorkspaceId).toBe("ws-a1");
    // The stale session pointed at the foreign workspace — it must be cleared.
    expect(slot?.activeSessionId).toBe("");
  });

  test("activeSessionId not belonging to the active workspace is cleared", () => {
    const state = normalizeState({
      ...makeBaseState(),
      windowSlots: [{ id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a1", activeSessionId: "ws-a2:shell" }],
    });
    const slot = state.windowSlots.find((s) => s.id === "slot-1");
    expect(slot?.activeWorkspaceId).toBe("ws-a1");
    expect(slot?.activeSessionId).toBe("");
  });

  test("legacy profile grid is copied into multiple slots as independent objects", () => {
    const base = makeBaseState();
    const state = normalizeState({
      ...base,
      profiles: [
        { ...base.profiles[0], workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] } },
        base.profiles[1],
      ],
      windowSlots: [
        // Neither slot carries its own grid — both inherit the profile grid.
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a1", activeSessionId: "" },
        { id: "slot-2", profileId: "pa", activeWorkspaceId: "ws-a2", activeSessionId: "" },
      ],
    });
    const slot1 = state.windowSlots.find((s) => s.id === "slot-1");
    const slot2 = state.windowSlots.find((s) => s.id === "slot-2");
    expect(slot1?.workspaceGrid).toEqual({ layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] });
    expect(slot2?.workspaceGrid).toEqual({ layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] });
    // Independent copies — one window's grid mutation must never leak into the other.
    expect(slot1?.workspaceGrid).not.toBe(slot2?.workspaceGrid);
    expect(slot1?.workspaceGrid?.cellWorkspaceIds).not.toBe(slot2?.workspaceGrid?.cellWorkspaceIds);
  });

  test("slot-owned grid wins over the legacy profile grid and is validated per profile", () => {
    const base = makeBaseState();
    const state = normalizeState({
      ...base,
      profiles: [
        { ...base.profiles[0], workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] } },
        base.profiles[1],
      ],
      windowSlots: [
        {
          id: "slot-1",
          profileId: "pa",
          activeWorkspaceId: "ws-a2",
          activeSessionId: "",
          // Slot grid references a foreign-profile workspace — that cell must be nulled.
          workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a2", "ws-b1"] },
        },
      ],
    });
    const slot = state.windowSlots.find((s) => s.id === "slot-1");
    expect(slot?.workspaceGrid).toEqual({ layout: "cols", cellWorkspaceIds: ["ws-a2", null] });
  });

  test("slot with explicit null grid keeps null even when the profile has a legacy grid", () => {
    const base = makeBaseState();
    const state = normalizeState({
      ...base,
      profiles: [
        { ...base.profiles[0], workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] } },
        base.profiles[1],
      ],
      windowSlots: [
        // Explicit null = the user disabled the grid in this window; the
        // migration copy must not resurrect it.
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a1", activeSessionId: "", workspaceGrid: null },
      ],
    });
    expect(state.windowSlots.find((s) => s.id === "slot-1")?.workspaceGrid).toBeNull();
  });

  test("slot referencing an unknown profile is still dropped", () => {
    const state = normalizeState({
      ...makeBaseState(),
      windowSlots: [
        { id: "slot-1", profileId: "pa", activeWorkspaceId: "ws-a1", activeSessionId: "" },
        { id: "slot-2", profileId: "gone", activeWorkspaceId: "ws-a1", activeSessionId: "" },
      ],
    });
    expect(state.windowSlots).toHaveLength(1);
    expect(state.windowSlots[0].id).toBe("slot-1");
  });
});

describe("duplicate cwd/name across profiles (multi-profile fixtures)", () => {
  test("worktree children group under the SAME-profile parent when two profiles share a cwd and name", () => {
    // Two profiles each own a workspace named "repo" with the SAME cwd —
    // a perfectly valid state under the viewer model. Each profile also has
    // a worktree child; grouping must keep children with their own profile's
    // parent, never the other profile's.
    const state = normalizeState({
      profiles: [
        { id: "pa", name: "A", color: "#a", workspaceIds: [] },
        { id: "pb", name: "B", color: "#b", workspaceIds: [] },
      ],
      projects: [
        {
          id: "parent-a",
          name: "repo",
          kind: "terminal",
          profileId: "pa",
          cwd: "C:/work/repo",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "child-b",
          name: "repo / feature",
          kind: "terminal",
          profileId: "pb",
          cwd: "C:/work/repo/.strideterm/tree/feature",
          notes: "Worktree of repo",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "parent-b",
          name: "repo",
          kind: "terminal",
          profileId: "pb",
          cwd: "C:/work/repo",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "child-a",
          name: "repo / bugfix",
          kind: "terminal",
          profileId: "pa",
          cwd: "C:/work/repo/.strideterm/tree/bugfix",
          notes: "Worktree of repo",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
    });

    const order = state.workspaces.map((w) => w.id);
    // child-a follows parent-a; child-b follows parent-b — no cross-profile adoption.
    expect(order.indexOf("child-a")).toBe(order.indexOf("parent-a") + 1);
    expect(order.indexOf("child-b")).toBe(order.indexOf("parent-b") + 1);
  });

  test("legacy provider connection without profileId inherits the unambiguous inbox profile", () => {
    const state = normalizeState({
      profiles: [
        { id: "pa", name: "A", color: "#a", workspaceIds: [] },
        { id: "pb", name: "B", color: "#b", workspaceIds: [] },
      ],
      projects: [
        {
          id: "azure-inbox",
          name: "Azure DevOps",
          kind: "azure",
          profileId: "pb",
          cwd: "C:/reviews",
          panels: [],
        },
      ],
      settings: {
        integrations: {
          azureDevops: {
            enabled: true,
            connections: [
              { id: "ado-legacy", label: "Legacy", orgUrl: "https://dev.azure.com/x", tokenRef: "cred:ado-legacy" },
            ],
          },
        },
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (state.settings.integrations.azureDevops.connections as any[]).find((c) => c.id === "ado-legacy");
    expect(conn?.profileId).toBe("pb");
  });

  test("legacy connection stays unassigned when several profiles have provider inboxes (ambiguous)", () => {
    const state = normalizeState({
      profiles: [
        { id: "pa", name: "A", color: "#a", workspaceIds: [] },
        { id: "pb", name: "B", color: "#b", workspaceIds: [] },
      ],
      projects: [
        { id: "inbox-a", name: "Azure DevOps", kind: "azure", profileId: "pa", cwd: "C:/ra", panels: [] },
        { id: "inbox-b", name: "Azure DevOps", kind: "azure", profileId: "pb", cwd: "C:/rb", panels: [] },
      ],
      settings: {
        integrations: {
          azureDevops: {
            enabled: true,
            connections: [
              { id: "ado-legacy", label: "Legacy", orgUrl: "https://dev.azure.com/x", tokenRef: "cred:ado-legacy" },
            ],
          },
        },
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (state.settings.integrations.azureDevops.connections as any[]).find((c) => c.id === "ado-legacy");
    // Ambiguous — left empty; read sites treat "" as the default profile.
    expect(conn?.profileId).toBe("");
  });
});

describe("settings.git.ui.updateStrategy", () => {
  test("defaults to rebase on a fresh state", () => {
    expect(createDefaultState().settings.git.ui.updateStrategy).toBe("rebase");
  });

  test("is backfilled to rebase for state that predates the setting", () => {
    // "rebase" is what the split button already defaulted to when the value
    // lived in component state, so an existing install must see no change in
    // what the button offers.
    const state = normalizeState({ settings: { git: { ui: { showAllActions: true } } } });
    expect(state.settings.git.ui.updateStrategy).toBe("rebase");
    // Backfilling the new key must not disturb its sibling.
    expect(state.settings.git.ui.showAllActions).toBe(true);
  });

  test("keeps an explicit merge choice across normalization", () => {
    // normalizeState runs on load AND after every mutation, so a rule that
    // re-asserted a default here would make the choice impossible to change.
    const state = normalizeState({ settings: { git: { ui: { updateStrategy: "merge" } } } });
    expect(state.settings.git.ui.updateStrategy).toBe("merge");
  });

  test("survives repeated normalization (the setting is not a migration)", () => {
    let state = normalizeState({ settings: { git: { ui: { updateStrategy: "merge" } } } });
    for (let i = 0; i < 3; i += 1) state = normalizeState(state);
    expect(state.settings.git.ui.updateStrategy).toBe("merge");
  });

  test("falls back to rebase for a value outside the union", () => {
    // Hand-edited state file or an older/newer writer — anything that is not
    // one of the two strategies must not reach the renderer, which would then
    // label a button with a command it cannot run.
    for (const bogus of ["squash", "", null, 7, {}]) {
      const state = normalizeState({ settings: { git: { ui: { updateStrategy: bogus } } } });
      expect(state.settings.git.ui.updateStrategy).toBe("rebase");
    }
  });
});

describe("settings.git.ui", () => {
  test("drops the retired Git shell setting and preserves other Git preferences", () => {
    expect(createDefaultState().settings.git.ui).not.toHaveProperty("newView");
    expect(
      normalizeState({ settings: { git: { ui: { newView: false, showAllActions: true } } } }).settings.git.ui,
    ).toEqual({ showAllActions: true, updateStrategy: "rebase" });
  });
});

describe("workspace internal MCP option", () => {
  const base = { id: "w", name: "W", cwd: "/tmp/w", panels: [{ id: "p", title: "Shell", command: "" }] };

  test("is off unless explicitly on, and survives normalization when on", () => {
    expect(normalizeWorkspace(base).internalMcpEnabled).toBe(false);
    expect(normalizeWorkspace(base).jiraMcpEnabled).toBe(false);
    expect(normalizeWorkspace({ ...base, internalMcpEnabled: "yes" }).internalMcpEnabled).toBe(false);
    expect(normalizeWorkspace({ ...base, internalMcpEnabled: true }).internalMcpEnabled).toBe(true);
    expect(normalizeWorkspace({ ...base, jiraMcpEnabled: true }).jiraMcpEnabled).toBe(true);
  });

  test("a task workspace never carries it", () => {
    expect(normalizeWorkspace({ ...base, kind: "task", internalMcpEnabled: true }).internalMcpEnabled).toBe(false);
    expect(normalizeWorkspace({ ...base, kind: "task", jiraMcpEnabled: true }).jiraMcpEnabled).toBe(true);
  });

  test("the workspace-wide SSH tools opt-in follows the same rules", () => {
    expect(normalizeWorkspace(base).sshMcpEnabled).toBe(false);
    expect(normalizeWorkspace({ ...base, sshMcpEnabled: "yes" }).sshMcpEnabled).toBe(false);
    expect(normalizeWorkspace({ ...base, sshMcpEnabled: true }).sshMcpEnabled).toBe(true);
    expect(normalizeWorkspace({ ...base, kind: "task", sshMcpEnabled: true }).sshMcpEnabled).toBe(false);
  });
});

describe("Jira settings normalization", () => {
  const jiraWith = (jira: Record<string, unknown>) => ({ settings: { integrations: { jira } } });
  const validWatch = {
    config: {
      profileId: "default",
      connectionId: "jira-1",
      queryId: "q-1",
      query: "project = OPS",
      intervalMs: 60_000,
      enabled: true,
    },
    members: { "issue:1": { issueId: "1", issueKey: "OPS-1", updatedAt: 5 } },
    watermark: 5,
    baselinePending: false,
    nextPollAt: 10,
  };
  const validPolling = { version: 1, watches: { w1: validWatch }, dedupeIds: ["e1"] };
  const pollingOf = (state: ReturnType<typeof normalizeState>) =>
    (state.settings.integrations.jira as unknown as { pollingState?: unknown }).pollingState;

  test("keeps a valid legacy pollingState only until the move to its own file is recorded", () => {
    expect(pollingOf(normalizeState(jiraWith({ pollingState: validPolling })))).toEqual(validPolling);
    const migrated = normalizeState({
      settings: {
        appliedMigrations: ["jira-polling-state-file-v1"],
        integrations: { jira: { pollingState: validPolling } },
      },
    });
    expect(pollingOf(migrated)).toBeUndefined();
  });

  test("resets a malformed, newer or partly invalid pollingState instead of copying it through", () => {
    for (const bad of [
      null,
      "x",
      5,
      [],
      { version: 2, watches: {}, dedupeIds: [] },
      { version: 1 },
      { version: 1, watches: [], dedupeIds: [] },
    ])
      expect(pollingOf(normalizeState(jiraWith({ pollingState: bad })))).toBeUndefined();
    const partly = normalizeState(
      jiraWith({
        pollingState: {
          version: 1,
          watches: {
            ok: validWatch,
            broken: { config: { profileId: 7 } },
            noMembers: { ...validWatch, members: null },
          },
          dedupeIds: ["e1", 3, null],
        },
      }),
    );
    expect(pollingOf(partly)).toEqual({ version: 1, watches: { ok: validWatch }, dedupeIds: ["e1"] });
  });

  test("fills the default comment attribution only when it is missing or invalid", () => {
    const def = { enabled: true, text: "On behalf of {user}", position: "before" };
    expect(normalizeState(jiraWith({})).settings.integrations.jira.commentAttribution).toEqual(def);
    expect(normalizeState({}).settings.integrations.jira.commentAttribution).toEqual(def);
    expect(
      normalizeState(jiraWith({ commentAttribution: { enabled: "x", text: 1, position: "up" } })).settings.integrations
        .jira.commentAttribution,
    ).toEqual(def);
  });

  test("keeps a disabled, edited comment attribution across repeated normalisation", () => {
    const mine = { enabled: false, text: "Sent by {account}", position: "after" as const };
    const once = normalizeState(jiraWith({ commentAttribution: mine }));
    const twice = normalizeState(once);
    expect(once.settings.integrations.jira.commentAttribution).toEqual(mine);
    expect(twice.settings.integrations.jira.commentAttribution).toEqual(mine);
    const emptied = normalizeState(jiraWith({ commentAttribution: { enabled: true, text: "", position: "before" } }));
    expect(emptied.settings.integrations.jira.commentAttribution.text).toBe("");
  });

  test("limits the comment attribution text to 500 characters without control characters", () => {
    const text = normalizeState(
      jiraWith({
        commentAttribution: {
          enabled: true,
          text: `  a b
c${"z".repeat(600)}`,
          position: "before",
        },
      }),
    ).settings.integrations.jira.commentAttribution.text;
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.startsWith("ab\nc")).toBe(true);
  });

  test("clips a connection label to the 80 characters the connection schema allows", () => {
    const state = normalizeState(
      jiraWith({
        connections: [{ id: "jira-1", label: `${"L".repeat(90)} · site.atlassian.net`, profileId: "default" }],
      }),
    );
    const [connection] = state.settings.integrations.jira.connections;
    expect(connection.label).toHaveLength(80);
  });

  test("peers settings default when missing and a valid value survives normalization", () => {
    expect(normalizeState({ settings: { integrations: {} } }).settings.integrations.peers).toEqual(
      createDefaultState().settings.integrations.peers,
    );
    const peers = {
      instanceId: "instance-0001",
      hosting: { enabled: true, port: 9000 },
      devices: [
        {
          id: "device-0001",
          name: "Laptop",
          platform: "win32",
          publicKey: Buffer.alloc(32, 7).toString("base64"),
          pairedAt: 1,
          lastSeenAt: 2,
          lastAddress: "192.168.1.5",
        },
      ],
      hosts: [],
    };
    const once = normalizeState({ settings: { integrations: { peers } } });
    expect(once.settings.integrations.peers).toEqual(peers);
    expect(normalizeState(once).settings.integrations.peers).toEqual(peers);
  });
});

describe("normalizeState — windows attached to another desktop", () => {
  const hostKey = "A".repeat(43) + "=";
  const host = {
    id: "host-aaaaaaaa",
    label: "Mac",
    address: "192.168.1.9",
    port: 43124,
    hostPublicKey: hostKey,
    pairedAt: 1,
  };
  const peerWindow = {
    id: "peer-win-1",
    hostId: host.id,
    remoteProfileId: "work",
    bounds: { x: 1, y: 2, width: 3, height: 4 },
  };
  const withHost = (peerWindows: unknown[], windowSlots?: unknown[]) =>
    normalizeState({
      settings: { integrations: { peers: { hosts: [host] } } },
      peerWindows,
      ...(windowSlots ? { windowSlots } : {}),
    });

  test("older state has none, and nothing is invented", () => {
    expect(normalizeState({}).peerWindows).toEqual([]);
    expect(createDefaultState().peerWindows).toEqual([]);
  });

  test("keeps a window of a known host with its geometry and survives re-normalizing", () => {
    const once = withHost([{ ...peerWindow, displayId: 2, isMaximized: true, lastFocusedAt: 9 }]);
    expect(once.peerWindows).toEqual([{ ...peerWindow, displayId: 2, isMaximized: true, lastFocusedAt: 9 }]);
    expect(normalizeState(once).peerWindows).toEqual(once.peerWindows);
  });

  test("drops a window whose host was removed, whose id is a local slot's, or that repeats", () => {
    const state = withHost(
      [
        peerWindow,
        { ...peerWindow, id: "peer-win-2", hostId: "host-gone-1234" },
        { ...peerWindow, id: "local-1" },
        peerWindow,
      ],
      [{ id: "local-1", profileId: "default" }],
    );
    expect(state.peerWindows?.map((entry) => entry.id)).toEqual(["peer-win-1"]);
    expect(state.windowSlots.map((slot) => slot.id)).toEqual(["local-1"]);
  });

  test("a state whose every window is attached to another desktop keeps no local slot", () => {
    const once = withHost([peerWindow], []);
    expect(once.windowSlots).toEqual([]);
    expect(once.peerWindows?.map((entry) => entry.id)).toEqual(["peer-win-1"]);
    const again = normalizeState(once);
    expect(again.windowSlots).toEqual([]);
    expect(again.peerWindows).toEqual(once.peerWindows);
    expect(withHost([peerWindow]).windowSlots).toEqual([]);
  });

  test("a peer window may carry the id of the default local slot once that slot is gone", () => {
    const state = withHost([{ ...peerWindow, id: "window-main" }], []);
    expect(state.windowSlots).toEqual([]);
    expect(state.peerWindows?.map((entry) => entry.id)).toEqual(["window-main"]);
  });

  test("with no window of either kind the default local slot is recreated", () => {
    for (const state of [withHost([], []), withHost([]), normalizeState({})]) {
      expect(state.windowSlots.map((slot) => slot.id)).toEqual(["window-main"]);
      expect(state.peerWindows).toEqual([]);
    }
    const dropped = withHost([{ ...peerWindow, hostId: "host-gone-1234" }], []);
    expect(dropped.windowSlots.map((slot) => slot.id)).toEqual(["window-main"]);
    expect(dropped.peerWindows).toEqual([]);
  });

  test("local slots next to peer windows are untouched", () => {
    const state = withHost([peerWindow], [{ id: "local-1", profileId: "default" }]);
    expect(state.windowSlots.map((slot) => slot.id)).toEqual(["local-1"]);
    expect(state.peerWindows?.map((entry) => entry.id)).toEqual(["peer-win-1"]);
  });
});

describe("workspace groups", () => {
  const workspaceDraft = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    cwd: "/work/" + id,
    profileId: "default",
    panels: [],
    ...extra,
  });
  const ids = (state: ReturnType<typeof normalizeState>) => state.workspaces.map((workspace) => workspace.id);
  const profiles = [
    { id: "default", name: "Default" },
    { id: "other", name: "Other" },
  ];

  test("a group has no panels, cwd or git roots and keeps its kind", () => {
    const group = normalizeWorkspace({
      id: "g",
      name: "Clients",
      kind: "group",
      cwd: "/x",
      gitRoots: ["/x"],
      panels: [{ id: "p" }],
    });
    expect(group).toMatchObject({ kind: "group", cwd: "", gitRoots: [], panels: [], internalMcpEnabled: false });
    expect(group.groupId).toBeUndefined();
  });

  test("members follow their group in the order they were stored", () => {
    const state = normalizeState({
      profiles,
      workspaces: [
        workspaceDraft("loose-1"),
        workspaceDraft("m-b", { groupId: "g" }),
        workspaceDraft("loose-2"),
        workspaceDraft("g", { kind: "group" }),
        workspaceDraft("m-a", { groupId: "g" }),
      ],
    });
    expect(ids(state)).toEqual(["loose-1", "loose-2", "g", "m-b", "m-a"]);
  });

  test("the family of a member stays right behind the member", () => {
    const state = normalizeState({
      profiles,
      workspaces: [
        workspaceDraft("g", { kind: "group" }),
        workspaceDraft("task", { kind: "task", task: { parentWorkspaceId: "m" } }),
        workspaceDraft("m", { groupId: "g" }),
      ],
    });
    expect(ids(state)).toEqual(["g", "m", "task"]);
  });

  test("an invalid groupId is dropped and never minted", () => {
    const state = normalizeState({
      profiles,
      workspaces: [
        workspaceDraft("g", { kind: "group" }),
        workspaceDraft("dangling", { groupId: "missing" }),
        workspaceDraft("not-a-group", { groupId: "dangling" }),
        workspaceDraft("foreign-group", { kind: "group", profileId: "other" }),
        workspaceDraft("cross-profile", { groupId: "foreign-group" }),
        workspaceDraft("nested", { kind: "group", groupId: "g" }),
        workspaceDraft("task", { kind: "task", groupId: "g", task: { parentWorkspaceId: "dangling" } }),
        workspaceDraft("legacy-worktree", { groupId: "g", notes: "Worktree of x", name: "x / y" }),
        workspaceDraft("plain"),
      ],
    });
    const byId = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
    for (const id of ["dangling", "not-a-group", "cross-profile", "nested", "task", "legacy-worktree", "plain"]) {
      expect(byId.get(id)?.groupId, id).toBeUndefined();
    }
    expect(Object.keys(byId.get("plain")!)).not.toContain("groupId");
  });

  test("a valid membership survives normalizing again and a deleted group releases its members", () => {
    const once = normalizeState({
      profiles,
      workspaces: [workspaceDraft("g", { kind: "group" }), workspaceDraft("m", { groupId: "g" })],
    });
    const twice = normalizeState(JSON.parse(JSON.stringify(once)));
    expect(twice.workspaces.find((workspace) => workspace.id === "m")?.groupId).toBe("g");

    const afterDelete = normalizeState({
      ...JSON.parse(JSON.stringify(twice)),
      workspaces: twice.workspaces.filter((workspace) => workspace.id !== "g"),
    });
    expect(afterDelete.workspaces.find((workspace) => workspace.id === "m")?.groupId).toBeUndefined();
  });

  test("a group is never the active workspace", () => {
    const state = normalizeState({
      profiles,
      activeWorkspaceId: "g",
      workspaces: [workspaceDraft("g", { kind: "group" }), workspaceDraft("m", { groupId: "g" })],
    });
    expect(state.activeWorkspaceId).toBe("m");
  });

  const usageDefaults = {
    enabled: true,
    intervalMinutes: 5,
    recordHistory: false,
    limitWarnings: true,
    warnAtPercent: 90,
    autoSnapshot: false,
  };

  test("usage settings default to checking every 5 minutes without recording history", () => {
    expect(createDefaultState().settings.agentUsage).toEqual(usageDefaults);
    expect(normalizeState({ settings: {} }).settings.agentUsage).toEqual(usageDefaults);
  });

  test("usage settings coerce invalid values and keep a user's opt-out across normalization rounds", () => {
    const coerced = normalizeState({
      settings: {
        agentUsage: {
          enabled: "yes",
          intervalMinutes: 3,
          recordHistory: 1,
          limitWarnings: "no",
          warnAtPercent: 91,
          autoSnapshot: 1,
        },
      },
    }).settings.agentUsage;
    expect(coerced).toEqual(usageDefaults);

    const chosen = {
      enabled: false,
      intervalMinutes: 30,
      recordHistory: true,
      limitWarnings: false,
      warnAtPercent: 75,
      autoSnapshot: true,
    };
    const optedOut = normalizeState({ settings: { agentUsage: { ...chosen } } });
    const twice = normalizeState(JSON.parse(JSON.stringify(optedOut)));
    for (const state of [optedOut, twice]) {
      expect(state.settings.agentUsage).toEqual(chosen);
    }
  });
});

describe("GitLab state normalization", () => {
  const gitlabOf = (state: ReturnType<typeof normalizeState>) => state.settings.integrations.gitlab;
  const rawConnection = (overrides: Record<string, unknown> = {}) => ({
    id: "gl-1",
    label: "Corp GitLab",
    hostUrl: "https://git.corp.example/",
    tokenRef: "cred:gl-1",
    profileId: "default",
    projectFilters: [" group/a ", "group/a", "", "group/b"],
    pollSeconds: 90,
    ...overrides,
  });

  test("ships an enabled, empty integration with a gitlab-mr review root", () => {
    const gitlab = createDefaultState().settings.integrations.gitlab;
    expect(gitlab).toMatchObject({ enabled: true, defaultPollSeconds: 120, connections: [] });
    expect(gitlab.reviewRoot).toMatch(/gitlab-mr$/);
    expect(gitlabOf(normalizeState({}))).toMatchObject({ enabled: true, connections: [] });
  });

  test("an opt-out and custom values survive repeated normalization (nothing is minted)", () => {
    const first = normalizeState({
      settings: {
        integrations: {
          gitlab: { enabled: false, reviewRoot: "/custom/mr", defaultPollSeconds: 300, connections: [rawConnection()] },
        },
      },
    });
    const second = normalizeState(JSON.parse(JSON.stringify(first)));
    for (const state of [first, second]) {
      expect(gitlabOf(state)).toMatchObject({ enabled: false, reviewRoot: "/custom/mr", defaultPollSeconds: 300 });
      expect(gitlabOf(state).connections).toHaveLength(1);
    }
    expect(gitlabOf(second).connections).toEqual(gitlabOf(first).connections);
  });

  test("normalizes the connection: trimmed host, derived apiBaseUrl, deduplicated filters, default profile", () => {
    const [connection] = gitlabOf(
      normalizeState({ settings: { integrations: { gitlab: { connections: [rawConnection({ profileId: "" })] } } } }),
    ).connections;
    expect(connection).toMatchObject({
      id: "gl-1",
      enabled: true,
      hostUrl: "https://git.corp.example",
      apiBaseUrl: "https://git.corp.example/api/v4",
      projectFilters: ["group/a", "group/b"],
      pollSeconds: 90,
    });
  });

  test("a relative-URL prefix is kept and the API base follows it", () => {
    const [connection] = gitlabOf(
      normalizeState({
        settings: {
          integrations: { gitlab: { connections: [rawConnection({ hostUrl: "https://h.example/gitlab/" })] } },
        },
      }),
    ).connections;
    expect(connection.hostUrl).toBe("https://h.example/gitlab");
    expect(connection.apiBaseUrl).toBe("https://h.example/gitlab/api/v4");
  });

  test("an absent host means gitlab.com", () => {
    const withoutHost = rawConnection();
    delete (withoutHost as { hostUrl?: string }).hostUrl;
    const [connection] = gitlabOf(
      normalizeState({ settings: { integrations: { gitlab: { connections: [withoutHost] } } } }),
    ).connections;
    expect(connection.hostUrl).toBe("https://gitlab.com");
    expect(connection.enabled).toBe(true);
  });

  test("an invalid or emptied host stays empty and disabled across normalization rounds (never becomes gitlab.com)", () => {
    for (const hostUrl of ["ftp://git.example", "", "not a url"]) {
      let state = normalizeState({
        settings: { integrations: { gitlab: { connections: [rawConnection({ hostUrl })] } } },
      });
      for (let round = 0; round < 3; round += 1) {
        const [connection] = gitlabOf(state).connections;
        expect(connection, `${JSON.stringify(hostUrl)} round ${round}`).toMatchObject({
          hostUrl: "",
          apiBaseUrl: "",
          enabled: false,
        });
        state = normalizeState(JSON.parse(JSON.stringify(state)));
      }
    }
  });

  test("a stored apiBaseUrl is never trusted: it is recomputed from the host", () => {
    const [connection] = gitlabOf(
      normalizeState({
        settings: {
          integrations: { gitlab: { connections: [rawConnection({ apiBaseUrl: "https://evil.example/api/v4" })] } },
        },
      }),
    ).connections;
    expect(connection.apiBaseUrl).toBe("https://git.corp.example/api/v4");
  });

  test.each([
    "ftp://git.example",
    "https://git.example?x=1",
    "https://git.example/#a",
    "https://u:p@git.example",
    "not a url",
  ])("an invalid host %j disables the connection with no host instead of moving it to gitlab.com", (hostUrl) => {
    const [connection] = gitlabOf(
      normalizeState({ settings: { integrations: { gitlab: { connections: [rawConnection({ hostUrl })] } } } }),
    ).connections;
    expect(connection).toMatchObject({ enabled: false, hostUrl: "", apiBaseUrl: "" });
  });

  test("never carries a token or pat into the state; token survives only as scope metadata", () => {
    const secret = "glpat-SECRET-VALUE";
    const state = normalizeState({
      settings: {
        integrations: {
          gitlab: {
            connections: [
              rawConnection({ id: "a", token: secret, pat: secret, accessToken: secret }),
              rawConnection({
                id: "b",
                token: { scopes: ["api", 3], expiresAt: "2027-01-01", granular: true, checkedAt: "t", value: secret },
              }),
            ],
          },
        },
      },
    });
    const [a, b] = gitlabOf(state).connections;
    expect(a).not.toHaveProperty("token");
    expect(a).not.toHaveProperty("pat");
    expect(a).not.toHaveProperty("accessToken");
    expect(b.token).toEqual({ scopes: ["api"], expiresAt: "2027-01-01", granular: true, checkedAt: "t" });
    expect(JSON.stringify(state)).not.toContain(secret);
  });

  test("the secret ref is re-derived from the connection id, never followed", () => {
    const [connection, empty] = gitlabOf(
      normalizeState({
        settings: {
          integrations: {
            gitlab: {
              connections: [
                rawConnection({ tokenRef: "mobile:desktop-device-private-key" }),
                rawConnection({ id: "gl-2", tokenRef: "" }),
              ],
            },
          },
        },
      }),
    ).connections;
    expect(connection.tokenRef).toBe("cred:gl-1");
    expect(empty.tokenRef).toBe("");
  });

  test("keeps a user-disabled connection disabled", () => {
    const [connection] = gitlabOf(
      normalizeState({ settings: { integrations: { gitlab: { connections: [rawConnection({ enabled: false })] } } } }),
    ).connections;
    expect(connection.enabled).toBe(false);
  });

  test("a legacy connection without a profile inherits the profile of the one GitLab inbox", () => {
    const state = normalizeState({
      profiles: [{ id: "default" }, { id: "p2" }],
      workspaces: [{ id: "inbox", kind: "gitlab", profileId: "p2", name: "GitLab" }],
      settings: { integrations: { gitlab: { connections: [rawConnection({ profileId: "" })] } } },
    });
    expect(gitlabOf(state).connections[0].profileId).toBe("p2");
  });

  test("a gitlab workspace is an inbox: no git roots, empty cwd repaired to the review root", () => {
    const workspace = normalizeWorkspace({ id: "inbox", kind: "gitlab", gitRoots: ["/x"], cwd: "" });
    expect(workspace.kind).toBe("gitlab");
    expect(workspace.cwd).toBe("");
    expect(workspace.gitRoots).toEqual([]);
    const state = normalizeState({
      workspaces: [{ id: "inbox", kind: "gitlab", name: "GitLab", cwd: "" }],
      settings: { integrations: { gitlab: { reviewRoot: "/custom/mr" } } },
    });
    expect(state.workspaces.find((ws) => ws.id === "inbox")?.cwd).toBe("/custom/mr");
  });

  test("gitlab:<workspaceId> is a known view id (kept as the active view); an unknown prefix is not", () => {
    const activeViewIdOf = (activeViewId: string) =>
      normalizeWorkspace({ id: "inbox", kind: "gitlab", name: "GitLab", panels: [], activeViewId }).activeViewId;
    expect(activeViewIdOf("gitlab:inbox")).toBe("gitlab:inbox");
    expect(activeViewIdOf("bitbucket:inbox")).not.toBe("bitbucket:inbox");
  });

  test("the Jira repo binding filter accepts gitlab bindings and still rejects unknown providers", () => {
    const binding = (provider: string) => ({
      profileId: "default",
      jiraConnectionId: "j",
      projectKey: "P",
      provider,
      connectionId: "c",
      repoId: "1",
      repoName: "group/p",
      remoteUrl: "https://git.example/group/p.git",
      baseBranch: "main",
    });
    const state = normalizeState({
      settings: {
        integrations: {
          jira: { repoBindings: [binding("gitlab"), binding("github"), binding("azure"), binding("bitbucket")] },
        },
      },
    });
    expect(state.settings.integrations.jira.repoBindings?.map((item) => item.provider)).toEqual([
      "gitlab",
      "github",
      "azure",
    ]);
  });

  describe("tree parenting", () => {
    const profileWs = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
      id,
      kind,
      name: id,
      cwd: `/tmp/${id}`,
      profileId: "default",
      ...extra,
    });
    const review = (provider: string) => ({
      provider,
      prKey: "k",
      connectionId: "c",
      checkout: { mode: "managed-worktree", rootPath: "/tmp/r", cacheRepoPath: "/tmp/c" },
    });
    const orderOf = (workspaces: unknown[]) => normalizeState({ workspaces }).workspaces.map((ws) => ws.id);

    test.each([
      ["gitlab", "gitlab"],
      ["github", "github"],
      ["azure-devops", "azure"],
    ])("a %s review worktree is filed under its own provider's inbox of the same profile", (provider, kind) => {
      const ids = orderOf([
        profileWs("review", "manual", { review: review(provider) }),
        profileWs("other", "manual"),
        profileWs("inbox-az", "azure"),
        profileWs("inbox-gh", "github"),
        profileWs("inbox-gl", "gitlab"),
      ]);
      const inbox = { gitlab: "inbox-gl", github: "inbox-gh", azure: "inbox-az" }[kind as "gitlab"];
      expect(ids.indexOf("review")).toBe(ids.indexOf(inbox) + 1);
    });

    test("a quick fix with a stale parent falls back to its own provider's inbox, not Azure DevOps", () => {
      const quickfix = (provider: string) =>
        profileWs("qf", "manual", {
          review: { provider, connectionId: "c" },
          quickfix: { parentWorkspaceId: "missing" },
        });
      const gitlabIds = orderOf([quickfix("gitlab"), profileWs("inbox-az", "azure"), profileWs("inbox-gl", "gitlab")]);
      expect(gitlabIds.indexOf("qf")).toBe(gitlabIds.indexOf("inbox-gl") + 1);
      const githubIds = orderOf([quickfix("github"), profileWs("inbox-az", "azure"), profileWs("inbox-gh", "github")]);
      expect(githubIds.indexOf("qf")).toBe(githubIds.indexOf("inbox-gh") + 1);
      const azureIds = orderOf([
        quickfix("azure-devops"),
        profileWs("inbox-gl", "gitlab"),
        profileWs("inbox-az", "azure"),
      ]);
      expect(azureIds.indexOf("qf")).toBe(azureIds.indexOf("inbox-az") + 1);
    });
  });
});

test("keeps scoped GitHub issue links across normalization and drops unsafe origins", () => {
  const item = {
    ref: { origin: "https://ghe.example", connectionId: "gh", issueId: "100", repository: "acme/widgets", number: 44 },
    summary: "Handle expired sessions",
    status: "open",
  };
  const workspace = normalizeWorkspace({
    id: "worktree",
    githubWorkItems: [
      item,
      item,
      { ...item, ref: { ...item.ref, origin: "https://secret@ghe.example" } },
      { ...item, ref: { ...item.ref, origin: "data:text/html,invalid" } },
    ],
  });
  expect(workspace.githubWorkItems).toEqual([item]);
  expect(normalizeWorkspace(JSON.parse(JSON.stringify(workspace))).githubWorkItems).toEqual([item]);
});

const quickfix = {
  connectionId: "gh",
  remoteUrl: "https://github.com/acme/empty.git",
  baseBranch: "main",
  branchName: "main",
  parentWorkspaceId: "",
};

test("keeps the first-commit marker of a workspace started in an empty repository, and never adds one", () => {
  expect(
    normalizeWorkspace({ id: "a", name: "a", quickfix: { ...quickfix, initialCommit: true } }).quickfix,
  ).toMatchObject({ initialCommit: true });
  expect(normalizeWorkspace({ id: "b", name: "b", quickfix }).quickfix).not.toHaveProperty("initialCommit");
  expect(
    normalizeWorkspace({ id: "c", name: "c", quickfix: { ...quickfix, initialCommit: "yes" } }).quickfix,
  ).not.toHaveProperty("initialCommit");
});
