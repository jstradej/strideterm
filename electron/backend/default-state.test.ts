import { describe, expect, test } from "vitest";
import {
  createAccessToken,
  createDefaultState,
  normalizeWorkspace,
  normalizeState,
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
});
