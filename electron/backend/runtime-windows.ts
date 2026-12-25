import type { AppState, WindowSlotBounds, WindowSlot } from "../shared/types/state.js";
import type { AccountManager } from "./account/account-manager.js";
import { parseSessionId, normalizeWorkspaceGrid, createSessionId } from "./default-state.js";
import { parseAgentProfileViewerId, parseAgentViewerId, parseRemoteViewerId } from "./viewer-id.js";
import { randomUUID } from "node:crypto";
import { NativeWorkspaceError } from "./native-workspace-errors.js";
import { type ReviewProviderId, isProviderInboxKind } from "../shared/review-providers.js";
import { normalizeRemoteIdentity } from "../shared/review-source-identity.js";
import { assertPrInViewerProfileAnyProvider } from "./shared/runtime-provider-guards.js";
import { markWorkspaceWorked, findWorkspace } from "./runtime-utils.js";
import { sessionIdFor } from "../shared/task-states.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import type { PeerWindowSlot } from "../shared/peers.js";
import { PEER_WINDOW_NOT_ATTACHED, type createRuntimePeers } from "./runtime-peers.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/**
 * Profiles open in a desktop window, the profile of the most recently focused window first, each
 * once. `focusedAt` is the runtime's live focus record; a window it has not seen take focus falls
 * back to its slot's `lastFocusedAt` (the slot's creation time).
 */
export function orderProfilesByWindowFocus(
  slots: ReadonlyArray<{ id: string; profileId?: string; lastFocusedAt?: number }>,
  focusedAt: ReadonlyMap<string, number>,
): string[] {
  const at = (slot: { id: string; lastFocusedAt?: number }) => focusedAt.get(slot.id) ?? slot.lastFocusedAt ?? 0;
  const order: string[] = [];
  for (const slot of [...slots].sort((a, b) => at(b) - at(a))) {
    const profileId = String(slot.profileId || "");
    if (profileId && !order.includes(profileId)) order.push(profileId);
  }
  return order;
}

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeWindowsLate {
  readonly ensureVisibleSession: (workspaceId?: string) => string | null;
  readonly accountManager: AccountManager;
  readonly dropViewerVisibility: (viewerKey: string) => void;
  readonly updateVisibleSessions: (nextIds: string[], viewerKey?: string, viewerFocused?: boolean) => void;
  readonly refreshAzure: () => Promise<unknown>;
  readonly scheduleAzurePolling: () => void;
  readonly runtimePeers: ReturnType<typeof createRuntimePeers>;
}

export interface RuntimeWindowsCtx {
  late: RuntimeWindowsLate;
  getState: () => AppState;
  sessions: Untyped;
  registryOwning: (clientId: string | undefined | null) => RemoteClientRegistry | null;
  store: Untyped;
  syncInterestedGitWorkspaces: () => void;
  broadcastState: () => void;
  clearGitInterestOwners: (prefix: string) => void;
  shared: RuntimeSharedState;
  cancelOnlineBootstrap: () => void;
  dropViewerFocus: (viewerKey: string) => void;
  ensureDockerPolling: () => void;
  getProviderSettings: Untyped;
  gitea: Untyped;
  getGiteaConnections: Untyped;
  gitlab: Untyped;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  requireRemoteClientRegistry: (clientId: string, preferred?: RemoteClientRegistry) => RemoteClientRegistry;
  ensureSessionSafe: (sessionId: string) => void;
  refreshDocker: () => Promise<Untyped>;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  syncWorktrees: () => Promise<boolean>;
}

