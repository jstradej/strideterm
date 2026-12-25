import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { type Command } from "./mobile-schemas.js";
import type { AppState } from "../../shared/types/state.js";
import {
  registerMobileCommandDispatchHooks,
  createFixture,
  makeCommand,
  makeDevice,
  createFakeRuntime,
  MASTER_TOKEN,
  TICKET_CONTEXT,
} from "../../../test/helpers/mobile-command-dispatch-harness.js";

registerMobileCommandDispatchHooks();

describe("authorization: membership / capability / profile", () => {
  test("accepts a valid command from a fully-authorized device", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } });
    const result = await dispatcher.dispatch(command, makeDevice());
    expect(result).toMatchObject({ commandId: "cmd-1", status: "succeeded" });
    expect(runtime.calls).toContain("pauseTask:ws-1");
  });

  test("rejects a null device (not found / not a member)", async () => {
    const { dispatcher } = await createFixture();
    const command = makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } });
    const result = await dispatcher.dispatch(command, null);
    expect(result).toMatchObject({ status: "failed", errorCode: "device-not-found" });
  });

  test("rejects a revoked device", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } });
    const result = await dispatcher.dispatch(command, makeDevice({ revoked: true, revokedAt: 2000 }));
    expect(result).toMatchObject({ status: "failed", errorCode: "device-revoked" });
    expect(runtime.calls).not.toContain("pauseTask:ws-1");
  });

  test("rejects a command whose requiredCapability the device does not have", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({
      type: "task.pause",
      payload: { workspaceId: "ws-1", taskId: "task-1" },
    });
    const device = makeDevice({ capabilities: ["remote.request"] }); // no task.control
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "missing-capability" });
    expect(runtime.calls).not.toContain("pauseTask:ws-1");
  });

  test("rejects a command whose profileId the device's allowlist does not include", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({
      type: "task.pause",
      payload: { workspaceId: "ws-1", taskId: "task-1" },
      profileId: "other",
    });
    const device = makeDevice({ profileAllowlist: ["default"] }); // "other" not allowed
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "profile-not-allowed" });
    expect(runtime.calls).not.toContain("pauseTask:ws-1");
  });

  test("rejects an already-expired command", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({
      type: "task.pause",
      payload: { workspaceId: "ws-1", taskId: "task-1" },
      expiresAt: 500,
    });
    const result = await dispatcher.dispatch(command, makeDevice());
    expect(result).toMatchObject({ status: "expired", errorCode: "command-expired" });
    expect(runtime.calls).not.toContain("pauseTask:ws-1");
  });
});

describe("notification feature negotiation", () => {
  test("catalog echoes only the requesting phone's existing feature registration", async () => {
    const { dispatcher } = await createFixture();
    const device = makeDevice({
      profileAllowlist: ["default"],
      notificationFeatures: ["review-comment-target-v1", "review-provider-gitea-v1"],
    });
    const result = await dispatcher.dispatch(makeCommand({ type: "profile.catalog.get", payload: {} }), device);
    expect(result.data).toMatchObject({
      registeredNotificationFeatures: ["review-comment-target-v1", "review-provider-gitea-v1"],
    });
  });

  test("advertises comment routing in the profile catalog and persists the authenticated device opt-in", async () => {
    const setNotificationFeatures = vi.fn(async () => {});
    const { dispatcher } = await createFixture({}, null, null, { setNotificationFeatures });
    const device = makeDevice({ profileAllowlist: ["default"] });

    const catalog = await dispatcher.dispatch(makeCommand({ type: "profile.catalog.get", payload: {} }), device);
    expect(catalog.data).toMatchObject({
      notificationFeatures: [
        "review-comment-target-v1",
        "review-provider-gitlab-v1",
        "review-provider-gitea-v1",
        "review-comment-target-gitea-v1",
      ],
    });

    const result = await dispatcher.dispatch(
      makeCommand({
        type: "notification.features",
        commandId: "cmd-features",
        idempotencyKey: "idem-features",
        payload: { supportedFeatures: ["review-comment-target-v1"] },
      }),
      device,
    );
    expect(result).toMatchObject({ status: "succeeded", data: { notificationFeatures: ["review-comment-target-v1"] } });
    expect(setNotificationFeatures).toHaveBeenCalledWith("dev-1", ["review-comment-target-v1"]);

    const duplicateFeatures = await dispatcher.dispatch(
      makeCommand({
        type: "notification.features",
        commandId: "cmd-features-duplicate",
        idempotencyKey: "idem-features-duplicate",
        payload: { supportedFeatures: ["review-comment-target-v1", "review-comment-target-v1"] },
      }),
      device,
    );
    expect(duplicateFeatures).toMatchObject({ status: "failed", errorCode: "invalid-notification-features" });
    expect(setNotificationFeatures).toHaveBeenCalledTimes(1);
  });

  test("requires the existing notification grant and profile allowlist", async () => {
    const setNotificationFeatures = vi.fn(async () => {});
    const { dispatcher } = await createFixture({}, null, null, { setNotificationFeatures });
    const command = makeCommand({
      type: "notification.features",
      payload: { supportedFeatures: ["review-comment-target-v1"] },
    });
    const deniedByGrant = await dispatcher.dispatch(command, makeDevice({ capabilities: ["status.read"] }));
    expect(deniedByGrant).toMatchObject({ status: "failed", errorCode: "missing-capability" });
    expect(setNotificationFeatures).not.toHaveBeenCalled();

    const deniedByProfile = await dispatcher.dispatch(
      makeCommand({
        type: "notification.features",
        commandId: "cmd-features-profile",
        idempotencyKey: "idem-features-profile",
        profileId: "other",
        payload: { supportedFeatures: ["review-comment-target-v1"] },
      }),
      makeDevice({ profileAllowlist: ["default"] }),
    );
    expect(deniedByProfile).toMatchObject({ status: "failed", errorCode: "profile-not-allowed" });
    expect(setNotificationFeatures).not.toHaveBeenCalled();
  });
});

