import { reactive } from "vue";

export const DEFAULT_DASHBOARD_PREFERENCES = {
  startup: false,
  review: true,
  running: true,
  unmerged: true,
  usage: true,
  /** Shown as "Continue"; the key predates the name. */
  workspaces: true,
} as const;

export type DashboardPreferences = Record<keyof typeof DEFAULT_DASHBOARD_PREFERENCES, boolean>;

const STORAGE_KEY = "strideterm:dashboard";

function readPreferences(): DashboardPreferences {
  const result: DashboardPreferences = { ...DEFAULT_DASHBOARD_PREFERENCES };
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return result;
    for (const [key, value] of Object.entries(saved)) {
      if (Object.hasOwn(result, key) && typeof value === "boolean") result[key as keyof DashboardPreferences] = value;
    }
  } catch {
    // The dashboard is still usable in a WebView without persistent storage.
  }
  return result;
}

export const dashboardPreferences = reactive<DashboardPreferences>(readPreferences());

export function saveDashboardPreferences(patch: Partial<DashboardPreferences>): void {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...dashboardPreferences, ...patch }));
  Object.assign(dashboardPreferences, patch);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    Object.assign(dashboardPreferences, readPreferences());
  });
}
