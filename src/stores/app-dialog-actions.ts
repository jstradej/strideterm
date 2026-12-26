import { readWorkspaceTemplates, type WorkspaceTemplate } from "../../electron/shared/workspace-template.js";
import { isPeerWindow } from "../window-backend.js";
import { cloneWorkspace } from "../workspace-state.js";
import type { Ref, ShallowRef } from "vue";
import {
  canLinkGitHubWorkItem,
  gitHubWorkItemOrigin,
  gitHubWorkItemUrl,
  type GitHubWorkItem,
} from "../../electron/shared/github-work-item.js";
import type { GitHubPullRequestLookup } from "../../electron/shared/github-pr-lookup.js";
import type { GitHubIssue } from "../../electron/shared/github-issue.js";
import { parseGitLabIssueReference, type GitLabIssue } from "../../electron/shared/gitlab-issues.js";
import {
  gitHubDevelopmentPullRequestSchema,
  sameGitHubDevelopmentPullRequest,
} from "../../electron/shared/github-workspace-pr.js";
import {
  gitHubProjectDraftIdentitySchema,
  sameGitHubProjectDraft,
  type GitHubProjectDraftIdentity,
  type SavedGitHubProject,
} from "../../electron/shared/github-project.js";
import type { StatePayload, WorkspaceState } from "../../electron/shared/types/state.js";
import type { Transport, CallableTransport } from "../transport.js";
import type { ConnectionDraft } from "./app-api-actions.js";
import type { StartReviewAgentPreparation } from "../../electron/backend/ipc-schemas.js";
import { isPluginTemplateAvailable } from "../app/helpers.js";
import { rlog } from "../lib/renderer-log.js";
import { supportsDevelopmentBatch, supportsIssueDevelopment } from "../lib/issue-development.js";
import { MAX_BATCH_SIZE } from "../../electron/shared/issue-development.js";
import {
  isProviderInboxKind,
  providerFromWorkspaceKind,
  REVIEW_PROVIDERS,
  type ReviewSettingsKey,
  type ReviewWorkspaceKind,
} from "../../electron/shared/review-providers.js";
import { adoptRestoredSession } from "./app-session-restore.js";
import { ref, watch } from "vue";
import {
  DEFAULT_JUDGE_PROVIDER,
  DEFAULT_WORKER_PROVIDER,
  effortArgs,
} from "../../electron/shared/agent-provider-catalog.js";
import type { SshTmuxTarget } from "../../electron/shared/ssh-tmux.js";
import { worktreeAgentSupported, type WorktreeAgentInput } from "../../electron/shared/worktree-agent.js";

type ReviewAgentPreparationSelection = StartReviewAgentPreparation extends infer Request
  ? Request extends object
    ? Omit<Request, "parentWorkspaceId" | "idempotencyKey">
    : never
  : never;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

interface DialogActionsCtx {
  overlay: Ref<string | null>;
  overlayProps: Ref<Record<string, unknown>>;
  contextMenu: Ref<{ x: number; y: number; viewId: string } | null>;
  layoutPickerAnchor: Ref<DOMRect | null>;
  layoutPickerMode: Ref<"grid" | "split" | "auto">;
  payload: ShallowRef<StatePayload | null>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  splitGroup: Ref<{ layout: string; viewIds: string[] } | null>;
  suppressBroadcast: Ref<boolean>;
  hiddenViewIds: Ref<Set<string>>;
  getApi: () => Transport;
  /** Adopt a payload returned by an API call. Re-scopes `payload.workspace`
   *  (always the DESKTOP's active workspace as the backend builds it) to this
   *  viewer's own workspace — see store.adoptPayload. Never assign an API
   *  response to `ctx.payload.value` directly: on a remote/mobile client that
   *  jumps the tab strip and pane to whatever the desktop has open. */
  adoptPayload: (payload: StatePayload) => void;
  withSuppressedBroadcast: (fn: () => Promise<void>) => Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getPanelByViewId: (viewId: string, workspace?: any) => any;
  createWorktree: (
    workspaceId: string,
    name: string,
    rootPath?: string,
    baseCommit?: string,
    baseRef?: string,
    agent?: WorktreeAgentInput,
  ) => Promise<void>;
  activateWorkspace: (workspaceId: string) => Promise<void>;
  createWorkspaceGroup: (input: { name: string; icon: string; color: string }) => Promise<string>;
  setWorkspaceGroup: (workspaceId: string, groupId: string) => Promise<void>;
  quickAddTemplateTab: (
    command: string,
    title: string,
    cwdOverride?: string,
    options?: Record<string, unknown>,
  ) => Promise<void>;
  /** Single source of truth for "which profile does the current viewer belong
   *  to" — see resolveViewerProfileId in stores/app.ts. */
  resolveViewerProfileId: (sourcePayload: unknown, opts: { isRemote: boolean; windowId: string }) => string | null;
  subscribeReviewAgentPreparation: (
    listener: (operation: import("../../electron/shared/operation-events.js").OperationFinished) => void,
  ) => () => void;
  getReviewAgentPreparationResult: (
    operationId: string,
  ) => import("../../electron/shared/operation-events.js").OperationFinished | undefined;
}

// Build an initial CLI command string for a provider — used to pre-populate
// the worker/judge panel command field when we don't have a Vue-level
// buildProviderCommand in scope. Must stay aligned with the backend provider
// classes (electron/backend/providers/*) and the WorkspaceDialog copy.
function buildProviderCommandString({
  providerId,
  model,
  effort,
  skipPermissions,
}: { providerId?: string; model?: string; effort?: string; skipPermissions?: boolean } = {}): string {
  if (providerId === "claude") {
    const parts = ["claude"];
    if (skipPermissions !== false) parts.push("--dangerously-skip-permissions");
    if (model) parts.push("--model", model);
    parts.push(...effortArgs(providerId, effort));
    return parts.join(" ");
  }
  if (providerId === "codex") {
    const parts = ["codex"];
    if (skipPermissions !== false) parts.push("--dangerously-bypass-approvals-and-sandbox", "-s", "danger-full-access");
    if (model) parts.push("--model", model);
    parts.push(...effortArgs(providerId, effort));
    return parts.join(" ");
  }
  if (providerId === "gemini") {
    const parts = ["gemini"];
    if (skipPermissions === true) parts.push("--yolo");
    if (model) parts.push("-m", model);
    return parts.join(" ");
  }
  if (providerId === "copilot") {
    const parts = ["copilot"];
    if (skipPermissions !== false) parts.push("--allow-all-tools");
    if (model) parts.push("--model", model);
    parts.push(...effortArgs(providerId, effort));
    return parts.join(" ");
  }
  if (providerId === "opencode") {
    const parts = ["opencode"];
    if (skipPermissions !== false) parts.push("--yolo");
    if (model && model !== "default") parts.push("--model", model);
    return parts.join(" ");
  }
  return "claude --dangerously-skip-permissions --model sonnet";
}

// Hook API selectors per provider id. Returns null for providers that don't
// currently have a hook-config story (none today).
function hookApiForProvider(
  api: AnyApi,
  providerId: string,
): {
  status: (() => Promise<AnyApi>) | undefined;
  configure: (() => Promise<void>) | undefined;
  displayName: string;
} | null {
  if (!api) return null;
  if (providerId === "codex")
    return { status: api.getCodexHookStatus, configure: api.configureCodexHook, displayName: "Codex CLI" };
  if (providerId === "gemini")
    return { status: api.getGeminiHookStatus, configure: api.configureGeminiHook, displayName: "Gemini CLI" };
  if (providerId === "copilot")
    return {
      status: api.getCopilotHookStatus,
      configure: api.configureCopilotHook,
      displayName: "GitHub Copilot",
    };
  if (providerId === "opencode")
    return {
      status: api.getOpencodeHookStatus,
      configure: api.configureOpencodeHook,
      displayName: "OpenCode",
    };
  // Default to Claude for legacy workspaces and explicit claude selection.
  return { status: api.getClaudeHookStatus, configure: api.configureClaudeHook, displayName: "Claude Code" };
}

// Azure DevOps / GitHub connection-dialog opening is structurally identical
// between the two providers — only the settings key, provider, and
// save-transport method differ. Both open the same ConnectionDialog
// component (parametrized by `provider`). makeOpenConnectionDialog generates
// the shared body once; createDialogActions below assigns the result onto
// openAzureConnectionDialog / openGitHubConnectionDialog so every existing
// call site keeps working unchanged.
interface ConnectionDialogConfig {
  settingsKey: ReviewSettingsKey;
  provider: ReviewWorkspaceKind;
  saveConnection: (api: CallableTransport, draft: ConnectionDraft) => Promise<AnyApi>;
}

export function makeOpenConnectionDialog(
  ctx: Pick<DialogActionsCtx, "payload" | "getApi" | "adoptPayload">,
  openDialog: (name: string, props?: Record<string, unknown>) => void,
  closeDialog: () => void,
  currentProfileId: () => string,
  config: ConnectionDialogConfig,
) {
  return function openConnectionDialog(connectionId = ""): void {
    const settings = (ctx.payload.value?.appState?.settings as AnyApi)?.integrations?.[config.settingsKey] || {};
    const connection = ((settings as AnyApi).connections || []).find((c: AnyApi) => c.id === connectionId) || null;
    openDialog("ConnectionDialog", {
      provider: config.provider,
      connection,
      defaultReviewRoot: (settings as AnyApi).reviewRoot || "",
      onCancel: closeDialog,
      onSave: async (draft: AnyApi) => {
        draft.profileId = currentProfileId();
        const result = (await config.saveConnection(ctx.getApi() as CallableTransport, draft)) as AnyApi;
        ctx.adoptPayload((result.payload || result) as StatePayload);
        closeDialog();
      },
    });
  };
}

