import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import WorkspaceHero from "./WorkspaceHero.vue";
import { useAppStore } from "../../stores/app.js";
import { apiKey } from "../../types/keys.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

function buildPayload(id = "ws-a"): StatePayload {
  const ws = {
    id,
    name: "Alpha",
    kind: "terminal",
    color: "#4CAF50",
    cwd: "/home/user/projects/alpha",
    panels: [{ id: "main", command: "" }],
  };
  return {
    appState: {
      activeWorkspaceId: id,
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: [id] }],
      workspaces: [ws],
    },
    workspace: { workspace: ws, project: null, sessions: [] },
    git: { workspaces: {} },
  } as unknown as StatePayload;
}

function mountHero() {
  return mount(WorkspaceHero, {
    global: {
      stubs: {
        WorkspaceLayoutChip: true,
        NotificationBell: true,
      },
    },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("WorkspaceHero Git summary", () => {
  it("watches only the remote terminal's workspace, even before its first summary arrives", async () => {
    const store = useAppStore();
    const gitInterest = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "getApi").mockReturnValue({ gitInterest } as never);
    store.payload = buildPayload();
    const wrapper = mountHero();
    expect(gitInterest).not.toHaveBeenCalled();
    store.isRemoteTransport = true;
    await flushPromises();
    expect(gitInterest).toHaveBeenCalledTimes(1);
    const { viewId } = gitInterest.mock.calls[0][0];
    expect(gitInterest.mock.calls[0][0]).toMatchObject({
      workspaceId: "ws-a",
      scope: "summary",
      active: true,
      rootPath: "",
      generation: 1,
    });

    store.payload = buildPayload();
    await flushPromises();
    expect(gitInterest).toHaveBeenCalledTimes(1);
    store.payload = buildPayload("ws-b");
    await flushPromises();
    wrapper.unmount();
    expect(
      gitInterest.mock.calls.map(([call]) => [call.viewId, call.workspaceId, call.active, call.generation]),
    ).toEqual([
      [viewId, "ws-a", true, 1],
      [viewId, "ws-a", false, 2],
      [viewId, "ws-b", true, 3],
      [viewId, "ws-b", false, 4],
    ]);
  });
});

/**
 * Category B (code-review batch, 2026-07): copyPath used
 * `navigator.clipboard.writeText(cwd).then(...)` with no `.catch()` — a
 * failed copy (non-secure context, remote web client) was invisible.
 */
describe("WorkspaceHero — copyPath feedback", () => {
  it("shows 'Copied!' after a successful copy", async () => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const wrapper = mountHero();

    const pathEl = wrapper.find(".workspace-meta__path--copyable");
    expect(pathEl.exists()).toBe(true);
    await pathEl.trigger("click");
    await flushPromises();

    expect(pathEl.text()).toBe("Copied!");
  });

  it("shows a 'Copy failed' message instead of silently doing nothing when the clipboard write rejects", async () => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const appStore = useAppStore();
    appStore.payload = buildPayload();
    const wrapper = mountHero();

    const pathEl = wrapper.find(".workspace-meta__path--copyable");
    const before = pathEl.text();
    expect(before).toContain("alpha");

    await pathEl.trigger("click");
    await flushPromises();

    expect(pathEl.text()).toBe("Copy failed");
  });
});