export function createRuntimeWindows(ctx: RuntimeWindowsCtx) {
  const {
    late,
    getState,
    sessions,
    registryOwning,
    store,
    syncInterestedGitWorkspaces,
    broadcastState,
    clearGitInterestOwners,
    shared,
    cancelOnlineBootstrap,
    dropViewerFocus,
    ensureDockerPolling,
    getProviderSettings,
    gitea,
    getGiteaConnections,
    gitlab,
    getPayload,
    requireRemoteClientRegistry,
    ensureSessionSafe,
    refreshDocker,
    refreshGit,
    syncWorktrees,
  } = ctx;
  // When each desktop window last took focus. In memory only: focus changes on every alt-tab,
  // `store.mutate` is a durable write, and the order means nothing after a restart — while the
  // persisted `windowSlots[].lastFocusedAt` is only the slot's creation time (nothing updates it).
  const windowFocusedAt = new Map<string, number>();
  function desktopProfileFocusOrder(): string[] {
    return orderProfilesByWindowFocus(getState().windowSlots || [], windowFocusedAt);
  }
  // --- Work stamping from real typing ---
  // Typing into a session is the strongest "the user works here" signal there
  // is, so accepted viewer input stamps `lastWorkedAt`. Activation does NOT:
  // you can leave a workspace open for hours in another window while actually
  // typing in this one. Every keystroke goes through writeToSession and every
  // store.mutate persists the state file, so the stamp is throttled per
  // workspace. A minute of granularity is invisible in a sidebar that renders
  // ages in whole minutes and cuts off at 24 hours.
  const TYPING_STAMP_INTERVAL_MS = 60_000;
  const lastTypingStampAt = new Map<string, number>();
  // Restore invariant: a valid saved session is the authority, and the
  // workspace follows that session. This keeps windowSlots from restoring a
  // workspace/session pair that belongs to different workspaces.
  function resolveProfileRestoreTarget(state: AppState, profileId: string): { workspaceId: string; sessionId: string } {
    const profile = state.profiles.find((p) => p.id === profileId);
    const profileWorkspaces = state.workspaces.filter((w) => (w.profileId || "default") === profileId);
    const profileWsIds = new Set(profileWorkspaces.map((w) => w.id));

    const savedSessionId = profile?.lastActiveSessionId || "";
    if (savedSessionId) {
      const descriptor = parseSessionId(savedSessionId);
      const sessionWs = descriptor ? profileWorkspaces.find((w) => w.id === descriptor.workspaceId) : null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const panelExists = sessionWs && (sessionWs as any).panels?.some((p: any) => p.id === descriptor?.panelId);
      if (descriptor && panelExists) {
        return { workspaceId: descriptor.workspaceId, sessionId: savedSessionId };
      }
    }

    const savedWorkspaceId =
      profile?.lastActiveWorkspaceId && profileWsIds.has(profile.lastActiveWorkspaceId)
        ? profile.lastActiveWorkspaceId
        : profileWorkspaces.find((w) => w.kind !== "group")?.id || "";
    return { workspaceId: savedWorkspaceId, sessionId: "" };
  }
  /**
   * Return the profile a given VIEWER is bound to, or null when the id can't
   * be resolved (legacy / pre-init callers). Accepts both viewer id forms:
   * a desktop window slot id, or a remote client id (`remote:<sessionId>`)
   * resolved through the RemoteClientRegistry — so every profile guard works
   * for remote/mobile callers even when their profile has no desktop window.
   */
  function getWindowProfileId(windowId: string | undefined): string | null {
    if (!windowId) return null;
    const pinnedProfileId = parseAgentProfileViewerId(windowId);
    if (pinnedProfileId) {
      // A background operation an agent started: its grant's profile, for as long as that profile exists.
      return getState().profiles.some((profile) => profile.id === pinnedProfileId) ? pinnedProfileId : null;
    }
    const agentSessionId = parseAgentViewerId(windowId);
    if (agentSessionId) {
      // An agent tab's internal MCP calls: the profile of its live session's workspace, nothing once it is gone.
      const session = sessions.sessions.get(agentSessionId);
      if (session?.status !== "running" || session.kind === "ssh") return null;
      const workspace = getState().workspaces.find((item) => item.id === session.workspaceId);
      return workspace ? String(workspace.profileId || "default") : null;
    }
    const remoteSessionId = parseRemoteViewerId(windowId);
    if (remoteSessionId) {
      const client = registryOwning(remoteSessionId)?.get(remoteSessionId);
      return client ? client.profileId || "default" : null;
    }
    const slot = (getState().windowSlots || []).find((s) => s.id === windowId);
    return slot ? slot.profileId : null;
  }
  async function createLocalWindowSlot(
    profileId: string,
    options: {
      cloneFromWindowId?: string;
      /** Converting a peer window keeps its id and geometry. */
      keep?: { id: string; bounds: WindowSlotBounds; displayId?: number; isMaximized?: boolean };
      alsoMutate?: (draft: AppState) => void;
    } = {},
  ): Promise<{ id: string; profileId: string; bounds: { x: number; y: number; width: number; height: number } }> {
    const newId = options.keep?.id ?? randomUUID();
    // Cascade offset new windows so they don't stack exactly on top of
    // existing ones. Step of 32px is enough to expose the title bar of the
    // window underneath without pushing the new window off-screen for
    // typical 6-slot scenarios. resolveSafeBounds (main.ts) will clamp /
    // re-center if the cascade walks past the work area.
    const existingCount = (getState().windowSlots || []).length;
    const baseX = 100;
    const baseY = 100;
    const step = 32;
    const defaultBounds = options.keep?.bounds ?? {
      x: baseX + existingCount * step,
      y: baseY + existingCount * step,
      width: 1280,
      height: 800,
    };
    // "Duplicate current window": when the source window shows the same
    // profile, the new window starts on the same workspace/session/grid.
    // The clone is a one-time copy — afterwards the two windows are
    // independent viewers.
    const cloneSource = options.cloneFromWindowId
      ? (getState().windowSlots || []).find((s) => s.id === options.cloneFromWindowId && s.profileId === profileId)
      : undefined;
    const restoreTarget = cloneSource
      ? { workspaceId: cloneSource.activeWorkspaceId || "", sessionId: cloneSource.activeSessionId || "" }
      : resolveProfileRestoreTarget(getState(), profileId);
    const newActiveWorkspaceId = restoreTarget.workspaceId;
    await store.mutate((draft: AppState) => {
      if (!Array.isArray(draft.windowSlots)) draft.windowSlots = [];
      const profile = draft.profiles.find((p) => p.id === profileId);
      const seedGrid = cloneSource ? cloneSource.workspaceGrid : profile?.workspaceGrid;
      draft.windowSlots.push({
        id: newId,
        profileId,
        activeWorkspaceId: newActiveWorkspaceId,
        activeSessionId: restoreTarget.sessionId,
        workspaceGrid: seedGrid ? normalizeWorkspaceGrid(seedGrid, draft.workspaces, profileId) : null,
        bounds: { ...defaultBounds },
        ...(options.keep?.displayId !== undefined ? { displayId: options.keep.displayId } : {}),
        ...(options.keep?.isMaximized !== undefined ? { isMaximized: options.keep.isMaximized } : {}),
        lastFocusedAt: Date.now(),
      });
      options.alsoMutate?.(draft);
    });
    // Spawn PTYs for the new window's active workspace. Without this the
    // freshly opened window paints terminal panes with "0 running" — the
    // backend has no clue it needs to start anything, because nothing in
    // the per-window flow calls ensureSession until the user navigates a
    // workspace tab. (activeWorkspaceId at the global level may belong to
    // a different window's profile, so the implicit-default path is
    // wrong here.)
    if (newActiveWorkspaceId) {
      late.ensureVisibleSession(newActiveWorkspaceId);
    }
    syncInterestedGitWorkspaces();
    broadcastState();
    return { id: newId, profileId, bounds: defaultBounds };
  }
  async function removeLocalWindowSlot(
    windowId: string,
    alsoMutate?: (draft: AppState, closing: WindowSlot | undefined) => void,
  ): Promise<void> {
    windowFocusedAt.delete(windowId);
    clearGitInterestOwners(windowId);
    // The window that started the sign-in is closing, so the person who started it is gone. Any
    // OTHER window closing leaves the attempt alone — the link may be open on a phone right now.
    if (shared.signInOwnerWindowId !== null && shared.signInOwnerWindowId === windowId) {
      if (shared.onlineBootstrapState.phase === "downloading" && shared.onlineBootstrapState.purpose === "sign-in") {
        cancelOnlineBootstrap();
      }
      shared.signInOwnerWindowId = null;
      late.accountManager.cancelEmailSignIn();
    }
    await store.mutate((draft: AppState) => {
      if (!Array.isArray(draft.windowSlots)) return;
      const closing = draft.windowSlots.find((s) => s.id === windowId);
      // Mirror the closing window's view into the profile's legacy/default
      // fields so reopening the profile later restores where the user left
      // off — the slot (and its viewer-owned grid) is gone after this.
      if (closing) {
        const profile = draft.profiles.find((p) => p.id === closing.profileId);
        if (profile) {
          profile.lastActiveWorkspaceId = closing.activeWorkspaceId || undefined;
          profile.lastActiveSessionId = closing.activeSessionId || undefined;
          if (closing.workspaceGrid !== undefined) {
            profile.workspaceGrid = closing.workspaceGrid;
          }
        }
      }
      draft.windowSlots = draft.windowSlots.filter((s) => s.id !== windowId);
      alsoMutate?.(draft, closing);
    });
    // The window is gone — drop its visible-session contribution so its
    // panels stop counting as visible (otherwise their alerts stay suppressed),
    // and its focus so it no longer keeps a terminal focused.
    late.dropViewerVisibility(windowId);
    dropViewerFocus(windowId);
    syncInterestedGitWorkspaces();
    // The closing window may have been the only one showing a docker
    // workspace; without this the poll would keep spawning probes for a view
    // that no longer exists.
    ensureDockerPolling();
    syncInterestedGitWorkspaces();
    broadcastState();
  }
  function getViewerActiveWorkspaceId(viewerId: string | undefined): string {
    const remoteSessionId = parseRemoteViewerId(viewerId);
    if (remoteSessionId) {
      return registryOwning(remoteSessionId)?.get(remoteSessionId)?.activeWorkspaceId || "";
    }
    if (viewerId) {
      return (getState().windowSlots || []).find((slot) => slot.id === viewerId)?.activeWorkspaceId || "";
    }
    return getState().activeWorkspaceId || "";
  }
  function assertMobileWorkspaceProfile(state: AppState, profileId: string, viewerId?: string): void {
    const sessionId = parseRemoteViewerId(viewerId);
    if (
      !sessionId ||
      registryOwning(sessionId)?.get(sessionId)?.profileId !== profileId ||
      !state.profiles.some((profile) => profile.id === profileId)
    ) {
      throw new NativeWorkspaceError("workspace-changed");
    }
  }
  /**
   * Refuse an operation when its target workspace lives in a different
   * profile than the calling VIEWER (desktop window slot id or remote
   * viewer id — both resolve through getWindowProfileId). Previously these
   * handlers only skipped the slot mirror on cross-profile, but the side
   * effect (new worktree on disk, new task workspace, etc.) still happened
   * in the foreign profile. The viewer contract is "operate on the profile
   * your viewer is bound to" — silently writing to another one is a bug,
   * not a UX issue.
   *
   * No-op when no viewer id is supplied (legacy in-process callers / tests
   * that don't model windows).
   */
  function assertWorkspaceInViewerProfile(workspaceId: string, windowId: string | undefined): void {
    const slotProfileId = getWindowProfileId(windowId);
    if (!slotProfileId) return;
    const ws = getState().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return; // the surrounding op will fail on its own
    const wsProfileId = ws.profileId || "default";
    if (wsProfileId !== slotProfileId) {
      throw new Error(
        `Cross-profile refused: workspace ${workspaceId} is in profile ${wsProfileId}, window ${windowId} is bound to ${slotProfileId}.`,
      );
    }
  }
  /**
   * Which review provider and connection own a git remote, in ONE profile: the workspace's when one is named, else the
   * caller's. Every lookup filters by profile first. `null` when no enabled connection of that profile matches.
   */
  function gitProviderForRemote(
    input: { workspaceId?: string; remoteUrl: string },
    windowId?: string,
  ): { provider: ReviewProviderId; connectionId: string } | null {
    const state = getState();
    const workspace = input.workspaceId ? state.workspaces.find((w) => w.id === input.workspaceId) : undefined;
    if (input.workspaceId && !workspace) throw new Error("Workspace not found.");
    if (workspace) assertWorkspaceInViewerProfile(workspace.id, windowId);
    const profileId = workspace ? workspace.profileId || "default" : getWindowProfileId(windowId) || "default";
    type RemoteConnection = { id: string; enabled?: boolean; profileId?: string; hostUrl?: string; orgUrl?: string };
    const enabled = (provider: ReviewProviderId) =>
      ((getProviderSettings(provider, state).connections || []) as RemoteConnection[]).filter(
        (c: { enabled?: boolean; profileId?: string }) =>
          c.enabled !== false && (c.profileId || "default") === profileId,
      );
    const remote = normalizeRemoteIdentity(input.remoteUrl);
    if (!remote) return null;
    const [remoteHost, ...remoteRest] = remote.split("/");
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    // GitLab: the connection's own host (and relative-URL prefix / SSH host) decides.
    const giteaMatch = gitea.findConnectionForRemote(input.remoteUrl, profileId, getGiteaConnections(state));
    if (giteaMatch) return { provider: "gitea", connectionId: giteaMatch.connection.id };
    const gitlabMatch = gitlab.findConnectionForRemote(input.remoteUrl, profileId, enabled("gitlab"));
    if (gitlabMatch) return { provider: "gitlab", connectionId: gitlabMatch.connection.id };
    // GitHub: the connection's host (github.com unless the connection names an enterprise host).
    const githubMatch = enabled("github")
      .filter((c) => {
        try {
          return new URL(c.hostUrl || "https://github.com").hostname.toLowerCase() === remoteHost;
        } catch {
          return false;
        }
      })
      .sort(byId)[0];
    if (githubMatch) return { provider: "github", connectionId: githubMatch.id };
    // Azure DevOps: `dev.azure.com/<org>/…` (also its SSH shape) or `<org>.visualstudio.com/…` of the connection's organization.
    const azureMatch = enabled("azure-devops")
      .filter((c) => {
        const org = normalizeRemoteIdentity(c.orgUrl);
        if (!org) return false;
        if (remote === org || remote.startsWith(`${org}/`)) return true;
        const [orgHost, orgName] = org.split("/");
        return orgHost === "dev.azure.com" && Boolean(orgName) && remoteHost === `${orgName}.visualstudio.com`
          ? remoteRest.length > 0
          : false;
      })
      .sort(byId)[0];
    if (azureMatch) return { provider: "azure-devops", connectionId: azureMatch.id };
    return null;
  }
  /** A group is a sidebar folder with no terminal, git checkout or view of its own: it is never the active workspace. */
  function assertWorkspaceOpenable(workspaceId: string): void {
    if (getState().workspaces.find((w) => w.id === workspaceId)?.kind === "group") {
      throw new Error("A group cannot be opened.");
    }
  }
  /**
   * Provider-agnostic version of the Azure/GitHub handlers' PR guard, for
   * review-bridge sync (which mutates a PR by key without knowing its provider).
   * The prKey maps to exactly one provider PR; refuse when that PR is not in the
   * calling viewer's profile. No-op for desktop IPC (no viewer id).
   */
  function assertPrInViewerProfile(prKey: string, windowId: string | undefined): void {
    assertPrInViewerProfileAnyProvider({ getPayload, getViewerProfileId: getWindowProfileId }, prKey, windowId);
  }
  /**
   * Stamp `lastWorkedAt` because the user typed into this workspace. Throttled
   * (see TYPING_STAMP_INTERVAL_MS) and fire-and-forget: writeToSession is
   * synchronous and must never wait on a state persist. Only viewer-originated
   * meaningful viewer-originated input reaches here — never
   * task-runner writes, PTY output, or focus/mouse escape sequences.
   */
  function stampWorkspaceWorkedByTyping(workspaceId: string): void {
    const now = Date.now();
    if (now - (lastTypingStampAt.get(workspaceId) ?? 0) < TYPING_STAMP_INTERVAL_MS) return;
    lastTypingStampAt.set(workspaceId, now);
    store
      .mutate((draft: AppState) => markWorkspaceWorked(draft, workspaceId))
      .then(() => broadcastState())
      .catch((error: unknown) => {
        log.warn("lastWorkedAt typing stamp failed", { workspaceId, err: (error as Error)?.message });
      });
  }
  /**
   * Which workspace owns a terminal write.
   *
   * Usually the workspace that owns the panel. An ATTACHED task (Companion
   * loop) breaks that assumption: its Primary tab is presented inside the task
   * workspace while the physical session id still names the source workspace,
   * so a user typing in the task card would otherwise bump the SOURCE
   * workspace's recency. The viewer therefore declares the workspace whose UI
   * it typed in (`originWorkspaceId`) and this function validates the claim —
   * an unvalidated claim is ignored, never trusted.
   *
   * Accepted when the session is
   *   (a) directly a panel of the claimed workspace, or
   *   (b) that workspace's attached worker/"Primary" or judge/"Companion"
   *       session (`sessionIdFor`, the same helper every task write path uses).
   *
   * Branch (a) is the very workspace that owns the session. Branch (b) is
   * additionally required to be in the SAME profile as the session's owner —
   * an attached binding is already refused across profiles at create time, so
   * this only makes the invariant true by code rather than by upstream
   * convention. Anything else falls back to the session's own workspace.
   */
  function resolveWorkOriginWorkspaceId(sessionId: string, claimedWorkspaceId?: string): string {
    const descriptor = parseSessionId(sessionId);
    const owner = descriptor?.workspaceId || "";
    const claimed = String(claimedWorkspaceId || "");
    if (!claimed || claimed === owner) return owner;
    const state = getState();
    const workspace = findWorkspace(state, claimed);
    const ownerWorkspace = findWorkspace(state, owner);
    const sameProfile =
      !!workspace && !!ownerWorkspace && (workspace.profileId || "default") === (ownerWorkspace.profileId || "default");
    if (sameProfile && workspace.kind === "task" && workspace.task) {
      if (sessionIdFor(workspace, "worker") === sessionId || sessionIdFor(workspace, "judge") === sessionId) {
        return workspace.id;
      }
    }
    log.debug("terminal input: ignoring unvalidated originWorkspaceId", { sessionId, claimed });
    return owner;
  }
  /**
   * Persist "the user worked here" for one of the allowlisted actions
   * (see markWorkspaceWorked's doc block for the closed list). Called only
   * AFTER the action succeeded — a failed or refused action is not work.
   *
   * `viewerId` is the window slot / remote viewer that requested the action.
   * Every allowlisted call site already ran its own cross-profile guard, so
   * this is a belt-and-braces check: a mismatch skips the stamp rather than
   * throwing, because the action itself has already succeeded and must not be
   * reported as failed.
   */
  async function recordWorkspaceWork(workspaceId: string, viewerId?: string): Promise<void> {
    const id = String(workspaceId || "");
    if (!id) return;
    const workspace = findWorkspace(getState(), id);
    if (!workspace) return;
    if (viewerId) {
      const viewerProfileId = getWindowProfileId(viewerId);
      if (viewerProfileId && (workspace.profileId || "default") !== viewerProfileId) {
        log.debug("recordWorkspaceWork: skipping cross-profile stamp", { workspaceId: id, viewerId });
        return;
      }
    }
    try {
      await store.mutate((draft: AppState) => markWorkspaceWorked(draft, id));
      broadcastState();
    } catch (error: unknown) {
      log.warn("lastWorkedAt stamp failed", { workspaceId: id, err: (error as Error)?.message });
    }
  }
  /**
   * Mirror an activation into a remote viewer's context: when a viewer-id
   * names a remote client and the workspace lives in its profile, the
   * client's own active workspace follows the operation (e.g. opening a PR
   * review from mobile shows the review on mobile). Desktop window ids and
   * cross-profile targets are a no-op — desktop slots have their own mirror
   * path and never follow remote actions.
   */
  function mirrorRemoteViewerWorkspace(viewerId: string | undefined, workspaceId: string): void {
    const remoteSessionId = parseRemoteViewerId(viewerId);
    const registry = registryOwning(remoteSessionId);
    if (!remoteSessionId || !registry || !workspaceId) return;
    try {
      registry.activateWorkspace(remoteSessionId, workspaceId, getState());
    } catch {
      // Cross-profile or stale client — skip the mirror, same as the slot path.
    }
  }
  /**
   * Same as assertWorkspaceInViewerProfile but for provider connections
   * (Azure / GitHub). The connection's profileId determines which inbox
   * the PR review / quickfix workspace will land under; honouring a
   * request from a different-profile window means the caller is asking
   * us to mutate state in a profile they don't own.
   */
  function assertConnectionInWindowProfile(
    connection: { profileId?: string; id?: string } | null | undefined,
    windowId: string | undefined,
  ): void {
    const slotProfileId = getWindowProfileId(windowId);
    if (!slotProfileId) return;
    if (!connection) return;
    const connProfileId = connection.profileId || "default";
    if (connProfileId !== slotProfileId) {
      throw new Error(
        `Cross-profile refused: connection ${connection.id || "?"} is in profile ${connProfileId}, window ${windowId} is bound to ${slotProfileId}.`,
      );
    }
  }

  return {
    getWindowProfileId,
    stampWorkspaceWorkedByTyping,
    resolveWorkOriginWorkspaceId,
    desktopProfileFocusOrder,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    assertPrInViewerProfile,
    assertMobileWorkspaceProfile,
    gitProviderForRemote,
    api: {
      async activateProfileForRemoteClient(
        clientId: string,
        profileId: string,
        requestRegistry?: RemoteClientRegistry,
      ): Promise<unknown> {
        const registry = requireRemoteClientRegistry(clientId, requestRegistry);
        // The remote client is an independent viewer — switching its profile
        // mutates only its own context; desktop windows are untouched. Any
        // EXISTING profile is valid, even one with no desktop window.
        registry.activateProfile(clientId, profileId, getState());
        // Spawn PTYs for the workspace the client landed on so the remote UI
        // paints live terminals instead of "0 running".
        const restoredWorkspaceId = registry.get(clientId)?.activeWorkspaceId || "";
        if (restoredWorkspaceId) late.ensureVisibleSession(restoredWorkspaceId);
        broadcastState();
        return registry.composePayload(clientId, getPayload());
      },
      async activateWorkspaceForRemoteClient(
        clientId: string,
        workspaceId: string,
        requestRegistry?: RemoteClientRegistry,
      ): Promise<unknown> {
        const registry = requireRemoteClientRegistry(clientId, requestRegistry);
        // Throws on an unknown/cross-profile workspace.
        registry.activateWorkspace(clientId, workspaceId, getState());
        if (workspaceId) {
          // No `lastWorkedAt` stamp: activation is navigation, not work.
          late.ensureVisibleSession(workspaceId);
        }
        broadcastState();
        return registry.composePayload(clientId, getPayload());
      },
      async activateTargetForRemoteClient(
        clientId: string,
        profileId: string,
        workspaceId: string,
        requestRegistry?: RemoteClientRegistry,
      ): Promise<unknown> {
        const registry = requireRemoteClientRegistry(clientId, requestRegistry);
        registry.activateTarget(clientId, profileId, workspaceId, getState());
        late.ensureVisibleSession(workspaceId);
        broadcastState();
        return registry.composePayload(clientId, getPayload());
      },
      async activateSessionForRemoteClient(
        clientId: string,
        workspaceId: string,
        sessionId: string,
        requestRegistry?: RemoteClientRegistry,
      ): Promise<unknown> {
        const registry = requireRemoteClientRegistry(clientId, requestRegistry);
        registry.activateSession(clientId, workspaceId, sessionId, getState());
        // Remember the tab on the workspace, as the desktop paths do: switching
        // back restores the view from activeViewId / activePanelId, and without
        // this a phone's terminal-tab switch was never stored, so it returned to
        // a stale view. Only the workspace's own memory — never the desktop's
        // global activeWorkspaceId or a window slot.
        const descriptor = parseSessionId(sessionId);
        if (descriptor) {
          await store.mutate((draft: AppState) => {
            const workspace = findWorkspace(draft, descriptor.workspaceId);
            if (
              workspace &&
              workspace.panels.some(
                (panel: import("../shared/types/state.js").PanelState) => panel.id === descriptor.panelId,
              )
            ) {
              workspace.activePanelId = descriptor.panelId;
              workspace.activeViewId = sessionId;
            }
          });
        }
        if (sessionId) {
          // No `lastWorkedAt` stamp: opening a tab is navigation, not work.
          ensureSessionSafe(sessionId);
        }
        broadcastState();
        return registry.composePayload(clientId, getPayload());
      },
      composeStatePayloadForRemoteClient(clientId: string): unknown {
        return registryOwning(clientId)?.composePayload(clientId, getPayload()) ?? getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateWorkspace(workspaceId: any, windowId?: string) {
        // Refuse cross-profile activation. The IPC layer prefers
        // activateWorkspaceInWindow when a windowId resolves; this legacy
        // path is reached by remote /api/workspace/activate and a few
        // internal code paths. Without the guard, a remote bound to
        // profile B can activate a profile-A workspace globally and the
        // primary slot also flips.
        assertWorkspaceInViewerProfile(String(workspaceId), windowId);
        assertWorkspaceOpenable(String(workspaceId));
        const remoteCallerSessionId = parseRemoteViewerId(windowId);
        await store.mutate((draft: AppState) => {
          if (draft.workspaces.some((workspace) => workspace.id === workspaceId)) {
            draft.activeWorkspaceId = workspaceId;
            // Also update the first window slot (primary window compat) — but
            // never for remote viewers: a remote activation must not flip any
            // desktop window's view.
            if (!remoteCallerSessionId) {
              const firstSlot = (draft.windowSlots || [])[0];
              if (firstSlot) firstSlot.activeWorkspaceId = workspaceId;
            }
          }
        });
        // Remote viewer: the activation lands on the caller's own context.
        if (remoteCallerSessionId) mirrorRemoteViewerWorkspace(windowId, String(workspaceId));
        // Proactively update visible sessions BEFORE starting terminals,
        // so terminal startup output doesn't trigger false alerts
        const workspace = findWorkspace(getState(), workspaceId);
        if (workspace) {
          late.updateVisibleSessions(
            isProviderInboxKind(workspace.kind)
              ? []
              : // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: panel type is widened in this workspace variant
                workspace.panels.map((panel: any) => createSessionId(workspaceId, panel.id)),
            windowId,
          );
        }
        late.ensureVisibleSession(workspaceId);
        ensureDockerPolling();
        // Kick off refreshes BEFORE broadcastState so refresh() is already called
        // when the first state:updated event fires (stale-data ordering guarantee).
        if (workspace?.kind === "docker") {
          refreshDocker().catch((err: unknown) => {
            log.warn("activateWorkspace: docker refresh failed", { err: (err as Error)?.message });
          });
        }
        syncInterestedGitWorkspaces();
        refreshGit(workspaceId).catch((err: unknown) => {
          log.warn("activateWorkspace: git refresh failed", { err: (err as Error)?.message });
        });
        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateProject(projectId: any, windowId?: string) {
        return this.activateWorkspace(projectId, windowId);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateSession(sessionId: any) {
        const descriptor = parseSessionId(sessionId);
        if (!descriptor) {
          return getPayload();
        }

        await store.mutate((draft: AppState) => {
          const workspace = findWorkspace(draft, descriptor.workspaceId);
          if (!workspace) {
            return;
          }

          draft.activeWorkspaceId = descriptor.workspaceId;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if ((workspace as any).panels?.some((panel: any) => panel.id === descriptor.panelId)) {
            workspace.activePanelId = descriptor.panelId;
            workspace.activeViewId = sessionId;
          }
        });

        ensureSessionSafe(sessionId);
        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async setWorkspaceUIState(workspaceId: any, uiState: any, windowId?: string) {
        if (!workspaceId || !uiState || typeof uiState !== "object") {
          return getPayload();
        }
        // Cross-profile guard: UI state mutations target a specific workspace
        // and must not be honoured from a window bound to another profile.
        assertWorkspaceInViewerProfile(String(workspaceId), windowId);
        const { activeViewId, splitLayout, splitViewIds, activeRootPath, gitViewPreferences } = uiState;
        let changed = false;
        await store.mutate((draft: AppState) => {
          const workspace = findWorkspace(draft, workspaceId);
          if (!workspace) return;
          if (typeof activeViewId === "string") {
            workspace.activeViewId = activeViewId;
            const sessionPrefix = `${workspaceId}:`;
            if (activeViewId.startsWith(sessionPrefix)) {
              const panelId = activeViewId.slice(sessionPrefix.length);
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              if ((workspace as any).panels?.some((panel: any) => panel.id === panelId)) {
                workspace.activePanelId = panelId;
              }
            }
            changed = true;
          }
          if (splitLayout === null || typeof splitLayout === "string") {
            workspace.splitLayout = splitLayout || null;
            workspace.splitViewIds = Array.isArray(splitViewIds) ? [...splitViewIds] : [];
            changed = true;
          }
          if (typeof activeRootPath === "string") {
            workspace.activeRootPath = activeRootPath;
            changed = true;
          }
          if (gitViewPreferences && typeof gitViewPreferences === "object" && !Array.isArray(gitViewPreferences)) {
            const safePreferences = Object.fromEntries(
              Object.entries(gitViewPreferences).filter(
                ([key, view]) => key.length <= 2048 && ["history", "changes", "review"].includes(String(view)),
              ),
            );
            workspace.gitViewPreferences = {
              ...((workspace.gitViewPreferences as Record<string, string> | undefined) || {}),
              ...safePreferences,
            };
            changed = true;
          }
        });
        if (changed) broadcastState();
        return getPayload();
      },
      // enableWorkspaceGrid/disableWorkspaceGrid/setGridLayout/setGridCell/
      // swapGridCells provided by gridHandlers (spread above)

      // --- Per-window activation methods ---

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateWorkspaceInWindow(workspaceId: any, windowId: string) {
        const preState = getState();
        const preSlot = (preState.windowSlots || []).find((s) => s.id === windowId);
        const targetWs = preState.workspaces.find((ws) => ws.id === workspaceId);
        if (targetWs?.kind === "group") throw new Error("A group cannot be opened.");
        const isCrossProfile = !!(targetWs && preSlot) && (targetWs.profileId || "default") !== preSlot.profileId;
        log.debug("activateWorkspaceInWindow: entry", {
          workspaceId,
          windowId,
          targetWsKind: targetWs?.kind || null,
          targetWsProfileId: targetWs?.profileId || null,
          slotProfileId: preSlot?.profileId || null,
          slotPrevActiveWsId: preSlot?.activeWorkspaceId || null,
          crossProfile: isCrossProfile,
        });
        // Refuse cross-profile activation. The whole purpose of the per-window
        // API is to switch the slot — if the workspace lives in another profile,
        // honouring the request would silently push a foreign-profile workspace
        // into the calling slot. Remote callers can hit this with a crafted /
        // stale workspaceId; the guard converts a silent corruption into an
        // explicit error the caller can catch (see createTaskWorkspace below).
        if (isCrossProfile) {
          throw new Error(
            `Workspace ${workspaceId} (profile ${targetWs?.profileId || "default"}) does not belong to window ${windowId}'s profile (${preSlot?.profileId || "default"}).`,
          );
        }
        await store.mutate((draft: AppState) => {
          const targetWorkspace = draft.workspaces.find((ws) => ws.id === workspaceId);
          if (!targetWorkspace) return;
          // Update per-window slot
          const slot = (draft.windowSlots || []).find((s) => s.id === windowId);
          if (slot) {
            slot.activeWorkspaceId = workspaceId;
            if (slot.activeSessionId && !slot.activeSessionId.startsWith(`${workspaceId}:`)) {
              slot.activeSessionId = "";
            }
            // Mirror to the owning profile so switching back restores this workspace.
            const profile = draft.profiles.find((p) => p.id === slot.profileId);
            if (profile) {
              profile.lastActiveWorkspaceId = workspaceId;
              if (profile.lastActiveSessionId && !profile.lastActiveSessionId.startsWith(`${workspaceId}:`)) {
                profile.lastActiveSessionId = undefined;
              }
            }
          }
          // ALSO mirror to global activeWorkspaceId. `getPayload()` builds the
          // `payload.workspace` snapshot from `sessions.getWorkspace(state)`,
          // which defaults to `state.activeWorkspaceId`. Without this mirror the
          // main pane (and any consumer reading the global field) stays on the
          // previously-active workspace even though slot.activeWorkspaceId moved
          // — the user clicks a card, the slot updates, but the renderer's
          // payload.workspace is still the old one, so nothing visually changes.
          // In multi-window setups this makes the global "track last-activated";
          // each window still drives its own pane via slot.activeWorkspaceId.
          draft.activeWorkspaceId = workspaceId;
        });
        const workspace = findWorkspace(getState(), workspaceId);
        if (workspace) {
          late.updateVisibleSessions(
            isProviderInboxKind(workspace.kind)
              ? []
              : // eslint-disable-next-line @typescript-eslint/no-explicit-any
                workspace.panels.map((panel: any) => createSessionId(workspaceId, panel.id)),
            windowId,
          );
        }
        late.ensureVisibleSession(workspaceId);
        ensureDockerPolling();
        // Kick off refreshes BEFORE broadcastState so refresh() is already called
        // when the first state:updated event fires (stale-data ordering guarantee).
        if (workspace?.kind === "docker") {
          refreshDocker().catch((err: unknown) => {
            log.warn("activateWorkspaceInWindow: docker refresh failed", { err: (err as Error)?.message });
          });
        }
        refreshGit(workspaceId).catch((err: unknown) => {
          log.warn("activateWorkspaceInWindow: git refresh failed", { err: (err as Error)?.message });
        });
        syncInterestedGitWorkspaces();
        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateSessionInWindow(sessionId: any, windowId: string) {
        const descriptor = parseSessionId(sessionId);
        if (!descriptor) return getPayload();
        // Cross-profile refuse: the session belongs to a workspace, which has
        // a profile. A remote/IPC caller binding window B must not be able to
        // point slot-B at a session whose workspace lives in profile A.
        assertWorkspaceInViewerProfile(descriptor.workspaceId, windowId);
        await store.mutate((draft: AppState) => {
          const workspace = findWorkspace(draft, descriptor.workspaceId);
          if (!workspace) return;
          const slot = (draft.windowSlots || []).find((s) => s.id === windowId);
          if (slot) {
            slot.activeWorkspaceId = descriptor.workspaceId;
            slot.activeSessionId = sessionId;
            // Mirror to the owning profile so switching back restores this session.
            const profile = draft.profiles.find((p) => p.id === slot.profileId);
            if (profile) {
              profile.lastActiveWorkspaceId = descriptor.workspaceId;
              profile.lastActiveSessionId = sessionId;
            }
          } else {
            draft.activeWorkspaceId = descriptor.workspaceId;
          }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if ((workspace as any).panels?.some((panel: any) => panel.id === descriptor.panelId)) {
            workspace.activePanelId = descriptor.panelId;
            workspace.activeViewId = sessionId;
          }
        });
        // Remote viewer: the session activation lands on the caller's own
        // context — no desktop slot exists for a remote viewer id.
        const remoteSessionViewerId = parseRemoteViewerId(windowId);
        const remoteViewerRegistry = registryOwning(remoteSessionViewerId);
        if (remoteSessionViewerId && remoteViewerRegistry) {
          try {
            remoteViewerRegistry.activateSession(remoteSessionViewerId, descriptor.workspaceId, sessionId, getState());
          } catch {
            // Cross-profile or stale client — already guarded above; skip.
          }
        }
        ensureSessionSafe(sessionId);
        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async activateProfileInWindow(profileId: any, windowId: string) {
        // No exclusivity: any number of windows may show the same profile.
        // Switching only retargets THIS window's slot; other windows keep
        // their own view state.
        await store.mutate((draft: AppState) => {
          const targetProfile = draft.profiles.find((p) => p.id === profileId);
          if (!targetProfile) return;
          const slot = (draft.windowSlots || []).find((s) => s.id === windowId);

          // Save current profile's view state before switching away. The
          // profile fields are a legacy mirror of the last deactivation — they
          // seed the default view when a viewer opens the profile next.
          if (slot) {
            const currentProfile = draft.profiles.find((p) => p.id === slot.profileId);
            if (currentProfile) {
              currentProfile.lastActiveWorkspaceId = slot.activeWorkspaceId || undefined;
              currentProfile.lastActiveSessionId = slot.activeSessionId || undefined;
              if (slot.workspaceGrid !== undefined) {
                currentProfile.workspaceGrid = slot.workspaceGrid;
              }
            }
          }

          // Resolve the target profile's restore candidate.
          const restoreTarget = resolveProfileRestoreTarget(draft, profileId);

          if (slot) {
            slot.profileId = profileId;
            slot.activeWorkspaceId = restoreTarget.workspaceId;
            slot.activeSessionId = restoreTarget.sessionId;
            // Seed this window's grid from the profile's legacy/default grid —
            // re-validated against the new profile so no foreign cells survive.
            slot.workspaceGrid = targetProfile.workspaceGrid
              ? normalizeWorkspaceGrid(targetProfile.workspaceGrid, draft.workspaces, profileId)
              : null;
          }
          // Legacy mirror of the last activation — viewers read their own slot.
          draft.activeWorkspaceId = restoreTarget.workspaceId;
        });
        clearGitInterestOwners(windowId);
        syncInterestedGitWorkspaces();
        // PTY spawn must not wait on FS/network refreshes — otherwise the new
        // profile's active workspace sits at "0 running" while syncWorktrees
        // scans disks and Azure does network. Spawn first, then refresh.
        sessions.syncWithState(getState());
        late.ensureVisibleSession();
        broadcastState();
        syncWorktrees().catch((err: unknown) => {
          log.warn("activateProfileInWindow: syncWorktrees failed", { err: (err as Error)?.message });
        });
        late
          .refreshAzure()
          .catch((err: unknown) => {
            log.warn("activateProfileInWindow: refreshAzure failed", { err: (err as Error)?.message });
          })
          .finally(() => broadcastState());
        late.scheduleAzurePolling();
        return getPayload();
      },
      // --- Window slot management ---

      createWindowSlot(
        profileId: string,
        options?: { cloneFromWindowId?: string },
      ): Promise<{ id: string; profileId: string; bounds: { x: number; y: number; width: number; height: number } }> {
        return createLocalWindowSlot(profileId, { cloneFromWindowId: options?.cloneFromWindowId });
      },
      /**
       * Turns a local window into a window of another desktop, keeping its id and geometry. The local slot goes
       * through the same removal a closing window takes, and the peer slot is added in the same state change.
       */
      async convertWindowToPeer(
        windowId: string,
        target: { hostId: string; profileId: string },
      ): Promise<PeerWindowSlot> {
        const state = getState();
        const local = (state.windowSlots || []).find((slot) => slot.id === windowId);
        if (!local) {
          throw new Error(
            (state.peerWindows ?? []).some((slot) => slot.id === windowId)
              ? "This window is already attached to another desktop."
              : "This window is not a window of a local profile.",
          );
        }
        if (!state.settings.integrations.peers.hosts.some((host) => host.id === target.hostId)) {
          throw new Error("This desktop is not attached.");
        }
        await late.runtimePeers.peerClient.ensureInstanceId();
        await removeLocalWindowSlot(windowId, (draft, closing) => {
          if (!closing) throw new Error("This window is no longer a window of a local profile.");
          draft.peerWindows = [
            ...(draft.peerWindows ?? []).filter((slot) => slot.id !== windowId),
            {
              id: windowId,
              hostId: target.hostId,
              remoteProfileId: target.profileId,
              bounds: { ...closing.bounds },
              ...(closing.displayId !== undefined ? { displayId: closing.displayId } : {}),
              ...(closing.isMaximized !== undefined ? { isMaximized: closing.isMaximized } : {}),
              lastFocusedAt: closing.lastFocusedAt ?? Date.now(),
            },
          ];
        });
        const converted = (getState().peerWindows ?? []).find((slot) => slot.id === windowId);
        if (!converted) throw new Error("The window could not be attached to the other desktop.");
        return converted;
      },
      /** The reverse of convertWindowToPeer: same id and geometry, a regular local slot for `profileId`. */
      async convertWindowToLocal(windowId: string, profileId: string) {
        const state = getState();
        const peer = (state.peerWindows ?? []).find((slot) => slot.id === windowId);
        if (!peer) throw new Error(PEER_WINDOW_NOT_ATTACHED);
        if (!state.profiles.some((profile) => profile.id === profileId)) {
          throw new Error(`Profile ${profileId} does not exist.`);
        }
        return createLocalWindowSlot(profileId, {
          keep: { id: windowId, bounds: { ...peer.bounds }, displayId: peer.displayId, isMaximized: peer.isMaximized },
          alsoMutate: (draft) => {
            draft.peerWindows = (draft.peerWindows ?? []).filter((slot) => slot.id !== windowId);
          },
        });
      },
      /** Called by main.ts whenever a desktop window takes focus — see `windowFocusedAt`. */
      noteWindowFocused(windowId: string): void {
        if (windowId) windowFocusedAt.set(windowId, Date.now());
      },
      getWindowFocusedAt(windowId: string): number | undefined {
        return windowFocusedAt.get(windowId);
      },
      removeWindowSlot(windowId: string) {
        return removeLocalWindowSlot(windowId);
      },
      async updateWindowSlotBounds(
        windowId: string,
        bounds: { x: number; y: number; width: number; height: number },
        displayId?: number,
      ) {
        await store.mutate((draft: AppState) => {
          const slot = (draft.windowSlots || []).find((s) => s.id === windowId);
          if (slot) {
            slot.bounds = bounds;
            if (displayId !== undefined) slot.displayId = displayId;
          }
        });
        // No broadcast needed for bounds update (not UI-visible)
      },
      commanderWorkspace(windowId: string) {
        const state = getState();
        const slot = state.windowSlots?.find((item) => item.id === windowId);
        if (!slot) return null;
        const ws = state.workspaces.find((item) => item.id === slot.activeWorkspaceId);
        if (
          !ws?.cwd ||
          ws.sandboxEnabled ||
          (ws.profileId || "default") !== slot.profileId ||
          !ws.panels.some((panel) => panel.command === "__files__")
        )
          return null;
        return { id: ws.id, cwd: ws.cwd, profileId: slot.profileId };
      },
    },
  };
}