// Quick Fix wizard opening is likewise structurally identical per provider.
// `dialogProvider` is always passed to QuickFixWizardDialog: the dialog has no
// default provider, so it can never fall back to Azure DevOps.
interface QuickFixWizardConfig {
  settingsKey: ReviewSettingsKey;
  dialogProvider: ReviewWorkspaceKind;
  openConnectionDialog: (connectionId?: string) => void;
  supportsIssueDevelopment?: () => boolean;
}
type GitHubProjectDraftDevelopment = GitHubProjectDraftIdentity & { viewId?: string; title: string };

interface GitHubDevelopmentWorkspaceOptions {
  getLinkedWorkspaces: () => Array<{ id: string; name: string }>;
  openLinkedWorkspace: (workspaceId: string) => Promise<void>;
}

export function makeOpenQuickFixWizard(
  ctx: Pick<DialogActionsCtx, "payload" | "activeViewId" | "splitGroup" | "adoptPayload">,
  openDialog: (name: string, props?: Record<string, unknown>) => void,
  closeDialog: () => void,
  currentProfileId: () => string,
  config: QuickFixWizardConfig,
) {
  return function openProviderQuickFixWizard(
    gitHubIssue?: GitHubWorkItem,
    workspaceOptions?: GitHubDevelopmentWorkspaceOptions,
    gitHubPullRequest?: GitHubPullRequestLookup & { connectionId: string },
    gitHubProjectDraft?: GitHubProjectDraftDevelopment,
    githubBatchIssues: GitHubWorkItem[] = [],
  ): void {
    const settings = (ctx.payload.value?.appState?.settings as AnyApi)?.integrations?.[config.settingsKey] || {};
    // Scope to this window's profile — the raw settings list aggregates
    // connections across every profile, and the wizard's QuickFix create
    // path is profile-bound (the workspace lands on the connection's
    // profile). Without scoping, the user could pick a cross-profile
    // connection and have the resulting workspace appear in a different
    // window's sidebar.
    const myProfileId = currentProfileId();
    const issueDevelopment = Boolean(gitHubIssue && config.supportsIssueDevelopment?.());
    const connections = (
      (issueDevelopment ? ctx.payload.value?.github?.connections : undefined) ||
      (settings as AnyApi).connections ||
      []
    )
      .filter((c: AnyApi) => c.enabled !== false && c.accessDenied !== true)
      .filter((c: AnyApi) => (c.profileId || "default") === myProfileId)
      .filter((c: AnyApi) => !issueDevelopment || c.id === gitHubIssue?.ref.connectionId);
    if (!connections.length) {
      if (issueDevelopment) return;
      config.openConnectionDialog("");
      return;
    }
    openDialog("QuickFixWizardDialog", {
      provider: config.dialogProvider,
      connections,
      ...(config.dialogProvider === "github" && workspaceOptions),
      ...(config.dialogProvider === "github" &&
        gitHubIssue && {
          gitHubIssue,
          issueDevelopment,
          agentTemplates: ctx.payload.value?.appState?.tabTemplates,
          ...(githubBatchIssues.length > 1 && { githubBatchIssues }),
        }),
      ...(config.dialogProvider === "github" && gitHubPullRequest && { gitHubPullRequest }),
      ...(config.dialogProvider === "github" && gitHubProjectDraft && { gitHubProjectDraft }),
      onCancel: closeDialog,
      onCreate: (result: AnyApi) => {
        closeDialog();
        if (result) {
          ctx.adoptPayload(result as StatePayload);
          ctx.activeViewId.value = null;
          ctx.splitGroup.value = null;
        }
      },
    });
  };
}

/**
 * Factory for dialog / overlay / context-menu / layout-picker actions.
 *
 * @param ctx  Shared refs and helpers injected by the app store.
 *   overlay, overlayProps, contextMenu, layoutPickerAnchor,
 *   payload, activeViewId, activeSessionId, splitGroup, suppressBroadcast,
 *   hiddenViewIds, getApi, adoptPayload, withSuppressedBroadcast,
 *   getPanelByViewId, createWorktree
 */