describe("WorkspaceHero — remote reconnect countdown", () => {
  it("leaves native WebView connection feedback to the host's fixed status strip", async () => {
    const appStore = useAppStore();
    appStore.remoteConnectionIssue = "The connection closed. Reconnecting in 10s...";
    window.StridetermHost = { postMessage: vi.fn() };
    const wrapper = mount(WorkspaceHero, {
      global: {
        provide: { [apiKey as symbol]: { isRemote: true } },
        stubs: { WorkspaceLayoutChip: true, NotificationBell: true },
      },
    });

    expect(wrapper.find(".workspace-remote-alert").exists()).toBe(false);
    wrapper.unmount();
    delete window.StridetermHost;
  });

  it("counts down from the transport deadline instead of leaving the original delay stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T12:00:00Z"));
    const appStore = useAppStore();
    appStore.remoteConnectionIssue = "The connection closed. Reconnecting in 10s...";
    appStore.remoteReconnectAt = Date.now() + 10_000;
    const wrapper = mount(WorkspaceHero, {
      global: {
        provide: { [apiKey as symbol]: { isRemote: true } },
        stubs: { WorkspaceLayoutChip: true, NotificationBell: true },
      },
    });

    expect(wrapper.get(".workspace-remote-alert__message").text()).toContain("Reconnecting in 10s...");
    vi.advanceTimersByTime(1_000);
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".workspace-remote-alert__message").text()).toContain("Reconnecting in 9s...");
    vi.advanceTimersByTime(1_000);
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".workspace-remote-alert__message").text()).toContain("Reconnecting in 8s...");
    vi.advanceTimersByTime(8_000);
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".workspace-remote-alert__message").text()).toContain("Reconnecting...");
    expect(vi.getTimerCount()).toBe(0);
    appStore.remoteReconnectAt = Date.now() + 20_000;
    appStore.remoteConnectionIssue = "The connection closed. Reconnecting in 20s...";
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".workspace-remote-alert__message").text()).toContain("Reconnecting in 20s...");
    appStore.clearRemoteConnectionIssue();
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".workspace-remote-alert__message").exists()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    wrapper.unmount();
    vi.useRealTimers();
  });

  it("shows a new connection issue after the previous message was dismissed", async () => {
    const appStore = useAppStore();
    appStore.remoteConnectionIssue = "The connection closed.";
    const wrapper = mount(WorkspaceHero, {
      global: {
        provide: { [apiKey as symbol]: { isRemote: true } },
        stubs: { WorkspaceLayoutChip: true, NotificationBell: true },
      },
    });

    await wrapper.get(".workspace-remote-alert__dismiss").trigger("click");
    expect(wrapper.find(".workspace-remote-alert").exists()).toBe(false);

    appStore.remoteConnectionIssue = "The server rejected the connection.";
    await wrapper.vm.$nextTick();

    expect(wrapper.get(".workspace-remote-alert__message").text()).toBe("The server rejected the connection.");
    wrapper.unmount();
  });
});

/**
 * The running-agent chip's placement is the whole point of F5: it sits as a
 * DIRECT child of `.workspace-meta`, next to the bell, and never inside
 * `.workspace-meta__stats` — because src/styles/mobile.css hides that stats
 * container below 768px / under 500px of height while `.workspace-meta` and
 * `.notification-bell` survive. That is what buys the chip remote/mobile
 * visibility with no new CSS exception, so mobile.css is left untouched.
 */
