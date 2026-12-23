import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DefineComponent } from "vue";
import { useAppStore } from "../../stores/app.js";
import SessionNavigator from "./SessionNavigator.vue";

describe("SessionNavigator", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("focuses search when opened and closes on Escape", async () => {
    const Navigator = SessionNavigator as DefineComponent<{ open: boolean }>;
    const wrapper = mount(Navigator, { props: { open: false }, attachTo: document.body });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await wrapper.setProps({ open: true });
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(wrapper.get("input").element);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });

  it("finds and activates a tab in another active-profile workspace, including branch and provider text", async () => {
    const store = useAppStore();
    store.payload = {
      appState: {
        profiles: [{ id: "profile-a", name: "A" }],
        windowSlots: [{ id: "window-1", profileId: "profile-a", activeWorkspaceId: "here" }],
        workspaces: [
          { id: "here", name: "Here", profileId: "profile-a", kind: "terminal", cwd: "/here", panels: [] },
          {
            id: "there",
            name: "There",
            profileId: "profile-a",
            kind: "terminal",
            cwd: "/repo",
            lastWorkedAt: "2026-12-22T12:00:00.000Z",
            panels: [{ id: "agent-tab", title: "Review worker", command: "codex", launch: { command: "codex" } }],
          },
          {
            id: "outside",
            name: "Outside",
            profileId: "profile-b",
            kind: "terminal",
            cwd: "/secret",
            panels: [{ id: "secret-tab", title: "Private", command: "claude" }],
          },
        ],
      },
      workspace: null,
      attention: {
        sessions: { "there:agent-tab": { programStatus: "question", lastActivity: "2026-12-23T09:00:00.000Z" } },
        alerts: [],
      },
      git: { workspaces: { there: { branch: "feature/azure-provider" } } },
    } as unknown as NonNullable<typeof store.payload>;
    const activateWorkspace = vi.spyOn(store, "activateWorkspaceInGrid").mockResolvedValue();
    const activateView = vi.spyOn(store, "activateView").mockResolvedValue();
    const Navigator = SessionNavigator as DefineComponent<{ open: boolean }>;
    const wrapper = mount(Navigator, { props: { open: true } });
    await wrapper.get("input").setValue("azure-provider");
    const result = wrapper.findAll('[role="option"]').find((entry) => entry.text().includes("Review worker"));
    expect(result).toBeDefined();
    expect(result!.text()).toContain("There");
    expect(result!.text()).toContain("codex");
    expect(result!.text()).toContain("question");
    expect(wrapper.text()).not.toContain("Outside");
    await wrapper.get("input").trigger("keydown", { key: "ArrowDown" });
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    await wrapper.vm.$nextTick();
    expect(activateWorkspace).toHaveBeenCalledWith("there");
    expect(activateView).toHaveBeenCalledWith("there:agent-tab");
    await wrapper.get("input").setValue("codex");
    expect(wrapper.text()).toContain("Review worker");
    wrapper.unmount();
  });
});