export function createDialogActions(ctx: DialogActionsCtx) {
  // --- Dialog / overlay --------------------------------------------------

  const dialogLayers = ref<
    Array<{ name: string; props: Record<string, unknown>; id: number; returnFocus?: HTMLElement }>
  >([]);
  let nextDialogLayerId = 0;

  watch(
    ctx.overlay,
    (overlay) => {
      if (overlay === null && dialogLayers.value.length) dialogLayers.value = [];
    },
    { flush: "sync" },
  );

  function syncDialogTop(): void {
    const top = dialogLayers.value.at(-1);
    ctx.overlay.value = top?.name || null;
    ctx.overlayProps.value = top?.props || {};
  }

  function updateTopDialogProps(patch: Record<string, unknown>): void {
    const top = dialogLayers.value.at(-1);
    if (!top) {
      ctx.overlayProps.value = { ...ctx.overlayProps.value, ...patch };
      return;
    }
    const updated = { ...top, props: { ...top.props, ...patch } };
    dialogLayers.value = [...dialogLayers.value.slice(0, -1), updated];
    syncDialogTop();
  }

  // A follow-up the user is waiting on failed: show it (which also logs it)
  // instead of leaving it in the DevTools console where nobody looks.
  async function reportFailure(title: string, err: unknown): Promise<void> {
    const { useNotificationStore } = await import("./notifications.js");
    useNotificationStore().showError(title, err);
  }

  function currentProfileId(): string {
    const windowId = (window as AnyApi).strideterm?.startupFlags?.windowId || "";
    return ctx.resolveViewerProfileId(ctx.payload.value, { isRemote: ctx.getApi().isRemote, windowId }) || "default";
  }

  function openDialog(name: string, props: Record<string, unknown> = {}): void {
    ctx.contextMenu.value = null;
    ctx.layoutPickerAnchor.value = null;
    dialogLayers.value = [{ name, props, id: ++nextDialogLayerId }];
    syncDialogTop();
  }

  function openSubDialog(name: string, props: Record<string, unknown> = {}): void {
    ctx.contextMenu.value = null;
    ctx.layoutPickerAnchor.value = null;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    dialogLayers.value = [...dialogLayers.value, { name, props, id: ++nextDialogLayerId, returnFocus }];
    syncDialogTop();
    window.dispatchEvent(new Event("ssh-dialog-layer-change"));
  }

  function backDialog(): void {
    if (dialogLayers.value.length <= 1) {
      closeDialog();
      return;
    }
    const opener = dialogLayers.value.at(-1)?.returnFocus;
    dialogLayers.value = dialogLayers.value.slice(0, -1);
    syncDialogTop();
    window.dispatchEvent(new Event("ssh-dialog-layer-change"));
    if (opener instanceof HTMLElement)
      requestAnimationFrame(() => opener.isConnected && opener.focus({ preventScroll: true }));
  }

  function closeDialog(): void {
    dialogLayers.value = [];
    ctx.overlay.value = null;
    ctx.overlayProps.value = {};
  }

  // --- Context menu ------------------------------------------------------

  function showContextMenu(x: number, y: number, viewId: string, anchor?: HTMLElement): void {
    ctx.contextMenu.value = { x, y, viewId, ...(anchor ? { anchor } : {}) };
  }

  function hideContextMenu(): void {
    ctx.contextMenu.value = null;
  }

  // --- Layout picker -----------------------------------------------------

  function showLayoutPicker(anchorRect: DOMRect, mode: "grid" | "split" | "auto" = "auto"): void {
    ctx.layoutPickerAnchor.value = anchorRect;
    ctx.layoutPickerMode.value = mode;
  }

  function hideLayoutPicker(): void {
    ctx.layoutPickerAnchor.value = null;
    ctx.layoutPickerMode.value = "auto";
  }

  // --- Tab edit dialog ---------------------------------------------------

  // "Edit SSH host" on an SSH tab. A saved-host tab opens that host. A quick-connect tab has no
  // host to edit, so its inline connection opens as a new host; once saved, the tab points at it.
  async function editSshHostForView(viewId: string): Promise<void> {
    const target = ctx.getPanelByViewId(viewId);
    const launch = target?.panel?.launch;
    if (!target || launch?.kind !== "ssh") return;
    if (launch.sshHostId) {
      const host = ctx.payload.value?.appState?.ssh?.hosts?.find((h: AnyApi) => h.id === launch.sshHostId);
      if (host) openSshHostEditor(host);
      else await reportFailure("Cannot edit SSH host", new Error("The saved host for this tab no longer exists."));
      return;
    }
    if (!launch.sshInline) return;
    const draft = JSON.parse(JSON.stringify(launch.sshInline));
    delete draft.id;
    openSshHostEditor(draft, async (saved: AnyApi) => {
      try {
        const current = ctx.getPanelByViewId(viewId);
        if (!current) return;
        const currentLaunch = current.panel.launch;
        if (currentLaunch?.kind !== "ssh" || !currentLaunch.sshInline) return;
        const savedLaunch = { ...currentLaunch, sshHostId: saved.id };
        delete savedLaunch.sshInline;
        const nextWorkspace = cloneWorkspace(current.workspace);
        nextWorkspace.panels = nextWorkspace.panels.map((p: AnyApi) =>
          p.id === current.panel.id ? { ...p, launch: savedLaunch } : p,
        );
        ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
      } catch (err) {
        await reportFailure("Host saved, but the tab could not be linked to it", err);
      }
    });
  }

  function workspaceIsolationOf(workspace: AnyApi | null | undefined): "isolated" | "plain" | "n/a" {
    if (
      !workspace ||
      ["task", "docker", "jira-board"].includes(String(workspace.kind)) ||
      isProviderInboxKind(workspace.kind)
    )
      return "n/a";
    return workspace.sandboxEnabled === true ? "isolated" : "plain";
  }

  function editTabWithDialog(viewId: string): void {
    const target = ctx.getPanelByViewId(viewId);
    if (!target) return;
    // An SSH tab edits its own launch settings. Connection details belong to the host.
    const launch = target.panel.launch;
    // Snapshot whether the tab has a live PTY *before* opening the dialog —
    // saveWorkspace could in theory mutate the session list, so we capture the
    // pre-save state. Used after Save to decide if the reload prompt makes
    // sense (no point asking when nothing is running).
    const workspaceData = (ctx.payload.value as AnyApi)?.workspace;
    const hasLiveSession = !!((workspaceData?.sessions as AnyApi[] | undefined) || []).find(
      (s: AnyApi) => s.sessionId === viewId,
    );
    openDialog("EditTabDialog", {
      eyebrow: "Workspace",
      mode: "edit",
      title: target.panel.title || "",
      command: target.panel.command || "",
      sshMcpEnabled: Boolean(target.panel.sshMcpEnabled),
      workspaceSshMcpEnabled: Boolean(target.workspace.sshMcpEnabled),
      hasCustomLaunch: Boolean(launch),
      workspaceIsolation: workspaceIsolationOf(target.workspace),
      workspaceCwd: target.workspace.cwd || "",
      sandboxShell: target.panel.sandboxShell === true,
      sshTab: launch?.kind === "ssh",
      sshTabHostId: launch?.kind === "ssh" ? launch.sshHostId : undefined,
      tmux: launch?.kind === "ssh" ? launch.tmux : undefined,
      remoteCwd: launch?.kind === "ssh" ? launch.remoteCwd || "" : "",
      onCancel: closeDialog,
      onSubmit: async ({
        title,
        command,
        sshMcpEnabled,
        sandboxShell,
        remoteCwd,
        tmux,
      }: {
        title: string;
        command: string;
        sshMcpEnabled?: boolean;
        sandboxShell?: boolean;
        remoteCwd?: string;
        tmux?: SshTmuxTarget;
      }) => {
        const nextTitle = (title || "").trim();
        const nextCommand = (command || "").trim();
        const nextRemoteCwd = launch?.kind === "ssh" ? (remoteCwd || "").trim() : "";
        const previousTmux: SshTmuxTarget | undefined = launch?.kind === "ssh" ? launch.tmux : undefined;
        const sameTmux =
          previousTmux?.name === tmux?.name && Boolean(previousTmux?.readOnly) === Boolean(tmux?.readOnly);
        const sameTitle = nextTitle === (target.panel.title || "").trim();
        const sameCommand =
          nextCommand === (target.panel.command || "").trim() &&
          (launch?.kind !== "ssh" || nextRemoteCwd === (launch.remoteCwd || "").trim());
        const sameSshMcpEnabled = Boolean(sshMcpEnabled) === Boolean(target.panel.sshMcpEnabled);
        const sameSandboxShell = Boolean(sandboxShell) === Boolean(target.panel.sandboxShell);
        const sameStartup = sameCommand && sameSshMcpEnabled && sameSandboxShell && sameTmux;
        if (!nextTitle || (sameTitle && sameStartup)) {
          closeDialog();
          return;
        }
        const nextWorkspace = cloneWorkspace(target.workspace);
        nextWorkspace.panels = nextWorkspace.panels.map((p: AnyApi) => {
          if (p.id !== target.panel.id) return p;
          const { sandboxShell: _previousShell, ...rest } = p;
          return {
            ...rest,
            title: nextTitle,
            command: nextCommand,
            sshMcpEnabled: Boolean(sshMcpEnabled),
            ...(sandboxShell ? { sandboxShell: true } : {}),
            ...(p.launch?.kind === "ssh"
              ? { launch: { ...p.launch, remoteCwd: nextRemoteCwd || undefined, tmux } }
              : {}),
          };
        });
        ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
        // The command and per-tab settings only affect a newly started PTY.
        if (!sameStartup && hasLiveSession) {
          openDialog("ConfirmDialog", {
            eyebrow: "Tab",
            title: "Reload tab now?",
            message: sameTmux
              ? "The command, remote directory, SSH tools or isolation setting changed. Restart the terminal now to apply it, or apply the change the next time this tab is launched."
              : "The tmux attachment changed. Reconnect now to apply it, or apply the change the next time this tab is launched.",
            confirmLabel: "Reload now",
            cancelLabel: "Apply on next launch",
            onCancel: closeDialog,
            onConfirm: async () => {
              closeDialog();
              try {
                ctx.adoptPayload((await (ctx.getApi() as CallableTransport).restartTerminal(viewId)) as StatePayload);
                ctx.activeViewId.value = viewId;
              } catch (err) {
                await reportFailure("Reload tab failed", err);
              }
            },
          });
          return;
        }
        closeDialog();
      },
    });
  }

  /**
   * Per-tab scratchpad. Nothing acts on the text — it exists so a user running
   * several tasks side by side can jot down what's done and what's left in a
   * given tab instead of holding it in their head.
   *
   * Stored on the panel, so it rides along with the rest of the workspace
   * state (persisted, and visible from a remote client). Clearing the box
   * saves an empty string, which every consumer treats as "no note".
   */
  function openTabNotesDialog(viewId: string): void {
    const target = ctx.getPanelByViewId(viewId);
    if (!target) return;
    const existing = (target.panel.notes || "") as string;
    openDialog("TextAreaDialog", {
      eyebrow: "Tab",
      title: `Notes — ${target.panel.title || "tab"}`,
      label: "Anything you want to remember about this tab",
      value: existing,
      placeholder: "e.g. waiting on review, TODO: wire up the retry path…",
      nowrap: true,
      allowEmpty: true,
      onCancel: closeDialog,
      onSubmit: async (value: string) => {
        await saveTabNote(viewId, value || "");
        closeDialog();
      },
    });
  }

  async function saveTabNote(viewId: string, text: string): Promise<void> {
    const owner = (ctx.payload.value?.appState?.workspaces as AnyApi[] | undefined)?.find((workspace) =>
      viewId.startsWith(workspace.id + ":"),
    );
    const target = ctx.getPanelByViewId(viewId) ?? (owner && ctx.getPanelByViewId(viewId, { workspace: owner }));
    if (!target) throw new Error("This tab no longer exists.");
    const next = text.trim();
    if (next === ((target.panel.notes || "") as string).trim()) return;
    const nextWorkspace = cloneWorkspace(target.workspace);
    nextWorkspace.panels = nextWorkspace.panels.map((p: AnyApi) =>
      p.id === target.panel.id ? { ...p, notes: next } : p,
    );
    ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
  }

  function openNewTabDialog(
    cwdOverride = "",
    presetTitle = "",
    presetCommand = "",
    options: { tabType?: string; sshMode?: string; sshHostId?: string; sshTmux?: boolean } = {},
  ): void {
    const presetTabType = options.tabType === "ssh" ? "ssh" : "local";
    const defaultTitle = presetTabType === "ssh" ? "" : "\u{1F4BB} Shell";
    const presetSshMode = options.sshMode === "quick" ? "quick" : "saved";
    const presetSshHostId = options.sshHostId || "";
    const activeWorkspace = ((ctx.payload.value as AnyApi)?.workspace?.workspace ??
      (ctx.payload.value as AnyApi)?.workspace?.project) as AnyApi | undefined;
    openDialog("EditTabDialog", {
      eyebrow: "Workspace",
      mode: "new",
      workspaceIsolation: workspaceIsolationOf(activeWorkspace),
      workspaceCwd: activeWorkspace?.cwd || "",
      title: presetTitle || defaultTitle,
      command: presetCommand || "",
      presetTabType,
      presetSshMode,
      presetSshHostId,
      presetSshTmux: options.sshTmux === true,
      cwdOverride,
      onEditSshHost: (host: AnyApi, currentState: AnyApi) => {
        openSubDialog("SshHostEditor", {
          host,
          backLabel: "Back to New tab",
          onCancel: backDialog,
          onBack: backDialog,
        });
      },
      onCancel: closeDialog,
      onSubmit: async (payload: AnyApi) => {
        const { title, command, kind, sshHostId, sshInline, sshMcpEnabled, sandboxShell, tmux } = payload;
        const nextTitle = (title || "").trim();
        if (!nextTitle) {
          closeDialog();
          return;
        }
        closeDialog();
        await ctx.quickAddTemplateTab(command || "", nextTitle, cwdOverride, {
          kind,
          sshHostId,
          sshInline,
          sshMcpEnabled,
          sandboxShell,
          ...(tmux ? { tmux } : {}),
        });
      },
    });
  }

  // --- Workspace dialog --------------------------------------------------

  function isBrowserPanel(panel: AnyApi = {}): boolean {
    return /^https?:\/\//i.test(String(panel.command || "").trim());
  }

  /**
   * The create / edit dialog of a group. With `assignWorkspaceId` the new group also takes that workspace in; a retry
   * after a failed assignment reuses the group already created instead of making a second one.
   */
  function openGroupDialog(options: { group?: AnyApi; assignWorkspaceId?: string } = {}): void {
    const { group, assignWorkspaceId } = options;
    let createdGroupId = "";
    openDialog("GroupDialog", {
      ...(group
        ? { title: "Edit group", submitLabel: "Save", name: group.name, icon: group.icon, color: group.color }
        : {}),
      onCancel: closeDialog,
      onSubmit: async (value: { name: string; icon: string; color: string }) => {
        if (group) {
          const next = JSON.parse(JSON.stringify({ ...group, ...value })) as AnyApi;
          ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(next)) as StatePayload);
        } else {
          createdGroupId ||= await ctx.createWorkspaceGroup(value);
          if (assignWorkspaceId) await ctx.setWorkspaceGroup(assignWorkspaceId, createdGroupId);
        }
        closeDialog();
      },
    });
  }

  function openWorkspaceDialog(workspace: AnyApi = null, createFromTemplate = false): void {
    if (workspace?.kind === "group") {
      openGroupDialog({ group: workspace });
      return;
    }
    const tabTemplates = ctx.payload.value?.appState?.tabTemplates;
    openDialog("WorkspaceDialog", {
      workspace,
      templateDraft: createFromTemplate,
      tabTemplates,
      onCancel: closeDialog,
      onSubmit: async (draft: AnyApi) => {
        if (createFromTemplate && workspace.profileId !== currentProfileId())
          throw new Error("The template belongs to a different profile.");
        return saveWorkspaceDialogDraft(draft, createFromTemplate ? null : workspace, true);
      },
      onSubmitMany: async (drafts: AnyApi[], onCreated: (draft: AnyApi) => void) =>
        saveWorkspaceDialogDrafts(drafts, onCreated),
      onPrepareAgent: async (request: {
        workspace: AnyApi;
        selections: { repositoryName: string; selection: ReviewAgentPreparationSelection }[];
      }) => {
        const saved = await saveWorkspaceDialogDraft(request.workspace, workspace, false);
        openSubDialog("ReviewAgentPreparationDialog", {
          parentWorkspaceId: saved.id,
          profileId: String(saved.profileId || currentProfileId()),
          selections: request.selections,
          onStart: (selection: ReviewAgentPreparationSelection, parentWorkspaceId: string, idempotencyKey: string) =>
            (ctx.getApi() as CallableTransport).startReviewAgentPreparation({
              ...selection,
              parentWorkspaceId,
              idempotencyKey,
            }),
          onStop: (operationId: string) =>
            (ctx.getApi() as CallableTransport).stopReviewAgentPreparation({ operationId }),
          subscribe: ctx.subscribeReviewAgentPreparation,
          getResult: ctx.getReviewAgentPreparationResult,
          onCancel: backDialog,
        });
      },
    });
  }

  async function saveWorkspaceDialogDraft(draft: AnyApi, workspace: AnyApi, closeOnSuccess: boolean): Promise<AnyApi> {
    const isNew = !workspace;
    // Always pin profileId to the currently active profile when missing.
    // `isNew` was inferred from the parent calling openWorkspaceDialog(null)
    // — but the New Workspace picker prefills a draft and calls
    // openWorkspaceDialog(draft), which makes `isNew` false even though
    // the draft has no profileId yet. Without this fallback, the draft
    // arrives at saveWorkspace with profileId=undefined and the backend
    // normalizes it to "default" — landing the workspace on the wrong
    // profile silently.
    if (!draft.profileId) {
      draft.profileId = currentProfileId();
    }
    // Guard: preserve task workspace identity on edit (kind + task object must survive)
    if (!isNew && workspace.kind === "task" && workspace.task) {
      draft.kind = "task";
      draft.task = { ...workspace.task, description: draft.task?.description ?? workspace.task.description };
    }
    const firstPanel = draft.panels?.[0];
    const draftProvider = providerFromWorkspaceKind(draft.kind);
    if (draftProvider) {
      ctx.activeViewId.value = `${REVIEW_PROVIDERS[draftProvider].viewPrefix}${draft.id}`;
    } else if (firstPanel) {
      ctx.activeViewId.value = isBrowserPanel(firstPanel) ? `browser:${firstPanel.id}` : `${draft.id}:${firstPanel.id}`;
    }
    // Strip reactive proxies — IPC structuredClone cannot handle Vue Proxy objects
    const plain = JSON.parse(JSON.stringify(draft)) as AnyApi;
    // Let backend errors propagate so WorkspaceDialog can render them in
    // the dialog footer instead of swallowing them into devtools console
    // and silently closing the dialog.
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(plain)) as StatePayload);
      if (isNew) {
        ctx.adoptPayload((await (ctx.getApi() as CallableTransport).activateWorkspace(plain.id)) as StatePayload);
      }
    });
    if (closeOnSuccess) closeDialog();
    return plain;
  }

  // Saves one by one and reports each success, so a failure part-way leaves the dialog knowing exactly which
  // workspaces exist and a retry cannot create duplicates. Activates only the first, as a single create would.
  async function saveWorkspaceDialogDrafts(drafts: AnyApi[], onCreated: (draft: AnyApi) => void): Promise<void> {
    const api = ctx.getApi() as CallableTransport;
    let first: AnyApi = null;
    for (const draft of drafts) {
      const plain = JSON.parse(JSON.stringify({ ...draft, profileId: draft.profileId || currentProfileId() }));
      await ctx.withSuppressedBroadcast(async () => {
        ctx.adoptPayload((await api.saveWorkspace(plain)) as StatePayload);
      });
      first ??= plain;
      onCreated(plain);
    }
    if (!first) return;
    const firstPanel = first.panels?.[0];
    if (firstPanel) {
      ctx.activeViewId.value = isBrowserPanel(firstPanel) ? `browser:${firstPanel.id}` : `${first.id}:${firstPanel.id}`;
    }
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await api.activateWorkspace(first.id)) as StatePayload);
    });
    closeDialog();
  }

  function openNewWorkspaceFlow(): void {
    const profileId = currentProfileId();
    const templatesEnabled = !ctx.getApi()?.isRemote && !isPeerWindow();
    const workspaceTemplates = templatesEnabled ? readWorkspaceTemplates(localStorage, profileId, "local") : [];
    const plugins = ((ctx.payload.value as AnyApi)?.plugins || []).filter((p: AnyApi) =>
      isPluginTemplateAvailable(p, ctx.payload.value),
    );
    // Always show picker — it includes the Task Runner option alongside plugins and empty workspace
    openDialog("NewWorkspacePicker", {
      plugins,
      profileId,
      workspaceTemplates,
      templatesEnabled,
      onCancel: closeDialog,
      onPickEmpty: () => {
        closeDialog();
        openWorkspaceDialog();
      },
      onPickTask: () => {
        closeDialog();
        openTaskWorkspaceDialog();
      },
      onPickTemplate: (template: WorkspaceTemplate) => {
        if (!templatesEnabled || currentProfileId() !== profileId) {
          void reportFailure("Cannot create workspace", "Reopen the template in its original profile.");
          return;
        }
        closeDialog();
        const panels = template.panels.map((panel) => ({
          id: `panel-${crypto.randomUUID()}`,
          title: panel.title,
          command: panel.command,
          shell: panel.shell ?? true,
          startup: panel.startup ?? "",
        }));
        const workspaceId = `workspace-${crypto.randomUUID()}`;
        openWorkspaceDialog(
          {
            id: workspaceId,
            profileId,
            name: template.name,
            icon: template.icon,
            color: template.color,
            kind: "terminal",
            source: "manual",
            pluginId: "",
            cwd: "",
            notes: "",
            panels,
            activePanelId: panels[0]?.id ?? null,
            splitLayout: template.splitLayout,
            splitViewIds: template.splitViewIds
              .map((id: string) => {
                const index = Number(id.slice("tab:".length));
                const panel = panels[index];
                if (!panel) return "";
                const prefix = isBrowserPanel(panel)
                  ? "browser"
                  : panel.command === "__files__"
                    ? "files"
                    : workspaceId;
                return prefix + ":" + panel.id;
              })
              .filter(Boolean),
          },
          true,
        );
      },
      onPickPlugin: (pluginId: string) => {
        closeDialog();
        openPluginWorkspaceDialog(pluginId);
      },
    });
  }

  // The sidebar's "Available plugins" tile has already chosen the plugin, so it opens this directly rather than
  // the template picker.
  function openPluginWorkspaceDialog(pluginId: string): void {
    const plugins = (ctx.payload.value as AnyApi)?.plugins || [];
    const plugin = plugins.find((p: AnyApi) => p.id === pluginId);
    if (!plugin?.workspaceDefaults || !isPluginTemplateAvailable(plugin, ctx.payload.value)) {
      openWorkspaceDialog();
      return;
    }
    const tpl = plugin.workspaceDefaults;
    const draft: AnyApi = {
      id: `workspace-${crypto.randomUUID()}`,
      name: tpl.name || plugin.name,
      icon: tpl.icon || plugin.icon || "PL",
      color: tpl.color || plugin.color || "#ffa424",
      kind: tpl.kind || "terminal",
      source: "plugin",
      pluginId,
      cwd: "",
      notes: tpl.notes || "",
      activePanelId: tpl.panels?.[0]?.id || "",
      panels: (tpl.panels || []).map((panel: AnyApi) => ({ ...panel })),
    };
    openWorkspaceDialog(draft);
  }

  // --- Settings / help / profiles / azure connection dialogs -------------

  async function persistSettings(patch: Record<string, unknown>): Promise<void> {
    const payload = await (ctx.getApi() as CallableTransport).updateSettings(patch);
    ctx.adoptPayload(payload as StatePayload);
  }

  function openSettingsDialog(
    opts: { initialTab?: string; initialMobileView?: "overview" | "phones" | "account" } = {},
  ): void {
    if (opts.initialTab === "mobile") {
      openRemoteAccessDialog({ mode: "mobile", mobileView: opts.initialMobileView });
      return;
    }
    if (opts.initialTab === "remote") {
      openRemoteAccessDialog({ focusSessions: true });
      return;
    }
    openDialog("SettingsDialog", {
      settings: ctx.payload.value?.appState?.settings || {},
      tabTemplates: ctx.payload.value?.appState?.tabTemplates || [],
      profiles: ctx.payload.value?.appState?.profiles || [],
      appVersion: (ctx.payload.value as AnyApi)?.meta?.appVersion || "",
      repositoryUrl: (ctx.payload.value as AnyApi)?.meta?.repositoryUrl || "",
      distribution: (ctx.payload.value as AnyApi)?.meta?.distribution || "",
      microsoftStoreUrl: (ctx.payload.value as AnyApi)?.meta?.microsoftStoreUrl || "",
      versionCheck: (ctx.payload.value as AnyApi)?.meta?.versionCheck || null,
      initialTab: opts.initialTab || "general",
      onCancel: closeDialog,
    });
  }

  function openHelpDialog(): void {
    openDialog("HelpDialog", { onClose: closeDialog });
  }

  function openRemoteAccessDialog(
    opts: {
      mode?: "mobile" | "desktops" | "lan" | "cloudflare" | "vps";
      mobileView?: "overview" | "phones" | "account";
      focusSessions?: boolean;
    } = {},
  ): void {
    const props = { initialMode: opts.mode, initialMobileView: opts.mobileView, focusSessions: opts.focusSessions };
    if (dialogLayers.value.at(-1)?.name === "RemoteAccessDialog") return;
    // Over another dialog (Settings) it is a layer, so going back leaves that dialog and its unsaved changes alone.
    if (dialogLayers.value.length) openSubDialog("RemoteAccessDialog", { ...props, onClose: backDialog });
    else openDialog("RemoteAccessDialog", { ...props, onClose: closeDialog });
  }

  function openProfilesDialog(opts: { subDialog?: boolean } = {}): void {
    const open = opts.subDialog ? openSubDialog : openDialog;
    const close = opts.subDialog ? backDialog : closeDialog;
    const appState = ctx.payload.value?.appState || ({} as AnyApi);
    const api = ctx.getApi();
    const isRemote = api.isRemote;
    const profiles = ((appState as AnyApi).profiles || []) as AnyApi[];

    // Determine the current profile for THIS viewer (window slot in Electron,
    // remoteClient context in remote mode) via the shared resolveViewerProfileId
    // — see currentProfileId() elsewhere in this file for the same resolution.
    const myWindowId = (window as AnyApi).strideterm?.startupFlags?.windowId || "";
    const slots = ((appState as AnyApi).windowSlots || []) as Array<{ id: string; profileId: string }>;
    const myCurrentProfileId = ctx.resolveViewerProfileId(ctx.payload.value, { isRemote, windowId: myWindowId });

    // Build desktopOccupancy map: profileId → number of desktop windows
    // currently showing it. Info-only badge ("Open on desktop: N windows").
    const desktopOccupancy = new Map<string, number>();
    slots.forEach((slot) => {
      desktopOccupancy.set(slot.profileId, (desktopOccupancy.get(slot.profileId) || 0) + 1);
    });

    // Every profile is selectable from remote — a remote viewer may open a
    // profile that is not shown in any desktop window.
    const visibleProfiles = profiles;

    open("ProfilesDialog", {
      profiles: JSON.parse(JSON.stringify(visibleProfiles)) as unknown[],
      activeProfileId: myCurrentProfileId ?? undefined,
      workspaces: (appState as AnyApi).workspaces || [],
      // Remote slim-core scopes `workspaces` to the viewer's one profile, so the
      // per-profile counts ride along separately; absent on desktop (which has
      // the full workspaces array to count directly).
      profileWorkspaceCounts: (appState as AnyApi).profileWorkspaceCounts,
      windowSlots: isRemote ? [] : (appState as AnyApi).windowSlots || [],
      isRemote,
      desktopOccupancy,
      onCancel: close,
      onSave: async (profile: AnyApi) => {
        ctx.adoptPayload((await (api as CallableTransport).saveProfile(profile)) as StatePayload);
      },
      onActivate: async (profileId: string) => {
        ctx.suppressBroadcast.value = true;
        const previousPayload = ctx.payload.value;
        if (isRemote && previousPayload) {
          const firstWorkspace = ((previousPayload.appState?.workspaces || []) as AnyApi[]).find(
            (ws: AnyApi) => (ws.profileId || "default") === profileId,
          );
          ctx.payload.value = {
            ...(previousPayload as AnyApi),
            remoteClient: {
              ...((previousPayload as AnyApi).remoteClient || {}),
              profileId,
              activeWorkspaceId: firstWorkspace?.id || "",
              activeSessionId: "",
            },
          } as StatePayload;
        }
        try {
          ctx.adoptPayload((await (api as CallableTransport).activateProfile(profileId)) as StatePayload);
        } catch (err) {
          if (previousPayload) ctx.payload.value = previousPayload;
          ctx.suppressBroadcast.value = false;
          throw err;
        }
        // The backend chooses the restore target for this window/profile. Adopt
        // its active session here so opening Profiles behaves like normal
        // profile switching.
        const nextPayload = ctx.payload.value as AnyApi;
        const restoredSession = isRemote
          ? nextPayload?.remoteClient?.activeSessionId || ""
          : (() => {
              const slots = nextPayload?.appState?.windowSlots as AnyApi[] | undefined;
              const slot = myWindowId && slots ? slots.find((s: AnyApi) => s.id === myWindowId) : null;
              return slot?.activeSessionId || "";
            })();
        adoptRestoredSession(ctx, restoredSession);
        close();
        setTimeout(() => {
          ctx.suppressBroadcast.value = false;
        }, 200);
      },
      onDelete: async (profileId: string, options?: { taskAction?: "pause" | "stop" }) => {
        try {
          ctx.adoptPayload((await (api as CallableTransport).deleteProfile(profileId, options)) as StatePayload);
        } catch (err) {
          const msg = ((err as Error)?.message || String(err || ""))
            .replace(/^Error invoking remote method '[^']+':\s*/, "")
            .replace(/^Error:\s*/, "");
          // Re-throw with clean message so ProfilesDialog shows it inline.
          // The backend deliberately refuses: "Profile is open in Window N. Close that window first."
          throw new Error(msg, { cause: err });
        }
      },
      onConnect: () => openSubDialog("PeerConnectDialog", { onCancel: backDialog }),
      onOpenWindow: async (profileId: string) => {
        // Desktop only — the dialog hides the button on remote. createWindow
        // always makes a fresh window slot; the same profile may be open in
        // any number of windows (including the current one).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = (await (window as any).strideterm?.createWindow?.(profileId)) as { error?: string } | undefined;
        if (result?.error) throw new Error(result.error);
        close();
      },
    });
  }

  function openProviderDialog(name: string, props?: Record<string, unknown>) {
    if (dialogLayers.value.at(-1)?.name === "SettingsDialog") openSubDialog(name, props);
    else openDialog(name, props);
  }

  const openAzureConnectionDialog = makeOpenConnectionDialog(ctx, openProviderDialog, backDialog, currentProfileId, {
    settingsKey: "azureDevops",
    provider: "azure",
    saveConnection: (api, draft) => api.saveAzureConnection(draft),
  });

  const openGitHubConnectionDialog = makeOpenConnectionDialog(ctx, openProviderDialog, backDialog, currentProfileId, {
    settingsKey: "github",
    provider: "github",
    saveConnection: (api, draft) => api.saveGitHubConnection(draft),
  });

  const openGiteaConnectionDialog = makeOpenConnectionDialog(ctx, openProviderDialog, backDialog, currentProfileId, {
    settingsKey: "gitea",
    provider: "gitea",
    saveConnection: (api, draft) => {
      if (!api.saveGiteaConnection) throw new Error("Edit Gitea connections on the desktop.");
      const { id, label, hostUrl, pat, repositoryFilters, enabled, pollSeconds, reviewRoot } = draft;
      return api.saveGiteaConnection({
        id: id || undefined,
        label,
        hostUrl: hostUrl || "",
        pat,
        repositoryFilters: Array.isArray(repositoryFilters) ? repositoryFilters : undefined,
        enabled,
        pollSeconds,
        reviewRoot,
      });
    },
  });
  const openGiteaQuickFixWizard = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
    settingsKey: "gitea",
    dialogProvider: "gitea",
    openConnectionDialog: openGiteaConnectionDialog,
  });

  function issueDevelopmentSupported(): boolean {
    return supportsIssueDevelopment(ctx.getApi(), ctx.payload.value);
  }

  function openGiteaIssueDevelopment(issue: {
    connectionId: string;
    repository: string;
    number: number;
    title: string;
    url: string;
  }) {
    const issueDevelopment = issueDevelopmentSupported();
    if (ctx.getApi().isRemote && !issueDevelopment) return;
    const connections =
      ctx.payload.value?.gitea?.connections ||
      ctx.payload.value?.appState?.settings?.integrations?.gitea?.connections ||
      [];
    const connection = connections.find(
      (item) =>
        item.id === issue.connectionId &&
        (item.profileId || "default") === currentProfileId() &&
        item.enabled !== false,
    );
    if (!connection) throw new Error("The Gitea connection for this issue is unavailable.");
    openDialog("QuickFixWizardDialog", {
      provider: "gitea",
      connections: [connection],
      giteaIssue: issue,
      issueDevelopment,
      agentTemplates: ctx.payload.value?.appState?.tabTemplates,
      onCancel: closeDialog,
      onCreate: (result: StatePayload) => {
        if (result) ctx.adoptPayload(result);
        closeDialog();
      },
    });
  }

  const openGitLabConnectionDialog = makeOpenConnectionDialog(ctx, openProviderDialog, backDialog, currentProfileId, {
    settingsKey: "gitlab",
    provider: "gitlab",
    saveConnection: (api, draft) => api.saveGitLabConnection(draft),
  });

  // See makeOpenQuickFixWizard for the per-profile scoping rationale.
  const openGitHubQuickFixWizard = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
    settingsKey: "github",
    dialogProvider: "github",
    openConnectionDialog: openGitHubConnectionDialog,
    supportsIssueDevelopment: issueDevelopmentSupported,
  });

  const openGitLabQuickFixWizard = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
    settingsKey: "gitlab",
    dialogProvider: "gitlab",
    openConnectionDialog: openGitLabConnectionDialog,
  });

  function linkedGitHubDevelopmentWorkspaces(
    { connectionId, origin }: { connectionId: string; origin: string },
    matches: (_workspace: WorkspaceState) => boolean,
  ): GitHubDevelopmentWorkspaceOptions {
    const profileId = currentProfileId();
    function getLinkedWorkspaces() {
      if (currentProfileId() !== profileId) return [];
      const connections = ctx.payload.value?.github?.connections as
        | Array<{
            id: string;
            profileId?: string;
            enabled?: boolean;
            accessDenied?: boolean;
            hostUrl?: string;
          }>
        | undefined;
      const account = connections?.find(
        (conn) =>
          conn.id === connectionId &&
          conn.enabled !== false &&
          conn.accessDenied !== true &&
          (conn.profileId || "default") === profileId,
      );
      if (!account || gitHubWorkItemOrigin(account.hostUrl || "https://github.com") !== origin) return [];
      return (ctx.payload.value?.appState?.workspaces || []).filter(
        (workspace) =>
          (workspace.profileId || "default") === profileId && canLinkGitHubWorkItem(workspace) && matches(workspace),
      );
    }
    async function openLinkedWorkspace(workspaceId: string): Promise<void> {
      if (!getLinkedWorkspaces().some(({ id }) => id === workspaceId)) {
        throw new Error("This workspace is no longer linked to the source.");
      }
      await ctx.activateWorkspace(workspaceId);
      if (ctx.overlayProps.value.openLinkedWorkspace === openLinkedWorkspace) closeDialog();
    }
    return { getLinkedWorkspaces, openLinkedWorkspace };
  }

  function openGitHubPullRequestDevelopment(connectionId: string, pullRequest: GitHubPullRequestLookup): void {
    const identity = gitHubDevelopmentPullRequestSchema.safeParse({
      connectionId,
      origin: gitHubWorkItemOrigin(pullRequest.webUrl),
      repository: pullRequest.repository,
      number: pullRequest.number,
      nodeId: pullRequest.pullRequestNodeId,
    });
    if (!identity.success) return;
    const workspaceOptions = linkedGitHubDevelopmentWorkspaces(identity.data, (workspace) =>
      sameGitHubDevelopmentPullRequest(workspace.quickfix?.githubPullRequestSource, identity.data),
    );
    openGitHubQuickFixWizard(undefined, workspaceOptions, { ...pullRequest, connectionId });
  }

  function openGitHubProjectDraftDevelopment(
    connectionId: string,
    project: SavedGitHubProject,
    item: { id: string; title: string },
  ): void {
    const identity = gitHubProjectDraftIdentitySchema.safeParse({
      connectionId,
      origin: gitHubWorkItemOrigin(project.url),
      projectId: project.projectId,
      itemId: item.id,
    });
    if (!identity.success) return;
    const workspaceOptions = linkedGitHubDevelopmentWorkspaces(identity.data, (workspace) =>
      sameGitHubProjectDraft(workspace.quickfix?.githubProjectDraftSource, identity.data),
    );
    openGitHubQuickFixWizard(undefined, workspaceOptions, undefined, {
      ...identity.data,
      viewId: project.viewId,
      title: item.title,
    });
  }

  function openGitHubIssueDevelopment(issue: GitHubIssue, additionalIssues: GitHubIssue[] = []): void {
    if (ctx.getApi().isRemote && !issueDevelopmentSupported()) return;
    function workItem(entry: GitHubIssue): GitHubWorkItem | undefined {
      const origin = gitHubWorkItemOrigin(entry.url);
      if (!origin) return;
      const item: GitHubWorkItem = {
        ref: {
          connectionId: entry.connectionId,
          issueId: entry.id,
          repository: entry.repository,
          number: entry.number,
          origin,
        },
        summary: entry.title,
        status: entry.state,
      };
      return gitHubWorkItemUrl(item, entry.url) ? item : undefined;
    }
    const item = workItem(issue);
    if (!item) return;
    const { origin } = item.ref;
    const batch = [item];
    if (supportsDevelopmentBatch(ctx.getApi(), ctx.payload.value)) {
      for (const candidate of additionalIssues.slice(0, MAX_BATCH_SIZE - 1)) {
        const next = workItem(candidate);
        if (
          next &&
          next.ref.origin === origin &&
          next.ref.connectionId === item.ref.connectionId &&
          next.ref.repository.toLowerCase() === item.ref.repository.toLowerCase() &&
          !batch.some(({ ref }) => ref.issueId === next.ref.issueId || ref.number === next.ref.number)
        )
          batch.push(next);
      }
    }
    const workspaceOptions = linkedGitHubDevelopmentWorkspaces(item.ref, (workspace) =>
      Boolean(
        workspace.githubWorkItems?.some(
          ({ ref }) =>
            ref.origin === origin && ref.connectionId === item.ref.connectionId && ref.issueId === item.ref.issueId,
        ),
      ),
    );
    openGitHubQuickFixWizard(item, batch.length === 1 ? workspaceOptions : undefined, undefined, undefined, batch);
  }

  function openGitLabIssueDevelopment(issue: GitLabIssue): void {
    const issueDevelopment = issueDevelopmentSupported();
    if (
      (ctx.getApi().isRemote && !issueDevelopment) ||
      issue.provider !== "gitlab" ||
      !Number.isSafeInteger(issue.projectId) ||
      !issue.projectId ||
      !Number.isSafeInteger(issue.iid) ||
      !issue.iid
    )
      return;
    const profileId = currentProfileId();
    const currentConnection = () => {
      const connections = ctx.payload.value?.gitlab?.connections as
        | Array<{
            id: string;
            profileId?: string;
            enabled?: boolean;
            accessDenied?: boolean;
            hostUrl?: string;
            currentUserId?: string;
            currentUserLogin?: string;
          }>
        | undefined;
      const connection = connections?.find(
        (item) =>
          item.id === issue.connectionId &&
          item.enabled !== false &&
          item.accessDenied !== true &&
          (item.profileId || "default") === profileId,
      );
      if (!connection?.hostUrl) return undefined;
      if (parseGitLabIssueReference(issue.webUrl, connection.hostUrl, issue.project) !== issue.iid) return undefined;
      return connection;
    };
    const connection = currentConnection();
    if (!connection) return;
    const linked = () => {
      if (currentProfileId() !== profileId) return [];
      const activeConnection = currentConnection();
      if (!activeConnection) return [];
      let origin: string;
      try {
        const base = new URL(activeConnection.hostUrl || "");
        origin = `${base.origin}${base.pathname.replace(/\/+$/u, "")}`;
      } catch {
        return [];
      }
      const currentUserId = String(activeConnection.currentUserId || "").trim();
      const currentUserLogin = String(activeConnection.currentUserLogin || "")
        .trim()
        .toLowerCase();
      const accountIdentity = currentUserId
        ? `id:${currentUserId}`
        : currentUserLogin
          ? `login:${currentUserLogin}`
          : "";
      if (!accountIdentity) return [];
      return (ctx.payload.value?.appState?.workspaces || [])
        .filter((workspace) => {
          const source = workspace.gitlabIssueSource || workspace.quickfix?.gitlabIssueSource;
          if (!source) return false;
          return (
            (workspace.profileId || "default") === profileId &&
            source?.connectionId === issue.connectionId &&
            source.projectId === issue.projectId &&
            source.iid === issue.iid &&
            source.projectPath === issue.project &&
            source.origin === origin &&
            source.accountIdentity === accountIdentity
          );
        })
        .map(({ id, name }) => ({ id, name }));
    };
    const openLinkedWorkspace = async (workspaceId: string): Promise<void> => {
      if (!linked().some(({ id }) => id === workspaceId))
        throw new Error("This workspace is no longer linked to the issue.");
      await ctx.activateWorkspace(workspaceId);
      if (ctx.overlayProps.value.openLinkedWorkspace === openLinkedWorkspace) closeDialog();
    };
    const sourceIssue = JSON.parse(JSON.stringify(issue)) as GitLabIssue;
    openDialog("QuickFixWizardDialog", {
      provider: "gitlab",
      connections: [connection],
      gitLabIssue: sourceIssue,
      issueDevelopment,
      agentTemplates: ctx.payload.value?.appState?.tabTemplates,
      getLinkedWorkspaces: linked,
      openLinkedWorkspace,
      onCancel: closeDialog,
      onCreate: (result: unknown) => {
        closeDialog();
        if (result) {
          ctx.adoptPayload(result as StatePayload);
          ctx.activeViewId.value = null;
          ctx.splitGroup.value = null;
        }
      },
    });
  }

  // --- Quick Fix wizard ---------------------------------------------------

  const openQuickFixWizard = makeOpenQuickFixWizard(ctx, openDialog, closeDialog, currentProfileId, {
    settingsKey: "azureDevops",
    dialogProvider: "azure",
    openConnectionDialog: openAzureConnectionDialog,
  });

  // --- Worktree dialog ---------------------------------------------------

  function createWorktreeWithDialog(
    workspaceId: string,
    { preselectedRootPath = "" }: { preselectedRootPath?: string } = {},
  ): void {
    const workspaces = ctx.payload.value?.appState?.workspaces || [];
    const target = workspaces.find((w: AnyApi) => w.id === workspaceId);
    const gitRoots = Array.isArray((target as AnyApi)?.gitRoots)
      ? ((target as AnyApi).gitRoots as string[]).filter(Boolean)
      : [];
    const isMultiRepo = gitRoots.length >= 2;

    // One dialog for both shapes — it hides the repo picker below two repos.
    // WorktreeDialog awaits onSubmit and shows a rejection inline, so the
    // dialog closes only once the worktree exists. Closing it first (as the
    // single-repo TextInputDialog path did) dropped every backend error.
    openDialog("WorktreeDialog", {
      repoChoices: isMultiRepo
        ? gitRoots.map((root) => ({ value: root, label: formatRootBasename(root, gitRoots) }))
        : [],
      preselectedRootPath: preselectedRootPath || gitRoots[0] || "",
      // An older host would ignore `agent` and create a worktree nobody works in.
      templates:
        (!ctx.getApi().isRemote || ctx.payload.value?.meta?.capabilities?.worktreeAgent === true) &&
        worktreeAgentSupported(target?.kind)
          ? ctx.payload.value?.appState?.tabTemplates || []
          : [],
      choicesKey: `worktree.${currentProfileId()}`,
      onCancel: closeDialog,
      onPreview: async ({ name, rootPath }: { name: string; rootPath: string }) =>
        (await (ctx.getApi() as CallableTransport).previewWorktreePath({ workspaceId, name, rootPath })) as string,
      onBranches: async ({ rootPath }: { rootPath: string }) =>
        (await (ctx.getApi() as CallableTransport).gitListBranches({ workspaceId, rootPath })) as unknown,
      onSubmit: async ({
        name,
        rootPath,
        baseCommit,
        baseRef,
        agent,
      }: {
        name: string;
        rootPath: string;
        baseCommit?: string;
        baseRef?: string;
        agent?: WorktreeAgentInput;
      }) => {
        if (agent) await ctx.createWorktree(workspaceId, name, rootPath, baseCommit, baseRef, agent);
        else if (baseRef) await ctx.createWorktree(workspaceId, name, rootPath, baseCommit, baseRef);
        else await ctx.createWorktree(workspaceId, name, rootPath);
        closeDialog();
      },
    });
  }

  function formatRootBasename(rootPath: string, allRoots: string[]): string {
    const basename = rootPath.split(/[\\/]/).filter(Boolean).at(-1) || rootPath;
    const collisions = allRoots.filter((r) => {
      const rb = r.split(/[\\/]/).filter(Boolean).at(-1) || r;
      return rb === basename && r !== rootPath;
    });
    if (!collisions.length) return basename;
    const segments = rootPath.split(/[\\/]/).filter(Boolean);
    return segments.slice(-2).join("/") || basename;
  }

  function openTaskWorkspaceDialog(workspaceId?: string): void {
    // When invoked from a workspace's kebab menu, seed the cwd from the
    // right-clicked workspace rather than whichever workspace happens to be
    // active — the parent is auto-detected from cwd downstream, so seeding the
    // wrong cwd would attach the task to the active workspace instead.
    // The toolbar / picker entry points pass no id and keep using the active
    // workspace.
    let initialCwd: string;
    if (workspaceId) {
      const target = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
      initialCwd = (target as AnyApi)?.cwd || "";
    } else {
      const ws = (ctx.payload.value as AnyApi)?.workspace;
      const activeWorkspace = ws?.workspace || ws?.project || null;
      initialCwd = (activeWorkspace as AnyApi)?.cwd || "";
    }

    // Re-check Claude CLI availability in the background so the dialog
    // shows up-to-date status (user may have installed claude mid-session)
    (ctx.getApi() as CallableTransport)
      .recheckClaude?.()
      .then((result: AnyApi) => {
        if (result?.payload) ctx.adoptPayload(result.payload as StatePayload);
      })
      .catch((err: unknown) => {
        rlog("warn", "task dialog: recheckClaude failed, provider availability may be stale", {
          err: (err as Error)?.message || String(err),
        });
      });

    // Use per-user taskDefaults from settings for the initial provider selection
    const taskDefaults = (ctx.payload.value?.appState?.settings as AnyApi)?.taskDefaults || {};
    const defaultWorkerProvider = (taskDefaults as AnyApi).workerProvider || { ...DEFAULT_WORKER_PROVIDER };
    const defaultJudgeProvider = (taskDefaults as AnyApi).judgeProvider || { ...DEFAULT_JUDGE_PROVIDER };

    // The panel command needs to reflect the active provider default, otherwise
    // a user with defaultWorkerProvider !== "claude" briefly sees a stale
    // "claude --dangerously-skip-permissions ..." string before WorkspaceDialog's
    // watcher rewrites it. Worse — if the user clicks Create without touching
    // the provider picker, we'd submit a claude command for a Copilot task.
    const initialWorkerCommand = buildProviderCommandString(defaultWorkerProvider as AnyApi);
    const initialJudgeCommand = buildProviderCommandString(defaultJudgeProvider as AnyApi);

    // Build a task workspace draft with panel stubs so the full dialog
    // can bind to workerPanel/judgePanel commands.
    const workerPanelId = `panel-${crypto.randomUUID()}`;
    const judgePanelId = `panel-${crypto.randomUUID()}`;
    const dashboardPanelId = `panel-${crypto.randomUUID()}`;
    const taskDraft: AnyApi = {
      id: `workspace-${crypto.randomUUID()}`,
      name: "",
      icon: "\u{1F916}",
      color: "#7C4DFF",
      kind: "task",
      source: "manual",
      pluginId: "",
      cwd: initialCwd,
      notes: "",
      activePanelId: dashboardPanelId,
      panels: [
        { id: dashboardPanelId, title: "Dashboard", command: "__task-dashboard__", shell: false, startup: "none" },
        {
          id: workerPanelId,
          title: "Worker",
          command: initialWorkerCommand,
          shell: true,
          startup: "default",
        },
        {
          id: judgePanelId,
          title: "Judge",
          command: initialJudgeCommand,
          shell: true,
          startup: "default",
        },
      ],
      task: {
        description: "",
        workerPanelId,
        judgePanelId,
        maxRounds: 10,
      },
      // Provider selection (new)
      workerProvider: { ...defaultWorkerProvider },
      judgeProvider: { ...defaultJudgeProvider },
      workerCommandOverride: false,
      judgeCommandOverride: false,
      // Extra fields consumed by the creation flow only
      useWorktree: false,
      worktreeBranch: "",
      jiraMcpEnabled: false,
      githubMcpEnabled: false,
      gitlabMcpEnabled: false,
    };

    openDialog("WorkspaceDialog", {
      workspace: taskDraft,
      creating: true,
      onCancel: closeDialog,
      onSubmit: async (draft: AnyApi) => {
        try {
          const config: AnyApi = {
            cwd: draft.cwd,
            description: draft.task?.description || "",
            maxRounds: draft.task?.maxRounds || 10,
            name: draft.name || "",
            icon: draft.icon || "",
            color: draft.color || "",
            notes: draft.notes || "",
            jiraMcpEnabled: draft.jiraMcpEnabled === true,
            githubMcpEnabled: draft.githubMcpEnabled === true,
            gitlabMcpEnabled: draft.gitlabMcpEnabled === true,
            isolated: draft.sandboxEnabled === true,
          };

          // Extract worker/judge config: provider dropdown or raw command override
          const wp = draft.panels?.find((p: AnyApi) => p.id === workerPanelId);
          const jp = draft.panels?.find((p: AnyApi) => p.id === judgePanelId);
          if (draft.workerCommandOverride) {
            if (wp?.command) config.workerCommand = wp.command;
          } else if (draft.workerProvider) {
            config.workerProvider = draft.workerProvider;
          } else if (wp?.command) {
            config.workerCommand = wp.command;
          }
          if (draft.judgeCommandOverride) {
            if (jp?.command) config.judgeCommand = jp.command;
          } else if (draft.judgeProvider) {
            config.judgeProvider = draft.judgeProvider;
          } else if (jp?.command) {
            config.judgeCommand = jp.command;
          }

          // Worktree config
          if (draft.useWorktree) {
            config.useWorktree = true;
            config.worktreeBranch = draft.worktreeBranch || "";
          }

          // gitRoots inheritance — non-worktree task inside a multi-repo parent
          if (Array.isArray(draft.gitRoots) && draft.gitRoots.length >= 2) {
            config.gitRoots = draft.gitRoots;
          }

          // Use parent workspace ID passed by the dialog when available; otherwise auto-detect.
          if (draft.parentWorkspaceId) {
            config.parentWorkspaceId = draft.parentWorkspaceId;
          } else {
            const normCwd = (draft.cwd || "")
              .replace(/[\\/]+$/, "")
              .replace(/\\/g, "/")
              .toLowerCase();
            const activeProfileId = currentProfileId();
            const workspaces = ctx.payload.value?.appState?.workspaces || [];
            const parent = workspaces.find(
              (ws: AnyApi) =>
                ws.kind !== "task" &&
                ws.kind !== "automation" &&
                (ws.profileId || "default") === activeProfileId &&
                (ws.cwd || "")
                  .replace(/[\\/]+$/, "")
                  .replace(/\\/g, "/")
                  .toLowerCase() === normCwd,
            );
            if (parent) config.parentWorkspaceId = (parent as AnyApi).id;
          }

          // Strip Vue reactive proxies before IPC — structuredClone can't serialize them
          const plainConfig = JSON.parse(JSON.stringify(config)) as AnyApi;
          const result = (await (ctx.getApi() as CallableTransport).createTaskWorkspace(plainConfig)) as AnyApi;
          if (result?.payload) {
            ctx.adoptPayload(result.payload as StatePayload);
          }
          closeDialog();
          // Show warning if another task workspace uses the same directory
          if (result?.cwdWarning) {
            console.warn("[task-workspace] cwd conflict:", result.cwdWarning);
            const notifStore = (await import("./notifications.js")).useNotificationStore();
            notifStore.add({
              title: "Task workspace warning",
              body: result.cwdWarning,
              kind: "warning",
              workspaceId: result.workspaceId || "",
              workspaceName: config.description || "Task workspace",
              tabName: "",
              viewId: "",
            });
          }
        } catch (err) {
          console.error("[task-workspace] create failed:", err);
          // Re-throw so the dialog's inline error banner can render the
          // message. Do NOT close the dialog here — the user needs to see
          // what went wrong and correct the cwd (e.g. the directory isn't
          // a git repo) without retyping the whole task description.
          throw err;
        }
      },
    });
  }

  /**
   * "Add companion agent…" — attaches a Reviewer/Planner/Consultant/Critic
   * companion to an existing live conversation (plan §3/§7). Unlike
   * openTaskWorkspaceDialog, the source workspace/panel/cwd/profile are all
   * derived server-side from `sourceSessionId`; this action never sends its
   * own cwd/profile guess. After a successful create, immediately calls the
   * existing task:start path so the dialog doesn't need a second "confirm"
   * IPC round-trip — startTask's attached branch injects the capture prompt.
   */
  function openCompanionAgentDialog(sourceSessionId: string): void {
    openDialog("CompanionAgentDialog", {
      sourceSessionId,
      onCancel: closeDialog,
      onSubmit: async (payload: AnyApi) => {
        try {
          const result = (await (ctx.getApi() as CallableTransport).createCompanionTask(payload)) as AnyApi;
          if (result?.payload) {
            ctx.adoptPayload(result.payload as StatePayload);
          }
          closeDialog();
          if (result?.workspaceId) {
            await doStartTask(result.workspaceId as string);
          }
        } catch (err) {
          console.error("[companion-agent] create failed:", err);
          // Re-throw so the dialog's inline error banner renders it and the
          // dialog stays open with the user's role/provider/focus intact.
          throw err;
        }
      },
    });
  }

  async function doStartTask(workspaceId: string): Promise<void> {
    const api = ctx.getApi() as CallableTransport;
    try {
      const result = (await api.startTask({ workspaceId })) as AnyApi;
      if (result?.payload) ctx.adoptPayload(result.payload as StatePayload);
    } catch (err) {
      // Callers (dashboard Start, sidebar play) cannot see this rejection —
      // it is often reached from a dialog callback — so report it here.
      await reportFailure("Task start failed", err);
    }
  }

  async function startTaskWithHookCheck(workspaceId: string): Promise<void> {
    const api = ctx.getApi() as CallableTransport;
    // Check if agent hook setting is enabled
    const settings = (ctx.payload.value?.appState?.settings as AnyApi)?.notifications;
    const hookSettingEnabled = (settings as AnyApi)?.agentHook !== false;

    // Resolve the worker's provider so the check targets the right hook file.
    // Falls back to claude for legacy workspaces missing workerProvider.
    const workspaces = ctx.payload.value?.appState?.workspaces || [];
    const ws = (workspaces as AnyApi[]).find((w: AnyApi) => w.id === workspaceId) || null;
    const workerProviderId =
      (ws as AnyApi)?.task?.workerProviderConfig?.providerId || (ws as AnyApi)?.workerProvider?.providerId || "claude";
    const hookApi = hookApiForProvider(api, workerProviderId);
    const providerDisplayName = hookApi?.displayName || "the agent";

    // If setting is off, hooks can't work — show dialog immediately
    if (!hookSettingEnabled) {
      openDialog("TaskHookCheckDialog", {
        needsSettingEnable: true,
        providerDisplayName,
        onCancel: closeDialog,
        onSkip: () => {
          closeDialog();
          void doStartTask(workspaceId);
        },
        onConfigure: async () => {
          closeDialog();
          try {
            // Enable the setting first
            const settingsResult = (await api.updateSettings({
              notifications: { ...(settings as AnyApi), agentHook: true },
            })) as AnyApi;
            if (settingsResult?.payload) ctx.adoptPayload(settingsResult.payload as StatePayload);
            // Then configure the hook for the worker provider
            if (hookApi?.configure) await hookApi.configure();
          } catch (err) {
            await reportFailure("Agent hook setup failed", err);
          }
          await doStartTask(workspaceId);
        },
      });
      return;
    }

    // Setting is on — check if the worker provider's hook is actually configured
    try {
      const hookResult = hookApi?.status ? ((await hookApi.status()) as AnyApi) : null;
      if ((hookResult as AnyApi)?.status === "configured") {
        // All good — start immediately
        await doStartTask(workspaceId);
        return;
      }
    } catch {
      // Can't check — start anyway, don't block
      await doStartTask(workspaceId);
      return;
    }

    // Hook not configured — show dialog
    openDialog("TaskHookCheckDialog", {
      needsSettingEnable: false,
      providerDisplayName,
      onCancel: closeDialog,
      onSkip: () => {
        closeDialog();
        void doStartTask(workspaceId);
      },
      onConfigure: async () => {
        closeDialog();
        try {
          if (hookApi?.configure) await hookApi.configure();
        } catch (err) {
          await reportFailure("Agent hook setup failed", err);
        }
        await doStartTask(workspaceId);
      },
    });
  }

  // --- SSH dialogs -------------------------------------------------------

  function openSshHostsDialog(): void {
    const close = dialogLayers.value.length ? backDialog : closeDialog;
    const props = { onCancel: close };
    if (dialogLayers.value.length) openSubDialog("SshHostsDialog", props);
    else openDialog("SshHostsDialog", props);
  }

  function openSshHostEditor(host: AnyApi = null, onSaved?: (saved: AnyApi) => void | Promise<void>): void {
    const close = dialogLayers.value.length ? backDialog : closeDialog;
    const props = {
      host,
      onCancel: close,
      onBack: close,
      ...(onSaved ? { onSaved } : {}),
    };
    if (dialogLayers.value.length) openSubDialog("SshHostEditor", props);
    else openDialog("SshHostEditor", props);
  }

  function openSshKeyManager(): void {
    const close = dialogLayers.value.length ? backDialog : closeDialog;
    const props = { onCancel: close, onBack: close };
    if (dialogLayers.value.length) openSubDialog("SshKeyManager", props);
    else openDialog("SshKeyManager", props);
  }

  function openSshKeyTransferDialog(keyId: string): void {
    openSubDialog("SshKeyTransferDialog", {
      keyId,
      profileId: currentProfileId(),
      onCancel: backDialog,
      onBack: backDialog,
    });
  }

  function openSshKeyGenerateDialog(onGenerated?: (key: unknown) => void, backLabel = "Back to keys"): void {
    openSubDialog("SshKeyGenerateDialog", { onCancel: backDialog, onBack: backDialog, onGenerated, backLabel });
  }

  function openSshKeyImportDialog(onImported?: (key: unknown) => void, backLabel = "Back to keys"): void {
    openSubDialog("SshKeyImportDialog", { onCancel: backDialog, onBack: backDialog, onImported, backLabel });
  }

  function openSshCertImportDialog(keyId: string, backLabel = "Back to keys"): void {
    openSubDialog("SshCertImportDialog", { keyId, onCancel: backDialog, onBack: backDialog, backLabel });
  }

  function openNewWindowModal(): void {
    const appState = ctx.payload.value?.appState || ({} as AnyApi);
    // Window context for "Duplicate current window" — desktop only; remote
    // clients have no desktop window of their own.
    const currentWindowId = ctx.getApi().isRemote
      ? ""
      : ((window as AnyApi).strideterm?.startupFlags?.windowId as string) || "";
    const slots = ((appState as AnyApi).windowSlots || []) as Array<{ id: string; profileId?: string }>;
    const currentWindowProfileId = currentWindowId
      ? slots.find((slot) => slot.id === currentWindowId)?.profileId || ""
      : "";
    openDialog("NewWindowModal", {
      profiles: JSON.parse(JSON.stringify((appState as AnyApi).profiles || [])) as unknown[],
      windowSlots: JSON.parse(JSON.stringify((appState as AnyApi).windowSlots || [])) as unknown[],
      workspaces: JSON.parse(JSON.stringify((appState as AnyApi).workspaces || [])) as unknown[],
      currentWindowId,
      currentProfileId: currentWindowProfileId,
      onCancel: closeDialog,
      "onCreate-and-open": async (profile: { id: string; name: string; color: string }) => {
        // Save the new profile, then open a window for it. saveProfile drives
        // the runtime state update; createWindow attaches a BrowserWindow to
        // the profile via main.ts:window:create.
        await (ctx.getApi() as CallableTransport).saveProfile(profile);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (window as any).strideterm?.createWindow?.(profile.id);
        closeDialog();
      },
    });
  }

  return {
    openDialog,
    openSubDialog,
    updateTopDialogProps,
    backDialog,
    dialogLayers,
    closeDialog,
    showContextMenu,
    hideContextMenu,
    showLayoutPicker,
    hideLayoutPicker,
    editTabWithDialog,
    editSshHostForView,
    openTabNotesDialog,
    saveTabNote,
    openNewTabDialog,
    openWorkspaceDialog,
    openGroupDialog,
    openNewWorkspaceFlow,
    openPluginWorkspaceDialog,
    openSettingsDialog,
    persistSettings,
    openHelpDialog,
    openRemoteAccessDialog,
    openProfilesDialog,
    openNewWindowModal,
    openAzureConnectionDialog,
    openGitHubConnectionDialog,
    openGitHubQuickFixWizard,
    openGitLabConnectionDialog,
    openGitLabQuickFixWizard,
    openGiteaConnectionDialog,
    openGiteaQuickFixWizard,
    openGiteaIssueDevelopment,
    openGitHubIssueDevelopment,
    openGitLabIssueDevelopment,
    openGitHubPullRequestDevelopment,
    openGitHubProjectDraftDevelopment,
    openQuickFixWizard,
    createWorktreeWithDialog,
    openTaskWorkspaceDialog,
    openCompanionAgentDialog,
    startTaskWithHookCheck,
    openSshHostsDialog,
    openSshHostEditor,
    openSshKeyManager,
    openSshKeyTransferDialog,
    openSshKeyGenerateDialog,
    openSshKeyImportDialog,
    openSshCertImportDialog,
  };
}
