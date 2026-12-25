import { computed, onMounted, onUnmounted, shallowRef, watch } from "vue";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";
import { userFacingMessage } from "../lib/error-message.js";
import { rlog } from "../lib/renderer-log.js";
import type { UnmergedWorktreesResult } from "../../electron/shared/unmerged-worktrees.js";

const REFRESH_MS = 60_000;
const PENDING_RETRY_MS = 3_000;

interface Reading {
  profileId: string;
  result: UnmergedWorktreesResult | null;
  failed: boolean;
  /** An older paired host has no such method or route. */
  unavailable: boolean;
}

// Kept across mounts, so coming back to the dashboard shows the last answer at once.
const reading = shallowRef<Reading>({ profileId: "", result: null, failed: false, unavailable: false });

export function useUnmergedWorktrees(enabled: () => boolean = () => true) {
  const store = useAppStore();
  const profileId = () => String(store.myActiveProfileId || "default");
  const busy = shallowRef(false);
  let inFlight = "";
  let interval: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  async function refresh(manual = false): Promise<void> {
    const profile = profileId();
    if (disposed || !enabled() || inFlight === profile) return;
    if (!manual && document.visibilityState === "hidden") return;
    // Asking an older host again would only repeat its "not found" banner.
    if (reading.value.profileId === profile && reading.value.unavailable) return;
    clearTimeout(retry);
    if (reading.value.profileId !== profile)
      reading.value = { profileId: profile, result: null, failed: false, unavailable: false };
    const api = store.getApi() as { gitUnmergedWorktrees?: () => Promise<UnmergedWorktreesResult> } | null;
    if (typeof api?.gitUnmergedWorktrees !== "function") {
      reading.value = { ...reading.value, unavailable: true, failed: false };
      return;
    }
    inFlight = profile;
    busy.value = true;
    try {
      const result = await api.gitUnmergedWorktrees();
      // An answer for a profile the window has left says nothing about this one.
      if (profile !== profileId()) return;
      reading.value = { profileId: profile, result, failed: false, unavailable: false };
      if (result.pending && !disposed) retry = setTimeout(() => void refresh(), PENDING_RETRY_MS);
    } catch (error) {
      if (profile !== profileId()) return;
      if ((error as { statusCode?: number } | null)?.statusCode === 404) {
        reading.value = { ...reading.value, unavailable: true, failed: false };
        return;
      }
      reading.value = { ...reading.value, failed: true };
      if (manual) useNotificationStore().showError("Could not check worktrees", error);
      else rlog("warn", "dashboard: unmerged worktree check failed", { error: userFacingMessage(error, "") });
    } finally {
      if (inFlight === profile) {
        inFlight = "";
        busy.value = false;
      }
    }
  }

  const onVisibility = () => {
    if (document.visibilityState === "visible") void refresh();
  };
  onMounted(() => {
    void refresh();
    interval = setInterval(() => void refresh(), REFRESH_MS);
    document.addEventListener("visibilitychange", onVisibility);
  });
  onUnmounted(() => {
    disposed = true;
    clearInterval(interval);
    clearTimeout(retry);
    document.removeEventListener("visibilitychange", onVisibility);
  });
  watch([profileId, enabled], () => void refresh());

  const current = computed(() => (reading.value.profileId === profileId() ? reading.value : null));
  return {
    result: computed(() => current.value?.result ?? null),
    failed: computed(() => current.value?.failed ?? false),
    unavailable: computed(() => current.value?.unavailable ?? false),
    busy,
    refresh,
  };
}
