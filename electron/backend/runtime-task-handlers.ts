import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { getAllProviders, getProvider } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import { swapTaskAgent } from "./task-agent-swap.js";
import type { TaskAgentRole } from "./task-agent-swap.js";
import { PROVIDER_CHOICES } from "../shared/agent-provider-catalog.js";
import { findWorkspace } from "./runtime-utils.js";
import { expandWorkspaceHome } from "./workspace-path.js";
import { updateTaskDescriptionFile } from "./agent-task-files.js";
import { errorMessage } from "../shared/error-message.js";
import { providerFromWorkspaceKind, requireReviewProvider } from "../shared/review-providers.js";
import { sameProviderRepository } from "./jira/jira-repo-identity.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { findJiraTaskWorkspaces, isJiraTaskWorkspaceTerminal } from "../shared/jira-task-workspaces.js";
import {
  associateJiraIssues,
  createJiraIssueSnapshot,
  verifyJiraIssueSnapshot,
} from "./jira/jira-workspace-context.js";
import type { JiraIssueRef, JiraIssueSnapshot } from "../shared/types/task.js";
import type { JiraIssue } from "./jira/jira-workspace-context.js";
import type { Logger } from "./logger.js";
import type {
  AppState,
  PanelState,
  RecoveryCandidate,
  RecoveryOrigin,
  RecoveryOutcome,
  RecoveryResult,
  WorkspaceState,
} from "../shared/types/state.js";
import {
  JIRA_TASK_LOOKUP_BUDGET_MS,
  withinJiraLookupBudget,
  type InternalTaskCreate,
  type JiraTaskPreviewInput,
  jiraPreviewSettingsKey,
  isJiraPreviewRepoProvider,
  jiraPreviewRepoName,
  JIRA_PREVIEW_REPO_NAME_MISMATCH,
  type JiraProviderSettings,
  type JiraPreparedPayload,
  type JiraTaskPreviewRuntime,
  jiraRepoIdentityOptions,
  listJiraPreviewRepos,
  listJiraPreviewBranches,
} from "./runtime-task-jira.js";
import { createRuntimeTaskRecovery } from "./runtime-task-recovery.js";

export type { InternalTaskCreate };

/**
 * What `resumeTask` / `resetTask` answer.
 *
 * Both endpoints have two shapes now: an ordinary runner call, and — when the
 * workspace is a startup RECOVERY CANDIDATE — a recovery decision routed
 * through the same executor and the same per-workspace lock as the dialog
 * (V6 review, §"P1 — recovery `stale`", oprava 5 and 6). `outcomes` is present
 * exactly in the second case, so a caller can tell the two apart.
 */
interface TaskActionResult<Payload> {
  ok: boolean;
  outcomes?: Record<string, RecoveryOutcome>;
  payload: Payload;
}

/**
 * Runtime context subset consumed by the task-runner API handlers.
 * The full runtime ctx is typed as a structural interface so new fields
 * can be added without breaking this module. Generic over `Payload` so the
 * handlers below keep getPayload()'s real (inferred) return type instead of
 * widening it to `unknown` — runtime.test.ts asserts on the payload shape.
 */
interface TaskHandlerCtx<Payload> {
  log: Logger;
  getState: () => AppState;
  getPayload: () => Payload;
  broadcastState: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  taskRunner: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessions: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execFileTextImpl: (cmd: string, args: string[], opts?: any) => Promise<{ stdout: string; stderr: string }>;
  recheckClaudeAvailability: () => Promise<boolean>;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  /** Stamp `lastWorkedAt` after an allowlisted user action succeeded. */
  recordWorkspaceWork: (workspaceId: string, viewerId?: string) => Promise<void>;
  resolveCallerProfileId: (state: AppState, windowId: string | undefined, parentWorkspaceId?: string) => string;
  assertNoConflictingActiveTask: (
    state: AppState,
    intendedCwd: string,
    callerProfileId: string,
    selfWorkspaceId?: string | null,
  ) => void;
  worktreeTreePath: (repoPath: string, branchOrName: string) => string;
  ensureWorktree: (
    repoPath: string,
    branchOrName: string,
    options?: { richErrorHandling?: boolean },
  ) => Promise<string>;
  /** Restarts the CLI processes of the roles whose agent was changed while idle, before the first prompt. */
  restartChangedTaskAgents?: (workspaceId: string) => Promise<void>;
  getRecoveryCandidates: () => RecoveryCandidate[];
  setRecoveryCandidates: (next: RecoveryCandidate[]) => void;
  /**
   * Post-commit teardown + notification-removal event for a workspace that has
   * just been dropped from state. See runtime.ts for the full contract; call
   * only AFTER the mutation commits.
   */
  finalizeWorkspaceRemoval: (workspace: { id: string; profileId: string }) => Promise<void>;
}

/**
 * Factory for the task-runner API handlers (recheckClaude, checkProviders,
 * checkIsGitRepo, probeDirectory, createTaskWorkspace, start/stop/pause/
 * resume/reset-task, updateTaskDescription, rejectTaskVerdict,
 * resendTaskInstruction, getTaskStatus, resolveTaskRecovery). Extracted from
 * runtime.ts to reduce file size, following the same ctx-factory pattern as
 * runtime-git-handlers.ts / runtime-attention.ts.
 *
 * Several handlers below call `this.saveWorkspace` / `this.activateWorkspace`
 * / `this.activateWorkspaceInWindow` / `this.resolveTaskRecovery` — these
 * keep working once this object is spread into the final runtime object,
 * because method-call syntax (`runtime.createTaskWorkspace()`) binds `this`
 * to the full merged object at call time, not to this factory's return value.
 */
