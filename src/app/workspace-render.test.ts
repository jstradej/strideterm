import { describe, expect, test } from "vitest";
import { buildWorkspaceCards } from "./workspace-render.js";
import type { WorkspaceState } from "../../electron/shared/types/state.js";

describe("buildWorkspaceCards", () => {
  test("renders a pinned Jira board below its inbox with a board label", () => {
    const [jiraCard, boardCard] = buildWorkspaceCards({
      workspaces: [
        {
          id: "jira-inbox",
          name: "Jira",
          kind: "jira",
          color: "#0052cc",
          icon: "J",
          profileId: "default",
          panels: [],
        } as unknown as WorkspaceState,
        {
          id: "jira-board-2",
          name: "Platform board",
          kind: "jira-board",
          color: "#0052cc",
          icon: "J",
          profileId: "default",
          panels: [],
          jiraBoard: {
            parentWorkspaceId: "jira-inbox",
            connectionId: "jira-1",
            boardId: "2",
            boardName: "Platform board",
          },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "jira-inbox",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(jiraCard).toMatchObject({ depth: 0, summary: "Jira inbox" });
    expect(boardCard).toMatchObject({ name: "Platform board", summary: "Jira board", depth: 1, kind: "jira-board" });
  });

  test("marks managed Azure review workspaces as child cards", () => {
    const [azureCard, reviewCard] = buildWorkspaceCards({
      workspaces: [
        {
          id: "azure-root",
          name: "Azure DevOps",
          kind: "azure",
          color: "#0078d4",
          icon: "AZ",
          cwd: "C:/reviews",
          panels: [{ id: "shell", title: "", command: "" }],
        } as unknown as WorkspaceState,
        {
          id: "review-1",
          name: "web-app PR #123",
          kind: "terminal",
          color: "#0078d4",
          icon: "AZ",
          panels: [{ id: "shell", title: "", command: "" }],
          review: {
            provider: "azure-devops",
            checkout: { mode: "managed-worktree", rootPath: "", cacheRepoPath: "" },
          },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "azure-root",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(azureCard.summary).toContain("C:/reviews");
    expect(reviewCard.depth).toBe(1);
  });

  test("marks a managed checkout with no pull request as a new branch, drawing the kind over any icon", () => {
    const managedChild = (id: string, icon: string, review: Record<string, unknown>) =>
      ({
        id,
        name: id,
        kind: "terminal",
        color: "#0078d4",
        icon,
        panels: [],
        review: {
          provider: "azure-devops",
          parentWorkspaceId: "azure-root",
          checkout: { mode: "managed-worktree", rootPath: "", cacheRepoPath: "" },
          ...review,
        },
      }) as unknown as WorkspaceState;
    const [, branchCard, customCard, reviewCard] = buildWorkspaceCards({
      workspaces: [
        { id: "azure-root", name: "Azure DevOps", kind: "azure", icon: "AZ", panels: [] } as unknown as WorkspaceState,
        managedChild("pipeline-fix", "AZ", { repository: { id: "r1", name: "library-streams", remoteUrl: "" } }),
        managedChild("quick-fix", "🔧", {}),
        managedChild("pr-123", "AZ", { pullRequest: { id: 123 } }),
      ],
      activeWorkspaceId: "azure-root",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(branchCard).toMatchObject({ newBranch: true, badgeGlyph: "new-branch" });
    expect(String(branchCard.summary)).toMatch(/^New branch · library-streams · /);
    expect(customCard).toMatchObject({ newBranch: true, badgeGlyph: "new-branch" });
    expect(reviewCard).toMatchObject({ newBranch: false, badgeGlyph: "review" });
  });

  test("appends '#N' to a task workspace's display name and renders a relative-age chip", () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-task",
          name: "orders",
          kind: "task",
          color: "#7C4DFF",
          icon: "🤖",
          panels: [],
          task: {
            sequenceNumber: 3,
            createdAt: fiveMinutesAgo,
            description: "Fix the flaky watcher test in syncTreeDirWatchers — it times out on Windows.",
          },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-task",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(card.name).toBe("orders #3");
    expect(card.relativeAge).toBe("5m");
    // Description goes into the native title tooltip — confirm it lands there
    // so two agents on the same parent can be disambiguated on hover.
    expect(String(card.title)).toContain("Fix the flaky watcher test");
  });

  test("surfaces last activity from PR lastActivityAt and attention latestAt (most recent wins)", () => {
    const prActivity = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(); // 4d ago
    const alertActivity = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // 2h ago
    const [prCard, attentionCard] = buildWorkspaceCards({
      workspaces: [
        {
          id: "review-pr",
          name: "web-app PR #123",
          kind: "terminal",
          color: "#0078d4",
          icon: "AZ",
          panels: [{ id: "shell", title: "", command: "" }],
          review: {
            provider: "azure-devops",
            prKey: "pr-1",
            checkout: { mode: "managed-worktree", rootPath: "", cacheRepoPath: "" },
          },
        } as unknown as WorkspaceState,
        {
          id: "plain",
          name: "scratch",
          kind: "terminal",
          color: "#888",
          icon: "▶",
          panels: [{ id: "shell", title: "", command: "" }],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "review-pr",
      getGitSnapshot: () => null,
      // Review child also has a (stale) alert — the more recent PR activity must win.
      getWorkspaceAttention: (id) =>
        id === "plain"
          ? { count: 0, latestAt: alertActivity }
          : { count: 0, latestAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString() },
      getPrStatus: () => ({ status: "active", lastActivityAt: prActivity }),
    });

    expect(prCard.lastActivity).toBe("4d");
    expect(String(prCard.title)).toContain("Last activity:");
    // A workspace with no PR falls back to its session alert timestamp.
    expect(attentionCard.lastActivity).toBe("2h");
  });

  test("renders a task workspace without sequenceNumber / createdAt cleanly (backwards compat)", () => {
    // Tasks created before this feature have neither field; the card should
    // fall back to the plain name and produce no age chip rather than NaN /
    // 'Invalid Date'.
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-legacy-task",
          name: "legacy",
          kind: "task",
          color: "#7C4DFF",
          icon: "🤖",
          panels: [],
          task: { description: "" },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-legacy-task",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(card.name).toBe("legacy");
    expect(card.relativeAge).toBe("");
  });

  test("builds docker workspace card with Docker summary", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "d1",
          name: "Docker",
          kind: "docker",
          color: "#0db7ed",
          icon: "D",
          panels: [],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "d1",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

    expect(card.summary).toBe("Docker");
    expect(card.active).toBe(true);
  });

  test("surfaces running agent activity for non-task workspaces", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-agent",
          name: "admin-cli",
          kind: "manual",
          color: "#f0a020",
          icon: "PR",
          panels: [{ id: "codex", title: "Codex", command: "codex" }],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-agent",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-agent:codex": {
          workspaceId: "ws-agent",
          panelId: "codex",
          activity: "running",
          agentLike: true,
          hasUserInput: true,
        },
      },
    });

    expect(card.agentActivityState).toBe("running");
    expect(card.agentActivityLabel).toBe("Codex is working");
  });

  test("surfaces just-finished agent activity for non-task workspaces", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-agent",
          name: "admin-cli",
          kind: "manual",
          color: "#f0a020",
          icon: "PR",
          panels: [{ id: "codex", title: "Codex", command: "codex" }],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-agent",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-agent:codex": {
          workspaceId: "ws-agent",
          panelId: "codex",
          activity: "done",
          agentLike: true,
          hasUserInput: true,
        },
      },
    });

    expect(card.agentActivityState).toBe("done");
    expect(card.agentActivityLabel).toBe("Codex finished");
  });

  test("aggregates multiple running agents in one workspace", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-agent",
          name: "admin-cli",
          kind: "manual",
          color: "#f0a020",
          icon: "PR",
          panels: [
            { id: "codex", title: "Codex", command: "codex" },
            { id: "claude", title: "Claude", command: "claude" },
            { id: "gemini", title: "Gemini", command: "gemini" },
          ],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-agent",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-agent:codex": {
          workspaceId: "ws-agent",
          panelId: "codex",
          activity: "running",
          agentLike: true,
          hasUserInput: true,
        },
        "ws-agent:claude": {
          workspaceId: "ws-agent",
          panelId: "claude",
          activity: "running",
          agentLike: true,
          hasUserInput: true,
        },
        "ws-agent:gemini": {
          workspaceId: "ws-agent",
          panelId: "gemini",
          activity: "done",
          agentLike: true,
          hasUserInput: true,
          lastCommandFinishedAt: 2_000,
        },
      },
    });

    expect(card.agentActivityState).toBe("running");
    expect(card.agentActivityLabel).toBe("2 agents are working");
  });

  test("aggregates multiple finished agents in one workspace", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-agent",
          name: "admin-cli",
          kind: "manual",
          color: "#f0a020",
          icon: "PR",
          panels: [
            { id: "codex", title: "Codex", command: "codex" },
            { id: "claude", title: "Claude", command: "claude" },
          ],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-agent",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-agent:codex": {
          workspaceId: "ws-agent",
          panelId: "codex",
          activity: "done",
          agentLike: true,
          hasUserInput: true,
          lastCommandFinishedAt: 1_000,
        },
        "ws-agent:claude": {
          workspaceId: "ws-agent",
          panelId: "claude",
          activity: "done",
          agentLike: true,
          hasUserInput: true,
          lastCommandFinishedAt: 2_000,
        },
      },
    });

    expect(card.agentActivityState).toBe("done");
    expect(card.agentActivityLabel).toBe("2 agents finished");
  });

  test("surfaces a hand-opened agent tab in a task workspace whose task already finished", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-task",
          name: "strideterm - mobile",
          kind: "task",
          color: "#7C4DFF",
          icon: "🤖",
          panels: [{ id: "claude", title: "Claude Code", command: "claude" }],
          task: { state: "completed", currentRound: 2, maxRounds: 10 },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-task",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-task:claude": {
          workspaceId: "ws-task",
          panelId: "claude",
          activity: "running",
          agentLike: true,
          hasUserInput: true,
        },
      },
    });

    expect(card.agentActivityState).toBe("running");
    expect(card.agentActivityLabel).toBe("Claude Code is working");
    // The settled task still describes the run itself; only the dot moves.
    expect(card.summary).toBe("Completed · R2/10");
  });

  test("does not surface generic or passive session activity as agent work", () => {
    const [card] = buildWorkspaceCards({
      workspaces: [
        {
          id: "ws-shell",
          name: "admin-cli",
          kind: "manual",
          color: "#f0a020",
          icon: "PR",
          panels: [{ id: "shell", title: "Shell", command: "pwsh" }],
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "ws-shell",
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
      sessionActivities: {
        "ws-shell:shell": {
          workspaceId: "ws-shell",
          panelId: "shell",
          activity: "running",
          agentLike: false,
          hasUserInput: true,
        },
        "ws-shell:codex": {
          workspaceId: "ws-shell",
          panelId: "codex",
          activity: "running",
          agentLike: true,
          hasUserInput: false,
        },
      },
    });

    expect(card.agentActivityState).toBeNull();
    expect(card.agentActivityLabel).toBe("");
  });
});

