import { readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  TASK_FILE,
  TODO_FILE,
  JUDGE_TODO_FILE,
  WORK_LOCK_FILE,
  promptFileFor,
  HANDOFF_FILE,
  taskDir,
  taskDirRel,
  fenceUserInput,
} from "./agent-task-utils.js";
import { waitForFile } from "./agent-task-files.js";
import { log, isTaskWorkspace, sessionIdFor } from "./agent-task-runner-support.js";
import type { RuntimeTaskState, TaskWorkspaceState } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

/**
 * Perform a shower: ask worker to write handoff summary, restart session
 * with fresh context seeded from the handoff file.
 *
 * Inspired by codex-runner's shower mode — prevents context degradation
 * in long-running agent sessions.
 *
 * Flow:
 *  1. Write handoff request to file
 *  2. Inject short directive: "write handoff summary"
 *  3. Wait for handoff file (with timeout)
 *  4. Kill worker session, restart fresh
 *  5. Inject resume prompt with handoff context + last judge instructions
 */
export async function _performShower(this: AgentTaskRunner, workspace: TaskWorkspaceState): Promise<boolean> {
  const operation = this._captureTaskOperation(workspace, "worker-shower", { round: true });
  const initialWorkspace = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!initialWorkspace) return false;
  let task = initialWorkspace.task;
  const workspaceId = initialWorkspace.id;
  const workerSessionId = sessionIdFor(initialWorkspace, "worker");
  const dir = taskDir(initialWorkspace.cwd, task.taskId);
  const relDir = taskDirRel(task.taskId);

  log.info("shower mode: starting worker context refresh", {
    workspaceId,
    round: task.currentRound,
    lastShower: task.lastShowerRound || 0,
  });

  // Step 1: Write handoff request instructions to file
  const handoffRequestPath = path.join(dir, "SHOWER_REQUEST.md");
  const handoffPath = path.join(dir, HANDOFF_FILE);
  const handoffRequest = `# Handoff Request

Write a concise handoff summary to \`${relDir}/${HANDOFF_FILE}\` now.

Include:
1. What you have accomplished so far
2. What remains to be done (reference ${relDir}/TODO.md)
3. Key decisions or context a fresh session would need
4. Any blockers or issues encountered

Use \`cat > ${relDir}/${HANDOFF_FILE} <<'HANDOFF_EOF'\` to write the file.
After writing the file, stop and wait.

Do NOT continue working on the task — only write the handoff summary.`;

  try {
    await writeFile(handoffRequestPath, handoffRequest, "utf8");
  } catch (err: unknown) {
    log.error("shower mode: failed to write handoff request", { workspaceId, err: (err as Error)?.message });
    return false;
  }
  const afterRequestWrite = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!afterRequestWrite) return false;

  // Step 2: Inject short directive to worker.
  // Krok 11 — route through _injectPrompt so the directive uses the
  // per-provider injection strategy and the verified submit + retry (Krok 1),
  // instead of a raw write + fixed 200ms Enter that can drop the Enter.
  const directive = `Read ${relDir}/SHOWER_REQUEST.md and follow it now. Write the handoff summary to ${relDir}/${HANDOFF_FILE}. After the file is written, stop and wait.`;
  if (!(await this._injectPrompt(workerSessionId, directive, afterRequestWrite))) return false;
  if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;

  log.debug("shower mode: handoff directive sent, waiting for handoff file", { workspaceId });

  // Step 3: Wait for handoff file (poll with timeout)
  const injection = this._injectionAbortControllers.get(workerSessionId);
  const handoffWritten = await waitForFile(handoffPath, 120_000); // 2 min timeout
  const afterHandoffWait = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!afterHandoffWait || !injection || !this._isCurrentInjection(workerSessionId, injection)) {
    return false;
  }
  if (!handoffWritten) {
    log.warn("shower mode: handoff file not written within timeout, skipping shower", { workspaceId });
    // Clean up request file
    await rm(handoffRequestPath, { force: true }).catch(() => {});
    return false;
  }

  log.info("shower mode: handoff file detected, restarting worker session", { workspaceId });

  // Step 4: Restart worker session
  if (!this._restartSession) {
    log.warn("shower mode: restartSession not available, skipping", { workspaceId });
    return false;
  }
  // The user may be talking to the Worker: the restart would cut them off
  // mid-turn. Let them finish (and get their answer) first — never a pause.
  if (
    this._politeWaitReason(workerSessionId) !== null &&
    !(await this._awaitPoliteWindow(workerSessionId, injection))
  ) {
    return false;
  }

  try {
    await this._restartTaskSession(workerSessionId);
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
    log.info("shower mode: worker session restarted", { workspaceId });
  } catch (err: unknown) {
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
    log.error("shower mode: failed to restart worker session", { workspaceId, err: (err as Error)?.message });
    return false;
  }

  // Step 5: Build and inject resume prompt with handoff context
  let handoffContent = "";
  try {
    handoffContent = await readFile(handoffPath, "utf8");
  } catch (err: unknown) {
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
    log.warn("shower mode: could not read handoff file after restart", { workspaceId, err: (err as Error)?.message });
  }
  const afterHandoffRead = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!afterHandoffRead) return false;
  task = afterHandoffRead.task;

  const resumePrompt = this._buildShowerResumePrompt(task, handoffContent);

  // Write the resume prompt to the worker's prompt file — it will be
  // injected via file-based prompt when the new session goes idle
  // (promptSent is reset below). Shower only ever refreshes the worker.
  const promptFilePath = path.join(dir, promptFileFor("worker"));
  try {
    await writeFile(promptFilePath, resumePrompt, "utf8");
    log.debug("shower mode: resume prompt written to file", { workspaceId, promptLength: resumePrompt.length });
  } catch (err: unknown) {
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
    log.warn("shower mode: failed to write resume prompt file", { workspaceId, err: (err as Error)?.message });
  }
  if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;

  // Wait briefly for the new session to be ready before injecting
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const beforeCommit = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!beforeCommit) return false;
  task = beforeCommit.task;

  // Store the resume prompt so the next onAgentIdle sends it instead of the initial prompt
  task.showerResumePrompt = resumePrompt;
  task.lastShowerRound = task.currentRound;
  task.promptSent = false; // Reset — triggers prompt injection on next idle

  // Clean up ephemeral shower files
  if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
  await rm(handoffRequestPath, { force: true }).catch(() => {});

  const completed = this._currentTaskOperation(operation, new Set(["refreshing"]));
  if (!completed) return false;
  log.info("shower mode: context refresh complete", {
    workspaceId,
    round: completed.task.currentRound,
    handoffLength: handoffContent.length,
  });

  return true;
}