export function createTaskHandlers<Payload>(ctx: TaskHandlerCtx<Payload>) {
  const jiraTaskPreviews = new Map<
    string,
    { windowId: string; hash: string; expiresAt: number; payload: JiraPreparedPayload }
  >();
  type JiraTaskCreateResult = {
    workspaceId: string;
    taskId: string;
    cwdWarning: string;
    repoPreferenceSaved?: boolean;
    payload: Payload;
  };
  const jiraTaskCreationsInFlight = new Map<string, Promise<JiraTaskCreateResult | null>>();
  const {
    log,
    getState,
    getPayload,
    broadcastState,
    store,
    taskRunner,
    sessions,
    execFileTextImpl,
    recheckClaudeAvailability,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
    resolveCallerProfileId,
    assertNoConflictingActiveTask,
    worktreeTreePath,
    ensureWorktree,
    restartChangedTaskAgents,
    getRecoveryCandidates,
    setRecoveryCandidates,
    finalizeWorkspaceRemoval,
  } = ctx;

  /**
   * Only an idle standard task the user owns has settings to edit: an attached task keeps its Primary, and an
   * automation re-applies its own definition on every run.
   */
  function storedConfig(task: NonNullable<AppState["workspaces"][number]["task"]>, role: TaskAgentRole) {
    return (role === "worker" ? task.workerProviderConfig : task.judgeProviderConfig) as
      (ParsedProviderConfig & { extra?: Record<string, unknown> }) | null;
  }

  function assertTaskSettingsEditable(state: AppState, workspaceId: string, taskId?: string) {
    const workspace = findWorkspace(state, workspaceId);
    const task = workspace?.task;
    if (workspace?.kind !== "task" || !task) throw new Error("Not a task workspace.");
    if (taskId !== undefined && task.taskId !== taskId) throw new Error("The task changed. Try again.");
    if (task.mode === "attached") throw new Error("An attached task has no agents to change.");
    if (findWorkspace(state, task.parentWorkspaceId)?.kind === "automation")
      throw new Error("This task is run by an automation. Change the automation instead.");
    if (task.state !== "idle") throw new Error("Agents can be changed only before the task starts. Reset it first.");
    return workspace;
  }

  const { recoveryQueue, settleRecoveryDecision, finalizeRecovery } = createRuntimeTaskRecovery(ctx);

  return {
    async previewJiraTaskContext(rawInput: unknown, windowId?: string) {
      const input = rawInput as JiraTaskPreviewInput;
      if (!windowId) throw new Error("Jira task preparation requires a trusted desktop window context.");
      const profileId = resolveCallerProfileId(getState(), windowId);
      if (!Array.isArray(input.refs) || input.refs.length < 1 || input.refs.length > 20)
        throw new Error("Select between 1 and 20 Jira issues.");
      const provider = input.repo?.provider;
      if (!isJiraPreviewRepoProvider(provider)) throw new Error("Select a supported repository provider.");
      const integrations = getState().settings.integrations as unknown as Record<
        string,
        JiraProviderSettings | undefined
      >;

      const settings = integrations[jiraPreviewSettingsKey(provider)];
      const providerConnection = settings?.connections?.find(
        (item) =>
          item.id === input.repo.connectionId && item.enabled !== false && (item.profileId || "default") === profileId,
      );
      if (!providerConnection) throw new Error("Repository connection is missing or belongs to another profile.");
      const reposResponse = await listJiraPreviewRepos(this as unknown as JiraTaskPreviewRuntime, provider, {
        connectionId: input.repo.connectionId,
        profileId,
        projectId: input.repo.projectId,
        repoName: input.repo.repoName,
      });
      const repos = reposResponse?.repositories || [];
      const repo = repos.find((item) => String(item.id) === String(input.repo.repoId));
      if (!repo || !repo.remoteUrl) throw new Error("Selected repository is no longer available.");
      // GitLab identity is the numeric project id (matched above). The path the user picked must still be the
      // project's current path: a rename or transfer since the picker loaded it refuses the preview (safe side).
      const repoDisplayName = jiraPreviewRepoName(provider, repo);
      // eslint-disable-next-line security/detect-object-injection -- provider is a validated workspace kind
      if (repoDisplayName !== input.repo.repoName) throw new Error(JIRA_PREVIEW_REPO_NAME_MISMATCH[provider]);
      const canonicalRepo = {
        provider,
        connectionId: input.repo.connectionId,
        repoId: String(repo.id),
        projectId: requireReviewProvider(providerFromWorkspaceKind(provider)).capabilities.hasProjectLevel
          ? String(input.repo.projectId || "")
          : undefined,
        repoName: repoDisplayName,
        remoteUrl: String(repo.remoteUrl),
        cwd: String(input.repo.cwd),
      };
      const branchPayload = await listJiraPreviewBranches(
        this as unknown as JiraTaskPreviewRuntime,
        provider,
        { connectionId: input.repo.connectionId, projectId: input.repo.projectId, profileId },
        repo,
      );
      const branches = branchPayload?.branches || [];
      const branchNames = branches.map((item) =>
        typeof item === "string" ? item : String(item.name || item.displayName || ""),
      );
      if (!branchNames.includes(input.baseBranch)) throw new Error("Selected base branch is no longer available.");
      const jiraRuntime = this as unknown as JiraTaskPreviewRuntime;
      const issues = await Promise.all(
        input.refs.map((ref) =>
          jiraRuntime.jiraGetIssue({ connectionId: ref.connectionId, issueId: ref.issueId }, windowId),
        ),
      );
      const selectedFields: string[] = Array.isArray(input.taskConfig?.selectedFields)
        ? [...new Set(input.taskConfig.selectedFields as string[])]
        : [];
      const allowedFields = new Set(["summary", "status", "description", "comments"]);
      if (selectedFields.some((field: string) => !allowedFields.has(field)))
        throw new Error("Unsupported Jira snapshot field selection.");
      const issueSnapshots = await Promise.all(
        issues.map(async (issue) => {
          const fields: Record<string, unknown> = Object.fromEntries(
            selectedFields.map((field: string) => [
              field,
              (issue as unknown as Record<string, unknown>)[field] ?? null,
            ]),
          );
          if (selectedFields.includes("comments")) {
            const listComments = jiraRuntime.jiraListComments;
            if (typeof listComments !== "function")
              throw new Error("Jira comments lookup is unavailable for the selected snapshot.");
            fields.comments = await listComments({ ref: issue.ref }, windowId);
          }
          return { ref: issue.ref, fields };
        }),
      );
      const previewPayload: JiraPreparedPayload = {
        refs: issueSnapshots.map((row) => row.ref),
        repo: canonicalRepo,
        baseBranch: input.baseBranch,
        branch: input.branch,
        checkoutMode: input.checkoutMode,
        taskConfig: input.taskConfig,
        issues: issueSnapshots,
      };
      const hash = createHash("sha256").update(JSON.stringify(previewPayload)).digest("hex");
      const token = randomUUID();
      for (const [key, value] of jiraTaskPreviews) if (value.expiresAt <= Date.now()) jiraTaskPreviews.delete(key);
      while (jiraTaskPreviews.size >= 128) jiraTaskPreviews.delete(jiraTaskPreviews.keys().next().value!);
      jiraTaskPreviews.set(token, { windowId, hash, expiresAt: Date.now() + 5 * 60_000, payload: previewPayload });
      return {
        token,
        hash,
        issues: issueSnapshots,
        repo: canonicalRepo,
        baseBranch: input.baseBranch,
        branch: input.branch,
        checkoutMode: input.checkoutMode,
      };
    },
    async recheckClaude() {
      const available = await recheckClaudeAvailability();
      return { available, payload: getPayload() };
    },
    async checkProviders() {
      const results: Record<string, unknown> = {};
      for (const ProviderClass of getAllProviders()) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          results[(ProviderClass as any).id] = await new (ProviderClass as any)().checkAvailability();
        } catch (err) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          results[(ProviderClass as any).id] = { available: false, error: errorMessage(err) };
        }
      }
      return results;
    },
    // Lightweight probe used by the task workspace dialog to decide whether
    // "Create in git worktree" makes sense for the chosen cwd. Treats any
    // failure (non-existent path, not a git repo, git CLI missing) as
    // "not a repo" — the caller just wants a boolean to gate the checkbox.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async checkIsGitRepo(cwd: any) {
      const trimmed = expandWorkspaceHome(String(cwd || "").trim());
      if (!trimmed) return { isGitRepo: false, reason: "empty" };
      try {
        const { stdout } = await execFileTextImpl("git", ["rev-parse", "--is-inside-work-tree"], { cwd: trimmed });
        return { isGitRepo: stdout.trim() === "true" };
      } catch (err) {
        const stderr = errorMessage(err, "");
        if (stderr.includes("not a git repository")) return { isGitRepo: false, reason: "not-a-repo" };
        // Could not even run git — treat as "unknown" so the dialog stays
        // permissive rather than blocking based on a transient failure.
        return { isGitRepo: false, reason: "error", error: stderr || "unknown error" };
      }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async probeDirectory(cwd: any) {
      const trimmed = expandWorkspaceHome(String(cwd || "").trim());
      if (!trimmed) return { path: "", isGitRepo: false, childRepos: [], scannedDepth: 0, truncated: false };
      const { probeDirectory: probe } = await import("./fs-probe.js");
      return probe(trimmed);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createTaskWorkspace(config: any, windowId?: string, internal?: InternalTaskCreate) {
      let jiraCreateKey: string | undefined;
      let jiraCreatePromise: Promise<JiraTaskCreateResult | null> | undefined;
      let resolveJiraCreate: ((result: JiraTaskCreateResult | null) => void) | undefined;
      try {
        config = { ...config, cwd: expandWorkspaceHome(config.cwd) };
        log.info("createTaskWorkspace", {
          cwd: config.cwd,
          hasDescription: !!config.description,
          useWorktree: !!config.useWorktree,
        });
        const state = getState();

        // Refuse upfront if the parent lives in another profile. Without this,
        // a remote/mobile client bound to profile B could spawn a task
        // workspace (and worktree on disk) under a profile-A parent just by
        // passing its ID — the old logic only suppressed the slot mirror.
        if (config.parentWorkspaceId) {
          assertWorkspaceInViewerProfile(config.parentWorkspaceId, windowId);
        }

        // Compute the *intended* effective cwd up-front so the same-cwd guard
        // can fire BEFORE any worktree disk side effects. Previously the
        // gitignore write, parent mkdir, and `git worktree add` all ran first;
        // a same-cwd race in useWorktree mode would leave orphan files behind
        // even though the create ultimately threw.
        let effectiveCwd = config.cwd;
        let worktreeBase = "";
        let worktreeBranch = "";
        let plannedBranch = "";
        let plannedTreePath = "";
        if (config.useWorktree) {
          const branch = (config.worktreeBranch || "").trim();
          if (!branch || !/^[a-zA-Z0-9._/-]+$/.test(branch)) {
            throw new Error(
              "Worktree branch name must contain only alphanumeric characters, dots, hyphens, slashes, or underscores.",
            );
          }
          plannedBranch = branch;
          plannedTreePath = worktreeTreePath(config.cwd, branch);
          effectiveCwd = plannedTreePath;
        }

        // Refuse same-cwd duplicates that would race on the filesystem and
        // produce a stuck UI. Profile-scoped: a task in profile A does not
        // block a task in profile B at the same path (CLAUDE.md: "profiles
        // are organizational, not storage isolation" — users with separate
        // dev/work profiles legitimately share a monorepo).
        const callerProfileId = resolveCallerProfileId(state, windowId, config.parentWorkspaceId);
        if (config.jiraIssueRefs === undefined) assertNoConflictingActiveTask(state, effectiveCwd, callerProfileId);

        // Jira refs are untrusted request data. Resolve each through the
        // profile-scoped Jira handler before any worktree or task-file side effect,
        // and persist canonical refs plus the prepare-time drift snapshot.
        let jiraIssueRefs: JiraIssueRef[] | undefined;
        let jiraIssueSnapshots: JiraIssueSnapshot[] | undefined;
        let jiraSelectedSnapshot: unknown;
        let resolvedJiraIssues: Array<JiraIssue & { description?: string }> = [];
        let repoPreferenceSaved: boolean | undefined;
        if (config.jiraIssueRefs !== undefined) {
          if (!Array.isArray(config.jiraIssueRefs) || config.jiraIssueRefs.length > 20) {
            throw new Error("A task can include at most 20 Jira issues.");
          }
          const requested = config.jiraIssueRefs as JiraIssueRef[];
          if (
            requested.some(
              (ref) =>
                !ref ||
                ref.provider !== "jira" ||
                typeof ref.connectionId !== "string" ||
                typeof ref.issueId !== "string" ||
                !ref.connectionId.trim() ||
                !ref.issueId.trim(),
            )
          ) {
            throw new Error("Task Jira issue references are invalid.");
          }
          const unique = associateJiraIssues([], requested);
          if (unique.length !== requested.length) throw new Error("Task Jira issue references contain duplicates.");
          const jiraRuntime = this as unknown as JiraTaskPreviewRuntime;
          const resolved = await withinJiraLookupBudget(
            Promise.all(
              unique.map((ref) =>
                jiraRuntime.jiraGetIssue({ connectionId: ref.connectionId, issueId: ref.issueId }, windowId),
              ),
            ),
            Date.now() + JIRA_TASK_LOOKUP_BUDGET_MS,
          );
          resolvedJiraIssues = resolved;
          jiraIssueRefs = resolved.map((issue, index) => {
            const wanted = unique[index];
            if (issue?.ref?.connectionId !== wanted.connectionId || issue?.ref?.issueId !== wanted.issueId) {
              throw new Error("Jira returned an issue that does not match the selected connection and issue id.");
            }
            return issue.ref as JiraIssueRef;
          });
          jiraIssueSnapshots = resolved.map((issue) => createJiraIssueSnapshot(issue));
        }
        if (config.jiraPreparedContext || config.repoBinding) {
          const prepared = config.jiraPreparedContext;
          const tokenRecord = prepared?.token ? jiraTaskPreviews.get(prepared.token) : undefined;
          if (
            !windowId ||
            !tokenRecord ||
            tokenRecord.windowId !== windowId ||
            tokenRecord.expiresAt <= Date.now() ||
            tokenRecord.hash !== prepared.hash
          ) {
            throw new Error("Jira task preview expired or belongs to another window. Prepare the task again.");
          }
          const expectedRepo = tokenRecord.payload.repo;
          const selected = config.repoBinding;
          if (
            !selected ||
            selected.provider !== expectedRepo.provider ||
            selected.connectionId !== expectedRepo.connectionId ||
            String(selected.repoId) !== expectedRepo.repoId ||
            selected.repoName !== expectedRepo.repoName ||
            selected.remoteUrl !== expectedRepo.remoteUrl ||
            selected.baseBranch !== tokenRecord.payload.baseBranch ||
            selected.branch !== tokenRecord.payload.branch ||
            selected.checkoutMode !== tokenRecord.payload.checkoutMode ||
            Boolean(config.useWorktree) !== (selected.checkoutMode === "worktree") ||
            (selected.checkoutMode === "worktree" && config.worktreeBranch !== selected.branch) ||
            path.resolve(config.cwd) !== path.resolve(expectedRepo.cwd) ||
            String(config.description || "") !== String(tokenRecord.payload.taskConfig.description || "")
          ) {
            throw new Error("Task repository or configuration changed after preview. Prepare the task again.");
          }
          const integrations = getState().settings.integrations as unknown as Record<
            string,
            JiraProviderSettings | undefined
          >;
          if (!isJiraPreviewRepoProvider(expectedRepo.provider))
            throw new Error("Select a supported repository provider.");

          const providerSettings = integrations[jiraPreviewSettingsKey(expectedRepo.provider)];
          const providerConnection = providerSettings?.connections?.find(
            (item) =>
              item.id === expectedRepo.connectionId &&
              item.enabled !== false &&
              (item.profileId || "default") === callerProfileId,
          );
          if (!providerConnection) throw new Error("Repository connection is missing or belongs to another profile.");
          const reposResponse = await listJiraPreviewRepos(
            this as unknown as JiraTaskPreviewRuntime,
            expectedRepo.provider,
            {
              connectionId: expectedRepo.connectionId,
              profileId: callerProfileId,
              projectId: expectedRepo.projectId,
              repoName: expectedRepo.repoName,
            },
          );
          const repo = (reposResponse?.repositories || []).find((item) => String(item.id) === expectedRepo.repoId);
          if (!repo || String(repo.remoteUrl) !== expectedRepo.remoteUrl)
            throw new Error("Repository changed after preview. Prepare the task again.");
          const freshBranches = await listJiraPreviewBranches(
            this as unknown as JiraTaskPreviewRuntime,
            expectedRepo.provider,
            { connectionId: expectedRepo.connectionId, projectId: expectedRepo.projectId, profileId: callerProfileId },
            repo,
          );
          const freshBranchNames = (freshBranches?.branches || []).map((item) =>
            typeof item === "string" ? item : String(item.name || item.displayName || ""),
          );
          if (!freshBranchNames.includes(tokenRecord.payload.baseBranch))
            throw new Error("Base branch changed after preview. Prepare the task again.");
          const remote = await execFileTextImpl("git", ["-C", expectedRepo.cwd, "remote", "get-url", "origin"]);
          if (
            !sameProviderRepository(
              expectedRepo.provider,
              expectedRepo.remoteUrl,
              remote.stdout,
              jiraRepoIdentityOptions(expectedRepo.provider, providerConnection),
            )
          )
            throw new Error("The selected local checkout does not match the selected remote repository.");
          const preparedRefs = tokenRecord.payload.refs.map((ref) => `${ref.connectionId}\0${ref.issueId}`).sort();
          const createdRefs = (jiraIssueRefs || []).map((ref) => `${ref.connectionId}\0${ref.issueId}`).sort();
          if (JSON.stringify(preparedRefs) !== JSON.stringify(createdRefs))
            throw new Error("Jira issue selection changed after preview.");
          const selectedFields: string[] = tokenRecord.payload.taskConfig.selectedFields || [];
          const currentSelected = await withinJiraLookupBudget(
            Promise.all(
              (jiraIssueRefs || []).map(async (ref, index) => {
                const fields: Record<string, unknown> = Object.fromEntries(
                  selectedFields.map((field) => [
                    field,
                    (resolvedJiraIssues[index] as unknown as Record<string, unknown> | undefined)?.[field] ?? null,
                  ]),
                );
                if (selectedFields.includes("comments")) {
                  const listComments = (this as unknown as JiraTaskPreviewRuntime).jiraListComments;
                  if (typeof listComments !== "function")
                    throw new Error("Jira comments lookup is unavailable for drift checking.");
                  fields.comments = await listComments({ ref }, windowId);
                }
                return { ref, fields };
              }),
            ),
            Date.now() + JIRA_TASK_LOOKUP_BUDGET_MS,
          );
          if (JSON.stringify(currentSelected) !== JSON.stringify(tokenRecord.payload.issues))
            throw new Error(
              "Jira issue details changed after preview. Review the updated snapshot before starting the task.",
            );
          jiraSelectedSnapshot = tokenRecord.payload.issues;
        }
        if (jiraIssueRefs?.length) {
          const { activate: _activate, jiraPreparedContext: _prepared, jiraIssueRefs: _refs, ...dedupeConfig } = config;
          const sortedRefs = [...jiraIssueRefs]
            .map(({ connectionId, issueId }) => ({ connectionId, issueId }))
            .sort((a, b) => `${a.connectionId}\0${a.issueId}`.localeCompare(`${b.connectionId}\0${b.issueId}`));
          jiraCreateKey = createHash("sha256")
            .update(
              JSON.stringify({
                profileId: callerProfileId,
                refs: sortedRefs,
                preparedSnapshot: jiraSelectedSnapshot,
                config: dedupeConfig,
              }),
            )
            .digest("hex");
          const inFlight = jiraTaskCreationsInFlight.get(jiraCreateKey);
          if (inFlight) {
            const created = await inFlight;
            if (created) {
              if (config.jiraPreparedContext?.token) jiraTaskPreviews.delete(config.jiraPreparedContext.token);
              if (config.activate !== false) {
                if (windowId) {
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  await (this as any).activateWorkspaceInWindow(created.workspaceId, windowId);
                } else {
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  await (this as any).activateWorkspace(created.workspaceId);
                }
              }
              return { ...created, reused: true, alreadyExists: true, payload: getPayload() };
            }
          }
          jiraCreatePromise = new Promise((resolve) => {
            resolveJiraCreate = resolve;
          });
          jiraTaskCreationsInFlight.set(jiraCreateKey, jiraCreatePromise);
          if (config.jiraPreparedContext?.token) jiraTaskPreviews.delete(config.jiraPreparedContext.token);
        }
        const selectedJiraIssueIds = (jiraIssueRefs || []).map((ref) => `${ref.connectionId}\0${ref.issueId}`).sort();
        const existingTask = jiraIssueRefs?.length
          ? findJiraTaskWorkspaces(getState().workspaces, jiraIssueRefs[0], callerProfileId).find((workspace) => {
              const linkedJiraIssueIds = (workspace.task?.jiraIssueRefs || [])
                .map((ref) => `${ref.connectionId}\0${ref.issueId}`)
                .sort();
              return (
                !isJiraTaskWorkspaceTerminal(workspace) &&
                JSON.stringify(linkedJiraIssueIds) === JSON.stringify(selectedJiraIssueIds) &&
                path.resolve(workspace.task?.worktreeBase || workspace.cwd || "") === path.resolve(config.cwd || "") &&
                Boolean(workspace.task?.worktreeBase) === Boolean(config.useWorktree) &&
                (!config.useWorktree || workspace.task?.worktreeBranch === config.worktreeBranch)
              );
            })
          : undefined;
        if (existingTask) {
          if (config.activate !== false) {
            if (windowId) {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (this as any).activateWorkspaceInWindow(existingTask.id, windowId);
            } else {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (this as any).activateWorkspace(existingTask.id);
            }
          }
          const reused: JiraTaskCreateResult & { reused: true; alreadyExists: true } = {
            workspaceId: existingTask.id,
            taskId: existingTask.task?.taskId || "",
            cwdWarning: "",
            reused: true,
            alreadyExists: true,
            payload: getPayload(),
          };
          resolveJiraCreate?.(reused);
          return reused;
        }
        if (config.jiraIssueRefs !== undefined)
          assertNoConflictingActiveTask(getState(), effectiveCwd, callerProfileId);
        // Preserved for the return shape — callers (telegram, etc.) historically
        // received an empty string when no conflict was detected. Always empty
        // now that conflicts throw, but kept for API stability.
        const cwdWarning = "";

        // --- Git worktree mode: actual disk operations (after guard) ---
        if (config.useWorktree) {
          if (!internal?.worktreeCreated) {
            await ensureWorktree(config.cwd, plannedBranch, { richErrorHandling: true });
          }

          worktreeBase = config.cwd;
          worktreeBranch = plannedBranch;
          log.info("createTaskWorkspace: worktree created", {
            treePath: plannedTreePath,
            branch: plannedBranch,
            base: config.cwd,
          });
        }
        const workspace = taskRunner.createTaskWorkspace({
          state: getState(),
          description: config.description,
          cwd: effectiveCwd,
          parentWorkspaceId: config.parentWorkspaceId,
          maxRounds: config.maxRounds,
          name: config.name,
          icon: config.icon,
          color: config.color,
          notes: config.notes,
          workerCommand: config.workerCommand,
          judgeCommand: config.judgeCommand,
          workerProvider: config.workerProvider,
          judgeProvider: config.judgeProvider,
          jiraMcpEnabled:
            internal?.jiraMcpEnabled === true ||
            (config.jiraMcpEnabled === true && Boolean(windowId) && !parseRemoteViewerId(windowId)),
          giteaMcpEnabled: internal?.giteaMcpEnabled === true,
          githubMcpEnabled:
            internal?.githubMcpEnabled === true ||
            (config.githubMcpEnabled === true && Boolean(windowId) && !parseRemoteViewerId(windowId)),
          gitlabMcpEnabled:
            internal?.gitlabMcpEnabled === true ||
            (config.gitlabMcpEnabled === true && Boolean(windowId) && !parseRemoteViewerId(windowId)),
          isolated: config.isolated === true,
          callerProfileId,
          reservedIds: internal?.reservedIds,
        });

        if (jiraIssueRefs?.length) {
          workspace.task.jiraIssueRefs = jiraIssueRefs;
          workspace.task.jiraIssueSnapshots = jiraIssueSnapshots;
          workspace.task.jiraPreparedSnapshot = jiraSelectedSnapshot;
        }

        // Store worktree metadata in task object
        if (worktreeBase) {
          workspace.task.worktreeBase = worktreeBase;
          workspace.task.worktreeBranch = worktreeBranch;
        }

        // Inherit gitRoots for non-worktree tasks running inside a multi-repo parent workspace
        if (Array.isArray(config.gitRoots) && config.gitRoots.length >= 2 && !config.useWorktree) {
          workspace.gitRoots = config.gitRoots;
        }

        // Write task files immediately so they're available in the Dashboard.
        // If this fails (disk full, permissions), don't persist a broken workspace.
        try {
          await taskRunner.writeInitialFiles(workspace.cwd, workspace.task);
          await internal?.afterFilesWritten?.(workspace);
        } catch (err) {
          log.error("createTaskWorkspace: failed to write initial task files", {
            workspaceId: workspace.id,
            cwd: workspace.cwd,
            err: (err as Error).message,
          });
          throw new Error(`Failed to create task files: ${(err as Error).message}`, { cause: err });
        }
        // saveWorkspace normalizes and persists — and, because this is a NEW
        // workspace, stamps `lastWorkedAt` (V2 plan allowlist: "creating a task
        // workspace"). No second stamp is needed here.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (this as any).saveWorkspace(workspace, undefined, {
          runtimeOwned: true,
          ...(config.activate === false && { deferActivation: true }),
          automationTaskGuard: internal?.automationParent,
        });
        if (config.repoBinding && jiraIssueRefs?.length && resolvedJiraIssues.length === jiraIssueRefs.length) {
          const binding = config.repoBinding;
          const preferences = new Map<string, { connectionId: string; projectKey: string }>();
          for (const issue of resolvedJiraIssues) {
            const projectKey = String(issue.projectKey || "")
              .trim()
              .toUpperCase();
            if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(projectKey)) continue;
            preferences.set(`${issue.ref.connectionId}\0${projectKey}`, {
              connectionId: issue.ref.connectionId,
              projectKey,
            });
          }
          if (preferences.size) {
            repoPreferenceSaved = true;
            try {
              await store.mutate((draft: AppState) => {
                const jira = draft.settings.integrations.jira as unknown as {
                  repoBindings?: Array<Record<string, unknown>>;
                };
                const existing = jira.repoBindings || [];
                for (const { connectionId: jiraConnectionId, projectKey } of preferences.values()) {
                  const preference = {
                    profileId: callerProfileId,
                    jiraConnectionId,
                    projectKey,
                    provider: binding.provider,
                    connectionId: binding.connectionId,
                    repoId: String(binding.repoId),
                    ...(binding.projectId ? { projectId: String(binding.projectId) } : {}),
                    repoName: String(binding.repoName),
                    remoteUrl: String(binding.remoteUrl),
                    baseBranch: String(binding.baseBranch),
                  };
                  const index = existing.findIndex(
                    (item) =>
                      item.profileId === callerProfileId &&
                      item.jiraConnectionId === jiraConnectionId &&
                      item.projectKey === projectKey,
                  );
                  if (index >= 0) existing[index] = preference;
                  else existing.push(preference);
                }
                jira.repoBindings = existing.slice(-500);
              });
            } catch (error) {
              repoPreferenceSaved = false;
              log.warn("Jira task was created but its repository preference could not be saved", {
                profileId: callerProfileId,
                error: String(error),
              });
            }
          }
        }
        // If running in a git worktree, remove any "Worktree of" entry that
        // syncWorktrees may have created for the same directory before the task
        // workspace was registered (race-condition cleanup).
        if (worktreeBase) {
          const taskCwd = workspace.cwd || "";
          const taskProfileId = workspace.profileId || "default";
          // Scoped by profile as well as cwd. Two profiles legitimately hold
          // workspaces at the same path (CLAUDE.md: profiles group workspaces,
          // they do not isolate storage), and a cwd-only filter silently deleted
          // the other profile's worktree entry.
          const isReplacedWorktree = (w: WorkspaceState): boolean =>
            w.id !== workspace.id &&
            w.cwd === taskCwd &&
            (w.notes || "").startsWith("Worktree of ") &&
            (w.profileId || "default") === taskProfileId;
          const replaced = getState().workspaces.filter(isReplacedWorktree);
          await store.mutate((draft: AppState) => {
            draft.workspaces = draft.workspaces.filter((w) => !isReplacedWorktree(w));
          });
          // The discovered entry is gone for good — same lifecycle as any other
          // workspace removal, including its notification history.
          for (const removed of replaced) {
            void finalizeWorkspaceRemoval(removed);
          }
        }
        // Activate the new workspace unless the caller explicitly opted out
        // (e.g. Telegram-driven creation, where the user is in another workspace
        // and shouldn't have their UI yanked away). Use the slot-aware variant
        // when the calling window is known — otherwise the global update alone
        // leaves the per-window slot stuck on the previous workspace and the UI
        // flickers (same root cause as openAzurePullRequest).
        if (config.activate !== false) {
          if (windowId) {
            // activateWorkspaceInWindow refuses cross-profile mutation. That's
            // expected when a remote/UI client triggers task creation under a
            // parent in another profile (the new task inherits the parent's
            // profile, not the caller's window). Treat that as "task created
            // but don't yank the slot"; broadcastState so the new entry shows
            // up everywhere it should.
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (this as any).activateWorkspaceInWindow(workspace.id, windowId);
            } catch (err) {
              log.info("createTaskWorkspace: skipping slot activation (cross-profile)", {
                workspaceId: workspace.id,
                windowId,
                err: (err as Error).message,
              });
              broadcastState();
            }
          } else {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (this as any).activateWorkspace(workspace.id);
          }
        } else {
          broadcastState();
        }
        const created: JiraTaskCreateResult = {
          workspaceId: workspace.id,
          taskId: workspace.task.taskId,
          cwdWarning,
          ...(repoPreferenceSaved !== undefined ? { repoPreferenceSaved } : {}),
          payload: getPayload(),
        };
        resolveJiraCreate?.(created);
        return created;
      } finally {
        if (jiraCreateKey && jiraTaskCreationsInFlight.get(jiraCreateKey) === jiraCreatePromise) {
          jiraTaskCreationsInFlight.delete(jiraCreateKey);
          resolveJiraCreate?.(null);
        }
      }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async startTask(workspaceId: any, windowId?: string) {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      // Close the loop: createTaskWorkspace allows multiple inert tasks at the
      // same cwd, so the user could end up with two paused tasks pointing at
      // the same directory. Starting one is fine; starting BOTH would put two
      // worker agents in the same worktree, racing on TASK_LOG.jsonl and
      // source files. Refuse the second start with the same message the
      // create path uses, so the error is consistent across surfaces.
      const workspace = findWorkspace(getState(), String(workspaceId));
      const task = workspace?.task;
      // Drift only guards the first start. A later start (continue, retry, restart after a reset) resumes work
      // the user already approved; Jira's `updated` moves on every comment or transition, so re-checking would
      // block it for good — and a task cannot be prepared again.
      const isRestart = Boolean(task?.state && task.state !== "idle") || task?.needsContextClear === true;
      if (task?.jiraIssueSnapshots?.length && !isRestart) {
        const jiraRuntime = this as unknown as JiraTaskPreviewRuntime;
        // Without a window (Telegram, internal MCP) the workspace's own profile is the trusted Jira context.
        const taskProfileId = String(workspace?.profileId || "default");
        const resolved = await withinJiraLookupBudget(
          Promise.all(
            task.jiraIssueSnapshots.map((snapshot: JiraIssueSnapshot) => {
              const input = { connectionId: snapshot.ref.connectionId, issueId: snapshot.ref.issueId };
              return windowId
                ? jiraRuntime.jiraGetIssue(input, windowId)
                : jiraRuntime.jiraRemoteGetIssue(input, taskProfileId);
            }),
          ),
          Date.now() + JIRA_TASK_LOOKUP_BUDGET_MS,
        );
        const drift = resolved.flatMap((issue, index) => {
          const result = verifyJiraIssueSnapshot(task.jiraIssueSnapshots![index], issue);
          return result.drifted
            ? [{ issueKey: task.jiraIssueSnapshots![index].ref.issueKey, fields: result.fields }]
            : [];
        });
        if (drift.length) {
          throw new Error(
            `Jira task context changed since preparation (${drift.map((entry) => `${entry.issueKey}: ${entry.fields.join(", ")}`).join("; ")}). Review the issues and prepare the task again.`,
          );
        }
      }
      // The Jira awaits above can outlive another start of a task at the same cwd: judge against the state now.
      const state = getState();
      const current = findWorkspace(state, String(workspaceId));
      if (current?.kind === "task" && current.cwd) {
        assertNoConflictingActiveTask(state, current.cwd, current.profileId || "default", current.id);
      }
      if (current?.task?.state === "idle" && current.task.agentsChanged?.length)
        await restartChangedTaskAgents?.(String(workspaceId));
      const result = await taskRunner.startTask(workspaceId);
      // Starting a task IS work — but only when the runner accepted it.
      if (result) await recordWorkspaceWork(String(workspaceId), windowId);
      return { ok: result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stopTask(workspaceId: any, windowId?: string) {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const result = taskRunner.stopTask(workspaceId);
      return { ok: result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pauseTask(workspaceId: any, windowId?: string) {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const result = taskRunner.pauseTask(workspaceId);
      return { ok: result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async resumeTask(workspaceId: any, windowId?: string): Promise<TaskActionResult<Payload>> {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const id = String(workspaceId);
      // Krok 6 — a startup recovery candidate needs the FULL recovery path
      // (re-spawn the dead PTYs, stash the recovery prompt, fire the deferred
      // idle). Plain resumeTask only flips state and can't respawn PTYs, so a
      // Dashboard/Sidebar "Continue" on such a task did nothing (incident B).
      // Delegate to the recovery executor, which owns that path — and, since
      // V6, the per-workspace lock that makes a Dashboard Resume and a dialog
      // Continue on the same task two ordered requests instead of two
      // concurrent ones (V6 review, §"P1 — recovery `stale`", oprava 6). The
      // candidate is re-read inside that lock, so a decision another window
      // settled while this one waited answers `stale` rather than resuming a
      // task that has already been reset.
      if (getRecoveryCandidates().some((c) => c.workspaceId === id)) {
        log.info("resumeTask: delegating recovery candidate to applyTaskRecovery", { workspaceId: id });
        // The result is AWAITED rather than returned directly, so the
        // allowlisted stamp still happens: clicking Continue on a recovery
        // candidate is explicit user work, and returning early skipped it
        // entirely (V3 review, §4 P2).
        //
        // The delegation goes to the INTERNAL executor: this wrapper owns the
        // stamp for its own endpoint, so routing through the interactive one
        // would credit the same click twice (V5 review, §"P1 — recovery dialog
        // obchází work stamp").
        //
        // The gate is this candidate's OWN outcome, not the batch's `ok`: only
        // a genuine "continued" — agent resumed and its session up — is work.
        // A refused resume, a dangling attached Primary or a session that
        // never came up leaves the workspace exactly where it was (V4 review,
        // §"P1 — task recovery hlásí úspěch", oprava 2).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const recovered = await (this as any).applyTaskRecovery({ [id]: "continue" }, { origin: "internal" });
        if (recovered?.outcomes?.[id] !== "continued") return recovered;
        await recordWorkspaceWork(id, windowId);
        return { ...recovered, payload: getPayload() };
      }
      // Resume re-spawns worker/judge PTYs, so the same guard as startTask
      // applies — refuse if another task in this profile is already actively
      // touching the same cwd.
      const state = getState();
      const workspace = findWorkspace(state, id);
      if (workspace?.kind === "task" && workspace.cwd) {
        assertNoConflictingActiveTask(state, workspace.cwd, workspace.profileId || "default", workspace.id);
      }
      const result = taskRunner.resumeTask(workspaceId);
      if (result) await recordWorkspaceWork(id, windowId);
      return { ok: !!result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async resetTask(workspaceId: any, windowId?: string): Promise<TaskActionResult<Payload>> {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const id = String(workspaceId);
      // Reset used to bypass the recovery executor entirely: it flipped the
      // task to `idle` while the candidate stayed in the dialog, whose next
      // Retry was then refused as a task that no longer needs recovering
      // (V6 review, §"P1 — recovery `stale`", the second gap). A reset of a
      // candidate IS the `fresh` decision, so it takes the same path, the
      // same lock and the same settlement — and, exactly like resumeTask,
      // delegates INTERNALLY and keeps the single stamp here.
      if (getRecoveryCandidates().some((c) => c.workspaceId === id)) {
        log.info("resetTask: delegating recovery candidate to applyTaskRecovery", { workspaceId: id });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const recovered = await (this as any).applyTaskRecovery({ [id]: "fresh" }, { origin: "internal" });
        if (recovered?.outcomes?.[id] !== "fresh") return recovered;
        await recordWorkspaceWork(id, windowId);
        return { ...recovered, payload: getPayload() };
      }
      const result = await taskRunner.resetTask(workspaceId);
      if (result) await recordWorkspaceWork(id, windowId);
      return { ok: !!result, payload: getPayload() };
    },
    /**
     * Rewrites the agents and the round limit of an idle standard task. The panels are swapped in
     * state only; a CLI that is already running keeps its process until the next Start restarts it.
     */
    async updateTaskSettings(
      workspaceId: string,
      patch: {
        workerProvider?: ParsedProviderConfig & { extra?: Record<string, unknown> };
        judgeProvider?: ParsedProviderConfig & { extra?: Record<string, unknown> };
        maxRounds?: number;
      },
      windowId?: string,
    ) {
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const before = assertTaskSettingsEditable(getState(), workspaceId);
      const taskId = before.task!.taskId;
      const roles: Array<[TaskAgentRole, (ParsedProviderConfig & { extra?: Record<string, unknown> }) | undefined]> = [
        ["worker", patch.workerProvider],
        ["judge", patch.judgeProvider],
      ];
      for (const [role, config] of roles) {
        if (!config) continue;
        const choice = PROVIDER_CHOICES.find((item) => item.id === config.providerId);
        if (!choice) throw new Error(`Unknown agent: ${config.providerId}`);
        if (config.effort && !choice.effortLevels.includes(config.effort))
          throw new Error(`${choice.name} does not support the effort level "${config.effort}".`);
        const current = storedConfig(before.task!, role);
        if (current?.providerId !== config.providerId) {
          const availability = await getProvider(config.providerId).checkAvailability();
          if (!availability.available) {
            const reason = availability.error ? `: ${availability.error}` : ".";
            throw new Error(`${choice.name} is not available on this machine${reason}`);
          }
        }
      }
      await store.mutate((draft: AppState) => {
        assertWorkspaceInViewerProfile(workspaceId, windowId);
        const workspace = assertTaskSettingsEditable(draft, workspaceId, taskId);
        const task = workspace.task!;
        if (patch.maxRounds !== undefined) task.maxRounds = patch.maxRounds;
        for (const [role, config] of roles) {
          if (!config) continue;
          const panelId = role === "worker" ? task.workerPanelId : task.judgePanelId;
          const previousCommand = workspace.panels.find((panel: PanelState) => panel.id === panelId)?.command;
          const previous = storedConfig(task, role);
          const next = windowId?.startsWith("remote:")
            ? { ...config, skipPermissions: previous?.skipPermissions ?? false }
            : config;
          swapTaskAgent(workspace, role, previous?.extra ? { ...next, extra: previous.extra } : next);
          const nextCommand = workspace.panels.find((panel: PanelState) => panel.id === panelId)?.command;
          if (nextCommand !== previousCommand && !task.agentsChanged?.includes(role))
            task.agentsChanged = [...(task.agentsChanged ?? []), role];
        }
      });
      broadcastState();
      return { ok: true, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async updateTaskDescription(workspaceId: any, description: any, windowId?: string) {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const id = String(workspaceId || "");
      const desc = String(description ?? "");
      const workspace = findWorkspace(getState(), id);
      if (!workspace || workspace.kind !== "task" || !workspace.task) {
        log.warn("updateTaskDescription: not a task workspace", { workspaceId: id });
        return { ok: false, payload: getPayload() };
      }
      const taskId = workspace.task.taskId;
      const cwd = workspace.cwd;
      try {
        await updateTaskDescriptionFile(cwd, taskId, desc, log);
      } catch (err) {
        log.warn("updateTaskDescription: failed to write TASK.md", {
          workspaceId: id,
          err: (err as Error).message,
        });
        return { ok: false, payload: getPayload() };
      }
      // Mirror the change in memory so the dashboard updates immediately
      // without having to wait for the next startTask refresh.
      await store.mutate((draft: AppState) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ws = draft.workspaces.find((w: any) => w.id === id);
        if (ws?.task) {
          ws.task.description = desc;
          if (!ws.name || ws.name === "Task workspace") {
            const trimmed = desc.trim();
            if (trimmed) {
              ws.name = trimmed.length > 50 ? trimmed.slice(0, 47) + "..." : trimmed;
            }
          }
        }
      });
      // Editing the brief IS work — the write to TASK.md already succeeded.
      await recordWorkspaceWork(id, windowId);
      broadcastState();
      return { ok: true, payload: getPayload() };
    },
    async rejectTaskVerdict(workspaceId: string, feedback: string, windowId?: string) {
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const result = await taskRunner.rejectTaskVerdict(workspaceId, feedback);
      // Rejecting a verdict with feedback is the user answering the loop —
      // work, like answerCompanionTask (V2 plan allowlist).
      if (result) await recordWorkspaceWork(workspaceId, windowId);
      return { ok: result, payload: getPayload() };
    },
    async resendTaskInstruction(workspaceId: string, role: "worker" | "judge", windowId?: string) {
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const result = await taskRunner.resendLastInstruction(workspaceId, role);
      return { ok: result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTaskStatus(workspaceId: any) {
      return taskRunner.getTaskState(workspaceId);
    },

    /**
     * Attach a Companion (Reviewer/Planner/Consultant/Critic) to an existing
     * live conversation — plan §8.1. Every authoritative input (source
     * workspace/panel, effective cwd, parent, profile) is derived from
     * `sourceSessionId` server-side; the client cannot supply its own cwd or
     * profile. Creates a new "attached" task workspace with only a Dashboard
     * + Companion panel — the Primary keeps living in its own workspace.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createCompanionTask(config: any, windowId?: string) {
      const state = getState();
      const sourceSessionId = String(config.sourceSessionId || "");
      const parts = sourceSessionId.split(":");
      if (parts.length < 2) {
        throw new Error('createCompanionTask: sourceSessionId must be "<workspaceId>:<panelId>"');
      }
      const sourceWorkspaceId = parts.slice(0, -1).join(":");
      const sourcePanelId = parts[parts.length - 1];

      // Cross-profile refusal before anything else touches disk/state.
      assertWorkspaceInViewerProfile(sourceWorkspaceId, windowId);

      const sourceWorkspace = findWorkspace(state, sourceWorkspaceId);
      if (!sourceWorkspace) {
        throw new Error("The source conversation's workspace no longer exists.");
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sourcePanel = (sourceWorkspace.panels || []).find((p: any) => p.id === sourcePanelId);
      if (!sourcePanel) {
        throw new Error("The source conversation's panel no longer exists.");
      }
      // Prefer a genuinely live session over a merely persistent panel — an
      // "existing conversation" that isn't currently running can't receive
      // the capture prompt at all.
      if (!sessions.hasSession(sourceSessionId)) {
        throw new Error("The Primary conversation isn't currently running. Open it and try again.");
      }

      const effectiveCwd = sourcePanel.cwd || sourceWorkspace.cwd;
      const callerProfileId = resolveCallerProfileId(state, windowId, sourceWorkspaceId);
      // Same profile-aware same-cwd guard the standard create path uses.
      assertNoConflictingActiveTask(state, effectiveCwd, callerProfileId);

      // Refuse a second active companion loop over the same source session.
      const duplicate = state.workspaces.find(
        (w) =>
          w.kind === "task" &&
          w.task?.mode === "attached" &&
          w.task.workerWorkspaceId === sourceWorkspaceId &&
          w.task.workerPanelId === sourcePanelId &&
          w.task.state !== "completed" &&
          w.task.state !== "failed",
      );
      if (duplicate) {
        throw new Error(`A companion loop ("${duplicate.name}") is already attached to this conversation.`);
      }

      const workspace = taskRunner.createCompanionTaskWorkspace({
        state,
        workerWorkspaceId: sourceWorkspaceId,
        workerPanelId: sourcePanelId,
        primaryProvider: config.primaryProvider || null,
        companionRole: config.companionRole,
        companionProvider: config.companionProvider,
        companionCommand: config.companionCommand,
        focus: config.focus,
        maxRounds: config.maxRounds,
        autoStartAfterCapture: config.autoStartAfterCapture,
        callerProfileId,
      });

      try {
        await taskRunner.writeCompanionFiles(workspace.cwd, workspace.task);
      } catch (err) {
        log.error("createCompanionTask: failed to write initial companion files", {
          workspaceId: workspace.id,
          cwd: workspace.cwd,
          err: (err as Error).message,
        });
        throw new Error(`Failed to create companion task files: ${(err as Error).message}`, { cause: err });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (this as any).saveWorkspace(workspace);

      if (config.activate !== false) {
        if (windowId) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (this as any).activateWorkspaceInWindow(workspace.id, windowId);
          } catch (err) {
            log.info("createCompanionTask: skipping slot activation (cross-profile)", {
              workspaceId: workspace.id,
              windowId,
              err: (err as Error).message,
            });
            broadcastState();
          }
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (this as any).activateWorkspace(workspace.id);
        }
      } else {
        broadcastState();
      }

      return { workspaceId: workspace.id, payload: getPayload() };
    },

    /**
     * Explicit answer action for a `needs-input` companion verdict — the
     * only legitimate way out of `awaiting-user` besides Pause/Reset (plan
     * §8.5). Never a plain Continue, which would bypass the question.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async answerCompanionTask(workspaceId: any, questionIds: any, answer: any, windowId?: string) {
      assertWorkspaceInViewerProfile(String(workspaceId), windowId);
      const ids = Array.isArray(questionIds) ? questionIds.map(String) : [];
      // Read before the call, which refuses a second answer at once: the
      // dashboard must say that one is on its way, not that the task stopped
      // waiting for an answer.
      const answerInFlight = taskRunner.isCompanionAnswerInFlight?.(String(workspaceId)) === true;
      const result = await taskRunner.answerCompanionTask(String(workspaceId), ids, String(answer || ""));
      // Answering a question the task asked for IS work (V2 plan allowlist).
      if (result) await recordWorkspaceWork(String(workspaceId), windowId);
      return {
        ok: result,
        ...(!result && answerInFlight ? { reason: "answer-in-flight" } : {}),
        payload: getPayload(),
      };
    },

    /**
     * Apply the user's per-task recovery decisions, collected by the dialog
     * (or auto-generated when the dialog is suppressed; see setImmediate at
     * the end of createRuntime).
     *
     * For each candidate:
     *   - "skip"     → leave paused. The task stays in AppState and the user
     *                  can resume it later from the dashboard the normal way.
     *   - "fresh"    → reset rounds and start over (clears history, recreates
     *                  WORK_LOCK). Use when the previous attempt was so broken
     *                  that re-orienting from disk would mislead the agent.
     *   - "continue" → re-spawn worker AND judge PTY sessions, and stash a
     *                  recovery prompt on the task (`showerResumePrompt`).
     *                  When the freshly-spawned agent emits its first idle
     *                  signal, the task runner injects this prompt instead of
     *                  the standard initial prompt — the agent re-orients
     *                  from disk and continues. This is the pure-prompt path:
     *                  no `--continue` flag, no transcript replay.
     *
     * Every processed candidate reports its OWN outcome and `ok` is derived
     * from them, so a refused resume, a dangling attached Primary or a session
     * that never came up can no longer present the batch as a clean success
     * (V4 review, P1 "task recovery hlasi uspech"). A candidate that did not
     * fail leaves the list so a redrive can't double-spawn; a FAILED one
     * deliberately stays, because a half-recovered task that silently vanishes
     * from the dialog is exactly the state the user cannot diagnose.
     *
     * `origin` separates WHO asked from WHAT was done (V5 review, §"P1 —
     * recovery dialog obchází work stamp"). Recovery is only ever entered by a
     * person clicking Resume / Start fresh / Resume all, and that click is
     * work in exactly the same sense the Dashboard's Continue is — but the
     * stamp used to live in the `resumeTask` wrapper, so the dialog's own
     * buttons, which call this method directly, stamped nothing. Now
     * `origin: "interactive"` stamps each `continued` and each `fresh` exactly
     * once; `origin: "internal"` (the `resumeTask` delegation, and any future
     * automatic recovery) stamps nothing and leaves the stamp to its caller,
     * so neither path can double-count.
     *
     * Every REQUESTED id gets an outcome, including one that is no longer a
     * candidate: two windows can hold the same dialog, and the loser used to
     * get a response with its key silently missing, which the renderer read as
     * success. That case is now `stale` — settled, not failed, no stamp.
     */
    async applyTaskRecovery(
      decisions: Record<string, string>,
      options?: { origin?: RecoveryOrigin; viewerId?: string },
    ): Promise<RecoveryResult<Payload>> {
      const outcomes: Record<string, RecoveryOutcome> = {};
      // The candidate list is the AUTHORITY on what each decision targets and
      // who owns it — never the caller's active workspace, a cwd or a name.
      const profileByWorkspace = new Map<string, string>();
      // EVERY requested workspace enters its OWN queue immediately.
      //
      // The batch used to be a sequential `for ... await` over the decisions,
      // which quietly re-serialized what the per-key queue exists to keep
      // apart: `Resume all` waited for the first workspace to finish before
      // the second was even enqueued, so one hanging PTY start stalled every
      // other task in the dialog (V7 review, §"P2 performance/UX — jeden
      // recovery batch blokuje nezávislá workspace"). The queue's scope is the
      // KEY, not the user's click: same id serialized, different ids
      // independent.
      //
      // Each entry still goes through `recoveryQueue.run`, so a second batch
      // naming the same workspace queues behind this one and re-reads the
      // candidate inside the lock — the loser sees the world the winner left
      // and reports `stale`. `Promise.all` preserves request order, so the
      // response and the stamping below stay deterministic, and a candidate
      // that fails is just its own `failed` outcome: it neither delays nor
      // cancels the start or the settlement of any other id.
      const settled = await Promise.all(
        Object.entries(decisions).map(([workspaceId, decision]) =>
          recoveryQueue.run(workspaceId, async () => {
            // The candidate is read INSIDE the lock — a snapshot taken before
            // the first `await` is exactly what made two concurrent decisions
            // possible.
            const candidate = getRecoveryCandidates().find((c) => c.workspaceId === workspaceId);
            const profileId = candidate ? candidate.profileId || "default" : undefined;
            const outcome = await settleRecoveryDecision(workspaceId, decision, candidate);
            return { workspaceId, outcome, profileId };
          }),
        ),
      );
      // Collected only once everything has settled, so nothing is stamped or
      // reported on behalf of a decision still in flight.
      for (const entry of settled) {
        outcomes[entry.workspaceId] = entry.outcome;
        if (entry.profileId !== undefined) profileByWorkspace.set(entry.workspaceId, entry.profileId);
      }
      return finalizeRecovery(outcomes, profileByWorkspace, options);
    },
    /**
     * The INTERACTIVE recovery endpoint — the one the IPC handler and the
     * remote route are wired to, and the only path a human decision travels.
     * `viewerId` is the desktop window id or the remote viewer id, so the
     * stamp is credited in the caller's own context.
     */
    async resolveTaskRecovery(decisions: Record<string, string>, viewerId?: string): Promise<RecoveryResult<Payload>> {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (this as any).applyTaskRecovery(decisions, { origin: "interactive", viewerId });
    },
  };
}
