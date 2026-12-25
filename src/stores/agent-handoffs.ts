import { defineStore } from "pinia";
import { reactive } from "vue";
import type { StartAgentHandoffInput } from "../../electron/shared/agent-handoff.js";
import type { OperationFinished } from "../../electron/shared/operation-events.js";

export interface AgentHandoffRun {
  operationId: string;
  /** As sent. `mode` turns to `snapshot` once the user chose not to wait. */
  input: StartAgentHandoffInput;
}

/**
 * Handoffs this client started. A running operation in the payload names no tab, so the tab, the target and the outcome
 * are remembered here: the dialog may be closed while a handoff runs.
 */
export const useAgentHandoffStore = defineStore("agent-handoffs", () => {
  const runs = reactive<Record<string, AgentHandoffRun>>({});
  const finished = reactive<Record<string, OperationFinished>>({});

  return { runs, finished };
});
