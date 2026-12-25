import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { normalizeState } from "./default-state.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import {
  registerRuntimeCleanup,
  createFixture,
  makeProfileSwitchState,
  fixtures,
  ENCRYPTING_SAFE_STORAGE,
  tempPaths,
} from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

// -----------------------------------------------------------------------
// Per-profile view state — visual profile switching
// -----------------------------------------------------------------------

describe("profile view-state persistence — activateProfileInWindow", () => {
  test("saves previous profile selection before switching", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    const state = fixture.store.getState();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    expect(profileA?.lastActiveWorkspaceId).toBe("ws-a1");
    expect(profileA?.lastActiveSessionId).toBe("ws-a1:shell");
  });

  test("restores target profile selection on switch", async () => {
    const initialState = {
      ...makeProfileSwitchState(),
      profiles: [
        {
          id: "profile-a",
          name: "Profile A",
          color: "#aaa",
          lastActiveWorkspaceId: "ws-a1",
          lastActiveSessionId: "ws-a1:shell",
        },
        {
          id: "profile-b",
          name: "Profile B",
          color: "#bbb",
          lastActiveWorkspaceId: "ws-b1",
          lastActiveSessionId: "ws-b1:shell",
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "ws-a1:shell",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    const slot = fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === "win-1")!;
    expect(slot.profileId).toBe("profile-b");
    expect(slot.activeWorkspaceId).toBe("ws-b1");
    expect(slot.activeSessionId).toBe("ws-b1:shell");
  });

  test("restored session wins over stale saved workspace so slot remains consistent", async () => {
    const initialState = {
      ...makeProfileSwitchState(),
      profiles: [
        { id: "profile-a", name: "Profile A", color: "#aaa" },
        {
          id: "profile-b",
          name: "Profile B",
          color: "#bbb",
          lastActiveWorkspaceId: "ws-b2",
          lastActiveSessionId: "ws-b1:shell",
        },
      ],
      projects: [
        ...makeProfileSwitchState().projects,
        {
          id: "ws-b2",
          name: "B2",
          kind: "terminal",
          profileId: "profile-b",
          cwd: "/tmp/b2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    const slot = fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === "win-1")!;
    expect(slot.activeWorkspaceId).toBe("ws-b1");
    expect(slot.activeSessionId).toBe("ws-b1:shell");
  });

  test("falls back to first workspace when saved ids are invalid", async () => {
    const initialState = {
      ...makeProfileSwitchState(),
      profiles: [
        { id: "profile-a", name: "Profile A", color: "#aaa" },
        {
          id: "profile-b",
          name: "Profile B",
          color: "#bbb",
          lastActiveWorkspaceId: "ws-gone",
          lastActiveSessionId: "ws-gone:shell",
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    const slot = fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === "win-1")!;
    expect(slot.profileId).toBe("profile-b");
    expect(slot.activeWorkspaceId).toBe("ws-b1");
    expect(slot.activeSessionId).toBe("");
  });
});

describe("multiple windows per profile — viewer model", () => {
  function makeTwoWindowState() {
    const base = makeProfileSwitchState();
    return {
      ...base,
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "ws-a1:shell",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-b",
          activeWorkspaceId: "ws-b1",
          activeSessionId: "",
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
  }

  test("activateProfileInWindow allows a profile already open in another window", async () => {
    // No exclusivity: switching win-2 to profile-a while win-1 already shows
    // profile-a must succeed and leave win-1 untouched.
    const fixture = await createFixture({ initialState: makeTwoWindowState() });
    fixtures.push(fixture);

    const payload = await fixture.runtime.activateProfileInWindow("profile-a", "win-2");

    const slots = payload.appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-2")?.profileId).toBe("profile-a");
    // win-1 keeps its own view state — switching another window never touches it.
    expect(slots.find((s) => s.id === "win-1")?.profileId).toBe("profile-a");
    expect(slots.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a1");
    expect(slots.find((s) => s.id === "win-1")?.activeSessionId).toBe("ws-a1:shell");
  });

  test("two windows on the same profile keep independent active workspaces", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateWorkspaceInWindow("ws-a2", "win-2");

    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-2")?.activeWorkspaceId).toBe("ws-a2");
    expect(slots.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a1");
  });

  test("createWindowSlot allows a second slot for an already-open profile", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const created = await fixture.runtime.createWindowSlot("profile-a");

    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.filter((s) => s.profileId === "profile-a")).toHaveLength(2);
    expect(slots.find((s) => s.id === created.id)?.profileId).toBe("profile-a");
  });

  test("createWindowSlot with cloneFromWindowId copies the source window's view", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a2",
          activeSessionId: "ws-a2:shell",
          workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] },
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    const created = await fixture.runtime.createWindowSlot("profile-a", { cloneFromWindowId: "win-1" });

    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    const clone = slots.find((s) => s.id === created.id)!;
    expect(clone.activeWorkspaceId).toBe("ws-a2");
    expect(clone.activeSessionId).toBe("ws-a2:shell");
    expect(clone.workspaceGrid).toEqual({ layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] });
    // Independent objects — mutating the clone's grid must not touch the source.
    expect(clone.workspaceGrid).not.toBe(slots.find((s) => s.id === "win-1")!.workspaceGrid);
  });

  test("createWindowSlot ignores cloneFromWindowId from a different profile", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    // win-1 shows profile-a; ask for a profile-b window cloned from it.
    const created = await fixture.runtime.createWindowSlot("profile-b", { cloneFromWindowId: "win-1" });

    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    const slot = slots.find((s) => s.id === created.id)!;
    expect(slot.profileId).toBe("profile-b");
    // Falls back to the profile default, not the foreign window's view.
    expect(slot.activeWorkspaceId).toBe("ws-b1");
  });

  test("grid change in one window does not change the sibling window's grid (same profile)", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          workspaceGrid: null,
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a2",
          activeSessionId: "",
          workspaceGrid: null,
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.enableWorkspaceGrid("cols", ["ws-a1", "ws-a2"], "win-1");

    let slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-1")?.workspaceGrid).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-a1", "ws-a2"],
    });
    expect(slots.find((s) => s.id === "win-2")?.workspaceGrid).toBeNull();

    // Mutating cells / layout in win-1 must also stay local to win-1.
    await fixture.runtime.setGridCell(1, null, "win-1");
    slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-1")?.workspaceGrid).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-a1", null],
    });
    expect(slots.find((s) => s.id === "win-2")?.workspaceGrid).toBeNull();

    // Disabling the grid in win-1 leaves win-2 untouched as well.
    await fixture.runtime.enableWorkspaceGrid("cols", ["ws-a2", null], "win-2");
    await fixture.runtime.disableWorkspaceGrid("win-1");
    slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-1")?.workspaceGrid).toBeNull();
    expect(slots.find((s) => s.id === "win-2")?.workspaceGrid).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-a2", null],
    });
  });

  test("remote viewer grid ops mutate the remote client's grid, never a desktop slot", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-1", fixture.store.getState(), "profile-a");

    await fixture.runtime.enableWorkspaceGrid("cols", ["ws-a1", "ws-a2"], "remote:mobile-1");

    // The remote client's own grid is set...
    expect(registry.get("mobile-1")!.workspaceGrid).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-a1", "ws-a2"],
    });
    // ...and no desktop slot picked it up.
    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    for (const slot of slots) {
      expect(slot.workspaceGrid ?? null).toBeNull();
    }

    await fixture.runtime.setGridCell(1, null, "remote:mobile-1");
    expect(registry.get("mobile-1")!.workspaceGrid).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-a1", null],
    });

    await fixture.runtime.disableWorkspaceGrid("remote:mobile-1");
    expect(registry.get("mobile-1")!.workspaceGrid).toBeNull();
  });

  test("remote viewer grid ops refuse cross-profile workspaces", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-1", fixture.store.getState(), "profile-a");

    // ws-b1 lives in profile-b — the remote viewer on profile-a must be refused.
    await expect(fixture.runtime.enableWorkspaceGrid("cols", ["ws-b1", null], "remote:mobile-1")).rejects.toThrow(
      /Cross-profile refused/i,
    );
  });

  test("legacy activateWorkspace with a remote viewer id never flips a desktop slot", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-1", fixture.store.getState(), "profile-a");

    await fixture.runtime.activateWorkspace("ws-a2", "remote:mobile-1");

    // The remote client's own view moved...
    expect(registry.get("mobile-1")!.activeWorkspaceId).toBe("ws-a2");
    // ...the desktop slot did not.
    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a1");
  });

  // The managed relay's internal origin is a SECOND remote server on this runtime, with its own
  // RemoteClientRegistry (relay plan §4/§5.4: the mobile viewer owns its profile/workspace/tab
  // state). Before the runtime could hold more than one, a relay viewer's own switch went to the
  // browser's registry — or, with no LAN listener enabled at all, to nothing: the switch answered
  // "registry not initialised", and `getWindowProfileId` answered "unknown viewer", which every
  // profile guard reads as "no guard to apply".
  test("a relay viewer's registry is its own: its switch lands there, and its profile guard fires", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    // The primary (LAN/tunnel) server's registry, and the relay origin's own.
    const browserRegistry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(browserRegistry);
    browserRegistry.getOrCreate("browser-1", fixture.store.getState(), "profile-a");
    const relayRegistry = new RemoteClientRegistry();
    const releaseRelayRegistry = fixture.runtime.addRemoteClientRegistry(relayRegistry);
    relayRegistry.getOrCreate("relay-1", fixture.store.getState(), "profile-a");

    await fixture.runtime.activateWorkspaceForRemoteClient("relay-1", "ws-a2");
    expect(relayRegistry.get("relay-1")!.activeWorkspaceId).toBe("ws-a2");
    // The browser viewer on the same profile did not move, and neither did the desktop window.
    expect(browserRegistry.get("browser-1")!.activeWorkspaceId).toBe("ws-a1");
    expect(fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe(
      "ws-a1",
    );

    // And the guard the relay viewer would otherwise slip past: a slot-aware mutation naming the
    // OTHER profile's workspace is refused, because the runtime can now resolve which profile this
    // viewer is bound to.
    await expect(
      fixture.runtime.setWorkspaceUIState("ws-b1", { activeViewId: "ws-b1:shell" }, "remote:relay-1"),
    ).rejects.toThrow(/Cross-profile refused/i);

    // When that server closes it takes its registry with it — a stale id is then a session nobody
    // has, rather than a lookup that falls through to another server's registry.
    releaseRelayRegistry();
    await expect(fixture.runtime.activateWorkspaceForRemoteClient("relay-1", "ws-a1")).rejects.toThrow(
      /session not found/i,
    );
  });

  test("remote activation uses the registry belonging to the request server when client IDs collide", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);
    const primaryRegistry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(primaryRegistry);
    const requestRegistry = new RemoteClientRegistry();
    fixture.runtime.addRemoteClientRegistry(requestRegistry);
    primaryRegistry.getOrCreate("same-client-id", fixture.store.getState(), "profile-a");
    requestRegistry.getOrCreate("same-client-id", fixture.store.getState(), "profile-a");

    await fixture.runtime.activateWorkspaceForRemoteClient("same-client-id", "ws-a2", requestRegistry);

    expect(requestRegistry.get("same-client-id")?.activeWorkspaceId).toBe("ws-a2");
    expect(primaryRegistry.get("same-client-id")?.activeWorkspaceId).toBe("ws-a1");
    await expect(
      fixture.runtime.activateWorkspaceForRemoteClient("same-client-id", "ws-a2", new RemoteClientRegistry()),
    ).rejects.toThrow(/session not found/i);
  });

  test("telegram screenshot-workspace prefers the window already showing the workspace", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          // win-1 shows ws-a2? No — ws-a1. win-2 shows ws-a2 and is NOT last-focused.
          lastFocusedAt: 5000,
        },
        {
          id: "win-2",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a2",
          activeSessionId: "",
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const captured: Array<string | undefined> = [];
    const fixture = await createFixture({
      initialState,
      dependencies: {
        captureMainWindowPng: vi.fn(async (windowId?: string) => {
          captured.push(windowId);
          return Buffer.from("png");
        }),
      },
    });
    fixtures.push(fixture);
    const manager = fixture.runtime._telegramManagerForTest();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).sendScreenshotPng = vi.fn(async () => undefined);

    await fixture.runtime._dispatchTelegramCommandForTest({
      type: "screenshot-workspace",
      workspaceId: "ws-a2",
      panelId: "",
      chatId: "12345",
      profileId: "profile-a",
    });

    // The window already showing ws-a2 wins over the last-focused window.
    expect(captured).toEqual(["win-2"]);
  });

  test("Telegram save preserves an omitted notification choice and persists explicit changes", async () => {
    const originalFetch = globalThis.fetch;
    const telegramFetch = vi.fn(async (input: RequestInfo | URL) => {
      const method = String(input).split("/").at(-1);
      const result =
        method === "getMe"
          ? { ok: true, result: { username: "test-bot" } }
          : { ok: true, result: { message_id: 1, chat: { title: "Test chat" } } };
      return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", telegramFetch);

    try {
      const fixture = await createFixture({ dependencies: { safeStorage: ENCRYPTING_SAFE_STORAGE } });
      fixtures.push(fixture);
      const save = (payload: { id: string; botToken?: string; chatId: string; notificationsEnabled?: boolean }) =>
        fixture.runtime.saveTelegramConnection(payload);

      await save({ id: "tg-notifications", botToken: "offline-token", chatId: "12345", notificationsEnabled: false });
      expect(fixture.store.getState().settings.integrations.telegram.connections[0].notificationsEnabled).toBe(false);
      expect(fixture.store.getState().settings.integrations.telegram.connections[0].forwardKinds).toEqual([
        "*",
        "automation",
      ]);
      expect(fixture.runtime._telegramManagerForTest().getSnapshot().connections[0].notificationsEnabled).toBe(false);

      await save({ id: "tg-notifications", chatId: "12345" });
      expect(fixture.store.getState().settings.integrations.telegram.connections[0].notificationsEnabled).toBe(false);
      expect(fixture.store.getState().settings.integrations.telegram.connections[0].forwardKinds).toEqual([
        "*",
        "automation",
      ]);

      await save({ id: "tg-notifications", chatId: "12345", notificationsEnabled: true });
      expect(fixture.store.getState().settings.integrations.telegram.connections[0].notificationsEnabled).toBe(true);

      await save({ id: "tg-notifications", chatId: "12345", notificationsEnabled: false });
      expect(
        normalizeState(fixture.store.getState()).settings.integrations.telegram.connections[0].notificationsEnabled,
      ).toBe(false);
      expect(telegramFetch).toHaveBeenCalled();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  test("Telegram preference updates patch only delivery settings and never verify or send a test message", async () => {
    const initialState = {
      ...makeProfileSwitchState(),
      settings: {
        integrations: {
          telegram: {
            connections: [
              {
                id: "tg-profile-a",
                label: "Deploy bot",
                botTokenRef: "cred:tg-profile-a",
                chatId: "12345",
                enabled: false,
                notificationsEnabled: true,
                pollSeconds: 30,
                profileId: "profile-a",
                forwardKinds: ["waiting", "completed"],
              },
            ],
          },
        },
      },
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);
    const manager = fixture.runtime._telegramManagerForTest();
    const verify = vi.spyOn(manager, "verifyConnection");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- spy on the Telegram transport boundary to catch a test send
    const apiCall = vi.spyOn(manager as any, "_apiCall");

    const result = await fixture.runtime.updateTelegramPreferences(
      { id: "tg-profile-a", label: "Nightly deploy", notificationsEnabled: false, forwardKinds: ["waiting"] },
      "win-1",
    );

    const saved = fixture.store.getState().settings.integrations.telegram.connections[0];
    expect(saved).toMatchObject({
      id: "tg-profile-a",
      label: "Nightly deploy",
      botTokenRef: "cred:tg-profile-a",
      chatId: "12345",
      enabled: false,
      notificationsEnabled: false,
      pollSeconds: 30,
      profileId: "profile-a",
      forwardKinds: ["waiting"],
    });
    expect(result.payload.appState.settings.integrations.telegram.connections[0]).toMatchObject({
      id: "tg-profile-a",
      botTokenRef: "cred:tg-profile-a",
      chatId: "12345",
      enabled: false,
      pollSeconds: 30,
      profileId: "profile-a",
    });
    expect(result.payload.meta.capabilities.telegramPreferencesAutosave).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(apiCall).not.toHaveBeenCalled();
    verify.mockRestore();
    apiCall.mockRestore();
  });

  test("Telegram preference updates refuse deleted, foreign-profile, and credential-repointing requests", async () => {
    const initialState = {
      ...makeProfileSwitchState(),
      settings: {
        integrations: {
          telegram: {
            connections: [
              { id: "tg-profile-a", botTokenRef: "cred:tg-profile-a", chatId: "12345", profileId: "profile-a" },
              { id: "tg-profile-b", botTokenRef: "cred:tg-profile-b", chatId: "67890", profileId: "profile-b" },
            ],
          },
        },
      },
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);
    const before = structuredClone(fixture.store.getState().settings.integrations.telegram.connections);

    await expect(
      fixture.runtime.updateTelegramPreferences({ id: "tg-deleted", enabled: false }, "win-1"),
    ).rejects.toMatchObject({ name: "ClientRequestError", status: 400 });
    await expect(
      fixture.runtime.updateTelegramPreferences({ id: "tg-profile-b", enabled: false }, "win-1"),
    ).rejects.toMatchObject({ name: "ClientRequestError", status: 400 });
    await expect(
      fixture.runtime.updateTelegramPreferences(
        { id: "tg-profile-a", botTokenRef: "cred:tg-profile-b" } as never,
        "win-1",
      ),
    ).rejects.toMatchObject({ name: "ClientRequestError", status: 400 });
    await expect(
      fixture.runtime.updateTelegramPreferences({ id: "tg-profile-a", chatId: "attacker-chat" } as never, "win-1"),
    ).rejects.toMatchObject({ name: "ClientRequestError", status: 400 });

    expect(fixture.store.getState().settings.integrations.telegram.connections).toEqual(before);
  });

  test("telegram screenshot-current with several profile windows asks the user instead of guessing", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
    const captureMainWindowPng = vi.fn(async () => Buffer.from("png"));
    const fixture = await createFixture({ initialState, dependencies: { captureMainWindowPng } });
    fixtures.push(fixture);
    const manager = fixture.runtime._telegramManagerForTest();
    const windowPick = vi.fn(async () => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).promptScreenshotWindowPick = windowPick;

    await fixture.runtime._dispatchTelegramCommandForTest({
      type: "screenshot-current",
      workspaceId: "",
      panelId: "",
      chatId: "12345",
      profileId: "profile-a",
    });

    // No capture happened; the user got a window menu instead.
    expect(captureMainWindowPng).not.toHaveBeenCalled();
    expect(windowPick).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [, profileId, candidates] = windowPick.mock.calls[0] as any[];
    expect(profileId).toBe("profile-a");
    expect(candidates.map((c: { windowId: string }) => c.windowId)).toEqual(["win-1", "win-2"]);
  });

  test("telegram screenshot-current with NO profile window sends the no-window prompt (never windowSlots[0])", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      // Only profile-b has a window; profile-a (the command target) has none.
      windowSlots: [
        {
          id: "win-b",
          profileId: "profile-b",
          activeWorkspaceId: "ws-b1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const captureMainWindowPng = vi.fn(async () => Buffer.from("png"));
    const fixture = await createFixture({ initialState, dependencies: { captureMainWindowPng } });
    fixtures.push(fixture);
    const manager = fixture.runtime._telegramManagerForTest();
    const noWindowPrompt = vi.fn(async () => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).promptNoWindowForScreenshot = noWindowPrompt;

    await fixture.runtime._dispatchTelegramCommandForTest({
      type: "screenshot-current",
      workspaceId: "",
      panelId: "",
      chatId: "12345",
      profileId: "profile-a",
    });

    expect(captureMainWindowPng).not.toHaveBeenCalled();
    expect(noWindowPrompt).toHaveBeenCalledWith("12345", "profile-a");
  });

  test("telegram screenshot-workspace with NO profile window creates one, captures, and keeps it open", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      windowSlots: [
        {
          id: "win-b",
          profileId: "profile-b",
          activeWorkspaceId: "ws-b1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const captured: Array<string | undefined> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let fixtureRef: any = null;
    const ensureWindowForProfile = vi.fn(async (profileId: string) => {
      // Simulate main.ts: create a slot + window for the profile.
      const created = await fixtureRef.runtime.createWindowSlot(profileId);
      return created.id as string;
    });
    const fixture = await createFixture({
      initialState,
      dependencies: {
        captureMainWindowPng: vi.fn(async (windowId?: string) => {
          captured.push(windowId);
          return Buffer.from("png");
        }),
        ensureWindowForProfile,
      },
    });
    fixtureRef = fixture;
    fixtures.push(fixture);
    const manager = fixture.runtime._telegramManagerForTest();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).sendScreenshotPng = vi.fn(async () => undefined);

    await fixture.runtime._dispatchTelegramCommandForTest({
      type: "screenshot-workspace",
      workspaceId: "ws-a1",
      panelId: "",
      chatId: "12345",
      profileId: "profile-a",
    });

    expect(ensureWindowForProfile).toHaveBeenCalledWith("profile-a");
    expect(captured).toHaveLength(1);
    // The new window still exists and shows the captured workspace — it is
    // NOT closed or switched back after the capture.
    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    const created = slots.find((s) => s.id === captured[0]);
    expect(created?.profileId).toBe("profile-a");
    expect(created?.activeWorkspaceId).toBe("ws-a1");
  });

  test("telegram start-task with useWorktree builds the promptStartAfterCreate cwd via path.join, not a hardcoded backslash string", async () => {
    // Regression for code-review finding 1.10: the Telegram start-task
    // dispatch used to build the new worktree's cwd with
    // `${cwd}\\.strideterm\\tree\\${branch}`, which is bogus on macOS/Linux.
    // It must use path.join like every other worktree-path call site.
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-telegram-wt-"));
    tempPaths.push(parentRoot);
    const branch = "feature/x";
    const dirName = branch.replace(/\//g, "-");

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "parent",
        projects: [
          {
            id: "parent",
            name: "Parent",
            kind: "terminal",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const manager = fixture.runtime._telegramManagerForTest();
    const promptStartAfterCreate = vi.fn(async () => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).promptStartAfterCreate = promptStartAfterCreate;

    await fixture.runtime._dispatchTelegramCommandForTest({
      type: "start-task",
      workspaceId: "parent",
      taskDescription: "Do the thing",
      chatId: "12345",
      useWorktree: true,
      worktreeBranch: branch,
    });

    expect(promptStartAfterCreate).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [opts] = promptStartAfterCreate.mock.calls[0] as any[];
    // Platform-agnostic assertion: path.join produces the native separator
    // (backslash on Windows, forward slash on POSIX) rather than a
    // hardcoded backslash regardless of platform.
    expect(opts.cwd).toBe(path.join(parentRoot, ".strideterm", "tree", dirName));
  });

  test("removeWindowSlot mirrors the closing window's view and grid into the profile legacy defaults", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      projects: [
        ...base.projects,
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a2",
          activeSessionId: "ws-a2:shell",
          workspaceGrid: { layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] },
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-b",
          activeWorkspaceId: "ws-b1",
          activeSessionId: "",
          workspaceGrid: null,
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.removeWindowSlot("win-1");

    const state = fixture.store.getState();
    expect(state.windowSlots.find((s) => s.id === "win-1")).toBeUndefined();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    expect(profileA?.lastActiveWorkspaceId).toBe("ws-a2");
    expect(profileA?.lastActiveSessionId).toBe("ws-a2:shell");
    expect(profileA?.workspaceGrid).toEqual({ layout: "cols", cellWorkspaceIds: ["ws-a1", "ws-a2"] });
  });

  test("switching one of two same-profile windows away saves the legacy mirror without touching the sibling", async () => {
    const base = makeProfileSwitchState();
    const initialState = {
      ...base,
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "ws-a1:shell",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
        {
          id: "win-2",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 40, y: 40, width: 1280, height: 800 },
          lastFocusedAt: 2000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateProfileInWindow("profile-b", "win-2");

    const slots = fixture.runtime.getPayload().appState.windowSlots!;
    expect(slots.find((s) => s.id === "win-2")?.profileId).toBe("profile-b");
    // The sibling window stays on profile-a, fully untouched.
    expect(slots.find((s) => s.id === "win-1")?.profileId).toBe("profile-a");
    expect(slots.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a1");
    expect(slots.find((s) => s.id === "win-1")?.activeSessionId).toBe("ws-a1:shell");
  });
});

describe("profile view-state persistence — activateWorkspaceInWindow", () => {
  test("updates profile lastActiveWorkspaceId on workspace activation", async () => {
    const initialState = {
      activeProjectId: "ws-a1",
      profiles: [{ id: "profile-a", name: "Profile A", color: "#aaa" }],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateWorkspaceInWindow("ws-a2", "win-1");

    const state = fixture.store.getState();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    expect(profileA?.lastActiveWorkspaceId).toBe("ws-a2");
  });

  test("clears stale profile and slot session when activating a different workspace", async () => {
    const initialState = {
      activeProjectId: "ws-a1",
      profiles: [{ id: "profile-a", name: "Profile A", color: "#aaa", lastActiveSessionId: "ws-a1:shell" }],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "ws-a1:shell",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateWorkspaceInWindow("ws-a2", "win-1");

    const state = fixture.store.getState();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    const slot = state.windowSlots?.find((s) => s.id === "win-1");
    expect(profileA?.lastActiveWorkspaceId).toBe("ws-a2");
    expect(profileA?.lastActiveSessionId).toBeUndefined();
    expect(slot?.activeSessionId).toBe("");
  });
});

describe("profile view-state persistence — activateSessionInWindow", () => {
  test("updates profile lastActiveWorkspaceId and lastActiveSessionId on session activation", async () => {
    const initialState = {
      activeProjectId: "ws-a1",
      profiles: [{ id: "profile-a", name: "Profile A", color: "#aaa" }],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.activateSessionInWindow("ws-a1:shell", "win-1");

    const state = fixture.store.getState();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    expect(profileA?.lastActiveWorkspaceId).toBe("ws-a1");
    expect(profileA?.lastActiveSessionId).toBe("ws-a1:shell");
  });
});

describe("profile view-state persistence — createWindowSlot", () => {
  test("restores profile last active workspace and session when creating a new slot", async () => {
    const initialState = {
      activeProjectId: "ws-a1",
      profiles: [
        { id: "profile-a", name: "Profile A", color: "#aaa" },
        {
          id: "profile-b",
          name: "Profile B",
          color: "#bbb",
          lastActiveWorkspaceId: "ws-b1",
          lastActiveSessionId: "ws-b1:shell",
        },
      ],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-b1",
          name: "B1",
          kind: "terminal",
          profileId: "profile-b",
          cwd: "/tmp/b1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    const result = await fixture.runtime.createWindowSlot("profile-b");

    const slot = fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === result.id)!;
    expect(slot.activeWorkspaceId).toBe("ws-b1");
    expect(slot.activeSessionId).toBe("ws-b1:shell");
  });
});

describe("profile view-state persistence — workspace deletion cleanup", () => {
  test("clears profile lastActive ids when the referenced workspace is deleted", async () => {
    const initialState = {
      activeProjectId: "ws-a1",
      profiles: [
        {
          id: "profile-a",
          name: "Profile A",
          color: "#aaa",
          lastActiveWorkspaceId: "ws-a2",
          lastActiveSessionId: "ws-a2:shell",
        },
      ],
      projects: [
        {
          id: "ws-a1",
          name: "A1",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a1",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
        {
          id: "ws-a2",
          name: "A2",
          kind: "terminal",
          profileId: "profile-a",
          cwd: "/tmp/a2",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "" }],
        },
      ],
      windowSlots: [
        {
          id: "win-1",
          profileId: "profile-a",
          activeWorkspaceId: "ws-a1",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
    const fixture = await createFixture({ initialState });
    fixtures.push(fixture);

    await fixture.runtime.deleteWorkspace("ws-a2", {}, "win-1");

    const state = fixture.store.getState();
    const profileA = state.profiles.find((p) => p.id === "profile-a");
    expect(profileA?.lastActiveWorkspaceId).toBeUndefined();
    expect(profileA?.lastActiveSessionId).toBeUndefined();
  });
});
