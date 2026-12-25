import { findWorkspace, markWorkspaceWorked } from "./runtime-utils.js";
import { COMPANION_ROLE_DISPLAY_NAMES } from "./agent-task-runner.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import {
  validateSandboxHostCommands,
  normalizeSandboxHostCommands,
  cloneSandboxHostCommands,
  sandboxDescendants,
  SANDBOX_MAX_WORKSPACE_DOMAINS,
} from "../shared/sandbox.js";
import { hostCommandsScriptProblem } from "./sandbox/host-commands.js";
import { mkdir } from "node:fs/promises";
import { expandWorkspaceHome } from "./workspace-path.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { normalizeWorkspace, createSessionId } from "./default-state.js";
import { NativeWorkspaceError } from "./native-workspace-errors.js";
import { carryOverSourceBaseline } from "../shared/review-source-identity.js";
import { insertWorkspace } from "./workspace-order.js";
import { isReviewProviderId } from "../shared/review-providers.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimeWindows } from "./runtime-windows.js";
import type { createRuntimeTaskAgents } from "./runtime-task-agents.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { createRuntimeWorkspaceRemoval } from "./runtime-workspace-removal.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeWorkspaceSaveLate {
  readonly taskRunner: Untyped;
  readonly syncSessionSignalsWithState: () => void;
  readonly ensureVisibleSession: (...args: Untyped[]) => Untyped;
  readonly refreshAzure: () => Promise<unknown>;
}

export interface RuntimeWorkspaceSaveCtx {
  late: RuntimeWorkspaceSaveLate;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  getState: () => AppState;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  assertMobileWorkspaceProfile: (state: AppState, profileId: string, viewerId?: string) => void;
  findActiveCompanionSource: ReturnType<typeof createRuntimeTaskAgents>["findActiveCompanionSource"];
  findAttachedCompanionsFor: ReturnType<typeof createRuntimeTaskAgents>["findAttachedCompanionsFor"];
  store: Untyped;
  getViewerActiveWorkspaceId: (viewerId: string | undefined) => string;
  shared: RuntimeSharedState;
  emitNotificationTargetRemoved: ReturnType<typeof createRuntimeWorkspaceRemoval>["emitNotificationTargetRemoved"];
  azureReviewStore: Untyped;
  refreshProvider: ReturnType<typeof createRuntimeProviderManagers>["refreshProvider"];
  sessions: Untyped;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  broadcastState: () => void;
  syncTreeDirWatchers: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  gitProviderForRemote: ReturnType<typeof createRuntimeWindows>["gitProviderForRemote"];
  finalizeWorkspaceRemoval: ReturnType<typeof createRuntimeWorkspaceRemoval>["finalizeWorkspaceRemoval"];
}

