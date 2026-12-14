import { describe, expect, it, vi } from "vitest";
import { createDefaultState, normalizeWorkspace } from "../default-state.js";
import { AutomationDefinitions } from "./automation-definitions.js";

function setup() {
  const state = createDefaultState();
  state.workspaces = [
    normalizeWorkspace({
      id: "parent",
      name: "Project",
      kind: "manual",
      cwd: "/tmp/project",
      profileId: "default",
      jiraMcpEnabled: true,
      sshMcpEnabled: false,
      sandboxEnabled: true,
      panels: [],
    }),
  ];
  const changed = vi.fn();
  const scope = vi.fn();
  const definitions = new AutomationDefinitions({
    store: {
      async mutate(change) {
        change(state);
      },
    },
    assertScope: scope,
    changed,
    now: () => new Date("2026-01-01T00:00:00Z"),
  });
  const input = {
    enabled: true,
    trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: "2026-01-01T00:00:00Z" },
    executor: { type: "agent", agent: { providerId: "codex", model: "", skipPermissions: true } },
    prompt: "do work",
    location: "automation",
    policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
  };
  return { state, definitions, input, changed, scope };
}
describe("automation definitions", () => {
  it("rejects past one-time schedules on creation, update and re-enable", async () => {
    const x = setup();
    const past = { ...x.input, trigger: { type: "schedule", kind: "once", at: "2025-12-31T23:59:00Z" } };
    await expect(x.definitions.create("parent", "Expired", past, { kind: "desktop" })).rejects.toThrow("future date");
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "desktop" });
    const definition = x.state.workspaces.find((item) => item.id === id)!.automation!;
    await expect(x.definitions.update(id, definition.updatedAt, past, { kind: "desktop" })).rejects.toThrow(
      "future date",
    );
    await x.definitions.setEnabled(id, false, definition.updatedAt);
    definition.trigger = { type: "schedule", kind: "once", at: "2025-12-31T23:59:00Z" };
    await expect(x.definitions.setEnabled(id, true, definition.updatedAt)).rejects.toThrow("future date");
  });
  it("creates a child with inherited restrictions and caps the agent caller's permissions", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Daily", x.input, { kind: "agent", sessionId: "s" });
    const workspace = x.state.workspaces.find((item) => item.id === id)!;
    expect(workspace).toMatchObject({
      kind: "automation",
      cwd: "/tmp/project",
      profileId: "default",
      jiraMcpEnabled: true,
      sshMcpEnabled: false,
      sandboxEnabled: true,
      internalMcpEnabled: false,
    });
    expect(workspace.automation).toMatchObject({
      parentWorkspaceId: "parent",
      createdBy: { kind: "agent", sessionId: "s" },
      executor: { agent: { skipPermissions: false } },
    });
    expect(workspace.panels[1]?.command).not.toContain("bypass");
    expect(x.scope).toHaveBeenCalledWith("parent");
    expect(x.changed).toHaveBeenCalledOnce();
  });
  it.each([
    ["GitHub", "githubMcpEnabled"],
    ["GitLab", "gitlabMcpEnabled"],
  ] as const)("%s tools are an explicit opt-in limited by the parent", async (provider, flag) => {
    const x = setup();
    const plain = await x.definitions.create("parent", "Plain", x.input, { kind: "agent", sessionId: "s" });
    expect(x.state.workspaces.find((item) => item.id === plain)?.[flag]).toBeFalsy();
    await expect(
      x.definitions.create("parent", "Denied", x.input, { kind: "desktop" }, false, { [flag]: true }),
    ).rejects.toThrow(`Parent has not enabled ${provider} tools`);
    x.state.workspaces.find((item) => item.id === "parent")![flag] = true;
    const id = await x.definitions.create("parent", provider, x.input, { kind: "desktop" }, false, {
      [flag]: true,
    });
    const workspace = x.state.workspaces.find((item) => item.id === id)!;
    expect(workspace[flag]).toBe(true);
    await x.definitions.update(id, workspace.automation!.updatedAt, x.input, { kind: "remote" }, { [flag]: false });
    expect(workspace[flag]).toBe(false);
  });
  it("scopes Gitea tools to an explicit desktop opt-in backed by the parent", async () => {
    const x = setup();
    const parent = x.state.workspaces.find((item) => item.id === "parent")!;
    const grant = { giteaMcpEnabled: true };
    await expect(x.definitions.create(parent.id, "Denied", x.input, { kind: "desktop" }, false, grant)).rejects.toThrow(
      "Enable Gitea tools",
    );
    parent.giteaMcpEnabled = true;
    await expect(x.definitions.create(parent.id, "Remote", x.input, { kind: "remote" }, false, grant)).rejects.toThrow(
      "desktop app",
    );
    const id = await x.definitions.create(parent.id, "Gitea", x.input, { kind: "desktop" }, false, grant);
    const workspace = x.state.workspaces.find((item) => item.id === id)!;
    expect(workspace.giteaMcpEnabled).toBe(true);
    parent.giteaMcpEnabled = false;
    await x.definitions.update(id, workspace.automation!.updatedAt, x.input, { kind: "desktop" });
    expect(workspace.giteaMcpEnabled).toBe(false);
  });
  it("rejects stale edits and prevents tools from exceeding the parent", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "remote" });
    const workspace = x.state.workspaces.find((item) => item.id === id)!;
    const stamp = workspace.automation!.updatedAt;
    await expect(x.definitions.update(id, stamp, x.input, { kind: "remote" }, { sshMcpEnabled: true })).rejects.toThrow(
      "Parent has not enabled SSH",
    );
    await x.definitions.update(
      id,
      stamp,
      { ...x.input, prompt: "updated" },
      { kind: "remote" },
      { jiraMcpEnabled: false },
    );
    expect(workspace.automation?.prompt).toBe("updated");
    expect(workspace.jiraMcpEnabled).toBe(false);
    await expect(x.definitions.update(id, stamp, x.input, { kind: "remote" })).rejects.toThrow("changed elsewhere");
  });
  it("allows exactly one of two concurrent edits based on the same version", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "desktop" });
    const version = x.state.workspaces.find((workspace) => workspace.id === id)!.automation!.updatedAt;
    const results = await Promise.allSettled([
      x.definitions.update(id, version, { ...x.input, prompt: "first" }, { kind: "desktop" }),
      x.definitions.update(id, version, { ...x.input, prompt: "second" }, { kind: "remote" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(["first", "second"]).toContain(
      x.state.workspaces.find((workspace) => workspace.id === id)!.automation!.prompt,
    );
  });
  it("rejects a connection in a different profile", async () => {
    const x = setup();
    x.state.settings.integrations.github.connections.push({
      id: "foreign",
      label: "Foreign",
      enabled: true,
      profileId: "other",
    });
    const input = {
      ...x.input,
      trigger: { type: "event", source: "github", kinds: ["pr-new"], connectionId: "foreign" },
    };
    await expect(x.definitions.create("parent", "Job", input, { kind: "remote" })).rejects.toThrow(
      "not available in this profile",
    );
    expect(x.state.workspaces).toHaveLength(1);
  });
  it("scopes a GitLab trigger to the profile's own GitLab connections", async () => {
    const x = setup();
    const gitlab = (x.state.settings.integrations.gitlab ??= {
      defaultPollSeconds: 120,
      connections: [],
    } as unknown as typeof x.state.settings.integrations.gitlab);
    gitlab.connections.push(
      { id: "mine", label: "Mine", enabled: true, profileId: "default", hostUrl: "https://gitlab.example" },
      { id: "foreign", label: "Foreign", enabled: true, profileId: "other", hostUrl: "https://gitlab.example" },
    );
    const trigger = (connectionId: string) => ({ type: "event", source: "gitlab", kinds: ["pr-new"], connectionId });
    await expect(
      x.definitions.create("parent", "Job", { ...x.input, trigger: trigger("foreign") }, { kind: "remote" }),
    ).rejects.toThrow("not available in this profile");
    await expect(
      x.definitions.create("parent", "Job", { ...x.input, trigger: trigger("mine") }, { kind: "remote" }),
    ).resolves.toBeTruthy();
  });
  it("does not accept a GitLab inbox workspace as an automation parent", async () => {
    const x = setup();
    x.state.workspaces[0].kind = "gitlab";
    await expect(x.definitions.create("parent", "Job", x.input, { kind: "desktop" })).rejects.toThrow(
      "Unsupported automation parent workspace",
    );
  });
  it("enables and disables with an optimistic version check", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "desktop" });
    const definition = x.state.workspaces.find((item) => item.id === id)!.automation!;
    const firstVersion = definition.updatedAt;
    await x.definitions.setEnabled(id, false, firstVersion);
    expect(definition).toMatchObject({ enabled: false, enabledAt: null, disabledReason: "user" });
    await expect(x.definitions.setEnabled(id, true, firstVersion)).rejects.toThrow("changed elsewhere");
    await x.definitions.setEnabled(id, true, definition.updatedAt);
    expect(definition.enabled).toBe(true);
    expect(definition.enabledAt).toBe(definition.updatedAt);
    expect(definition.disabledReason).toBeUndefined();
  });
  it("applies reduced tool grants atomically during creation", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "remote" }, false, {
      jiraMcpEnabled: false,
    });
    expect(x.state.workspaces.find((workspace) => workspace.id === id)?.jiraMcpEnabled).toBe(false);
    await expect(
      x.definitions.create("parent", "Job", x.input, { kind: "remote" }, false, { sshMcpEnabled: true }),
    ).rejects.toThrow("Parent has not enabled SSH");
  });
  it("revokes Jira tools from an existing task when its automation loses them", async () => {
    const x = setup();
    const id = await x.definitions.create("parent", "Job", x.input, { kind: "desktop" });
    const automation = x.state.workspaces.find((workspace) => workspace.id === id)!;
    const task = normalizeWorkspace({
      id: "task",
      name: "Task",
      kind: "task",
      cwd: "/tmp/project",
      profileId: "default",
      jiraMcpEnabled: true,
      task: { parentWorkspaceId: id },
    });
    x.state.workspaces.push(task);
    await x.definitions.update(
      id,
      automation.automation!.updatedAt,
      x.input,
      { kind: "desktop" },
      { jiraMcpEnabled: false },
    );
    expect(task.jiraMcpEnabled).toBe(false);
  });
  it("stores GitHub issue and observer triggers, limited to connections of the automation's profile", async () => {
    const x = setup();
    x.state.settings.integrations.github.connections = [
      { id: "mine", label: "Mine", enabled: true, profileId: "default" },
      { id: "theirs", label: "Theirs", enabled: true, profileId: "other" },
    ];
    const issueTrigger = {
      type: "event",
      source: "github",
      kinds: ["issue-labeled"],
      repositories: ["Org/Ideas"],
      labels: ["ready"],
      connectionId: "mine",
    };
    const id = await x.definitions.create(
      "parent",
      "Factory",
      { ...x.input, trigger: issueTrigger },
      { kind: "agent" },
    );
    expect(x.state.workspaces.find((item) => item.id === id)!.automation!.trigger).toEqual(issueTrigger);
    await expect(
      x.definitions.create(
        "parent",
        "Foreign",
        { ...x.input, trigger: { ...issueTrigger, connectionId: "theirs" } },
        { kind: "agent" },
      ),
    ).rejects.toThrow("not available in this profile");
    await expect(
      x.definitions.create(
        "parent",
        "No repo",
        { ...x.input, trigger: { ...issueTrigger, repositories: undefined } },
        { kind: "agent" },
      ),
    ).rejects.toThrow();
    const observed = { type: "event", source: "github", kinds: ["pr-new", "pr-checks-passed"], role: "observer" };
    const observerId = await x.definitions.create(
      "parent",
      "Watcher",
      { ...x.input, trigger: observed },
      { kind: "desktop" },
    );
    expect(x.state.workspaces.find((item) => item.id === observerId)!.automation!.trigger).toEqual(observed);
  });
});