describe("profile catalog", () => {
  test("returns current display names only for profiles allowed to this device", async () => {
    const { dispatcher } = await createFixture({
      profiles: [
        { id: "default", name: "Default 2", color: "#111", workspaceIds: ["ws-1"] },
        { id: "other", name: "asdf", color: "#222", workspaceIds: ["ws-other-profile"] },
        { id: "secret", name: "Must not leak", color: "#333", workspaceIds: [] },
      ],
    });
    const command = makeCommand({ type: "profile.catalog.get", payload: {} });
    const device = makeDevice({
      capabilities: ["status.read"],
      profileAllowlist: ["default", "other"],
    });

    const result = await dispatcher.dispatch(command, device);

    expect(result).toMatchObject({ status: "succeeded", errorCode: null });
    expect(result.data).toEqual({
      notificationFeatures: [
        "review-comment-target-v1",
        "review-provider-gitlab-v1",
        "review-provider-gitea-v1",
        "review-comment-target-gitea-v1",
      ],
      profiles: [
        { id: "default", name: "Default 2", workspaceCount: 1, workspaceNames: ["Fix the parser #3"] },
        { id: "other", name: "asdf", workspaceCount: 1, workspaceNames: [] },
      ],
    });
  });

  test("advertises notification features when workspace projection is omitted", async () => {
    const { dispatcher } = await createFixture({
      profiles: [{ id: "default", name: "Default", color: "#123456", workspaceIds: ["ws-1"] }],
    });
    const result = await dispatcher.dispatch(
      makeCommand({ type: "profile.catalog.get", payload: {} }),
      makeDevice({ capabilities: ["status.read"] }),
    );
    expect(result.data).toEqual({
      notificationFeatures: [
        "review-comment-target-v1",
        "review-provider-gitlab-v1",
        "review-provider-gitea-v1",
        "review-comment-target-gitea-v1",
      ],
      profiles: [{ id: "default", name: "Default", workspaceCount: 1, workspaceNames: ["Fix the parser #3"] }],
    });
  });

  test("projects only the selected allowed profile using safe tree parents and no private fields", async () => {
    const { dispatcher } = await createFixture({
      profiles: [
        // Deliberately stale relative to AppState.workspaces, which the
        // desktop sidebar and manual reordering actually use.
        { id: "default", name: "Default", color: "#123456", workspaceIds: ["child", "parent", "cycle-a", "cycle-b"] },
        { id: "secret", name: "Secret", color: "#654321", workspaceIds: ["secret-ws"] },
      ],
      workspaces: [
        {
          id: "parent",
          name: "Same name",
          profileId: "default",
          icon: "folder",
          color: "#abc",
          starred: true,
          panels: [{ id: "p1" }],
          cwd: "C:/private",
          notes: "private notes",
        },
        {
          id: "child",
          name: "Child",
          profileId: "default",
          kind: "task",
          task: { taskId: "task-child", state: "paused", sequenceNumber: 7, parentWorkspaceId: "parent" },
          panels: [{ id: "p1" }, { id: "p2" }],
          cwd: "C:/private",
          notes: "private notes",
        },
        { id: "cycle-a", name: "A", profileId: "default", task: { parentWorkspaceId: "cycle-b" } },
        { id: "cycle-b", name: "B", profileId: "default", task: { parentWorkspaceId: "cycle-a" } },
        { id: "secret-ws", name: "Secret workspace", profileId: "secret", task: { parentWorkspaceId: "parent" } },
      ] as unknown as AppState["workspaces"],
    });
    const result = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-page-2",
        idempotencyKey: "idem-page-2",
        type: "profile.catalog.get",
        profileId: "default",
        payload: { includeWorkspaces: true },
      }),
      makeDevice({ capabilities: ["status.read"], profileAllowlist: ["default", "secret"] }),
    );
    expect(result.data).toMatchObject({
      workspaceCatalogVersion: 1,
      workspaceCatalogProfileId: "default",
      profiles: [
        {
          id: "default",
          workspaces: [
            { id: "parent", name: "Same name", icon: "folder", color: "#abc", starred: true, tabCount: 1 },
            { id: "child", name: "Child #7", parentWorkspaceId: "parent", tabCount: 2 },
            { id: "cycle-a" },
            { id: "cycle-b" },
          ],
        },
        { id: "secret", name: "Secret", workspaceCount: 1, workspaceNames: ["Secret workspace"] },
      ],
    });
    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("secret-ws");
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain("C:/");
    expect((result.data as { profiles: Array<Record<string, unknown>> }).profiles[1]).not.toHaveProperty("workspaces");
  });

  test("includes Git fields only from an available cached summary", async () => {
    const runtime = createFakeRuntime();
    const { dispatcher } = await createFixture(
      {
        profiles: [{ id: "default", name: "Default", color: "#123456", workspaceIds: ["ws-1"] }],
      },
      null,
      null,
      {
        runtime: {
          ...runtime,
          getPayload: () => ({
            git: {
              workspaces: {
                "ws-1": { available: true, branch: "feature/cached", dirtyCount: 3 },
                "ws-other-profile": { available: false, branch: "hidden", dirtyCount: 99 },
              },
            },
          }),
        },
      },
    );
    const result = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-git-summary",
        idempotencyKey: "idem-git-summary",
        type: "profile.catalog.get",
        payload: { includeWorkspaces: true },
      }),
      makeDevice({ capabilities: ["status.read"] }),
    );
    expect(result.data).toMatchObject({
      profiles: [{ workspaces: [{ id: "ws-1", branch: "feature/cached", dirtyCount: 3 }] }],
    });
    expect(JSON.stringify(result.data)).not.toContain("hidden");
  });

  test("projects scoped sidebar metadata from cached task, Git, review, attention and session summaries", async () => {
    const runtime = createFakeRuntime();
    runtime.getPayload = () => ({
      git: {
        workspaces: {
          "task-ws": {
            available: true,
            branch: "feature/task",
            dirtyCount: 2,
            branchMerged: false,
            lastChangeAt: "2026-10-04T10:00:00.000Z",
          },
          "azure-ws": {
            available: true,
            branch: "review/azure",
            dirtyCount: 0,
            branchMerged: false,
            lastChangeAt: "2026-10-04T11:00:00.000Z",
          },
          "github-ws": { available: false, branchMerged: true },
          "secret-ws": { available: true, branch: "private-branch", dirtyCount: 91 },
        },
      },
      taskRunner: {
        "task-ws": { state: "failed", currentRound: 10, maxRounds: 10 },
      },
      attention: {
        byWorkspace: {
          "task-ws": { count: 2, latestAt: "2026-10-04T09:00:00.000Z" },
          "azure-ws": { count: 1, latestAt: "2026-10-04T12:00:00.000Z" },
        },
        byProject: {
          // Per-workspace legacy fallback mirrors the renderer selector.
          "github-ws": { count: 3, latestAt: "2026-10-04T13:00:00.000Z" },
        },
        sessions: {
          taskRunning: {
            workspaceId: "task-ws",
            activity: "running",
            agentLike: true,
            hasUserInput: true,
          },
          taskDone: {
            workspaceId: "task-ws",
            activity: "done",
            agentLike: true,
            hasUserInput: true,
          },
          ignoredNoInput: {
            workspaceId: "task-ws",
            activity: "running",
            agentLike: true,
            hasUserInput: false,
          },
          ignoredPlainTerminal: {
            workspaceId: "task-ws",
            activity: "running",
            agentLike: false,
            hasUserInput: true,
          },
        },
      },
      azureDevops: {
        pullRequests: {
          "azure-pr": {
            pullRequest: { status: "completed", closedDate: "2026-10-03T08:00:00.000Z" },
            checks: { failedCount: 1, pendingCount: 4, passedCount: 2 },
            lastActivityAt: "2026-10-04T15:00:00.000Z",
          },
        },
      },
      github: {
        pullRequests: {
          "github-pr": {
            pullRequest: { state: "closed", closedAt: "2026-10-02T08:00:00.000Z" },
          },
        },
      },
    });
    const { dispatcher } = await createFixture(
      {
        profiles: [
          { id: "default", name: "Default", color: "#123456", workspaceIds: [] },
          { id: "secret", name: "Secret", color: "#654321", workspaceIds: [] },
        ],
        workspaces: [
          {
            id: "task-ws",
            name: "Fix task",
            profileId: "default",
            kind: "task",
            panels: [],
            task: {
              taskId: "private-task-id",
              description: "private task description",
              state: "paused",
              sequenceNumber: 4,
              currentRound: 2,
              maxRounds: 8,
              createdAt: "2026-10-01T08:00:00.000Z",
              workerProviderConfig: { apiKey: "private-provider-secret" },
            },
          },
          {
            id: "azure-ws",
            name: "Azure review",
            profileId: "default",
            kind: "manual",
            panels: [],
            review: {
              provider: "azure-devops",
              prKey: "azure-pr",
              checkout: { mode: "managed-worktree" },
              pullRequest: { title: "private pull request title" },
            },
          },
          {
            id: "github-ws",
            name: "GitHub new branch",
            profileId: "default",
            kind: "manual",
            panels: [],
            review: {
              provider: "github",
              prKey: "github-pr",
              checkout: { mode: "managed-worktree" },
            },
          },
          {
            id: "secret-ws",
            name: "Private workspace",
            profileId: "secret",
            kind: "task",
            panels: [],
            task: { taskId: "private-task-id-2", description: "secret workspace details" },
          },
        ] as unknown as AppState["workspaces"],
      },
      null,
      null,
      { runtime },
    );

    const result = await dispatcher.dispatch(
      makeCommand({
        type: "profile.catalog.get",
        profileId: "default",
        payload: { includeWorkspaces: true },
      }),
      makeDevice({ capabilities: ["status.read"], profileAllowlist: ["default"] }),
    );

    expect(result.data).toMatchObject({
      profiles: [
        {
          workspaces: [
            {
              id: "task-ws",
              name: "Fix task #4",
              kind: "task",
              taskState: "failed",
              taskCurrentRound: 10,
              taskMaxRounds: 10,
              taskCreatedAt: "2026-10-01T08:00:00.000Z",
              gitAvailable: true,
              branchMerged: false,
              gitLastChangeAt: "2026-10-04T10:00:00.000Z",
              attentionCount: 2,
              attentionLatestAt: "2026-10-04T09:00:00.000Z",
              agentActivityState: "running",
              agentRunningCount: 1,
              agentDoneCount: 1,
              lastActivityAt: "2026-10-04T10:00:00.000Z",
            },
            {
              id: "azure-ws",
              reviewProvider: "azure-devops",
              reviewCheckoutMode: "managed-worktree",
              reviewHasPullRequest: true,
              prStatus: "completed",
              prClosedAt: "2026-10-03T08:00:00.000Z",
              checksState: "failed",
              prLastActivityAt: "2026-10-04T15:00:00.000Z",
              lastActivityAt: "2026-10-04T15:00:00.000Z",
            },
            {
              id: "github-ws",
              gitAvailable: false,
              branchMerged: true,
              reviewHasPullRequest: false,
              prStatus: "abandoned",
              prClosedAt: "2026-10-02T08:00:00.000Z",
              attentionCount: 3,
              lastActivityAt: "2026-10-04T13:00:00.000Z",
            },
          ],
        },
      ],
    });
    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("secret-ws");
    expect(serialized).not.toContain("private-task-id");
    expect(serialized).not.toContain("private task description");
    expect(serialized).not.toContain("private-provider-secret");
    expect(serialized).not.toContain("private pull request title");
    expect(serialized).not.toContain("secret workspace details");
    expect(serialized).not.toContain("private-branch");
  });

  test("paginates large catalogs within the encrypted result limit and detects catalog changes", async () => {
    const workspaces = Array.from({ length: 5000 }, (_, i) => ({
      id: `workspace-${i}`,
      name: `Workspace 😀 ${"é".repeat(48)} ${i}`,
      profileId: "default",
      panels: [],
    }));
    const { dispatcher, state } = await createFixture({
      profiles: [{ id: "default", name: "Default", color: "#123456", workspaceIds: workspaces.map((ws) => ws.id) }],
      workspaces: workspaces as unknown as AppState["workspaces"],
    });
    const device = makeDevice({ capabilities: ["status.read"], profileAllowlist: ["default"] });
    const first = await dispatcher.dispatch(
      makeCommand({ type: "profile.catalog.get", profileId: "default", payload: { includeWorkspaces: true } }),
      device,
    );
    expect(first.status).toBe("succeeded");
    const firstData = first.data as {
      profiles: Array<{ workspacesTruncated: boolean; workspaces: Array<{ id: string }> }>;
      workspaceNextOffset: number;
      workspaceCatalogToken: string;
    };
    expect(firstData.profiles[0].workspacesTruncated).toBe(true);
    expect(firstData.workspaceNextOffset).toBe(firstData.profiles[0].workspaces.length);
    const firstResultJson = JSON.stringify(first);
    const estimatedCiphertextBase64Bytes = Math.ceil((Buffer.byteLength(firstResultJson, "utf8") + 16) / 3) * 4;
    expect(estimatedCiphertextBase64Bytes).toBeLessThanOrEqual(16_384);

    // Display metadata can change while paging without invalidating catalog
    // identity; membership, order and parent links define the token.
    state.workspaces[0].name = "Renamed during paging";
    const collectedIds = [...firstData.profiles[0].workspaces.map((workspace) => workspace.id)];
    let offset = firstData.workspaceNextOffset as number | undefined;
    let pageNumber = 2;
    while (offset !== undefined) {
      const pageResult = await dispatcher.dispatch(
        makeCommand({
          commandId: `cmd-page-${pageNumber}`,
          idempotencyKey: `idem-page-${pageNumber}`,
          type: "profile.catalog.get",
          profileId: "default",
          payload: {
            includeWorkspaces: true,
            workspaceOffset: offset,
            workspaceCatalogToken: firstData.workspaceCatalogToken,
          },
        }),
        device,
      );
      expect(pageResult.status).toBe("succeeded");
      const page = pageResult.data as {
        profiles: Array<{ workspaces: Array<{ id: string }>; workspacesTruncated: boolean }>;
        workspaceNextOffset?: number;
      };
      const pageJson = JSON.stringify(pageResult);
      expect(Math.ceil((Buffer.byteLength(pageJson, "utf8") + 16) / 3) * 4).toBeLessThanOrEqual(16_384);
      collectedIds.push(...page.profiles[0].workspaces.map((workspace) => workspace.id));
      expect(page.profiles[0].workspacesTruncated).toBe(page.workspaceNextOffset !== undefined);
      offset = page.workspaceNextOffset;
      pageNumber++;
    }
    expect(collectedIds).toEqual(workspaces.map((workspace) => workspace.id));

    const changed = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-stale-page",
        idempotencyKey: "idem-stale-page",
        type: "profile.catalog.get",
        profileId: "default",
        payload: { includeWorkspaces: true, workspaceOffset: 2, workspaceCatalogToken: "0".repeat(64) },
      }),
      device,
    );
    expect(changed).toMatchObject({ status: "failed", errorCode: "workspace-catalog-changed" });
  });

  test("returns an empty, complete catalog and rejects a stale token after order changes", async () => {
    const { dispatcher, state } = await createFixture({
      profiles: [{ id: "default", name: "Default", color: "#123456", workspaceIds: [] }],
      workspaces: [],
    });
    const device = makeDevice({ capabilities: ["status.read"], profileAllowlist: ["default"] });
    const empty = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-empty",
        idempotencyKey: "idem-empty",
        type: "profile.catalog.get",
        payload: { includeWorkspaces: true },
      }),
      device,
    );
    expect(empty.data).toMatchObject({
      workspaceCatalogVersion: 1,
      profiles: [{ workspaces: [], workspacesTruncated: false }],
    });
    expect(Math.ceil((Buffer.byteLength(JSON.stringify(empty), "utf8") + 16) / 3) * 4).toBeLessThanOrEqual(16_384);
    const base = state.workspaces;
    state.workspaces = [
      { ...base[0], id: "one", name: "One", profileId: "default" } as AppState["workspaces"][number],
      { ...base[0], id: "two", name: "Two", profileId: "default" } as AppState["workspaces"][number],
    ];
    const first = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-order-1",
        idempotencyKey: "idem-order-1",
        type: "profile.catalog.get",
        payload: { includeWorkspaces: true },
      }),
      device,
    );
    const token = (first.data as { workspaceCatalogToken: string }).workspaceCatalogToken;
    state.workspaces.reverse();
    const stale = await dispatcher.dispatch(
      makeCommand({
        commandId: "cmd-order-2",
        idempotencyKey: "idem-order-2",
        type: "profile.catalog.get",
        payload: { includeWorkspaces: true, workspaceOffset: 1, workspaceCatalogToken: token },
      }),
      device,
    );
    expect(stale).toMatchObject({ status: "failed", errorCode: "workspace-catalog-changed" });
  });

  describe("desktop window order", () => {
    const profiles = [
      { id: "default", name: "Default", color: "#111", workspaceIds: [] },
      { id: "other", name: "Other", color: "#222", workspaceIds: [] },
      { id: "third", name: "Third", color: "#333", workspaceIds: [] },
      { id: "secret", name: "Secret", color: "#444", workspaceIds: [] },
    ];
    const device = () => makeDevice({ capabilities: ["status.read"], profileAllowlist: ["default", "other", "third"] });
    const desktopFields = (data: unknown) =>
      (data as { profiles: Array<Record<string, unknown>> }).profiles.map(({ id, desktopRank, desktopActive }) => ({
        id,
        desktopRank,
        desktopActive,
      }));

    test("ranks open profiles by window focus and marks the focused window's profile", async () => {
      const { dispatcher } = await createFixture({ profiles }, null, null, {
        desktopProfileFocusOrder: () => ["third", "secret", "default"],
      });

      const result = await dispatcher.dispatch(makeCommand({ type: "profile.catalog.get", payload: {} }), device());

      expect(desktopFields(result.data)).toEqual([
        // Dense among ALLOWED profiles: the secret window between them leaves no gap.
        { id: "default", desktopRank: 1, desktopActive: undefined },
        { id: "other", desktopRank: undefined, desktopActive: undefined },
        { id: "third", desktopRank: 0, desktopActive: true },
      ]);
    });

    test("marks nothing active when the focused window belongs to a profile the phone may not see", async () => {
      const { dispatcher } = await createFixture({ profiles }, null, null, {
        desktopProfileFocusOrder: () => ["secret", "other"],
      });

      const result = await dispatcher.dispatch(makeCommand({ type: "profile.catalog.get", payload: {} }), device());

      expect(desktopFields(result.data)).toEqual([
        { id: "default", desktopRank: undefined, desktopActive: undefined },
        { id: "other", desktopRank: 0, desktopActive: undefined },
        { id: "third", desktopRank: undefined, desktopActive: undefined },
      ]);
      expect(JSON.stringify(result.data)).not.toContain("secret");
    });
  });
});