describe("WorkspaceHero — running-agent chip placement", () => {
  /**
   * The chip counts SUPERVISED agents only (V3 review, Fáze 1), so the hero
   * needs a task workspace to make it appear. `kind` still varies the hero
   * BRANCH the chip has to survive; the running task lives beside it.
   */
  function payloadWithRunningAgent(kind: string): StatePayload {
    const ws = {
      id: "ws-a",
      name: "Alpha",
      kind,
      color: "#4CAF50",
      cwd: "/home/user/projects/alpha",
      profileId: "default",
      panels: [{ id: "claude", title: "Claude", command: "" }],
    };
    const task = {
      id: "ws-task",
      name: "Task One",
      kind: "task",
      color: "#4CAF50",
      cwd: "/home/user/projects/alpha-task",
      profileId: "default",
      panels: [
        { id: "worker", title: "Worker Claude", command: "" },
        { id: "judge", title: "Judge Codex", command: "" },
      ],
      task: {
        taskId: "t-1",
        state: "running",
        workerPanelId: "worker",
        judgePanelId: "judge",
        startedAt: Date.now() - 60_000,
        totalPausedMs: 0,
        pausedAt: null,
        finishedAt: null,
      },
    };
    return {
      appState: {
        activeWorkspaceId: "ws-a",
        activeProfileId: "default",
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-a", "ws-task"] }],
        workspaces: [ws, task],
        windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-a" }],
        settings: {},
      },
      workspace: { workspace: ws, project: null, sessions: [] },
      git: { workspaces: {} },
      taskRunner: { "ws-task": { state: "running" } },
      attention: { sessions: {}, alerts: [] },
    } as unknown as StatePayload;
  }

  function mountHeroWithChip() {
    return mount(WorkspaceHero, {
      global: { stubs: { WorkspaceLayoutChip: true, NotificationBell: true } },
      attachTo: document.body,
    });
  }

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  for (const kind of ["terminal", "azure", "github", "gitlab"]) {
    it(`renders the chip in the ${kind} hero branch, outside workspace-meta__stats`, () => {
      const appStore = useAppStore();
      appStore.payload = payloadWithRunningAgent(kind);
      const wrapper = mountHeroWithChip();

      const chip = wrapper.get('[data-role="agent-run-chip"]');
      const el = chip.element as HTMLElement;
      expect(el.parentElement?.classList.contains("workspace-meta")).toBe(true);
      expect(el.closest(".workspace-meta__stats")).toBeNull();
      wrapper.unmount();
    });
  }

  it.each([
    ["azure", "Azure", "pull request"],
    ["github", "GitHub", "pull request"],
    ["gitlab", "GitLab", "merge request"],
  ])("the %s hero names its provider and what it calls a change request", (kind, shortLabel, noun) => {
    const appStore = useAppStore();
    appStore.payload = payloadWithRunningAgent(kind);
    const wrapper = mountHeroWithChip();

    const chip = wrapper.findAll(".workspace-meta__stats .workspace-chip").find((c) => c.text().includes("inbox"));
    expect(chip?.text()).toContain(shortLabel);
    expect(chip?.attributes("title")).toContain(noun);
    wrapper.unmount();
  });

  it("survives the compact/mobile rule that hides workspace-meta__stats", () => {
    const appStore = useAppStore();
    appStore.payload = payloadWithRunningAgent("terminal");
    const wrapper = mountHeroWithChip();

    // Apply exactly the declaration src/styles/mobile.css applies below 768px
    // (jsdom does not evaluate the media query itself).
    const style = document.createElement("style");
    style.textContent = ".workspace-meta__stats { display: none; }";
    document.head.appendChild(style);

    const stats = wrapper.get(".workspace-meta__stats").element as HTMLElement;
    const chip = wrapper.get('[data-role="agent-run-chip"]').element as HTMLElement;
    expect(window.getComputedStyle(stats).display).toBe("none");
    expect(chip.closest(".workspace-meta__stats")).toBeNull();
    expect(window.getComputedStyle(chip).display).not.toBe("none");

    style.remove();
    wrapper.unmount();
  });

  it("is absent when nothing is running", () => {
    const appStore = useAppStore();
    const payload = payloadWithRunningAgent("terminal") as unknown as Record<string, unknown>;
    payload.taskRunner = { "ws-task": { state: "paused" } };
    appStore.payload = payload as unknown as StatePayload;

    const wrapper = mountHeroWithChip();
    expect(wrapper.find('[data-role="agent-run-chip"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("WorkspaceHero attention chip", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).strideterm = { startupFlags: { windowId: "win-test" } };
  });

  it("reveals the highest priority request from this workspace", async () => {
    const { useNotificationStore } = await import("../../stores/notifications.js");
    const appStore = useAppStore();
    const payload = buildPayload() as unknown as Record<string, unknown>;
    payload.attention = {
      byWorkspace: { "ws-a": { count: 1, alerts: [{ title: "Claude Code", kind: "done" }] } },
    };
    appStore.payload = payload as unknown as StatePayload;
    const notifications = useNotificationStore();
    notifications.add({ title: "Which path?", workspaceId: "ws-a", viewId: "ws-a:one", kind: "question" });
    const requestId = notifications.sessions[0].id;
    notifications.add({ title: "Waiting", workspaceId: "ws-a", viewId: "ws-a:two", kind: "waiting" });
    notifications.add({ title: "Other question", workspaceId: "ws-b", viewId: "ws-b:one", kind: "question" });
    const openSpy = vi.spyOn(notifications, "openPanelOnSession");

    const wrapper = mount(WorkspaceHero, {
      global: { stubs: { WorkspaceLayoutChip: true, NotificationBell: true } },
    });
    const chip = wrapper.get('[data-role="workspace-attention-chip"]');
    expect(chip.element.tagName).toBe("BUTTON");
    expect(chip.attributes("title")).toContain("Alpha");
    expect(chip.text()).toContain("2");

    await chip.trigger("click");
    expect(openSpy).toHaveBeenCalledWith(requestId);
    wrapper.unmount();
  });
});
