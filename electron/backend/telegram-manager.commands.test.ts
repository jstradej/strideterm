import { describe, test, expect } from "vitest";
import { TelegramManager, sortWorkspacesStarredFirst } from "./telegram-manager.js";
import type { TelegramWorkspaceInfo } from "./telegram-manager.js";
import { makeCredentialStore, makeConnection, makeWorkspace } from "../../test/helpers/telegram-manager-harness.js";

describe("setWorkspacesGetter", () => {
  test("/status lists task workspaces with state and cwd", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "ws-task",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "running", description: "Fix the authentication bug" },
      }),
      makeWorkspace({ id: "ws-plain", kind: "workspace", task: null }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 200 } };
    };

    const msg = { message_id: 1, chat: { id: 12345 }, text: "/status" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentTexts.length).toBeGreaterThan(0);
    const text = sentTexts[0];
    expect(text).toContain("fix\\-auth");
    expect(text).toContain("running");
    // Paths inside backtick spans use escapeInlineCode — dashes are NOT escaped there
    expect(text).toContain("/projects/fix-auth");
  });

  test("/status reports no tasks when none running", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [makeWorkspace({ kind: "workspace", task: null })]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 201 } };
    };

    const msg = { message_id: 2, chat: { id: 12345 }, text: "/status" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentTexts[0]).toContain("No task agents are running");
  });

  test("/status is scoped to the connection profile", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);

    manager.setProfilesGetter(() => [
      { id: "personal", name: "Personal" },
      { id: "work", name: "Work" },
    ]);
    manager.setActiveProfileGetter(() => "personal");
    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "personal-task",
        name: "personal-task",
        kind: "task",
        cwd: "/projects/personal",
        profileId: "personal",
        task: { state: "running", description: "Personal" },
      }),
      makeWorkspace({
        id: "work-task",
        name: "work-task",
        kind: "task",
        cwd: "/projects/work",
        profileId: "work",
        task: { state: "running", description: "Work" },
      }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 2031 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 21, chat: { id: 12345 }, text: "/status" },
      makeConnection({ profileId: "work" }),
      "token123",
    );

    expect(sentTexts[0]).toContain("work\\-task");
    expect(sentTexts[0]).not.toContain("personal\\-task");
  });

  test("/workspaces puts starred entries first and prefixes them with a star", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-1", name: "zeta", cwd: "/p/zeta" }),
      makeWorkspace({ id: "ws-2", name: "beta", cwd: "/p/beta", starred: true }),
      makeWorkspace({ id: "ws-3", name: "alpha", cwd: "/p/alpha" }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 600 } };
    };

    const msg = { message_id: 99, chat: { id: 12345 }, text: "/workspaces" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    const text = sentTexts[0] || "";
    const betaIdx = text.indexOf("beta");
    const alphaIdx = text.indexOf("alpha");
    const zetaIdx = text.indexOf("zeta");
    // beta is starred so it appears before alpha and zeta even though it
    // comes later alphabetically among starred items (only one starred here).
    expect(betaIdx).toBeGreaterThan(0);
    expect(betaIdx).toBeLessThan(alphaIdx);
    expect(alphaIdx).toBeLessThan(zetaIdx);
    expect(text).toContain("⭐");
  });

  test("sortWorkspacesStarredFirst: starred ⭐ first, then alphabetical", () => {
    const sorted = sortWorkspacesStarredFirst([
      { name: "zeta" },
      { name: "alpha" },
      { name: "Mike", starred: true },
      { name: "Bob", starred: true },
    ] as TelegramWorkspaceInfo[]);
    expect(sorted.map((s) => s.name)).toEqual(["Bob", "Mike", "alpha", "zeta"]);
  });

  test("/workspaces lists all workspaces with cwd", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/projects/alpha", kind: "workspace" }),
      makeWorkspace({
        id: "ws-2",
        name: "beta",
        cwd: "/projects/beta",
        kind: "task",
        task: { state: "running", description: "do stuff" },
      }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 202 } };
    };

    const msg = { message_id: 3, chat: { id: 12345 }, text: "/workspaces" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    const text = sentTexts[0];
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(text).toContain("/projects/alpha");
    expect(text).toContain("/projects/beta");
  });

  test("/workspaces is scoped to the connection profile", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);

    manager.setProfilesGetter(() => [
      { id: "personal", name: "Personal" },
      { id: "work", name: "Work" },
    ]);
    manager.setActiveProfileGetter(() => "personal");
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "personal-ws", name: "personal", kind: "manual", cwd: "/p/personal", profileId: "personal" }),
      makeWorkspace({ id: "work-ws", name: "work", kind: "manual", cwd: "/p/work", profileId: "work" }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 2032 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 31, chat: { id: 12345 }, text: "/workspaces" },
      makeConnection({ profileId: "work" }),
      "token123",
    );

    expect(sentTexts[0]).toContain("work");
    expect(sentTexts[0]).not.toContain("personal");
  });

  test("/task prompts workspace selection and stores pending", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/projects/alpha", kind: "workspace" }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 203 } });

    const msg = { message_id: 4, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending).toBeDefined();
    expect(pending.type).toBe("workspace-selection");
    expect(pending.workspaceChoices).toHaveLength(1);
    expect(pending.workspaceChoices[0].id).toBe("ws-1");
  });

  test("workspace-selection: number reply transitions to worktree-mode-selection", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const ws = makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/projects/alpha", kind: "workspace" });
    manager.setWorkspacesGetter(() => [ws]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 204 } });

    // Seed workspace-selection pending
    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "workspace-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      workspaceChoices: [ws],
    });

    const msg = { message_id: 5, chat: { id: 12345 }, text: "1" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // After workspace pick, the user is asked HOW the task should run
    // (directly / new worktree / existing). Description is collected later.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending).toBeDefined();
    expect(pending.type).toBe("worktree-mode-selection");
    expect(pending.workspaceId).toBe("ws-1");
    expect(pending.draftTask?.parentWorkspaceId).toBe("ws-1");
    expect(pending.draftTask?.parentCwd).toBe("/projects/alpha");
  });

  test("/task is rate-limited when fired twice in quick succession", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);
    manager.setWorkspacesGetter(() => [makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/projects/alpha" })]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 300 } };
    };

    const conn = makeConnection();
    const msg1 = { message_id: 10, chat: { id: 12345 }, text: "/task" };
    const msg2 = { message_id: 11, chat: { id: 12345 }, text: "/task" };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg1, conn, "token123");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg2, conn, "token123");

    // Second call should produce a rate-limit response
    const rateLimitedHit = sentTexts.some((t) => t.includes("Wait") && t.includes("before starting another"));
    expect(rateLimitedHit).toBe(true);
  });

  test("workspace-selection: invalid number sends error and clears pending", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 205 } };
    };

    const ws = makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/projects/alpha" });
    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "workspace-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      workspaceChoices: [ws],
    });

    const msg = { message_id: 6, chat: { id: 12345 }, text: "99" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentTexts[0]).toContain("Invalid choice");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has(chatId)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// /task candidates filter — only true top-level workspaces are valid parents
