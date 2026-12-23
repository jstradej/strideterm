import { it, expect, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { mount, flushPromises } from "@vue/test-utils";
import { useAppStore } from "../../stores/app.js";
import SidebarDevServers from "./SidebarDevServers.vue";
it("names the terminal, opens HTTPS in its workspace, and never opens collisions or another profile", async () => {
  setActivePinia(createPinia());
  const app = useAppStore();
  app.payload = {
    appState: {
      workspaces: [
        { id: "ws", name: "Site", profileId: "default" },
        { id: "foreign", name: "Hidden", profileId: "other" },
      ],
      profiles: [{ id: "default" }],
    },
  } as never;
  const endpoint = {
    workspaceId: "ws",
    sessionId: "ws:id",
    port: 5173,
    scheme: "https",
    host: "localhost",
    title: "Vite",
    conflict: false,
  };
  vi.spyOn(app, "getApi").mockReturnValue({
    listLocalDevServers: async () => [
      endpoint,
      { ...endpoint, workspaceId: "foreign" },
      { ...endpoint, port: 3000, conflict: true },
    ],
  } as never);
  const activate = vi.spyOn(app, "activateWorkspace").mockResolvedValue(undefined);
  const open = vi.spyOn(app, "quickAddTemplateTab").mockResolvedValue(undefined);
  const wrapper = mount(SidebarDevServers);
  await flushPromises();
  expect(wrapper.text()).toContain("Site · Vite");
  expect(wrapper.text()).not.toContain("Hidden");
  expect(wrapper.text()).toContain(":3000 in use");
  expect(wrapper.findAll("button")).toHaveLength(1);
  await wrapper.get("button").trigger("click");
  expect(activate).toHaveBeenCalledWith("ws");
  expect(open).toHaveBeenCalledWith("https://localhost:5173", ":5173", "", { workspaceId: "ws" });
  wrapper.unmount();
});
