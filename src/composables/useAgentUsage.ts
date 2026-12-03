import { computed, inject, onMounted, onUnmounted, ref, watch } from "vue";
import { apiKey } from "../types/keys.js";
import { useAppStore } from "../stores/app.js";
import { useAgentUsageSettings } from "./useAgentUsageSettings.js";
import type { AgentUsage } from "../../electron/shared/agent-usage.js";

/** `refreshError` marks a reading kept after a refresh failed; its `checkedAt` stays the time of that reading. */
export type ShownAgentUsage = AgentUsage & { refreshError?: string };

let refreshMs = 5 * 60_000;
const entries = ref<ShownAgentUsage[]>([]);
const loading = ref(false);
const error = ref("");
const accountCheckedAt = computed(() =>
  entries.value.reduce<number | null>((latest, entry) => {
    if (entry.provider === "gemini") return latest;
    return latest === null || entry.checkedAt > latest ? entry.checkedAt : latest;
  }, null),
);

let interval: ReturnType<typeof setInterval> | undefined;
let resetTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | undefined;
let generation = 0;
let currentSession: string | undefined;
type RefreshUsage = (_force?: boolean) => Promise<void>;
let activeRefresh: RefreshUsage | undefined;
const refreshers = new Set<RefreshUsage>();

function onVisibilityChange(): void {
  if (document.visibilityState === "visible") void activeRefresh?.(false);
}

function clearTimers(): void {
  if (interval) clearInterval(interval);
  if (resetTimer) clearTimeout(resetTimer);
  interval = undefined;
  resetTimer = undefined;
}

function currentWindows(snapshot: ShownAgentUsage[]): ShownAgentUsage[] {
  const now = Date.now();
  const current = (windows: AgentUsage["windows"]) =>
    windows.filter((window) => window.resetsAt === undefined || window.resetsAt > now);
  return snapshot.map(({ refreshError, ...entry }) => {
    const windows = current(entry.windows);
    // Once every kept window has reset, the old reading says nothing about now.
    if (refreshError && !windows.length) return { ...entry, windows, unavailable: refreshError };
    return {
      ...entry,
      ...(refreshError ? { refreshError } : {}),
      windows,
      ...(entry.otherAccounts
        ? {
            otherAccounts: entry.otherAccounts.map((account) =>
              account.status === "separate-login" && account.windows
                ? { ...account, windows: current(account.windows) }
                : account,
            ),
          }
        : {}),
    };
  });
}

/** Claude and Codex keep their last good reading, marked with why the refresh failed, instead of going blank. */
function keepLastReading(previous: ShownAgentUsage[], next: AgentUsage[], fallbackError: string): ShownAgentUsage[] {
  return next.map((entry) => {
    if (entry.provider === "gemini" || entry.windows.length) return entry;
    const last = previous.find((item) => item.provider === entry.provider && item.windows.length);
    if (!last) return entry;
    const { unavailable, otherAccounts } = entry;
    return {
      ...last,
      ...(otherAccounts ? { otherAccounts } : {}),
      refreshError: unavailable ?? fallbackError,
    };
  });
}

function scheduleReset(snapshot: AgentUsage[]): void {
  if (resetTimer) clearTimeout(resetTimer);
  resetTimer = undefined;
  const liveWindows = snapshot.flatMap((entry) => [
    ...entry.windows,
    ...(entry.otherAccounts ?? []).flatMap((account) =>
      account.status === "separate-login" ? (account.windows ?? []) : [],
    ),
  ]);
  const untilReset = Math.min(...liveWindows.map((window) => window.resetsAt ?? Infinity)) - Date.now();
  if (Number.isFinite(untilReset) && untilReset > 0 && untilReset < refreshMs) {
    resetTimer = setTimeout(() => void activeRefresh?.(false), untilReset + 1);
  }
}

function armInterval(): void {
  if (interval) clearInterval(interval);
  interval = undefined;
  if (refreshers.size === 0) return;
  interval = setInterval(() => void activeRefresh?.(false), refreshMs);
  scheduleReset(entries.value);
}