// ---------------------------------------------------------------------------

describe("/task candidate filter", () => {
  test("excludes review/quickfix/task children and provider inboxes", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "root-1", name: "main-repo", kind: "manual", cwd: "/projects/main" }),
      makeWorkspace({ id: "root-2", name: "other-repo", kind: "manual", cwd: "/projects/other" }),
      // Children — must be excluded
      makeWorkspace({
        id: "task-child",
        name: "main-repo / task-1",
        kind: "task",
        cwd: "/projects/main",
        parentWorkspaceId: "root-1",
        task: { state: "running", description: "x" },
      }),
      makeWorkspace({
        id: "review-child",
        name: "main-repo / pr-42",
        kind: "manual",
        cwd: "/projects/main",
        parentWorkspaceId: "root-1",
      }),
      // Provider inboxes / docker — must be excluded
      makeWorkspace({ id: "azure-inbox", name: "Azure", kind: "azure", cwd: "" }),
      makeWorkspace({ id: "github-inbox", name: "GitHub", kind: "github", cwd: "" }),
      makeWorkspace({ id: "docker-inbox", name: "Docker", kind: "docker", cwd: "" }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 400 } });

    const msg = { message_id: 100, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["root-1", "root-2"]);
  });

  test("excludes workspaces without cwd", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "with-cwd", name: "real", kind: "manual", cwd: "/projects/real" }),
      makeWorkspace({ id: "no-cwd", name: "empty", kind: "manual", cwd: "" }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 401 } });

    const msg = { message_id: 101, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["with-cwd"]);
  });

  test("excludes worktree children (any non-empty parentWorkspaceId acts as the 'is child' marker)", async () => {
    // Worktree children look top-level — empty parentWorkspaceId on the
    // state model — but the runtime workspaces-getter sets a synthetic
    // parentWorkspaceId marker (e.g. "__worktree__") for them so the filter
    // catches both real children and worktree children with one rule.
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "root-1", name: "main", kind: "manual", cwd: "/projects/main" }),
      makeWorkspace({
        id: "worktree-child",
        name: "main / feature-x",
        kind: "manual",
        cwd: "/projects/main/.strideterm/tree/feature-x",
        parentWorkspaceId: "__worktree__",
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 402 } });

    const msg = { message_id: 102, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["root-1"]);
  });

  test("active profile filter: only workspaces in the current profile are candidates", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "active-1", name: "active-only", kind: "manual", cwd: "/p/a", profileId: "work" }),
      makeWorkspace({ id: "other-1", name: "other-profile", kind: "manual", cwd: "/p/b", profileId: "personal" }),
      makeWorkspace({ id: "default-1", name: "no-profile", kind: "manual", cwd: "/p/c" }),
    ]);
    manager.setActiveProfileGetter(() => "work");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 403 } });

    const msg = { message_id: 103, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["active-1"]);
  });

  test("connection profile filter overrides the global active profile", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "work" })]);

    manager.setProfilesGetter(() => [
      { id: "personal", name: "Personal" },
      { id: "work", name: "Work" },
    ]);
    manager.setActiveProfileGetter(() => "personal");
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "personal-ws", name: "personal", kind: "manual", cwd: "/p/personal", profileId: "personal" }),
      makeWorkspace({ id: "work-ws", name: "work", kind: "manual", cwd: "/p/work", profileId: "work" }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 405 } });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 105, chat: { id: 12345 }, text: "/task" },
      makeConnection({ profileId: "work" }),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("workspace-selection");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["work-ws"]);
  });

  test("unbound connection prompts for a profile when multiple desktop profiles are open", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setProfilesGetter(() => [
      { id: "personal", name: "Personal" },
      { id: "work", name: "Work" },
    ]);
    manager.setWindowSlotsGetter(() => [
      { id: "win-personal", profileId: "personal" },
      { id: "win-work", profileId: "work" },
    ]);
    manager.setActiveProfileGetter(() => "personal");
    manager.setWorkspacesGetter(() => [
      makeWorkspace({ id: "personal-ws", name: "personal", kind: "manual", cwd: "/p/personal", profileId: "personal" }),
      makeWorkspace({ id: "work-ws", name: "work", kind: "manual", cwd: "/p/work", profileId: "work" }),
    ]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 406 } };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 106, chat: { id: 12345 }, text: "/task" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("profile-selection");
    expect(sentTexts.some((text) => text.includes("Pick a profile"))).toBe(true);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 107, chat: { id: 12345 }, text: "2" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("workspace-selection");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["work-ws"]);
  });

  test("default profile: workspaces with no explicit profileId are treated as 'default'", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [makeWorkspace({ id: "ws-1", name: "alpha", kind: "manual", cwd: "/p/a" })]);
    // No active profile getter set — falls back to "default"
    // and workspaces without profileId also default to "default"

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 404 } });

    const msg = { message_id: 104, chat: { id: 12345 }, text: "/task" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.workspaceChoices?.map((w: TelegramWorkspaceInfo) => w.id)).toEqual(["ws-1"]);
  });
});

