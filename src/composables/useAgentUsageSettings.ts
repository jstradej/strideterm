import { computed, type ComputedRef } from "vue";
import { DEFAULT_AGENT_USAGE_SETTINGS, type AgentUsageSettings } from "../../electron/shared/agent-usage.js";
import { useAppStore } from "../stores/app.js";

export function useAgentUsageSettings(): ComputedRef<AgentUsageSettings> {
  const appStore = useAppStore();
  return computed(() => ({
    ...DEFAULT_AGENT_USAGE_SETTINGS,
    ...appStore.payload?.appState?.settings?.agentUsage,
  }));
}
