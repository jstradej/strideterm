import { computed, ref, watch } from "vue";
import { useAppStore } from "../../stores/app.js";

/** Recent tab keys in this window, excluding the current tab. Never persist titles or resume a conversation. */
export function useRecentTabs(navigatorOpen: () => boolean) {
  const store = useAppStore();
  const recent = ref<string[]>([]);
  const active = computed(() => {
    const ws = store.myActiveWorkspaceId;
    const view = store.activeViewId;
    return ws && view && store.activeWorkspace?.id === ws && store.workspaceTabs.some((tab) => tab.id === view)
      ? `tab:${ws}:${view}`
      : "";
  });

  // Alerts and sidebar rows await workspace activation, then immediately select a specific tab.
  // Ignore both the optimistic workspace and its restored tab until that continuation has run.
  const switching = ref(0);
  store.$onAction(({ name, after, onError }) => {
    if (name !== "activateWorkspaceInGrid" && name !== "activateWorkspace") return;
    switching.value++;
    const settle = () => {
      setTimeout(() => switching.value--, 0);
    };
    after(settle);
    onError(settle);
  });

  watch(
    [() => store.myActiveProfileId, () => (navigatorOpen() || switching.value ? "" : active.value)],
    ([profile, key], [lastProfile]) => {
      if (profile !== lastProfile) recent.value = [];
      if (key && key !== recent.value[0]) {
        recent.value = [key, ...recent.value.filter((other) => other !== key)].slice(0, 10);
      }
    },
    { immediate: true },
  );
  return computed(() => recent.value.filter((key) => key !== active.value));
}