// ---------------------------------------------------------------------------
// Worktree mode selection — direct / new worktree / existing worktree
// ---------------------------------------------------------------------------

describe("worktree mode selection (post /task pick)", () => {
  test("after picking workspace, bot offers 'directly / new worktree / existing'", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const parent = makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/p/alpha", kind: "manual" });
    const wt = makeWorkspace({
      id: "ws-1-wt",
      name: "alpha / feature-x",
      cwd: "/p/alpha/.strideterm/tree/feature-x",
      kind: "manual",
      notes: "Worktree of alpha",
      parentWorkspaceId: "__worktree__",
    });
    manager.setWorkspacesGetter(() => [parent, wt]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 800 } };
    };

    // Seed workspace-selection and reply with "1"
    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "workspace-selection",
      workspaceId: "",
      panelId: "",
      createdAt: Date.now(),
      workspaceChoices: [parent],
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 200, chat: { id: 12345 }, text: "1" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("worktree-mode-selection");
    expect(pending?.worktreeChoices).toHaveLength(1);
    expect(pending?.worktreeChoices?.[0]?.id).toBe("ws-1-wt");

    // The mode menu message must include the three primary callbacks
    const lastWithKeyboard = [...sentBodies].reverse().find((b) => b.reply_markup);
    const markup = lastWithKeyboard!.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const callbacks = markup.inline_keyboard.flatMap((row) => row.map((b) => b.callback_data));
    expect(callbacks).toContain("m:n");
    expect(callbacks).toContain("m:d");
    expect(callbacks).toContain("m:e"); // existing-worktree button only when worktrees exist
  });

  test("existing-worktree picker excludes worktrees that belong to a different profile", async () => {
    // Two profiles each have a workspace named "alpha". The Telegram bot
    // is talking to profile-b. /task → /existing must not surface
    // profile-default's alpha worktrees in profile-b's picker — picking
    // one would set targetCwd to a path that profile-b doesn't own.
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection({ profileId: "profile-b" })]);

    const parentDefault = makeWorkspace({
      id: "ws-default",
      name: "alpha",
      cwd: "/p/alpha",
      profileId: "default",
      kind: "manual",
    });
    const wtDefault = makeWorkspace({
      id: "ws-default-wt",
      name: "alpha / feature-default",
      cwd: "/p/alpha/.strideterm/tree/feature-default",
      profileId: "default",
      kind: "manual",
      notes: "Worktree of alpha",
      parentWorkspaceId: "__worktree__",
    });
    const parentB = makeWorkspace({
      id: "ws-b",
      name: "alpha",
      cwd: "/p/alpha",
      profileId: "profile-b",
      kind: "manual",
    });
    const wtB = makeWorkspace({
      id: "ws-b-wt",
      name: "alpha / feature-b",
      cwd: "/p/alpha/.strideterm/tree/feature-b",
      profileId: "profile-b",
      kind: "manual",
      notes: "Worktree of alpha",
      parentWorkspaceId: "__worktree__",
    });
    manager.setWorkspacesGetter(() => [parentDefault, wtDefault, parentB, wtB]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = (manager as any)._findExistingWorktrees(parentB) as Array<{ id: string }>;
    expect(result.map((r) => r.id).sort()).toEqual(["ws-b-wt"]);
  });

  test("clicking 'directly' (m:d) goes to task-description with useWorktree=false", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/p/alpha", kind: "manual" })]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 801 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-mode-selection",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: false,
      },
    });

    const query = {
      id: "cq-d",
      from: { id: 1 },
      message: { message_id: 80, chat: { id: 12345 }, text: "" },
      data: "m:d",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("task-description");
    expect(pending?.draftTask?.useWorktree).toBe(false);
  });

  test("clicking 'new worktree' (m:n) transitions to worktree-branch-input", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 802 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-mode-selection",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: false,
      },
    });

    const query = {
      id: "cq-n",
      from: { id: 1 },
      message: { message_id: 81, chat: { id: 12345 }, text: "" },
      data: "m:n",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("worktree-branch-input");
    expect(pending?.draftTask?.useWorktree).toBe(true);
  });

  test("worktree-branch-input: valid branch → task-description with branch in draftTask", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 803 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-branch-input",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: true,
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 90, chat: { id: 12345 }, text: "feature/auth-fix" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("task-description");
    expect(pending?.draftTask?.useWorktree).toBe(true);
    expect(pending?.draftTask?.worktreeBranch).toBe("feature/auth-fix");
  });

  test("worktree-branch-input: spaces and capitals get normalized (mobile keyboard friendly)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 804 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-branch-input",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: true,
      },
    });

    // Typical mobile autocorrect output: capitalized, with spaces
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 91, chat: { id: 12345 }, text: "Bad Branch With Spaces" },
      makeConnection(),
      "token123",
    );

    // Should normalize to a valid branch and proceed to task-description
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("task-description");
    expect(pending?.draftTask?.worktreeBranch).toBe("bad-branch-with-spaces");
  });

  test("worktree-branch-input: input with no valid chars still gets rejected and re-asks", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentTexts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      if (body.text) sentTexts.push(body.text as string);
      return { ok: true, result: { message_id: 8041 } };
    };

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-branch-input",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: true,
      },
    });

    // Pure punctuation/emoji — nothing valid survives normalization
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 911, chat: { id: 12345 }, text: "!!! 🚀 ???" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("worktree-branch-input");
    expect(sentTexts.some((t) => t.includes("Invalid branch name"))).toBe(true);
  });

  test("description after worktree-branch flows into start-task with useWorktree=true", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [makeWorkspace({ id: "ws-1", name: "alpha", cwd: "/p/alpha", kind: "manual" })]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 805 } });

    const chatId = "12345";
    // Seed task-description with worktree draft (as if user already typed branch)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "task-description",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: true,
        worktreeBranch: "feature/x",
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 92, chat: { id: 12345 }, text: "Build feature X" },
      makeConnection(),
      "token123",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("confirm-action");
    expect(pending?.pendingCmd?.type).toBe("start-task");
    expect(pending?.pendingCmd?.useWorktree).toBe(true);
    expect(pending?.pendingCmd?.worktreeBranch).toBe("feature/x");
    expect(pending?.pendingCmd?.taskDescription).toBe("Build feature X");
  });

  test("clicking 'existing worktree' (m:e) lists worktree options as buttons", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 806 } };
    };

    const chatId = "12345";
    const wt1 = makeWorkspace({
      id: "wt-1",
      name: "alpha / feat-x",
      cwd: "/p/alpha/.strideterm/tree/feat-x",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-mode-selection",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: false,
      },
      worktreeChoices: [wt1],
    });

    const query = {
      id: "cq-e",
      from: { id: 1 },
      message: { message_id: 82, chat: { id: 12345 }, text: "" },
      data: "m:e",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("worktree-existing-pick");

    const lastWithKb = [...sentBodies].reverse().find((b) => b.reply_markup);
    const markup = lastWithKb!.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const callbacks = markup.inline_keyboard.flatMap((row) => row.map((b) => b.callback_data));
    expect(callbacks).toContain("m:x:0");
  });

  test("clicking 'Get file' (t:f:<wsId>) opens file-path-input pending", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "completed", description: "Fix login" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 900 } });

    const query = {
      id: "cq-getfile",
      from: { id: 1 },
      message: { message_id: 90, chat: { id: 12345 }, text: "" },
      data: "t:f:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("file-path-input");
    expect(pending?.workspaceId).toBe("task-1");
  });

  test("file-path-input: typing a path transitions to file-mode-selection (not direct emit)", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 901 } };
    };

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "file-path-input",
      workspaceId: "task-1",
      panelId: "",
      createdAt: Date.now(),
    });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 95, chat: { id: 12345 }, text: "notes.md" },
      makeConnection(),
      "token123",
    );

    // No command yet — user still has to pick delivery mode
    expect(emitted).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("file-mode-selection");
    expect(pending?.pendingFilePath).toBe("notes.md");
    // Mode menu was sent with both buttons
    const lastWithKb = [...sentBodies].reverse().find((b) => b.reply_markup);
    const markup = lastWithKb!.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const callbacks = markup.inline_keyboard.flatMap((row) => row.map((b) => b.callback_data));
    expect(callbacks).toContain("fm:a");
    expect(callbacks).toContain("fm:d");
  });

  test("file-mode 'auto' (fm:a) emits send-task-file with mode=auto", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 9011 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "file-mode-selection",
      workspaceId: "task-1",
      panelId: "",
      createdAt: Date.now(),
      pendingFilePath: "notes.md",
    });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 100, chat: { id: 12345 }, text: "" }, data: "fm:a" },
      makeConnection(),
      "token123",
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("send-task-file");
    expect(emitted[0].fileMode).toBe("auto");
    expect(emitted[0].filePath).toBe("notes.md");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has(chatId)).toBe(false);
  });

  test("file-mode 'document' (fm:d) emits send-task-file with mode=document", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 9012 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "file-mode-selection",
      workspaceId: "task-1",
      panelId: "",
      createdAt: Date.now(),
      pendingFilePath: "notes.md",
    });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(
      { id: "cq", from: { id: 1 }, message: { message_id: 101, chat: { id: 12345 }, text: "" }, data: "fm:d" },
      makeConnection(),
      "token123",
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("send-task-file");
    expect(emitted[0].fileMode).toBe("document");
  });

  test("file-path-input: whitespace-only text is dropped by upstream guard, no command emitted", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 902 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "file-path-input",
      workspaceId: "task-1",
      panelId: "",
      createdAt: Date.now(),
    });

    const emitted: unknown[] = [];
    manager.on("command", (cmd) => emitted.push(cmd));

    // _handleMessage trims and early-returns on empty text — never reaches
    // the file-path-input handler. Pending stays alive so the user's next
    // (real) reply still works.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(
      { message_id: 96, chat: { id: 12345 }, text: "   " },
      makeConnection(),
      "token123",
    );

    expect(emitted).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("file-path-input");
  });

  test("picking existing worktree (m:x:<idx>) sets targetCwd in draftTask", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 807 } });

    const chatId = "12345";
    const wt = makeWorkspace({
      id: "wt-1",
      name: "alpha / feat-x",
      cwd: "/p/alpha/.strideterm/tree/feat-x",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "worktree-existing-pick",
      workspaceId: "ws-1",
      panelId: "",
      createdAt: Date.now(),
      draftTask: {
        parentWorkspaceId: "ws-1",
        parentName: "alpha",
        parentCwd: "/p/alpha",
        useWorktree: false,
      },
      worktreeChoices: [wt],
    });

    const query = {
      id: "cq-x",
      from: { id: 1 },
      message: { message_id: 83, chat: { id: 12345 }, text: "" },
      data: "m:x:0",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get(chatId);
    expect(pending?.type).toBe("task-description");
    expect(pending?.draftTask?.targetCwd).toBe("/p/alpha/.strideterm/tree/feat-x");
    expect(pending?.draftTask?.useWorktree).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Confirmed start-task carries chatId so the runtime can reply via Telegram
// ---------------------------------------------------------------------------

describe("emitted commands carry chatId", () => {
  test("confirm callback merges chatId onto pendingCmd before emitting", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 500 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "confirm-action",
      workspaceId: "ws-1",
      panelId: "p-1",
      createdAt: Date.now(),
      pendingCmd: {
        type: "start-task",
        workspaceId: "ws-1",
        panelId: "p-1",
        taskDescription: "do the thing",
      },
    });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const query = {
      id: "cq-confirm",
      from: { id: 1 },
      message: { message_id: 60, chat: { id: 12345 }, text: "" },
      data: "c",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    expect(emitted).toHaveLength(1);
    expect(emitted[0].chatId).toBe(chatId);
    expect(emitted[0].type).toBe("start-task");
  });
});