describe("cross-profile workspace rejection", () => {
  test("fails closed when the command's profileId is allowed for the device but the target workspace belongs to a different profile", async () => {
    const { dispatcher, runtime } = await createFixture();
    // Device is allowed for BOTH default and other, but the command claims
    // profileId "default" while targeting a workspace that actually lives
    // in "other" — must be rejected, not silently operate cross-profile.
    const device = makeDevice({ profileAllowlist: ["default", "other"] });
    const command = makeCommand({
      type: "task.pause",
      payload: { workspaceId: "ws-other-profile", taskId: "task-2" },
      profileId: "default",
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "cross-profile-workspace" });
    expect(runtime.calls).not.toContain("pauseTask:ws-other-profile");
  });

  test("fails closed for remote.status.get targeting a workspace outside the command's profileId", async () => {
    const { dispatcher } = await createFixture();
    const device = makeDevice({ profileAllowlist: ["default", "other"], capabilities: ["status.read"] });
    const command = makeCommand({
      type: "remote.status.get",
      payload: { workspaceId: "ws-other-profile" },
      profileId: "default",
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "cross-profile-workspace" });
  });

  test("rejects a task command whose taskId no longer matches the workspace's current task", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({
      type: "task.pause",
      payload: { workspaceId: "ws-1", taskId: "stale-task-id" },
    });
    const result = await dispatcher.dispatch(command, makeDevice());
    expect(result).toMatchObject({ status: "failed", errorCode: "task-id-mismatch" });
    expect(runtime.calls).not.toContain("pauseTask:ws-1");
  });
});

