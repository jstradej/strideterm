const key = "strideterm:dashboard";
export const dashboardDefaults = {
  startup: false,
  running: true,
  review: true,
  usage: true,
  workspaces: true,
};

export function readDashboardPreferences(): typeof dashboardDefaults {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (saved && typeof saved === "object") {
      const result = { ...dashboardDefaults };
      for (const [field, value] of Object.entries(saved)) {
        if (Object.hasOwn(result, field) && typeof value === "boolean") result[field as keyof typeof result] = value;
      }
      return result;
    }
  } catch {
    // The dashboard is still usable in a WebView without persistent storage.
  }
  return { ...dashboardDefaults };
}

export function saveDashboardPreferences(value: typeof dashboardDefaults): void {
  localStorage.setItem(key, JSON.stringify(value));
}