export function useAgentUsage() {
  const appStore = useAppStore();
  const usageSettings = useAgentUsageSettings();
  const transport = inject(apiKey, null);
  const sessionId = () => appStore.activeSessionId || undefined;

  const refresh = async (force = true): Promise<void> => {
    if (refreshers.size === 0 || document.visibilityState === "hidden") return;
    if (!usageSettings.value.enabled) return;
    const requestedSession = sessionId();
    if (inFlight && requestedSession === currentSession) return inFlight;
    const requestGeneration = ++generation;
    currentSession = requestedSession;
    entries.value = currentWindows(entries.value);
    const api = transport ?? appStore.getApi();
    const readUsage = api?.readAgentUsage;
    if (typeof readUsage !== "function") {
      entries.value = [];
      error.value = "Provider usage is unavailable in this client.";
      return;
    }
    const readUsageBound = readUsage.bind(api);
    loading.value = true;
    error.value = "";
    const request = (async () => {
      try {
        const result = force ? await readUsageBound(requestedSession, true) : await readUsageBound(requestedSession);
        if (requestGeneration !== generation) return;
        entries.value = currentWindows(keepLastReading(entries.value, result, "The CLI returned no usage."));
        scheduleReset(entries.value);
      } catch (cause) {
        if (requestGeneration !== generation) return;
        error.value =
          cause instanceof Error ? `Could not read provider usage: ${cause.message}` : "Could not read provider usage.";
        const refreshError = error.value;
        entries.value = currentWindows(
          entries.value
            .filter((entry) => entry.provider !== "gemini" && entry.windows.length)
            .map((entry) => ({ ...entry, refreshError })),
        ).filter((entry) => entry.refreshError);
        scheduleReset(entries.value);
      }
    })();
    inFlight = request;
    try {
      await request;
    } finally {
      if (requestGeneration === generation) {
        loading.value = false;
        inFlight = undefined;
      }
    }
  };
  const stopSessionWatch = watch(
    () => appStore.activeSessionId,
    (next) => {
      const selectedSession = next || undefined;
      if (selectedSession === currentSession) return;
      generation++;
      inFlight = undefined;
      loading.value = false;
      entries.value = entries.value.filter((entry) => entry.provider !== "gemini");
      error.value = "";
      currentSession = selectedSession;
      if (refreshers.size && document.visibilityState !== "hidden") void refresh(false);
    },
    { flush: "sync" },
  );
  // Separate sources: every state broadcast rebuilds the settings object, and only a real change may re-arm the timer.
  const stopSettingsWatch = watch(
    [() => usageSettings.value.enabled, () => usageSettings.value.intervalMinutes],
    ([enabled, minutes], [wasEnabled]) => {
      refreshMs = minutes * 60_000;
      if (refreshers.size === 0) return;
      if (!enabled) {
        generation++;
        inFlight = undefined;
        loading.value = false;
        entries.value = [];
        error.value = "";
        clearTimers();
        return;
      }
      armInterval();
      if (!wasEnabled) void activeRefresh?.(false);
    },
  );
  onMounted(() => {
    refreshers.add(refresh);
    activeRefresh = refresh;
    if (refreshers.size === 1) {
      currentSession = sessionId();
      refreshMs = usageSettings.value.intervalMinutes * 60_000;
      if (usageSettings.value.enabled) armInterval();
      document.addEventListener("visibilitychange", onVisibilityChange);
      void refresh(false);
    }
  });
  onUnmounted(() => {
    stopSessionWatch();
    stopSettingsWatch();
    refreshers.delete(refresh);
    activeRefresh = Array.from(refreshers).at(-1);
    if (refreshers.size === 0) {
      generation++;
      inFlight = undefined;
      loading.value = false;
      entries.value = [];
      error.value = "";
      clearTimers();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  });

  async function refreshAfterAccountChange(): Promise<void> {
    // The request started before the picker completed can contain the old list of accounts.
    if (inFlight) await inFlight;
    await refresh();
  }
  return { entries, loading, error, accountCheckedAt, refresh, refreshAfterAccountChange };
}