describe("idempotent command recovery", () => {
  test("a second dispatch with the same idempotencyKey after success returns the cached result without re-executing", async () => {
    const { dispatcher, runtime } = await createFixture();
    const command = makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } });
    const first = await dispatcher.dispatch(command, makeDevice());
    const second = await dispatcher.dispatch(command, makeDevice());
    expect(first.status).toBe("succeeded");
    expect(second).toEqual(first);
    expect(runtime.calls.filter((c) => c.startsWith("pauseTask")).length).toBe(1);
  });

  test("restart recovery: a 'claimed' row left by a crashed process is safely re-run for an idempotent command", async () => {
    const { dispatcher, runtime, idempotencyStore } = await createFixture();
    // Simulate a previous process instance having claimed this command and
    // then crashing before it could record a result.
    idempotencyStore.recordClaimed("cmd-1", "idem-1", new Date(500).toISOString());

    const command = makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } });
    const result = await dispatcher.dispatch(command, makeDevice());

    expect(result.status).toBe("succeeded");
    expect(runtime.calls).toContain("pauseTask:ws-1");
  });
});

describe("outcome-unknown recovery for non-idempotent commands", () => {
  test("restart recovery: a 'claimed' row left by a crashed process for task.sendInstruction becomes outcome-unknown and is NOT re-executed", async () => {
    const { dispatcher, runtime, idempotencyStore } = await createFixture();
    idempotencyStore.recordClaimed("cmd-1", "idem-1", new Date(500).toISOString());

    const command = makeCommand({
      type: "task.sendInstruction",
      payload: { workspaceId: "ws-1", taskId: "task-1", instruction: "please continue" },
    });
    const result = await dispatcher.dispatch(command, makeDevice());

    expect(result.status).toBe("outcome-unknown");
    expect(runtime.calls).not.toContain("resendTaskInstruction:ws-1:worker");
  });

  test("an in-process failure during a non-idempotent command's execution is recorded as outcome-unknown, not retried automatically", async () => {
    const { dispatcher, runtime, idempotencyStore } = await createFixture();
    const originalResend = runtime.resendTaskInstruction.bind(runtime);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (runtime as any).resendTaskInstruction = async (...args: Parameters<typeof originalResend>) => {
      throw new Error("simulated crash mid-flight");
    };

    const command = makeCommand({
      type: "task.sendInstruction",
      payload: { workspaceId: "ws-1", taskId: "task-1", instruction: "please continue" },
    });
    const result = await dispatcher.dispatch(command, makeDevice());

    expect(result.status).toBe("outcome-unknown");
    const stored = idempotencyStore.getByCommandId("cmd-1");
    expect(stored?.status).toBe("outcome-unknown");

    // A follow-up dispatch with the SAME idempotencyKey after this must not
    // silently retry the side effect either — it replays the recorded
    // outcome-unknown result.
    const second = await dispatcher.dispatch(command, makeDevice());
    expect(second.status).toBe("outcome-unknown");
  });

  test("task.sendInstruction discloses degraded delivery (free-text content not sent) rather than pretending success", async () => {
    const { dispatcher } = await createFixture();
    const command = makeCommand({
      type: "task.sendInstruction",
      payload: { workspaceId: "ws-1", taskId: "task-1", instruction: "do the thing" },
    });
    const result = await dispatcher.dispatch(command, makeDevice());
    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ degraded: true });
  });
});

