import { describe, expect, test } from "vitest";
import { createDefaultState, normalizeWorkspace, normalizeState } from "./default-state.js";

describe("default state", () => {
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
