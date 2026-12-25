import { describe, expect, test } from "vitest";
import { createDefaultState, normalizeWorkspace, normalizeState, normalizeWorkspaceGrid } from "./default-state.js";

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