describe("tunnel safety gates", () => {
  test("remote.tunnel.reconnect is refused when autoTunnel was never enabled by the desktop (no new exposure)", async () => {
    const { dispatcher, runtime } = await createFixture({
      settings: {
        remoteAccess: {
          enabled: true,
          host: "0.0.0.0",
          port: 4756,
          token: MASTER_TOKEN,
          customPublicUrl: "",
          cloudflaredPath: "",
          autoTunnel: false, // never approved
        },
      } as AppState["settings"],
    });
    const device = makeDevice({ capabilities: ["remote.request"] });
    const command = makeCommand({
      type: "remote.tunnel.reconnect",
      payload: { workspaceId: "ws-1", tunnelId: "t-1" },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-not-approved" });
    expect(runtime.calls).not.toContain("createCloudflareTunnel");
  });

  test("remote.endpoint.request answers for the profile when no workspace is named", async () => {
    // The same relaxation as on the ticket command, and for the same reason: the phone asks which
    // transport this desktop is offering before it knows anything about a workspace.
    const { dispatcher } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.request"] });
    const command = makeCommand({ type: "remote.endpoint.request", payload: {} });

    const result = await dispatcher.dispatch(command, device);

    expect(result.status).toBe("succeeded");
    expect(result.data).toMatchObject({ transport: "cloudflare" });
  });

  test("remote.endpoint.request answers for an existing empty profile", async () => {
    const { dispatcher } = await createFixture({
      profiles: [{ id: "empty", name: "Empty", color: "#123456", workspaceIds: [] }],
      workspaces: [],
    });
    const device = makeDevice({ profileAllowlist: ["empty"], capabilities: ["remote.request"] });
    const command = makeCommand({ type: "remote.endpoint.request", payload: {}, profileId: "empty" });

    const result = await dispatcher.dispatch(command, device);

    expect(result).toMatchObject({ status: "succeeded", data: { transport: "cloudflare" } });
  });

  test("remote.endpoint.request refuses a profile missing from runtime state", async () => {
    const { dispatcher } = await createFixture({
      profiles: [],
      workspaces: [],
    });
    const device = makeDevice({ profileAllowlist: ["missing"], capabilities: ["remote.request"] });
    const command = makeCommand({ type: "remote.endpoint.request", payload: {}, profileId: "missing" });

    const result = await dispatcher.dispatch(command, device);

    expect(result).toMatchObject({ status: "failed", errorCode: "profile-not-found", data: null });
  });

  test("remote.endpoint.request is refused when remote access itself is disabled", async () => {
    const { dispatcher, runtime } = await createFixture({
      settings: {
        remoteAccess: {
          enabled: false,
          host: "0.0.0.0",
          port: 4756,
          token: MASTER_TOKEN,
          customPublicUrl: "",
          cloudflaredPath: "",
          autoTunnel: true,
        },
      } as AppState["settings"],
    });
    const device = makeDevice({ capabilities: ["remote.request"] });
    const command = makeCommand({
      type: "remote.endpoint.request",
      payload: { workspaceId: "ws-1" },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-not-approved" });
    expect(runtime.calls).not.toContain("createCloudflareTunnel");
  });

  test("remote.endpoint.request reports a temporary denial while global or device pause is active", async () => {
    const pausedSettings = {
      remoteAccess: {
        enabled: true,
        paused: true,
        host: "0.0.0.0",
        port: 4756,
        token: MASTER_TOKEN,
        customPublicUrl: "",
        cloudflaredPath: "",
        autoTunnel: true,
      },
    } as AppState["settings"];
    const command = makeCommand({ type: "remote.endpoint.request", payload: {} });
    const global = await createFixture({ settings: pausedSettings });
    expect(await global.dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"] }))).toMatchObject({
      status: "failed",
      errorCode: "temporarily-paused",
    });

    const local = await createFixture();
    expect(
      await local.dispatcher.dispatch(command, makeDevice({ capabilities: ["remote.request"], remoteUiPaused: true })),
    ).toMatchObject({ status: "failed", errorCode: "temporarily-paused" });
  });

  test("remote.tunnel.reconnect is allowed (delegates to the tunnel manager) when remote access + autoTunnel were already approved", async () => {
    const { dispatcher, runtime } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.request"] });
    const command = makeCommand({
      type: "remote.tunnel.reconnect",
      payload: { workspaceId: "ws-1", tunnelId: "t-1" },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result.status).toBe("succeeded");
    expect(runtime.calls).toContain("createCloudflareTunnel");
  });
});

describe("remote.webSession.issue", () => {
  const TUNNEL_ORIGIN = "https://example.trycloudflare.com"; // matches createFakeRuntime's getPayload()

  test("issues a genuine single-use ticket when remote access is approved and the origin matches the live tunnel", async () => {
    const { dispatcher, ticketStore } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const before = Date.now();
    const result = await dispatcher.dispatch(command, device);
    const after = Date.now();

    expect(result.status).toBe("succeeded");
    const data = result.data as { ticketId: string; ticketSecret: string; expiresAt: number };
    expect(data.ticketId).toBeTruthy();
    expect(data.ticketSecret).toBeTruthy();
    // TTL is exactly 60s from issuance (mobile-web-session-ticket-store.ts).
    expect(data.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(data.expiresAt).toBeLessThanOrEqual(after + 60_000);

    // Genuinely single-use end to end: the store the dispatcher issued from
    // can redeem it exactly once.
    const consumed = ticketStore.consumeTicket(data.ticketId, data.ticketSecret, TICKET_CONTEXT);
    expect(consumed).toMatchObject({
      deviceId: device.deviceId,
      pairId: device.pairId,
      profileId: "default",
      allowedOrigin: TUNNEL_ORIGIN,
      transport: "legacy",
      // One capability, not a copy of the device's grants: the remote UI is the authority for exactly
      // `remote.webSession` (production hardening §5 "Ticket" 6).
      requiredCapability: "remote.webSession",
    });
    expect(ticketStore.consumeTicket(data.ticketId, data.ticketSecret, TICKET_CONTEXT)).toBeNull();
  });

  test("the ticketSecret reaches the phone and never the idempotency ledger (E2E 3.7)", async () => {
    const { dispatcher, idempotencyStore, dir } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const result = await dispatcher.dispatch(command, device);
    const secret = (result.data as { ticketSecret: string }).ticketSecret;
    expect(secret).toBeTruthy();

    // The ledger keeps the outcome and nothing else.
    const row = idempotencyStore.getByCommandId(command.commandId);
    expect(row).toMatchObject({ status: "succeeded", resultData: null, errorCode: null });

    // …and not one byte of it is in the database files either (the WAL included).
    const files = (await fs.readdir(dir)).filter((name) => name.startsWith("idempotency.db"));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const bytes = await fs.readFile(path.join(dir, name));
      expect(bytes.includes(Buffer.from(secret)), name).toBe(false);
    }
  });

  test("a replay of a completed issue answers ticket-expired, carries no secret and mints no second ticket", async () => {
    const { dispatcher, ticketStore } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const first = await dispatcher.dispatch(command, device);
    const issued = first.data as { ticketId: string; ticketSecret: string };
    const replay = await dispatcher.dispatch(command, device);

    expect(replay).toMatchObject({ status: "failed", errorCode: "ticket-expired", data: null });
    expect(JSON.stringify(replay)).not.toContain(issued.ticketSecret);
    // Only the first dispatch's ticket exists, and it is still redeemable once.
    expect(ticketStore.consumeTicket(issued.ticketId, issued.ticketSecret, TICKET_CONTEXT)).not.toBeNull();
  });

  test("a second dispatch (fresh idempotencyKey) mints a brand-new ticket, independent of the first", async () => {
    const { dispatcher, ticketStore } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const first = await dispatcher.dispatch(command, device);
    const second = await dispatcher.dispatch(
      { ...command, commandId: "cmd-2", idempotencyKey: "idem-2" } as Command,
      device,
    );
    const firstData = first.data as { ticketId: string; ticketSecret: string };
    const secondData = second.data as { ticketId: string; ticketSecret: string };
    expect(firstData.ticketId).not.toBe(secondData.ticketId);
    // The first ticket is still independently redeemable — issuing a second
    // ticket must not invalidate the first.
    expect(ticketStore.consumeTicket(firstData.ticketId, firstData.ticketSecret, TICKET_CONTEXT)).not.toBeNull();
    expect(ticketStore.consumeTicket(secondData.ticketId, secondData.ticketSecret, TICKET_CONTEXT)).not.toBeNull();
  });

  test("refused when remote access itself is disabled (same gate as remote.endpoint.request)", async () => {
    const { dispatcher } = await createFixture({
      settings: {
        remoteAccess: {
          enabled: false,
          host: "0.0.0.0",
          port: 4756,
          token: MASTER_TOKEN,
          customPublicUrl: "",
          cloudflaredPath: "",
          autoTunnel: true,
        },
      } as AppState["settings"],
    });
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-not-approved" });
  });

  test.each([
    ["desktop global pause", true, false, true, "temporarily-paused"],
    ["paired-device pause", false, true, true, "temporarily-paused"],
    ["saved access grant removed", false, false, false, "capability-missing"],
  ])("does not mint a ticket during %s", async (_label, globalPaused, devicePaused, hasCapability, errorCode) => {
    const settings = {
      remoteAccess: {
        enabled: true,
        paused: globalPaused,
        host: "0.0.0.0",
        port: 4756,
        token: MASTER_TOKEN,
        customPublicUrl: "",
        cloudflaredPath: "",
        autoTunnel: true,
      },
    } as AppState["settings"];
    const { dispatcher } = await createFixture(
      { settings },
      { enabled: true, state: "ready", relayOrigin: "https://relay.test.invalid" },
      null,
      {
        currentDevice: () =>
          makeDevice({ capabilities: hasCapability ? ["remote.webSession"] : [], remoteUiPaused: devicePaused }),
      },
    );
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: "https://relay.test.invalid" },
    });

    const result = await dispatcher.dispatch(command, device);

    expect(result).toMatchObject({ status: "failed", errorCode, data: null });
  });

  test("a fresh ticket can be issued after its grant returns, but not after the pairing is revoked", async () => {
    let currentDevice = makeDevice({ capabilities: ["remote.webSession"] });
    const { dispatcher, ticketStore } = await createFixture(
      {},
      { enabled: true, state: "ready", relayOrigin: "https://relay.test.invalid" },
      null,
      { currentDevice: () => currentDevice },
    );
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: "https://relay.test.invalid" },
    });

    currentDevice = makeDevice({ capabilities: [] });
    const denied = await dispatcher.dispatch(command, makeDevice({ capabilities: [] }));
    expect(denied).toMatchObject({ status: "failed", errorCode: "missing-capability", data: null });

    const raceDenied = await dispatcher.dispatch(
      { ...command, commandId: "cmd-race-denied", idempotencyKey: "idem-race-denied" } as Command,
      makeDevice({ capabilities: ["remote.webSession"] }),
    );
    expect(raceDenied).toMatchObject({ status: "failed", errorCode: "capability-missing", data: null });

    currentDevice = makeDevice({ capabilities: ["remote.webSession"] });
    const restored = await dispatcher.dispatch(
      { ...command, commandId: "cmd-restored", idempotencyKey: "idem-restored" } as Command,
      makeDevice({ capabilities: ["remote.webSession"] }),
    );
    expect(restored).toMatchObject({ status: "succeeded" });
    const issued = restored.data as { ticketId: string; ticketSecret: string };
    expect(
      ticketStore.consumeTicket(issued.ticketId, issued.ticketSecret, {
        transport: "relay",
        origins: ["https://relay.test.invalid"],
      }),
    ).not.toBeNull();

    currentDevice = makeDevice({ capabilities: ["remote.webSession"], revoked: true, revokedAt: Date.now() });
    const revokedRace = await dispatcher.dispatch(
      { ...command, commandId: "cmd-revoked", idempotencyKey: "idem-revoked" } as Command,
      makeDevice({ capabilities: ["remote.webSession"] }),
    );
    expect(revokedRace).toMatchObject({ status: "failed", errorCode: "device-not-active", data: null });

    const revoked = await dispatcher.dispatch(
      { ...command, commandId: "cmd-already-revoked", idempotencyKey: "idem-already-revoked" } as Command,
      makeDevice({ capabilities: ["remote.webSession"], revoked: true, revokedAt: Date.now() }),
    );
    expect(revoked).toMatchObject({ status: "failed", errorCode: "device-revoked", data: null });
  });

  test("refused when no tunnel is currently connected", async () => {
    const { dispatcher, runtime } = await createFixture();
    runtime.getPayload = () => ({
      remoteAccess: { enabled: true, host: "0.0.0.0", tunnel: { status: "idle", publicUrl: "", mode: "quick" } },
    });
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: TUNNEL_ORIGIN },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "tunnel-not-connected" });
  });

  test("refused when the requested allowedOrigin does not match the live tunnel origin", async () => {
    const { dispatcher } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-1", allowedOrigin: "https://attacker.example" },
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "origin-mismatch" });
  });

  test("issues a ticket for a profile with no workspace named at all", async () => {
    // Review 1 finding 2. `workspaceId` is optional now, because a phone that has just chosen this
    // desktop and a profile in its own picker knows no workspace — and the ticket was never scoped to
    // one anyway: it carries a profileId and no workspace. While the field was required there was no
    // way to ask, which is why the remote screen was reachable only from a notification.
    const { dispatcher, ticketStore } = await createFixture();
    const device = makeDevice({ capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { allowedOrigin: TUNNEL_ORIGIN },
    });

    const result = await dispatcher.dispatch(command, device);

    expect(result.status).toBe("succeeded");
    const data = result.data as { ticketId: string; ticketSecret: string };
    expect(ticketStore.consumeTicket(data.ticketId, data.ticketSecret, TICKET_CONTEXT)).toMatchObject({
      profileId: "default",
      allowedOrigin: TUNNEL_ORIGIN,
    });
  });

  test("issues a profile-scoped ticket for an existing empty profile", async () => {
    const { dispatcher, ticketStore } = await createFixture({
      profiles: [{ id: "empty", name: "Empty", color: "#123456", workspaceIds: [] }],
      workspaces: [],
    });
    const device = makeDevice({ profileAllowlist: ["empty"], capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { allowedOrigin: TUNNEL_ORIGIN },
      profileId: "empty",
    });

    const result = await dispatcher.dispatch(command, device);

    expect(result.status).toBe("succeeded");
    const data = result.data as { ticketId: string; ticketSecret: string };
    expect(ticketStore.consumeTicket(data.ticketId, data.ticketSecret, TICKET_CONTEXT)).toMatchObject({
      profileId: "empty",
      allowedOrigin: TUNNEL_ORIGIN,
    });
  });

  test("does not issue a ticket when the selected profile no longer exists", async () => {
    const { dispatcher } = await createFixture({ profiles: [], workspaces: [] });
    const device = makeDevice({ profileAllowlist: ["missing"], capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { allowedOrigin: TUNNEL_ORIGIN },
      profileId: "missing",
    });

    const result = await dispatcher.dispatch(command, device);

    expect(result).toMatchObject({ status: "failed", errorCode: "profile-not-found", data: null });
  });

  test("fails closed for a cross-profile workspace, same as the other remote.* commands", async () => {
    const { dispatcher } = await createFixture();
    const device = makeDevice({ profileAllowlist: ["default", "other"], capabilities: ["remote.webSession"] });
    const command = makeCommand({
      type: "remote.webSession.issue",
      payload: { workspaceId: "ws-other-profile", allowedOrigin: TUNNEL_ORIGIN },
      profileId: "default",
    });
    const result = await dispatcher.dispatch(command, device);
    expect(result).toMatchObject({ status: "failed", errorCode: "cross-profile-workspace" });
  });
});