describe("buildWorkspaceCards GitLab", () => {
  test("gitlab inbox and managed merge-request worktrees render through the registry", () => {
    const [inbox, review, unknown] = buildWorkspaceCards({
      workspaces: [
        { id: "gl", name: "GitLab", kind: "gitlab", icon: "GL", cwd: "", panels: [] } as unknown as WorkspaceState,
        {
          id: "mr-1",
          name: "project !7",
          kind: "terminal",
          panels: [{ id: "shell", title: "", command: "" }],
          review: {
            provider: "gitlab",
            pullRequest: { title: "Fix" },
            checkout: { mode: "managed-worktree", rootPath: "", cacheRepoPath: "" },
          },
        } as unknown as WorkspaceState,
        {
          id: "x-1",
          name: "other",
          kind: "terminal",
          panels: [{ id: "shell", title: "", command: "" }],
          review: { provider: "bitbucket", checkout: { mode: "managed-worktree", rootPath: "", cacheRepoPath: "" } },
        } as unknown as WorkspaceState,
      ],
      activeWorkspaceId: "gl",
      getGitSnapshot: () => ({ branch: "feature", dirty: false, dirtyCount: 0 }) as never,
      getWorkspaceAttention: () => null,
    });

    expect(inbox.summary).toBe("GitLab inbox");
    expect(review.depth).toBe(1);
    expect(review.summary).toBe("GitLab review · feature");
    // An unknown provider is not treated as a managed review child (and never as Azure).
    expect(unknown.depth).toBe(0);
  });
});