/**
 * Build the prompt for a worker session that was just restarted via shower mode.
 * Includes task description, handoff context, and last judge instructions.
 */
export function _buildShowerResumePrompt(
  this: AgentTaskRunner,
  task: RuntimeTaskState,
  handoffContent: string,
): string {
  const dir = taskDirRel(task.taskId);
  const parts = [
    `You are the worker in a supervised coding loop (session refreshed for context clarity).`,
    "",
    `Task:\n${task.description ? fenceUserInput(task.description) : "(See " + dir + "/" + TASK_FILE + ")"}`,
    "",
    "## Handoff from previous session",
    "",
    handoffContent || "(No handoff summary available — read the task files to catch up.)",
    "",
  ];

  if (task.lastJudgeInstructions) {
    parts.push("## Last judge feedback", "", task.lastJudgeInstructions, "");
  }

  parts.push(
    "## Rules",
    `- **Commit your changes** regularly with clear commit messages. The judge reviews git diffs. Do NOT push.`,
    `- Read and obey \`${dir}/${TODO_FILE}\` and \`${dir}/${WORK_LOCK_FILE}\`.`,
    `- Ignore \`${dir}/${JUDGE_TODO_FILE}\` — that file belongs to the judge.`,
    `- Continue working from where the previous session left off.`,
    `- Update \`${dir}/${TODO_FILE}\` as you make progress.`,
    `- Before finishing, complete the verification checklist in \`${dir}/${TASK_FILE}\`.`,
    `- Remove \`${dir}/${WORK_LOCK_FILE}\` only when you have verified everything passes.`,
    `- Do not ask the human whether you should continue. The judge decides that.`,
    `- When you are done, simply stop. A judge will independently verify your work.`,
  );

  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function _findTaskWorkspace(this: AgentTaskRunner, workspaceId: string): TaskWorkspaceState | null {
  const state = this._getState?.();
  if (!state) return null;
  const workspace = state.workspaces.find((w) => w.id === workspaceId);
  if (!workspace || !isTaskWorkspace(workspace)) return null;
  return workspace;
}
