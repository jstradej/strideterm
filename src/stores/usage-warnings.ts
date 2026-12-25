import { defineStore } from "pinia";
import { computed, watch } from "vue";
import type { UsageLimitWarning } from "../../electron/shared/usage-limit-warning.js";
import { MANAGED_WAIT_TEXT, limitAgents, limitHeadline, limitTimes } from "../lib/usage-warning-text.js";
import { useAppStore } from "./app.js";
import { useNotificationStore } from "./notifications.js";

export function usageWarningViewId(warningId: string): string {
  return `usage-limit:${warningId}`;
}

/**
 * The usage-limit warnings of the profile on screen (`payload.usageWarnings`). The banner reads `active`; each warning
 * is also one Notification Center entry, resolved when the runtime stops listing it. No toast: the banner is there.
 */
export const useUsageWarningsStore = defineStore("usage-warnings", () => {
  const app = useAppStore();
  const profileId = computed(() => app.myActiveProfileId ?? app.activeProfile?.id ?? "default");
  const active = computed<UsageLimitWarning[]>(() =>
    (app.payload?.usageWarnings?.active ?? []).filter((warning) => warning.profileId === profileId.value),
  );
  let started = false;
  // Entries this store closed itself. A warning that comes back reopens only these, never one the user acknowledged.
  const closedHere = new Set<string>();

  function add(warning: UsageLimitWarning): void {
    const notifications = useNotificationStore();
    const viewId = usageWarningViewId(warning.id);
    const workspaceId = warning.sessions[0]?.workspaceId || "";
    const workspace = app.payload?.appState?.workspaces?.find((item) => item.id === workspaceId);
    const body = [limitTimes(warning), limitAgents(warning), warning.sessions.length ? "" : MANAGED_WAIT_TEXT]
      .filter(Boolean)
      .join(". ")
      .replace(/\.\./gu, ".");
    const { inserted } = notifications.addAlertEvent({
      title: limitHeadline(warning),
      body,
      kind: "warning",
      tier: 1,
      urgency: "normal",
      workspaceId,
      workspaceName: workspace?.name || "strIDEterm",
      tabName: "Usage limit",
      viewId,
      category: "usage-limit",
      meta: { profileId: warning.profileId, warningId: warning.id },
      sourceAlertId: viewId,
      occurredAt: warning.since,
    });
    if (!inserted && closedHere.delete(warning.id)) {
      const session = notifications.sessions.find((item) => item.viewId === viewId);
      if (session) notifications.setState(session.id, "waiting");
    }
  }

  function reconcile(): void {
    if (!app.payload) return;
    const notifications = useNotificationStore();
    for (const warning of active.value) add(warning);
    for (const session of notifications.sessions) {
      if (session.category !== "usage-limit" || session.state === "resolved") continue;
      if (session.meta?.profileId !== profileId.value) continue;
      const warningId = String(session.meta?.warningId || "");
      if (active.value.some((warning) => warning.id === warningId)) continue;
      closedHere.add(warningId);
      notifications.setState(session.id, "resolved");
    }
  }

  function start(): void {
    if (started) return;
    started = true;
    watch(() => [active.value.map((warning) => warning.id).join(), profileId.value, Boolean(app.payload)], reconcile, {
      immediate: true,
    });
  }

  return { active, start, reconcile };
});
