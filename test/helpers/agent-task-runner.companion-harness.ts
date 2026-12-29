/**
 * Shared set-up for the `agent-task-runner.companion*.test.ts` files: mock deps, attached-task fixtures and prompt readers.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { vi } from "vitest";
import { AgentTaskRunner } from "../../electron/backend/agent-task-runner.js";
import {
  CONTEXT_FILE,
  HANDOFF_FILE,
  promptFileFor,
  VERDICT_FILE,
  VERIFICATION_FILE,
  taskDir,
} from "../../electron/backend/agent-task-utils.js";

// The companion/capture prompts are always > FILE_PROMPT_THRESHOLD chars, so
// #injectPrompt always writes them to the role's prompt file and injects a
// short pointer instead of the raw text — read the file to see what was
// actually sent. The role is explicit: the two files exist precisely so one
// role's prompt can never land in the other's hands.
export async function readLastPrompt(cwd: string, taskId: string, role: "worker" | "judge"): Promise<string> {
  return fs.readFile(path.join(taskDir(cwd, taskId), promptFileFor(role)), "utf8");
}

// Resolves whichever the injection actually did: a short direct paste, or a
// "Read <file> and follow it" pointer for text over FILE_PROMPT_THRESHOLD.
// The path comes from the pointer itself, so this stays honest about which
// file the agent was actually sent to.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readInjectedText(deps: any, sessionId: string, cwd: string, _taskId: string): Promise<string> {
  const texts = deps.written
    .filter((w: { sessionId: string; data: string }) => w.sessionId === sessionId && w.data !== "\r")
    .map((w: { data: string }) => w.data);
  const last = texts[texts.length - 1] || "";
  const pointer = last.match(/^Read (\S+) and follow the instructions in it now\.$/);
  if (pointer) return fs.readFile(path.join(cwd, pointer[1]), "utf8");
  return last;
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 5000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: predicate did not become true within ${timeoutMs}ms`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createMockDeps(workspaces: any[] = []): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const written: any[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const alerts: any[] = [];
  let broadcastCount = 0;
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    writeToSession: vi.fn((sessionId: any, data: any) => written.push({ sessionId, data })),
    getState: () => ({ workspaces, activeProfileId: "default" }),
    broadcastState: vi.fn(() => broadcastCount++),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    raiseAlert: vi.fn((alert: any) => alerts.push(alert)),
    restartSession: vi.fn(async () => {}),
    isSessionBusy: vi.fn(() => false),
    isSessionHookCapable: vi.fn(() => false),
    isAgentDroppedToShell: vi.fn(() => false),
    written,
    alerts,
    get broadcastCount() {
      return broadcastCount;
    },
  };
}

// A plain (non-task) workspace hosting the "existing live conversation" —
// exactly what a companion loop attaches to.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSourceWorkspace(overrides: any = {}): any {
  return {
    id: overrides.id || "workspace-source",
    name: "Source workspace",
    icon: "",
    color: "#123456",
    kind: "manual",
    source: "manual",
    pluginId: "",
    cwd: overrides.cwd || "/tmp/source-project",
    gitRoots: [],
    activeRootPath: "",
    notes: "",
    profileId: overrides.profileId || "default",
    connectionId: "",
    activePanelId: "panel-source",
    activeViewId: null,
    splitLayout: null,
    splitViewIds: [],
    starred: false,
    review: null,
    quickfix: null,
    panels: [{ id: "panel-source", title: "Claude", command: "claude", shell: true, cwd: overrides.panelCwd }],
    task: null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function setupAttached(overrides: any = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-"));
  const source = createSourceWorkspace({ cwd: tmp, ...overrides.source });
  const runner = new AgentTaskRunner();
  // The fake terminal accepts input immediately. Keep the provider's write
  // strategy and the asynchronous Enter, without waiting for a real CLI.
  const strategy = runner._resolveInjectionStrategy.bind(runner);
  runner._resolveInjectionStrategy = (...args) => ({
    ...strategy(...args),
    submitDelayMs: 1,
    clearSettleMs: 1,
  });
  const companionWorkspace = runner.createCompanionTaskWorkspace({
    state: { workspaces: [source] },
    workerWorkspaceId: source.id,
    workerPanelId: source.panels[0].id,
    companionRole: overrides.role || "reviewer",
    companionProvider: overrides.companionProvider || { providerId: "codex", model: "gpt-5.5" },
    companionCommand: overrides.companionCommand,
    focus: overrides.focus,
    maxRounds: overrides.maxRounds || 5,
    autoStartAfterCapture: overrides.autoStartAfterCapture,
  });
  const deps = createMockDeps([source, companionWorkspace]);
  runner.init(deps);
  await runner.writeCompanionFiles(tmp, companionWorkspace.task);
  return { tmp, source, runner, deps, companionWorkspace };
}

export async function cleanup(tmp: string): Promise<void> {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

// Attached task at "running", round 2, WORK_LOCK present — the state right
// after a "continue" verdict sent the Primary back to work. Shared by the
// round-review verification gate tests and the rate-limit lifecycle tests
// below, both of which need a Primary "mid-round" to probe.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function reachRunningRoundTwo(): Promise<any> {
  const setup = await setupAttached();
  const { tmp, runner, companionWorkspace } = setup;
  const dir = taskDir(tmp, companionWorkspace.task.taskId);
  await fs.mkdir(dir, { recursive: true });
  const ctx =
    "# Objective\nX\n\n# Confirmed requirements\nX\n\n# Acceptance criteria\nX\n\n# Constraints\nX\n\n# Decisions already made\nX\n\n# Explicit non-goals\nX\n\n# Open questions or ambiguities\nX\n";
  const handoff =
    "# Current state\nX\n\n# Work already completed\nX\n\n# Work in progress\nX\n\n# Files and commits touched\nX\n\n# Verification already run\nX\n\n# External or destructive side effects already performed\nX\n\n# Known blockers\nX\n\n# Recommended next step\nX\n";
  await fs.writeFile(path.join(dir, CONTEXT_FILE), ctx, "utf8");
  await fs.writeFile(path.join(dir, HANDOFF_FILE), handoff, "utf8");
  companionWorkspace.task.state = "brief-ready";
  await runner.startTask(companionWorkspace.id);
  await fs.writeFile(
    path.join(dir, VERDICT_FILE),
    JSON.stringify({
      schemaVersion: 1,
      role: "reviewer",
      phase: "baseline",
      round: 1,
      evaluationAttempt: companionWorkspace.task.companionEvaluationAttempt,
      verdict: "continue",
      reason: "fix it",
      // Deliberately "missing" (not "not-required") — the baseline review has
      // no code changes yet either way, but "not-required" would set
      // task.verificationNotRequired and short-circuit every gate test below.
      // Reviewer always expects a real record.
      verificationReview: { recordStatus: "missing", evidenceReviewed: [], workerActionsRequired: [] },
      roleAnalysis: {
        type: "reviewer",
        requirementAudit: [{ requirement: "R1", status: "missing", evidence: [] }],
      },
      blockingFindings: [
        { id: "REQ-1", title: "x", category: "requirements", evidence: ["x"], impact: "x", requiredAction: "x" },
      ],
      advisories: [],
      questions: [],
    }),
    "utf8",
  );
  const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
  runner.onAgentIdle(judgeSessionId, "test");
  await waitFor(() => companionWorkspace.task.state === "running" && companionWorkspace.task.currentRound === 2);
  return setup;
}

// Stand-in for the Primary writing its own record. The freshness gate rejects
// anything whose mtime does not strictly beat the baseline the runner stamped
// when it sent the round out; a real Primary answers a round later, a test
// answers within the same millisecond. One timer tick restores that ordering
// without making the assertion itself timing-dependent.
export async function writePrimaryRecord(dir: string, content: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 2));
  await fs.writeFile(path.join(dir, VERIFICATION_FILE), content, "utf8");
}