describe("master token never appears in a mobile-bound CommandResult", () => {
  test("across every one of the 12 command types", async () => {
    const { dispatcher } = await createFixture();
    const device = makeDevice();
    const commands: Command[] = [
      makeCommand({ type: "notification.acknowledge", payload: { eventId: "evt-1" } }),
      makeCommand({ type: "task.pause", payload: { workspaceId: "ws-1", taskId: "task-1" } }),
      makeCommand({ type: "task.resume", payload: { workspaceId: "ws-1", taskId: "task-1" } }),
      makeCommand({ type: "task.stop", payload: { workspaceId: "ws-1", taskId: "task-1", confirmed: true } }),
      makeCommand({ type: "task.reset", payload: { workspaceId: "ws-1", taskId: "task-1", confirmed: true } }),
      makeCommand({
        type: "task.updateDescription",
        payload: { workspaceId: "ws-1", taskId: "task-1", description: "new desc" },
      }),
      makeCommand({
        type: "task.sendInstruction",
        payload: { workspaceId: "ws-1", taskId: "task-1", instruction: "go" },
      }),
      makeCommand({
        type: "remote.status.get",
        payload: { workspaceId: "ws-1" },
      }),
      makeCommand({
        type: "remote.endpoint.request",
        payload: { workspaceId: "ws-1" },
      }),
      makeCommand({
        type: "remote.tunnel.reconnect",
        payload: { workspaceId: "ws-1", tunnelId: "t-1" },
      }),
      makeCommand({
        type: "remote.webSession.issue",
        // Matches createFakeRuntime's getPayload() tunnel origin so this
        // exercises the REAL ticket-issuing path (not just an origin-mismatch
        // failure) — the ticket's secret must not leak the master token either.
        payload: { workspaceId: "ws-1", allowedOrigin: "https://example.trycloudflare.com" },
      }),
      makeCommand({ type: "workspace.status.get", payload: { workspaceId: "ws-1" } }),
    ];

    for (const [index, command] of commands.entries()) {
      const result = await dispatcher.dispatch(
        { ...command, commandId: `cmd-${index}`, idempotencyKey: `idem-${index}` } as Command,
        device,
      );
      expect(JSON.stringify(result)).not.toContain(MASTER_TOKEN);
    }
  });
});
