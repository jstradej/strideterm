/**
 * Shared set-up for the `SidebarPanel*.test.ts` files: the top-level hook and the shared helpers.
 */
import { beforeEach } from "vitest";
import { useNotificationStore } from "../../src/stores/notifications.js";
import type { StatePayload } from "../../electron/shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyApi = any;

/** Call once at the top level of every test file of this suite. */
export function registerSidebarPanelHooks(): void {
  beforeEach(() => window.localStorage.removeItem("strideterm-notifications-v2"));
}

export function addWorkspaceRequests(workspaceId: string, count: number) {
  const notifications = useNotificationStore();
  for (let i = 0; i < count; i++) {
    notifications.add({ workspaceId, viewId: `${workspaceId}:agent-${i}`, kind: "question", title: "Which target?" });
  }
}

export const BASE_WORKSPACES = [
  { id: "ws-A", name: "Alpha", cwd: "/a", panels: [], icon: "A", color: "#fff", profileId: "default" },
  { id: "ws-B", name: "Beta", cwd: "/b", panels: [], icon: "B", color: "#fff", profileId: "default" },
  { id: "ws-C", name: "Gamma", cwd: "/c", panels: [], icon: "C", color: "#fff", profileId: "default" },
  { id: "ws-D", name: "Delta", cwd: "/d", panels: [], icon: "D", color: "#fff", profileId: "default" },
];

export function makePayload(appStateOverrides: AnyApi = {}): StatePayload {
  return {
    appState: {
      workspaces: BASE_WORKSPACES,
      activeWorkspaceId: "ws-A",
      activeProfileId: "default",
      profiles: [{ id: "default", name: "Default" }],
      workspaceGrid: null,
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "ws-A" }],
      ...appStateOverrides,
    },
  } as AnyApi;
}