// ---------------------------------------------------------------------------
// Interactive /status — task list with inline action buttons
// ---------------------------------------------------------------------------

describe("interactive /status with inline buttons", () => {
  test("/status sends inline keyboard with one button per task", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "running", description: "Fix login" },
      }),
      makeWorkspace({
        id: "task-2",
        name: "add-tests",
        kind: "task",
        cwd: "/projects/add-tests",
        task: { state: "paused", description: "Tests" },
      }),
    ]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 600 } };
    };

    const msg = { message_id: 200, chat: { id: 12345 }, text: "/status" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(sentBodies.length).toBeGreaterThan(0);
    const last = sentBodies[sentBodies.length - 1];
    const markup = last.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    expect(markup.inline_keyboard).toHaveLength(2);
    expect(markup.inline_keyboard[0][0].callback_data).toBe("t:m:task-1");
    expect(markup.inline_keyboard[1][0].callback_data).toBe("t:m:task-2");
  });

  test("clicking task action 'menu' (t:m:<wsId>) sends per-task action menu", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "paused", description: "Fix login" },
      }),
    ]);

    const sentBodies: Array<Record<string, unknown>> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async (_t: string, _m: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return { ok: true, result: { message_id: 601 } };
    };

    const query = {
      id: "cq-menu",
      from: { id: 1 },
      message: { message_id: 61, chat: { id: 12345 }, text: "" },
      data: "t:m:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // Find the menu message (skip the answerCallbackQuery acknowledgement)
    const menuBody = sentBodies.find((b) => b.reply_markup);
    expect(menuBody).toBeDefined();
    const markup = menuBody!.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const allCallbacks = markup.inline_keyboard.flatMap((row) => row.map((b) => b.callback_data));
    // Paused state should expose Resume / Edit / Edit+Start / Reset / Back
    expect(allCallbacks).toContain("t:r:task-1");
    expect(allCallbacks).toContain("t:e:task-1");
    expect(allCallbacks).toContain("t:g:task-1");
    expect(allCallbacks).toContain("t:x:task-1");
    expect(allCallbacks).toContain("t:b:");
  });

  test("clicking pause (t:p:<wsId>) emits pause-task command immediately", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "running", description: "Fix login" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 602 } });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const query = {
      id: "cq-pause",
      from: { id: 1 },
      message: { message_id: 62, chat: { id: 12345 }, text: "" },
      data: "t:p:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("pause-task");
    expect(emitted[0].workspaceId).toBe("task-1");
    expect(emitted[0].chatId).toBe("12345");
  });

  test("clicking reset (t:x:<wsId>) requires confirmation, does not emit immediately", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "paused", description: "Fix login" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 603 } });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const query = {
      id: "cq-reset",
      from: { id: 1 },
      message: { message_id: 63, chat: { id: 12345 }, text: "" },
      data: "t:x:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    expect(emitted).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending).toBeDefined();
    expect(pending.type).toBe("confirm-action");
    expect(pending.pendingCmd.type).toBe("reset-task");
  });

  test("clicking edit+continue (t:c:<wsId>) sets task-edit-description pending with followUp=resume", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "running", description: "old description" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 604 } });

    const query = {
      id: "cq-edit",
      from: { id: 1 },
      message: { message_id: 64, chat: { id: 12345 }, text: "" },
      data: "t:c:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pending = (manager as any).pendingRequests.get("12345");
    expect(pending?.type).toBe("task-edit-description");
    expect(pending?.workspaceId).toBe("task-1");
    expect(pending?.followUp).toBe("resume");
  });

  test("edit+continue from running state pre-pauses the task", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "running", description: "old description" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 604.1 } });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const query = {
      id: "cq-editc",
      from: { id: 1 },
      message: { message_id: 65, chat: { id: 12345 }, text: "" },
      data: "t:c:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    // The pre-pause is what makes the eventual `resume` after the description
    // edit actually do something: resumeTask only succeeds from paused state.
    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("pause-task");
    expect(emitted[0].workspaceId).toBe("task-1");
  });

  test("edit+continue from already-paused state does NOT emit a redundant pause", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    manager.setWorkspacesGetter(() => [
      makeWorkspace({
        id: "task-1",
        name: "fix-auth",
        kind: "task",
        cwd: "/projects/fix-auth",
        task: { state: "paused", description: "old description" },
      }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 604.2 } });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const query = {
      id: "cq-editc",
      from: { id: 1 },
      message: { message_id: 66, chat: { id: 12345 }, text: "" },
      data: "t:c:task-1",
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleCallbackQuery(query, makeConnection(), "token123");

    expect(emitted).toHaveLength(0);
  });

  test("text reply during task-edit-description emits update-task-description with followUp", async () => {
    const cred = makeCredentialStore({ "cred:tg-1": "token123" });
    const manager = new TelegramManager({ credentialStore: cred });
    manager.configure([makeConnection()]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any)._apiCall = async () => ({ ok: true, result: { message_id: 605 } });

    const chatId = "12345";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).pendingRequests.set(chatId, {
      type: "task-edit-description",
      workspaceId: "task-1",
      panelId: "panel-1",
      createdAt: Date.now(),
      followUp: "start",
    });

    const emitted: Array<Record<string, unknown>> = [];
    manager.on("command", (cmd) => emitted.push(cmd as Record<string, unknown>));

    const msg = { message_id: 70, chat: { id: 12345 }, text: "new improved task brief" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (manager as any)._handleMessage(msg, makeConnection(), "token123");

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe("update-task-description");
    expect(emitted[0].workspaceId).toBe("task-1");
    expect(emitted[0].taskDescription).toBe("new improved task brief");
    expect(emitted[0].followUp).toBe("start");
    expect(emitted[0].chatId).toBe(chatId);
    // Pending must be cleared after dispatch so a follow-up message doesn't
    // accidentally re-trigger the edit flow.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((manager as any).pendingRequests.has(chatId)).toBe(false);
  });
});