describe("buildWorkspaceCards merged worktree", () => {
  test.each([
    [0, 0, "completed", ""],
    // The check runs once a minute: after a commit the card must not go on showing its old count.
    [0, 2, null, ""],
    [2, 0, null, "2 uncommitted"],
  ])("with %i files in the snapshot and %i in the check", (snapshotCount, checkedCount, prStatus, uncommitted) => {
    const [card] = buildWorkspaceCards({
      workspaces: [{ id: "w", name: "w", kind: "terminal", panels: [] } as unknown as WorkspaceState],
      activeWorkspaceId: "",
      getGitSnapshot: () => ({ available: true, branch: "done", dirtyCount: snapshotCount }) as never,
      getWorkspaceAttention: () => null,
      getBranchStatus: () => ({
        workspaceId: "w",
        branch: "done",
        baseBranch: "main",
        state: "merged",
        commits: 0,
        dirtyCount: checkedCount,
        linked: true,
      }),
    });
    expect(card.prStatus).toBe(prStatus);
    expect(card.branchStatus).toMatchObject({ uncommitted });
  });
});

describe("buildWorkspaceCards groups", () => {
  const base = { color: "#fff", icon: "x", profileId: "default", panels: [] };
  const build = (workspaces: unknown[], activeWorkspaceId = "") =>
    buildWorkspaceCards({
      workspaces: workspaces as WorkspaceState[],
      activeWorkspaceId,
      getGitSnapshot: () => null,
      getWorkspaceAttention: () => null,
    });

  test("a group card counts its members and carries no index or shortcut; members are indented under it", () => {
    const [groupCard, first, second, loose] = build([
      { ...base, id: "g", name: "Clients", kind: "group" },
      { ...base, id: "a", name: "A", kind: "manual", groupId: "g" },
      { ...base, id: "b", name: "B", kind: "manual", groupId: "g" },
      { ...base, id: "c", name: "C", kind: "manual" },
    ]);

    expect(groupCard).toMatchObject({ isGroup: true, memberCount: 2, summary: "2 workspaces", depth: 0, index: "" });
    expect(String(groupCard.title)).not.toContain("Ctrl+");
    expect(first).toMatchObject({ depth: 1, index: 1, isGroup: false });
    expect(second).toMatchObject({ depth: 1, index: 2 });
    expect(loose).toMatchObject({ depth: 0, index: 3 });
  });

  test("a member whose group is gone is drawn as a root", () => {
    const [member] = build([{ ...base, id: "a", name: "A", kind: "manual", groupId: "deleted" }]);
    expect(member).toMatchObject({ depth: 0 });
  });

  test("the family of a member sits one level deeper than the member", () => {
    const cards = build([
      { ...base, id: "g", name: "Clients", kind: "group" },
      { ...base, id: "a", name: "A", kind: "manual", groupId: "g" },
      { ...base, id: "t", name: "T", kind: "task", task: { parentWorkspaceId: "a", state: "idle" } },
    ]);
    expect(cards.map((card) => card.depth)).toEqual([0, 1, 2]);
  });

  test("a blocking terminal wins over another working tab without obscuring real alerts", () => {
    const card = (count: number) =>
      buildWorkspaceCards({
        workspaces: [
          {
            ...base,
            id: "plain",
            name: "Plain",
            kind: "terminal",
            panels: [
              { id: "p", title: "Shell" },
              { id: "q", title: "Codex" },
            ],
          } as unknown as WorkspaceState,
        ],
        activeWorkspaceId: "plain",
        getGitSnapshot: () => null,
        getWorkspaceAttention: () => ({ count }),
        sessionActivities: {
          "plain:p": { workspaceId: "plain", panelId: "p", programStatus: "permission" },
          "plain:q": { workspaceId: "plain", panelId: "q", programStatus: "working" },
        },
      })[0];
    expect(card(0).programStatus).toBe("permission");
    expect(card(1).programStatus).toBeNull();
  });
});
