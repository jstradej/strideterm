import { reactive } from "vue";

export const DEFAULT_SIDEBAR_PREFERENCES = {
  runningAgents: true,
  devServers: true,
  inSplit: true,
  workspaceShortcuts: true,
  jiraInbox: true,
  availablePlugins: true,
} as const;

export type SidebarPreferences = Record<keyof typeof DEFAULT_SIDEBAR_PREFERENCES, boolean>;

const STORAGE_KEY = "strideterm:sidebarPreferences";

function readPreferences(): SidebarPreferences {
  const defaults: SidebarPreferences = { ...DEFAULT_SIDEBAR_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    for (const [key, value] of Object.entries(parsed)) {
      if (Object.hasOwn(defaults, key) && typeof value === "boolean") defaults[key as keyof SidebarPreferences] = value;
    }
  } catch {
    // Storage can be unavailable in private or embedded browser contexts.
  }
  return defaults;
}

export const sidebarPreferences = reactive<SidebarPreferences>(readPreferences());

export function saveSidebarPreferences(patch: Partial<SidebarPreferences>): void {
  const next = { ...sidebarPreferences, ...patch };
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  Object.assign(sidebarPreferences, patch);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    Object.assign(sidebarPreferences, readPreferences());
  });
}