export function createRuntimeWorkspaceSave(ctx: RuntimeWorkspaceSaveCtx) {
  const {
    late,
    getWindowProfileId,
    getState,
    assertWorkspaceInViewerProfile,
    assertMobileWorkspaceProfile,
    findActiveCompanionSource,
    findAttachedCompanionsFor,
    store,
    getViewerActiveWorkspaceId,
    shared,
    emitNotificationTargetRemoved,
    azureReviewStore,
    refreshProvider,
    sessions,
    refreshGit,
    broadcastState,
    syncTreeDirWatchers,
    getPayload,
    gitProviderForRemote,
    finalizeWorkspaceRemoval,
  } = ctx;

  return {
    api: {
      async saveWorkspace(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        workspace: any,
        windowId?: string,
        options: {
          runtimeOwned?: boolean;
          deferActivation?: boolean;
          automationTaskGuard?: { id: string; profileId: string; cwd: string; updatedAt: string };
          mobileCreation?: { profileId: string; directoryChecked?: boolean };
        } = {},
      ) {
        log.debug("saveWorkspace: called", {
          workspaceId: workspace?.id,
          name: workspace?.name,
          kind: workspace?.kind,
          incomingProfileId: workspace?.profileId || null,
          callerProfileId: getWindowProfileId(windowId) || null,
          stateProfileIds: (getState().profiles || []).map((p) => p.id),
        });

        // Cross-profile validation. saveWorkspace covers two paths:
        // (1) edit existing — the workspace must already live in the caller
        //     window's profile, AND the incoming profileId must match (no
        //     stealth "move to another profile" via this endpoint);
        // (2) create new — the incoming profileId must match the caller's
        //     profile (no creating in someone else's profile).
        const slotProfileId = getWindowProfileId(windowId);
        if (slotProfileId) {
          const incomingProfileId = workspace?.profileId || "default";
          if (workspace?.id) {
            assertWorkspaceInViewerProfile(workspace.id, windowId);
          }
          if (incomingProfileId !== slotProfileId) {
            throw new Error(
              `Cross-profile refused: saveWorkspace payload targets profile ${incomingProfileId}, window ${windowId} is bound to ${slotProfileId}.`,
            );
          }
        }

        // A panel that disappears from workspace.panels gets its live session
        // torn down by sessions.syncWithState below. If that panel is the
        // Primary of an active attached companion task, closing/removing it
        // would silently orphan the loop — refuse the same way deleteWorkspace
        // does for the whole workspace.
        const priorWorkspace = workspace?.id ? findWorkspace(getState(), workspace.id) : null;
        const mobileCreation = priorWorkspace ? undefined : options.mobileCreation;
        if (mobileCreation) assertMobileWorkspaceProfile(getState(), mobileCreation.profileId, windowId);
        const orphanedCompanionIds: string[] = [];
        if (Array.isArray(priorWorkspace?.panels) && Array.isArray(workspace?.panels)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const nextPanelIds = new Set(workspace.panels.map((p: any) => p.id));
          const priorPanels = priorWorkspace!.panels as Array<{ id: string }>;
          const removedPanelIds = priorPanels.map((p) => p.id).filter((id: string) => !nextPanelIds.has(id));
          for (const removedPanelId of removedPanelIds) {
            const activeCompanionSource = findActiveCompanionSource(getState(), workspace.id, removedPanelId);
            if (activeCompanionSource) {
              const roleLabel =
                COMPANION_ROLE_DISPLAY_NAMES[
                  activeCompanionSource.task.companionRole as keyof typeof COMPANION_ROLE_DISPLAY_NAMES
                ] || "Companion";
              throw new Error(
                `Cannot close this tab: its Primary conversation is currently shown in the ${roleLabel} loop "${formatWorkspaceDisplayName(activeCompanionSource)}". Finish or delete that companion task first.`,
              );
            }
            // Inactive companion loops don't block the close, but they do lose
            // their Primary — collected now, flagged after the save lands.
            for (const ws of findAttachedCompanionsFor(getState(), workspace.id, removedPanelId)) {
              orphanedCompanionIds.push(ws.id);
            }
          }
        }

        // Host commands are configuration edited in the dialog, so a bad entry is refused here with a sentence the
        // dialog shows. A remote viewer's copy is never used, and a task or automation takes its parent's list below.
        // Only an isolated workspace uses them: with isolation off the list is hidden, and an invalid entry is dropped
        // by normalization instead of blocking the save.
        if (
          !parseRemoteViewerId(windowId) &&
          workspace?.kind !== "task" &&
          workspace?.kind !== "automation" &&
          workspace?.sandboxEnabled === true
        ) {
          const problem =
            validateSandboxHostCommands(workspace?.sandboxHostCommands, process.platform) ??
            hostCommandsScriptProblem(normalizeSandboxHostCommands(workspace?.sandboxHostCommands), process.platform);
          if (problem) throw new Error(problem);
        }

        // The phone's directory workflow already checked the folder. Directory creation is a separate action.
        if (!mobileCreation?.directoryChecked && workspace.cwd && workspace.kind !== "docker") {
          await mkdir(expandWorkspaceHome(workspace.cwd), { recursive: true }).catch(() => {});
        }

        // Panel removal is what a closed tab actually is, and this is the only
        // authoritative place it happens. Read from the pre-mutation snapshot the
        // companion guard above already took, and compared against committed
        // state afterwards — so any refusal that throws before the commit emits
        // nothing and the renderer keeps its history.
        const savedWorkspaceId = String(workspace.id || "");
        const priorPanelIds = ((priorWorkspace?.panels as Array<{ id: string }> | undefined) || []).map(
          (panel) => panel.id,
        );

        await store.mutate((draft: AppState) => {
          if (mobileCreation) assertMobileWorkspaceProfile(draft, mobileCreation.profileId, windowId);
          const normalized = normalizeWorkspace(workspace);
          const storedWorkspace = draft.workspaces.find((item) => item.id === normalized.id);
          if (mobileCreation && (storedWorkspace || normalized.profileId !== mobileCreation.profileId)) {
            throw new NativeWorkspaceError("workspace-changed");
          }
          const storedKind = storedWorkspace?.kind;
          // The destination rules change only through their own handlers: a saved copy of the workspace, from the
          // desktop too, is older than the last answer to a sandbox and must not write it back.
          if (storedWorkspace) {
            normalized.sandboxAllowedDomains = [...(storedWorkspace.sandboxAllowedDomains ?? [])];
            normalized.sandboxBlockedDomains = [...(storedWorkspace.sandboxBlockedDomains ?? [])];
          }
          // A task or automation runs the host commands of the workspace it came from, and only those: its own copy
          // is whatever the parent has now, never what a save of the task carries.
          if (normalized.kind === "task" || normalized.kind === "automation") {
            const source = storedWorkspace ?? normalized;
            const parentId =
              normalized.kind === "task" ? source.task?.parentWorkspaceId : source.automation?.parentWorkspaceId;
            normalized.sandboxHostCommands = cloneSandboxHostCommands(
              draft.workspaces.find((item) => item.id === parentId)?.sandboxHostCommands,
            );
          }
          // Only the verified GitHub link action may change these associations.
          delete normalized.githubPullRequestLinks;
          if (storedWorkspace?.githubPullRequestLinks) {
            normalized.githubPullRequestLinks = storedWorkspace.githubPullRequestLinks;
          }
          // Issue links and the development source are set only by the verified link/unlink and start
          // development actions: they drive resuming a workspace, the issue agent and the "Fixes #N" picker.
          delete normalized.giteaIssue;
          if (storedWorkspace?.giteaIssue) normalized.giteaIssue = storedWorkspace.giteaIssue;
          delete normalized.githubWorkItems;
          if (storedWorkspace?.githubWorkItems) normalized.githubWorkItems = storedWorkspace.githubWorkItems;
          // Only the verified GitLab issue start-development action may set this identity. Preserve it
          // when a renderer saves the workspace or a quickfix is promoted into a review workspace.
          delete normalized.gitlabIssueSource;
          if (storedWorkspace?.gitlabIssueSource) normalized.gitlabIssueSource = storedWorkspace.gitlabIssueSource;
          if (normalized.quickfix) {
            const storedQuickfix = storedWorkspace?.quickfix;
            delete normalized.quickfix.hasGitHubIssueContext;
            if (storedQuickfix?.hasGitHubIssueContext) normalized.quickfix.hasGitHubIssueContext = true;
            delete normalized.quickfix.initialCommit;
            if (storedQuickfix?.initialCommit) normalized.quickfix.initialCommit = true;
            normalized.quickfix.githubPullRequestSource = storedQuickfix?.githubPullRequestSource;
            normalized.quickfix.githubProjectDraftSource = storedQuickfix?.githubProjectDraftSource;
            normalized.quickfix.gitlabIssueSource = storedQuickfix?.gitlabIssueSource;
          }
          if (storedKind && (storedKind === "group") !== (normalized.kind === "group")) {
            throw new Error("A workspace cannot be turned into a group or the other way round.");
          }
          if (options.automationTaskGuard) {
            const guard = options.automationTaskGuard;
            const parent = draft.workspaces.find((item) => item.id === guard.id && item.kind === "automation");
            if (
              !parent?.automation?.enabled ||
              parent.automation.updatedAt !== guard.updatedAt ||
              parent.cwd !== guard.cwd ||
              (parent.profileId || "default") !== guard.profileId ||
              normalized.kind !== "task" ||
              normalized.task?.parentWorkspaceId !== guard.id ||
              (normalized.profileId || "default") !== guard.profileId
            )
              throw new Error("Automation changed while creating its task");
            normalized.jiraMcpEnabled = normalized.jiraMcpEnabled === true && parent.jiraMcpEnabled === true;
            normalized.githubMcpEnabled = normalized.githubMcpEnabled === true && parent.githubMcpEnabled === true;
            normalized.gitlabMcpEnabled = normalized.gitlabMcpEnabled === true && parent.gitlabMcpEnabled === true;
            normalized.giteaMcpEnabled = normalized.giteaMcpEnabled === true && parent.giteaMcpEnabled === true;
            if (parent.sandboxEnabled && !normalized.sandboxEnabled) {
              normalized.sandboxEnabled = true;
              normalized.sandboxAllowedDomains = [...(parent.sandboxAllowedDomains || [])];
              normalized.sandboxBlockedDomains = [...(parent.sandboxBlockedDomains || [])];
              normalized.sandboxKeychainRead = parent.sandboxKeychainRead === true;
            }
          }
          if (!options.runtimeOwned) {
            const storedAutomation = draft.workspaces.find((item) => item.id === normalized.id);
            if (storedAutomation?.kind === "automation") {
              normalized.kind = "automation";
              normalized.automation = storedAutomation.automation;
              // Tab notes are the user's own text, not part of the definition, so they are the one panel field kept.
              const incomingNotes = new Map((normalized.panels || []).map((panel) => [panel.id, panel.notes]));
              normalized.panels = storedAutomation.panels.map((panel) => {
                const notes = incomingNotes.get(panel.id);
                return typeof notes === "string" ? { ...panel, notes } : panel;
              });
              normalized.cwd = storedAutomation.cwd;
              normalized.jiraMcpEnabled = storedAutomation.jiraMcpEnabled;
              normalized.githubMcpEnabled = storedAutomation.githubMcpEnabled;
              normalized.gitlabMcpEnabled = storedAutomation.gitlabMcpEnabled;
              normalized.giteaMcpEnabled = storedAutomation.giteaMcpEnabled;
              normalized.sshMcpEnabled = storedAutomation.sshMcpEnabled;
              normalized.internalMcpEnabled = false;
            } else {
              if (normalized.kind === "automation") normalized.kind = priorWorkspace?.kind || "manual";
              delete normalized.automation;
            }
          }
          if (parseRemoteViewerId(windowId)) {
            // Desktop-only, like autoApprovePermissions: a remote client keeps whatever is stored.
            normalized.internalMcpEnabled = priorWorkspace?.internalMcpEnabled === true;
            normalized.sshMcpEnabled = priorWorkspace?.sshMcpEnabled === true;
            normalized.jiraMcpEnabled = priorWorkspace?.jiraMcpEnabled === true;
            normalized.giteaMcpEnabled = priorWorkspace?.giteaMcpEnabled === true;
            // GitHub write access only narrows from a remote viewer: it may switch it off, never on. Read from the
            // raw request, because an older client that omits the field normalizes to false and must not switch it off.
            normalized.githubMcpEnabled =
              priorWorkspace?.githubMcpEnabled === true &&
              (workspace as { githubMcpEnabled?: unknown }).githubMcpEnabled !== false;
            normalized.gitlabMcpEnabled =
              priorWorkspace?.gitlabMcpEnabled === true &&
              (workspace as { gitlabMcpEnabled?: unknown }).gitlabMcpEnabled !== false;
            // Isolation is turned on, and its allowlist widened, only at the machine that runs the agents.
            normalized.sandboxEnabled = priorWorkspace?.sandboxEnabled === true;
            normalized.sandboxAllowedDomains = [...(priorWorkspace?.sandboxAllowedDomains ?? [])];
            normalized.sandboxBlockedDomains = [...(priorWorkspace?.sandboxBlockedDomains ?? [])];
            // Commands that run outside isolation are listed only at the desktop; a remote viewer keeps what is stored.
            normalized.sandboxHostCommands = cloneSandboxHostCommands(priorWorkspace?.sandboxHostCommands);
            // Reading the Keychain widens access, so like GitHub write access a remote viewer may only switch it off.
            normalized.sandboxKeychainRead =
              priorWorkspace?.sandboxKeychainRead === true &&
              (workspace as { sandboxKeychainRead?: unknown }).sandboxKeychainRead !== false;
            const savedOptIns = new Map(
              (
                (priorWorkspace?.panels || []) as Array<{
                  id: string;
                  sshMcpEnabled?: boolean;
                  sandboxShell?: boolean;
                  isolatedBrowserSession?: boolean;
                }>
              ).map((panel) => [
                panel.id,
                {
                  ssh: panel.sshMcpEnabled === true,
                  shell: panel.sandboxShell === true,
                  browser: panel.isolatedBrowserSession === true,
                },
              ]),
            );
            normalized.panels = normalized.panels.map((panel) => {
              const { sandboxShell: _clientShell, ...rest } = panel;
              return {
                ...rest,
                sshMcpEnabled: savedOptIns.get(panel.id)?.ssh === true,
                ...(savedOptIns.get(panel.id)?.shell ? { sandboxShell: true } : {}),
                // Isolation only narrows: a remote viewer may isolate a browser tab, never share its session again.
                ...(savedOptIns.get(panel.id)?.browser ? { isolatedBrowserSession: true } : {}),
              };
            });
          }
          log.debug("saveWorkspace: normalized", {
            workspaceId: normalized.id,
            normalizedProfileId: normalized.profileId,
            incomingProfileId: workspace.profileId || null,
          });
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const index = draft.workspaces.findIndex((item: any) => item.id === normalized.id);
          if (index >= 0) {
            // Editing a workspace is not work — and `lastWorkedAt` is a
            // BACKEND-OWNED field on an existing workspace, so the incoming
            // value is discarded entirely rather than merely used as a fallback.
            // A long-open editor round-trips whatever stamp it loaded, and an
            // older-but-truthy value used to overwrite newer work (V3 review,
            // §4 P2). No client has a legitimate reason to move this timestamp.
            const priorWorkedAt = draft.workspaces[index]?.lastWorkedAt;
            if (priorWorkedAt) normalized.lastWorkedAt = priorWorkedAt;
            else delete normalized.lastWorkedAt;
            // The target and source repositories and the baseline are runtime-owned facts
            // about the checkout. A stale or hostile client copy must not rewind the
            // baseline or point the review's fetches and pushes at another repository.
            const priorReview = draft.workspaces[index]?.review;
            if (normalized.review) {
              normalized.review.repository = priorReview?.repository ?? null;
              normalized.review.sourceRepository = priorReview?.sourceRepository ?? null;
              const baseline = priorReview ? carryOverSourceBaseline(priorReview, normalized.review) : "";
              if (baseline) normalized.review.sourceBaselineSha = baseline;
              else delete normalized.review.sourceBaselineSha;
            }
            // The same holds for a quickfix branch that has no PR yet: its repository, base branch, recorded
            // branch and baseline are what the Git tools bind to, and a client copy must not retarget them.
            const priorQuickfix = draft.workspaces[index]?.quickfix;
            if (normalized.quickfix) {
              if (priorQuickfix) {
                normalized.quickfix = {
                  ...normalized.quickfix,
                  connectionId: priorQuickfix.connectionId,
                  repositoryId: priorQuickfix.repositoryId,
                  repositoryName: priorQuickfix.repositoryName,
                  remoteUrl: priorQuickfix.remoteUrl,
                  baseBranch: priorQuickfix.baseBranch,
                  branchName: priorQuickfix.branchName,
                  sourceBaselineSha: priorQuickfix.sourceBaselineSha,
                };
              } else {
                normalized.quickfix.branchName = "";
                delete normalized.quickfix.sourceBaselineSha;
              }
            }
            // Jira bodies and agent drafts are not in the payload the renderer receives (stripJiraPrivatePayload),
            // so a saved copy of the workspace cannot carry them: what is stored stays.
            const priorStored = draft.workspaces[index];
            if (priorStored?.jiraMcpCommentDrafts?.length)
              normalized.jiraMcpCommentDrafts = priorStored.jiraMcpCommentDrafts;
            else delete normalized.jiraMcpCommentDrafts;
            // A task that runs isolated stays isolated: a save carrying a stale or hostile copy cannot lift it.
            if (
              (priorStored?.kind === "task" || priorStored?.kind === "automation") &&
              priorStored?.sandboxEnabled === true
            )
              normalized.sandboxEnabled = true;
            if (normalized.task) {
              if (priorStored?.task?.jiraPreparedSnapshot)
                normalized.task.jiraPreparedSnapshot = priorStored.task.jiraPreparedSnapshot;
              else delete normalized.task.jiraPreparedSnapshot;
              if (priorStored?.task?.jiraCommentDrafts)
                normalized.task.jiraCommentDrafts = priorStored.task.jiraCommentDrafts;
              else delete normalized.task.jiraCommentDrafts;
            }
            draft.workspaces[index] = normalized;
          } else {
            // Agent drafts and the prepared snapshot are runtime-written: a client's new workspace starts without
            // them. Only the runtime's own create (a Jira-linked task) may insert them.
            if (!options.runtimeOwned) delete normalized.jiraMcpCommentDrafts;
            // Review links are made by the runtime; a client's new workspace names no repository.
            if (normalized.review && !options.runtimeOwned) {
              normalized.review.repository = null;
              normalized.review.sourceRepository = null;
              delete normalized.review.sourceBaselineSha;
            }
            if (normalized.quickfix && !options.runtimeOwned) {
              normalized.quickfix.branchName = "";
              delete normalized.quickfix.sourceBaselineSha;
            }
            if (normalized.task && !options.runtimeOwned) {
              delete normalized.task.jiraPreparedSnapshot;
              delete normalized.task.jiraCommentDrafts;
            }
            insertWorkspace(draft.workspaces, normalized, getViewerActiveWorkspaceId(windowId));
            // Creating a workspace IS work (V2 plan allowlist). A group is a folder, not work.
            if (normalized.kind !== "group") markWorkspaceWorked(draft, normalized.id);
          }

          // An isolated workspace forces isolation on the tasks (and companions) below it, today's and not the
          // one it had when they were created. Isolation only narrows: a workspace that is not isolated leaves
          // a task that was created isolated as it is.
          if (normalized.sandboxEnabled === true) {
            for (const child of sandboxDescendants(draft.workspaces, normalized.id, { reviews: false })) {
              child.sandboxEnabled = true;
              // The child keeps every rule of its own (an "always deny" included) and gains the parent's it has none for.
              const allowed = [...(child.sandboxAllowedDomains ?? [])];
              const blocked = [...(child.sandboxBlockedDomains ?? [])];
              const known = new Set([...allowed, ...blocked]);
              for (const [source, target] of [
                [normalized.sandboxAllowedDomains ?? [], allowed],
                [normalized.sandboxBlockedDomains ?? [], blocked],
              ] as const) {
                for (const entry of source) {
                  if (known.has(entry) || target.length >= SANDBOX_MAX_WORKSPACE_DOMAINS) continue;
                  target.push(entry);
                  known.add(entry);
                }
              }
              child.sandboxAllowedDomains = allowed;
              child.sandboxBlockedDomains = blocked;
              child.sandboxKeychainRead = normalized.sandboxKeychainRead === true;
            }
          }

          // Widenings must not outlive the workspace's own, even when its isolation was switched off in this very save
          // (isolation itself stays on the children: it only narrows). A child's host commands are always its parent's;
          // that includes the review and new-branch workspaces made from it, and what is below them.
          for (const child of sandboxDescendants(draft.workspaces, normalized.id, { reviews: true })) {
            if (normalized.sandboxKeychainRead !== true) child.sandboxKeychainRead = false;
            child.sandboxHostCommands = cloneSandboxHostCommands(normalized.sandboxHostCommands);
          }

          if (
            normalized.kind !== "automation" &&
            (normalized.jiraMcpEnabled !== true ||
              normalized.sshMcpEnabled !== true ||
              normalized.githubMcpEnabled !== true ||
              normalized.gitlabMcpEnabled !== true ||
              normalized.giteaMcpEnabled !== true)
          ) {
            for (const child of draft.workspaces) {
              if (child.kind !== "automation" || child.automation?.parentWorkspaceId !== normalized.id) continue;
              if (normalized.githubMcpEnabled !== true) {
                child.githubMcpEnabled = false;
                for (const task of draft.workspaces) {
                  if (task.kind === "task" && task.task?.parentWorkspaceId === child.id) task.githubMcpEnabled = false;
                }
              }
              if (normalized.gitlabMcpEnabled !== true) {
                child.gitlabMcpEnabled = false;
                for (const task of draft.workspaces) {
                  if (task.kind === "task" && task.task?.parentWorkspaceId === child.id) task.gitlabMcpEnabled = false;
                }
              }
              if (normalized.giteaMcpEnabled !== true) {
                child.giteaMcpEnabled = false;
                for (const task of draft.workspaces) {
                  if (task.kind === "task" && task.task?.parentWorkspaceId === child.id) task.giteaMcpEnabled = false;
                }
              }
              if (normalized.jiraMcpEnabled !== true) child.jiraMcpEnabled = false;
              if (normalized.sshMcpEnabled !== true) child.sshMcpEnabled = false;
              if (!child.jiraMcpEnabled) {
                for (const task of draft.workspaces) {
                  if (task.kind === "task" && task.task?.parentWorkspaceId === child.id) task.jiraMcpEnabled = false;
                }
              }
            }
          }

          if (!mobileCreation && !options.deferActivation && !draft.activeWorkspaceId && normalized.kind !== "group") {
            draft.activeWorkspaceId = normalized.id;
          }
        });
        await shared.sshMcpBroker?.revokeInvalid();
        await shared.internalMcpBroker?.revokeInvalid();

        if (priorPanelIds.length > 0) {
          const committed = findWorkspace(getState(), savedWorkspaceId) as WorkspaceState | null;
          const survivingPanelIds = new Set((committed?.panels || []).map((panel) => panel.id));
          for (const panelId of priorPanelIds) {
            if (survivingPanelIds.has(panelId)) continue;
            emitNotificationTargetRemoved({
              target: "view",
              workspaceId: savedWorkspaceId,
              // Same helper session ids are built with everywhere else, and the
              // same value notification capture stamps on a thread's viewId.
              viewId: createSessionId(savedWorkspaceId, panelId),
              profileId: committed?.profileId || "default",
            });
          }
        }

        // Losing the review marker also has to release the PR's tracked review
        // workspace. The inbox row resolves its target through that tracked id as
        // a fallback (azure-devops-pr-summary.ts / github-pr-summary.ts), and the
        // poll re-persists it as `summary.reviewWorkspaceId || tracked...`, so a
        // marker-only detach leaves the row offering "Open" on a workspace that is
        // no longer attached — and blocks a fresh review workspace for that PR.
        // Same cleanup the post-merge auto-detach does in
        // runtime-provider-lifecycle.ts; every manual detach path (sidebar menu,
        // Git tab, workspace editor, remote client) lands here.
        const priorReviewPrKey = String(priorWorkspace?.review?.prKey || "");
        const nextReviewPrKey = String(workspace?.review?.prKey || "");
        if (priorReviewPrKey && priorReviewPrKey !== nextReviewPrKey) {
          const tracked = azureReviewStore.getTrackedPullRequest(priorReviewPrKey);
          // Only release a link that still points at THIS workspace — the PR may
          // already have been re-attached elsewhere.
          if (String(tracked?.reviewWorkspaceId || "") === savedWorkspaceId) {
            try {
              await azureReviewStore.upsertTrackedPullRequest(priorReviewPrKey, { reviewWorkspaceId: "" });
              log.info("saveWorkspace: released the tracked review workspace after a detach", {
                workspaceId: savedWorkspaceId,
                prKey: priorReviewPrKey,
              });
            } catch (error) {
              log.warn("saveWorkspace: could not release the tracked review workspace", {
                prKey: priorReviewPrKey,
                err: (error as Error)?.message,
              });
            }
            // refreshAzure() already runs at the end of this handler; every other provider needs
            // its own nudge so the inbox row recomputes without waiting for the
            // next poll.
            const priorProvider = priorWorkspace?.review?.provider;
            if (isReviewProviderId(priorProvider) && priorProvider !== "azure-devops") {
              refreshProvider(priorProvider).catch((err: unknown) => {
                log.warn("saveWorkspace: provider refresh failed", {
                  provider: priorProvider,
                  err: (err as Error)?.message,
                });
              });
            }
          }
        }

        for (const companionId of orphanedCompanionIds) {
          late.taskRunner.markAttachedSourceMissing(companionId);
        }

        sessions.syncWithState(getState());
        late.syncSessionSignalsWithState();
        if (!mobileCreation) {
          await refreshGit(workspace.id || null);
        } else if (savedWorkspaceId) {
          // The workspace is committed. A slow or failed Git scan must not block opening it.
          refreshGit(savedWorkspaceId).catch((err: unknown) => {
            log.warn("saveWorkspace: Git discovery failed", { workspaceId: savedWorkspaceId, err });
          });
        }
        // Spawn default-startup panels for the workspace the CALLER is looking at,
        // not the global `activeWorkspaceId`. A remote/mobile viewer sits on its
        // own workspace; adding a tab there used to ensure sessions in whatever
        // the desktop had open, so the new panel never got a PTY and the pane
        // stayed black until the user switched tabs (which routes through
        // activateSession → ensureSessionSafe). Falls back to the global id when
        // no viewer is supplied (in-process/legacy callers), so desktop behaviour
        // is unchanged.
        // The phone opens its new workspace in a separate viewer activation.
        if (!mobileCreation) late.ensureVisibleSession(getViewerActiveWorkspaceId(windowId) || undefined);
        broadcastState();
        syncTreeDirWatchers(); // 6b: keep watcher set consistent after workspace add/edit
        late.refreshAzure().catch((err: unknown) => {
          log.warn("saveWorkspace: refreshAzure failed", { err: (err as Error)?.message });
        });
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async saveProject(project: any, windowId?: string) {
        return this.saveWorkspace(project, windowId);
      },
      gitProviderForRemote(input: { workspaceId?: string; remoteUrl: string }, windowId?: string) {
        return gitProviderForRemote(input, windowId);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async reorderWorkspaces(workspaceIds: any, windowId?: string) {
        // Omitting a workspace from the submitted order REMOVES it (scoped to the
        // caller's profile, or globally in the legacy no-viewer fallback below).
        // Diff against committed state rather than trying to predict which branch
        // ran, so both paths get the same cleanup and removal event.
        const beforeWorkspaces = new Map(getState().workspaces.map((ws) => [ws.id, ws]));
        await store.mutate((draft: AppState) => {
          // Scope the reorder to the caller viewer's profile. The old logic
          // replaced the entire workspaces array with whatever IDs the caller
          // sent — a profile-scoped frontend or mobile client would then
          // accidentally drop every workspace in OTHER profiles whose IDs it
          // never knew about. Preserve other-profile workspaces in their
          // original positions and only reorder within the caller's profile.
          const callerProfileId = windowId ? getWindowProfileId(windowId) : null;
          if (!callerProfileId) {
            // Legacy fallback: no window context known — old global behavior.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            draft.workspaces = (workspaceIds as any[])
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .map((id: any) => draft.workspaces.find((workspace) => workspace.id === id))
              .filter(Boolean) as typeof draft.workspaces;
            return;
          }
          // Reorder only within callerProfileId. Other-profile workspaces
          // stay where they were (preserve original slots in draft.workspaces).
          const requested = new Set<string>(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (workspaceIds as any[]).filter((id) => {
              const ws = draft.workspaces.find((w) => w.id === id);
              return ws && (ws.profileId || "default") === callerProfileId;
            }),
          );
          const orderedScoped = (workspaceIds as string[])
            .map((id) => draft.workspaces.find((w) => w.id === id))
            .filter((w): w is (typeof draft.workspaces)[number] => !!w && requested.has(w.id));
          // Preserve workspaces NOT in callerProfileId in their original
          // sequence, and slot the reordered-scoped workspaces into the
          // positions originally held by callerProfile workspaces.
          let scopedCursor = 0;
          const next: typeof draft.workspaces = [];
          for (const ws of draft.workspaces) {
            if ((ws.profileId || "default") === callerProfileId) {
              if (scopedCursor < orderedScoped.length) {
                next.push(orderedScoped[scopedCursor++]);
              }
              // If callerProfile had more workspaces than the caller listed,
              // the remainder is dropped (caller's intent) — but they were
              // still in callerProfileId, so the caller had visibility.
            } else {
              next.push(ws);
            }
          }
          draft.workspaces = next;
        });

        const survivingIds = new Set(getState().workspaces.map((ws) => ws.id));
        for (const [workspaceId, workspace] of beforeWorkspaces) {
          if (survivingIds.has(workspaceId)) continue;
          void finalizeWorkspaceRemoval(workspace);
        }

        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async reorderProjects(projectIds: any, windowId?: string) {
        return this.reorderWorkspaces(projectIds, windowId);
      },
    },
  };
}
