/** Low-priority agent events go to Activity without a popup or a push. */
const activity = new Map([
  [
    "hook:Notification:quota_auto_resume_fired",
    { title: "Claude resumed", message: "Claude resumed after the usage limit reset." },
  ],
  [
    "hook:Notification:agent_completed",
    { title: "Background agent finished", message: "Check the terminal for the agent’s result." },
  ],
  ["hook:TaskCreated", { title: "Claude task created", message: "Claude added a task to its task list." }],
  ["hook:TaskCompleted", { title: "Claude task completed", message: "Claude marked a task as complete." }],
  ["hook:TeammateIdle", { title: "Claude teammate idle", message: "A teammate is waiting for its next assignment." }],
]);

export function hookActivity(detail?: string) {
  return activity.get(detail || "");
}
