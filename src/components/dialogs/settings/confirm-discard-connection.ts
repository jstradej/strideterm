import { useAppStore } from "../../../stores/app.js";

/** Connection details are committed by their verified action, separately from preference autosave. */
export function confirmDiscardConnection(label: string): Promise<boolean> {
  return useAppStore().confirmInApp({
    title: `Discard changes to the ${label}?`,
    message: "The connection details you entered have not been saved.",
    confirmLabel: "Discard changes",
    cancelLabel: "Keep editing",
    danger: true,
  });
}
