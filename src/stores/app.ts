import { defineStore } from "pinia";
import { applyAppearance, readMobileAppearance } from "../app/appearance.js";
import { ref, shallowRef, computed, watch } from "vue";
import {
  getWorkspaceTabs,
  getVisibleTabs,
  summarizeAttention,
  getWorkspacePanelByViewId,
  getWorkspaceAttention,
  getTabAttention,
  tabSessionId,
  hostedPanelIds,
} from "../app/selectors.js";
import {
  companionPrimaryHostedPanelIds,
  companionPrimaryViewId,
  findCompanionPrimaryHost,
  isCompanionPrimaryViewId,
  parseCompanionPrimaryViewId,
  resolveCompanionPrimaryBinding,
  type CompanionPrimaryBinding,
} from "../../electron/shared/companion-primary.js";
import { LAYOUTS } from "../app/layout-geometry.js";
import { jiraViewIdFromTab, jiraViewTabId } from "../app/jira-view-tabs.js";
import {
  readSidebarCollapsed,
  isContainerRunning,
  isGitViewId,
  isDockerViewId,
  isReviewProviderViewId,
  isJiraViewId,
  isReviewViewId,
  isBrowserViewId,
  isFilesViewId,
  isSftpViewId,
  isTaskDashboardViewId,
  isAutomationDashboardViewId,
} from "../app/helpers.js";
import { useAutomationsStore } from "./automations.js";
import { useSshFileTransfersStore } from "./ssh-file-transfers.js";
import { hasPeerAttachmentCopy, usePeerAttachmentCopiesStore } from "./peer-attachment-copies.js";
import { createDialogActions } from "./app-dialog-actions.js";
import { createWorkspaceActions } from "./app-workspace-actions.js";
import { createApiActions } from "./app-api-actions.js";
import { createReviewGitOperations } from "./review-git-operations.js";
import { createReviewPrActionApprovals } from "./review-pr-action-approvals.js";
import { isMobileViewport } from "../composables/useIsNarrow.js";
import { maybeApplyMockFromUrl } from "./dev-mocks.js";
import { useGitUiStore } from "./git-ui.js";
import { useRemoteDetailsStore } from "./remote-details.js";
import { useNotificationStore } from "./notifications.js";
import { createPeerWindowSession, type PeerWindowSession } from "./peer-window.js";
import { isPeerWindow, windowBackend } from "../window-backend.js";
import {
  mobileConnectedDeviceSchema,
  type MobileConnectedDevice,
} from "../../electron/shared/mobile-session-events.js";
import type {
  StatePayload,
  RecoveryCandidate,
  RecoveryDecisionReport,
  RecoveryOutcome,
  RecoveryResult,
} from "../../electron/shared/types/state.js";
import { RECOVERY_OUTCOMES, SETTLED_RECOVERY_OUTCOMES } from "../../electron/shared/types/state.js";
import type { RemotePanelSelectionDetail, Transport, CallableTransport, TransportPayload } from "../transport.js";
import type { PerformanceSnapshot, CpuProfileCaptureResult, RevealResult } from "../../electron/shared/performance.js";
import {
  providerFromWorkspaceKind,
  requireReviewProvider,
  REVIEW_PROVIDERS,
  type ReviewProviderId,
  type ReviewWorkspaceKind,
} from "../../electron/shared/review-providers.js";
import type { ReviewNotificationCommentTarget } from "../../electron/shared/review-notification-target.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

let remotePanelSelectionReceiver: ((event: Event) => void) | null = null;
let remotePanelSelectionWindowListenerBound = false;

interface SplitGroup {
  // The layouts workspaceUIStateSchema persists; "solo" is splitGroup = null.
  layout: NonNullable<Parameters<CallableTransport["setWorkspaceUIState"]>[1]["splitLayout"]>;
  viewIds: string[];
}

/**
 * Workspace-specific payload parts, cached per workspace id so a switch-back
 * can restore them during the optimistic phase.
 *
 * ONLY genuinely workspace-scoped resources may live here. `attention` and
 * `docker` used to be cached too and both were global runtime resources:
 * `payload.attention` is the whole-install alert/session map and
 * `payload.docker` is `DockerManager.getSnapshot()` (backends/containers/
 * images across the machine). Storing a global snapshot under one workspace
 * id and restoring it on the next activation replayed a stale copy of global
 * state — for attention that both blinked a live alert out and resurrected an
 * already-cleared one, which `useNotificationCapture` then re-captured as a
 * brand-new event (V2 plan §"Zjištěné příčiny" 3). `git.activeWorkspace`
 * stays: the backend builds it as `git.getSnapshot(state.activeWorkspaceId)`,
 * so it really is per-workspace.
 */
interface WorkspacePayloadCache {
  workspace: unknown;
  activeWorkspaceGit: unknown;
}

/**
 * Resolve which profile the CURRENT viewer (this desktop window, or this
 * remote client) is bound to. Single source of truth for "viewer profile"
 * resolution — dialog-actions and api-actions call this (via the
 * resolveViewerProfileId they're handed in their ctx) instead of keeping
 * their own slightly-different copies. Code review 2026-07 §5.4 found 4
 * divergent implementations of this same idea; this is the consolidated
 * one, adopted from this file's original resolveRemoteProfileId +
 * myActiveProfileId pairing (the most defensive of the four — filters out
 * malformed profile entries with no id, and prefers a desktop slot whose
 * profileId still resolves to a real profile over an arbitrary first slot).
 *
 * A pure function (not a store method) so dialog-actions/api-actions can
 * call it without importing from this module (avoiding a circular import,
 * since this module already imports createDialogActions/createApiActions
 * from them) and so it's directly unit-testable without Pinia setup.
 */
export function resolveViewerProfileId(
  sourcePayload: unknown,
  { isRemote, windowId }: { isRemote: boolean; windowId: string },
): string | null {
  const appState = (sourcePayload as AnyApi)?.appState || {};
  const profiles = ((appState.profiles || []) as AnyApi[]).filter((profile) => profile?.id);
  const slots = (appState.windowSlots || []) as AnyApi[];

  if (isRemote) {
    // The remote client is an independent viewer: ANY existing profile is a
    // valid binding — it does not need to be open in a desktop window.
    const remoteProfileId = (sourcePayload as AnyApi)?.remoteClient?.profileId || "";
    if (remoteProfileId && profiles.some((profile) => profile.id === remoteProfileId)) {
      return remoteProfileId;
    }
    // Fallback for stale payloads: prefer a profile open on the desktop,
    // else the first existing profile.
    const openProfileIds = slots.map((slot) => String(slot?.profileId || "")).filter(Boolean);
    return (
      openProfileIds.find((profileId) => profiles.some((profile) => profile.id === profileId)) ||
      profiles[0]?.id ||
      null
    );
  }

  const slot = windowId ? slots.find((s: AnyApi) => s.id === windowId) : null;
  return slot?.profileId || null;
}

export const useAppStore = defineStore("app", () => {
  // --- This window's identity (injected via additionalArguments in preload) ---
  const myWindowId = (window as AnyApi).strideterm?.startupFlags?.windowId || "";
  // A window attached to another desktop has an id of THIS machine; the payload's windowSlots are the host's, so
  // matching the id against them would read some other machine's window as this one.
  const slotWindowId = isPeerWindow() ? "" : myWindowId;

  // Structured renderer logging — routes through the preload's `log:renderer`
  // channel into the main-process logger, where it appears in strideterm.log
  // tagged `[renderer]`. Inlined here so the activation flow (and related
  // multi-window/profile transitions) can be analysed from the dev log
  // without attaching DevTools.

  function rlog(level: "debug" | "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>): void {
    try {
      (window as AnyApi).strideterm?.logRenderer?.(level, msg, { windowId: myWindowId, ...(meta || {}) });
    } catch {
      // Logging must never break callers; swallow IPC teardown / preload-gone cases.
    }
  }

  // --- Server payload (shallowRef for performance — never deeply reactive) ---
  const payload = shallowRef<StatePayload | null>(null);

  // Bootstrap→WS handoff (remote slim core): apply a broadcast snapshot only when
  // its coreRevision is newer than the last one applied. The HTTP bootstrap sets
  // the baseline, so the post-bootstrap WS stream provably applies only newer
  // state and a snapshot that raced the bootstrap (or arrived out of order after
  // a reconnect) is dropped rather than stomping fresher state. Non-remote
  // payloads and legacy cores (no coreRevision) are never gated.
  let lastAppliedCoreRevision = -1;
  function acceptCoreRevision(next: unknown): boolean {
    if (!isRemoteTransport.value) return true;
    const rev = (next as AnyApi)?.coreRevision;
    if (typeof rev !== "number") return true;
    if (rev <= lastAppliedCoreRevision) return false;
    lastAppliedCoreRevision = rev;
    return true;
  }

  // --- UI state ---
  const activeViewId = ref<string | null>(null);
  const activeSessionId = ref<string | null>(null);
  // Terminal a Files commander is showing right now (mobile composer target) and a one-shot request to reveal one.
  const hostedTerminal = ref<{ hostViewId: string; sessionId: string } | null>(null);
  const hostedTerminalReveal = ref<{ panelId: string; nonce: number } | null>(null);
  let viewActivationGeneration = 0;
  const splitGroup = ref<SplitGroup | null>(null); // { layout, viewIds } | null
  const hiddenViewIds = ref(new Set<string>());
  const sidebarCollapsed = ref(readSidebarCollapsed());
  const overlay = ref<string | null>(null); // Vue component name string | null
  const overlayProps = ref<Record<string, unknown>>({});
  const bootstrapError = ref("");
  const remoteConnectionIssue = ref("");
  /** What to do about it, when the transport knows. See `createRemoteIssue`. */
  const remoteConnectionHint = ref("");
  /** Epoch deadline for a scheduled remote reconnect; null outside that backoff. */
  const remoteReconnectAt = ref<number | null>(null);
  /** Set in a window attached to another desktop; its failure replaces the app with a screen of its own. */
  const peerSession = shallowRef<PeerWindowSession | null>(null);
  const peerFailure = computed(() => peerSession.value?.failure.value ?? null);
  const peerProfilePending = computed(() => peerSession.value?.profilePending.value ?? false);
  const remoteAccessMode = ref("lan"); // "lan" | "cloudflare" | "vps"
  const selectedLanUrl = ref("");
  const contextMenu = ref<{ x: number; y: number; viewId: string; anchor?: HTMLElement } | null>(null);
  const layoutPickerAnchor = ref<DOMRect | null>(null); // DOMRect | null (for positioning)
  // Which picker semantics to use when the user makes a selection:
  //   "grid"  — always operate on the multi-workspace grid (enable / change layout)
  //   "split" — always operate on the active workspace's tab-split group
  //   "auto"  — legacy behaviour: dispatch by current state (grid layout if the
  //             grid is visible, otherwise tab-split). Used by the
  //             terminal-toolbar Split button.
  // Set when the picker is opened, read by pickLayout.
  const layoutPickerMode = ref<"grid" | "split" | "auto">("auto");
  const starFilterActive = ref(false);
  // Free-text filter for the sidebar workspace list — matched as a
  // case-insensitive substring against the workspace name.
  const workspaceSearchQuery = ref("");

  // --- Task recovery ---
  const recoveryCandidates = ref<RecoveryCandidate[]>([]);

  // Deep-link request to focus a specific review connection inside its
  // provider inbox pane — set when the user clicks a "connection error"
  // notification so the pane can switch to its Connections tab and highlight
  // the offending connection. Consumed (cleared) by the matching pane. `ts`
  // guards against a stale request forcing the Connections tab much later
  // when the user opens that inbox for unrelated reasons.
  const inboxConnectionFocus = ref<{ provider: string; connectionId: string; ts: number } | null>(null);
  function requestInboxConnectionFocus(provider: string, connectionId: string): void {
    if (!connectionId) return;
    inboxConnectionFocus.value = { provider: provider || "", connectionId, ts: Date.now() };
  }
  const inboxPullRequestFocus = ref<{
    provider: ReviewProviderId;
    connectionId: string;
    prKey: string;
    profileId: string;
    workspaceId: string;
    ts: number;
  } | null>(null);
  function requestInboxPullRequestFocus(request: {
    provider: ReviewProviderId;
    connectionId: string;
    prKey: string;
    profileId: string;
    workspaceId: string;
  }): void {
    if (!request.connectionId || !request.prKey || !request.profileId || !request.workspaceId) return;
    inboxPullRequestFocus.value = { ...request, ts: Date.now() };
  }
  const reviewCommentFocus = ref<{
    requestId: string;
    provider: ReviewProviderId;
    connectionId: string;
    prKey: string;
    profileId: string;
    workspaceId: string;
    target: ReviewNotificationCommentTarget;
    ts: number;
    expiresAt: number;
  } | null>(null);
  let reviewCommentFocusTimer: ReturnType<typeof setTimeout> | null = null;
  function requestReviewCommentFocus(request: {
    provider: ReviewProviderId;
    connectionId: string;
    prKey: string;
    profileId: string;
    workspaceId: string;
    target: ReviewNotificationCommentTarget;
  }): void {
    if (!request.connectionId || !request.prKey || !request.profileId || !request.workspaceId) return;
    if (reviewCommentFocusTimer) clearTimeout(reviewCommentFocusTimer);
    const requestId = crypto.randomUUID();
    const ts = Date.now();
    reviewCommentFocus.value = { ...request, requestId, ts, expiresAt: ts + 45_000 };
    reviewCommentFocusTimer = setTimeout(() => {
      if (reviewCommentFocus.value?.requestId === requestId) reviewCommentFocus.value = null;
      reviewCommentFocusTimer = null;
    }, 45_000);
  }
  function clearReviewCommentFocus(requestId: string): void {
    if (reviewCommentFocus.value?.requestId !== requestId) return;
    if (reviewCommentFocusTimer) clearTimeout(reviewCommentFocusTimer);
    reviewCommentFocusTimer = null;
    reviewCommentFocus.value = null;
  }

  // --- Race condition prevention ---
  const pendingWorkspaceActivationId = ref("");
  const pendingViewActivationId = ref("");
  const jiraBoardChooserRequest = ref<{ workspaceId: string; sequence: number } | null>(null);
  let jiraBoardChooserSequence = 0;
  function requestJiraBoardChooser(workspaceId: string): void {
    if (!workspaceId) return;
    jiraBoardChooserRequest.value = { workspaceId, sequence: ++jiraBoardChooserSequence };
  }
  function clearJiraBoardChooserRequest(sequence: number): void {
    if (jiraBoardChooserRequest.value?.sequence === sequence) jiraBoardChooserRequest.value = null;
  }
  type JiraIssueOpenRef = { connectionId: string; issueId: string; issueKey: string };
  const jiraIssueOpenRequest = ref<{ workspaceId: string; ref: JiraIssueOpenRef; sequence: number } | null>(null);
  let jiraIssueOpenSequence = 0;
  function requestJiraIssueOpen(workspaceId: string, ref: JiraIssueOpenRef): void {
    if (!workspaceId || !ref.connectionId || !ref.issueId) return;
    jiraIssueOpenRequest.value = { workspaceId, ref: { ...ref }, sequence: ++jiraIssueOpenSequence };
  }
  function clearJiraIssueOpenRequest(sequence: number): void {
    if (jiraIssueOpenRequest.value?.sequence === sequence) jiraIssueOpenRequest.value = null;
  }
  const jiraSearchRequest = ref<{ workspaceId: string; text: string; sequence: number } | null>(null);
  let jiraSearchSequence = 0;
  function requestJiraSearch(workspaceId: string, text: string): void {
    if (!workspaceId || !text.trim()) return;
    jiraSearchRequest.value = { workspaceId, text: text.trim(), sequence: ++jiraSearchSequence };
  }
  function clearJiraSearchRequest(sequence: number): void {
    if (jiraSearchRequest.value?.sequence === sequence) jiraSearchRequest.value = null;
  }
  // Workspaces whose Git-tab activation refresh is still in flight — shown on the tab.
  // Counted, so an overlapping second activation keeps the marker until both settle.
  const gitActivationRefreshCounts = ref<Record<string, number>>({});
  function adjustGitActivationRefresh(workspaceId: string, delta: number) {
    const next = { ...gitActivationRefreshCounts.value };
    const count = (next[workspaceId] || 0) + delta;
    if (count > 0) next[workspaceId] = count;
    else delete next[workspaceId];
    gitActivationRefreshCounts.value = next;
  }
  function isGitActivationRefreshing(workspaceId: string): boolean {
    return (gitActivationRefreshCounts.value[workspaceId] || 0) > 0;
  }
  const suppressBroadcast = ref(false);
  // Workspaces the UI removed optimistically, awaiting backend confirmation.
  // Until the backend completes the delete, unrelated broadcasts (git poll,
  // docker poll) still carry the deleted workspace and would otherwise
  // re-introduce it into the sidebar tree mid-deletion.
  const optimisticallyDeletedIds = ref(new Set<string>());

  // --- Workspace state cache (avoids tab-status flicker on switch) ---
  // Stores workspace-specific payload parts keyed by workspace ID.
  // On switch-back, cached data is restored instantly during the optimistic phase,
  // so tabs keep their real statuses ("running"/"idle") instead of flashing to "idle".
  const _workspacePayloadCache = new Map<string, WorkspacePayloadCache>();

  // --- Per-workspace split layout cache ---
  // Preserves split configuration when switching away from a workspace,
  // so the layout is restored when the user returns.
  const _splitGroupCache = new Map<string, SplitGroup>();

  // The runtime's active view is the default for a workspace. Once this
  // client has restored or explicitly selected a Jira view, keep its local
  // choice across later cache/sync snapshots from other clients.
  const _jiraLocalActiveViews = new Map<string, string>();

  // --- Internal api reference (set in init) ---
  let _api: Transport | null = null;
  const isRemoteTransport = ref(false);
  // True only when the transport exposes Electron process metrics — i.e. the
  // desktop transport. The Performance panel/tab is gated on this so the remote
  // client never shows a dead tab. Set once in init(); never changes after.
  const supportsPerformanceMetrics = ref(false);

  /** Getter so action modules can access _api after init(). */
  function getApi(): Transport {
    return _api!;
  }

  /**
   * True when this client is the phone's WebView onto a remote session: the remote
   * transport plus the native `StridetermHost` channel the Flutter WebView installs.
   */
  function isMobileSession(): boolean {
    if (!isRemoteTransport.value) return false;
    const host = (window as unknown as Record<string, unknown>).StridetermHost as { postMessage?: unknown } | undefined;
    return typeof host?.postMessage === "function";
  }

  function sidebarViewModeStorageKey(profileId: string): string {
    return `strideterm:sidebarWorkspaceViewMode:${profileId}`;
  }

  // Per-device sidebar view-mode overrides (mobile sessions only), keyed by profile id.
  const localSidebarViewModes = ref<Record<string, "tree" | "recent">>({});

  // --- Memoized computed ---
  // These computed properties return the same reference when the result is structurally
  // identical, preventing unnecessary downstream re-renders on every payload broadcast.

  // --- Memoized computed ---
  // These return the same reference when the result is structurally identical,
  // preventing unnecessary downstream re-renders on every payload broadcast.
  // Each fingerprint must include ALL fields that downstream consumers read.

  const activeWorkspace = computed(() => {
    const ws = (payload.value as AnyApi)?.workspace;
    return ws?.workspace || ws?.project || null;
  });

  /** The window slot for this renderer instance. */
  const myWindowSlot = computed(() => {
    const slots = (payload.value?.appState as AnyApi)?.windowSlots as AnyApi[] | undefined;
    if (!slots || !slotWindowId) return null;
    return slots.find((s: AnyApi) => s.id === slotWindowId) ?? null;
  });

  function resolveRemoteWorkspaceId(sourcePayload: StatePayload | null = payload.value): string {
    const remoteClient = (sourcePayload as AnyApi)?.remoteClient;
    const workspaces = ((sourcePayload as AnyApi)?.appState?.workspaces || []) as AnyApi[];
    const profileId = resolveViewerProfileId(sourcePayload, { isRemote: true, windowId: myWindowId });
    // A remote client must NEVER fall back to the global appState.activeWorkspaceId:
    // that value tracks the DESKTOP's selection, so falling back to it made the
    // mobile view snap to whatever workspace the desktop had open — and flip-flop
    // back and forth whenever both were active. When this client's own
    // activeWorkspaceId is absent, resolve to the first workspace of its profile
    // instead (the `workspaces.find(profile)` fallback at the end of this function).
    const activeWorkspaceId = remoteClient?.activeWorkspaceId || "";
    const activeWorkspace = activeWorkspaceId ? workspaces.find((ws: AnyApi) => ws.id === activeWorkspaceId) : null;
    if (activeWorkspace && (activeWorkspace.profileId || "default") === profileId) return activeWorkspaceId;
    return workspaces.find((ws: AnyApi) => (ws.profileId || "default") === profileId)?.id || "";
  }

  /** ActiveWorkspaceId scoped to this window or remote client context. */
  const myActiveWorkspaceId = computed<string>(() => {
    if (isRemoteTransport.value) {
      return resolveRemoteWorkspaceId();
    }
    return (
      myWindowSlot.value?.activeWorkspaceId || (payload.value?.appState?.activeWorkspaceId as string | undefined) || ""
    );
  });

  /** ActiveProfileId scoped to this window or remote client context. Null when no profile context is available. */
  const myActiveProfileId = computed<string | null>(() =>
    resolveViewerProfileId(payload.value, { isRemote: isRemoteTransport.value, windowId: myWindowId }),
  );

  let _prevFilteredWs: AnyApi[] = [];
  const filteredWorkspaces = computed(() => {
    const workspaces = payload.value?.appState?.workspaces || [];
    if (isRemoteTransport.value && !myActiveProfileId.value) return [];
    const activeProfileId =
      myActiveProfileId.value ??
      ((payload.value?.appState?.profiles as AnyApi[] | undefined)?.[0] as AnyApi)?.id ??
      "default";
    const result = workspaces.filter((ws: AnyApi) => (ws.profileId || "default") === activeProfileId);
    // Reuse only unchanged objects. A partial field fingerprint kept old
    // workspaces after edits to isolation, permissions or automation settings.
    if (
      result.length === _prevFilteredWs.length &&
      result.every((workspace, index) => workspace === _prevFilteredWs[index])
    )
      return _prevFilteredWs;
    _prevFilteredWs = result;
    return result;
  });

  let _prevProfileKey = "";
  let _prevProfile: AnyApi = null;
  const activeProfile = computed(() => {
    const profiles = payload.value?.appState?.profiles || [];
    const activeId = myActiveProfileId.value;
    const found = profiles.find((p: AnyApi) => p.id === activeId) ||
      profiles[0] || {
        id: "default",
        name: activeId || "Profile",
        color: "#ffa424",
      };
    const key = `${(found as AnyApi).id}:${(found as AnyApi).name}:${(found as AnyApi).color}:${(found as AnyApi).sidebarWorkspaceViewMode || ""}`;
    if (key === _prevProfileKey && _prevProfile) return _prevProfile;
    _prevProfileKey = key;
    _prevProfile = found;
    return found;
  });

  /**
   * The sidebar workspace list mode actually in force. A mobile session reads its
   * local per-device override first; everything else uses the profile's saved mode.
   */
  const sidebarWorkspaceViewMode = computed<"tree" | "recent">(() => {
    const profile = activeProfile.value as AnyApi;
    if (profile?.id && isMobileSession()) {
      let local: string | null | undefined = localSidebarViewModes.value[profile.id];
      if (!local) {
        try {
          local = window.localStorage.getItem(sidebarViewModeStorageKey(profile.id));
        } catch {
          local = null;
        }
      }
      if (local === "recent" || local === "tree") return local;
    }
    return profile?.sidebarWorkspaceViewMode === "recent" ? "recent" : "tree";
  });

  // --- Workspace grid computed ---

  const workspaceGrid = computed(() => {
    // The grid is viewer-owned: each desktop window reads its own slot's
    // grid, a remote client reads the grid from its remoteClient context.
    // Two windows of the same profile therefore keep independent layouts.
    // The legacy per-profile grid (and the deprecated global) are only
    // fallbacks for pre-migration payloads where the viewer field is absent.
    if (isRemoteTransport.value) {
      const remoteGrid = (payload.value as AnyApi)?.remoteClient?.workspaceGrid;
      if (remoteGrid !== undefined) return remoteGrid;
    } else {
      const slot = myWindowSlot.value as AnyApi | null;
      if (slot && slot.workspaceGrid !== undefined) return slot.workspaceGrid;
    }
    const profile = (payload.value?.appState?.profiles as AnyApi[] | undefined)?.find(
      (p: AnyApi) => p.id === myActiveProfileId.value,
    );
    const profileGrid = (profile as AnyApi)?.workspaceGrid;
    if (profile && profileGrid !== undefined) return profileGrid;
    return (payload.value as AnyApi)?.appState?.workspaceGrid ?? null;
  });

  const isGridVisible = computed<boolean>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return false;
    const activeWsId = myActiveWorkspaceId.value;
    return activeWsId ? (grid.cellWorkspaceIds as (string | null)[]).includes(activeWsId) : false;
  });

  const gridCellWorkspaces = computed<(AnyApi | null)[]>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return [];
    const wsById = new Map(((payload.value as AnyApi)?.appState?.workspaces || []).map((ws: AnyApi) => [ws.id, ws]));
    return (grid.cellWorkspaceIds as (string | null)[]).map((id) => (id ? (wsById.get(id) ?? null) : null));
  });

  const focusedGridCellIndex = computed<number>(() => {
    const grid = workspaceGrid.value;
    if (!grid) return -1;
    const activeWsId = myActiveWorkspaceId.value;
    return activeWsId ? (grid.cellWorkspaceIds as (string | null)[]).indexOf(activeWsId) : -1;
  });

  // --- Grid actions ---

  async function enableWorkspaceGrid(layout: string, preset?: { workspaceIds: (string | null)[] }): Promise<void> {
    const activeWsId: string | null = myActiveWorkspaceId.value || null;
    const ids: (string | null)[] = preset?.workspaceIds ?? [activeWsId, null, null, null];
    if (preset?.workspaceIds) {
      const firstNonNull = ids.find((id) => id != null);
      if (firstNonNull) await activateWorkspace(firstNonNull);
    }
    await (_api as CallableTransport)?.enableWorkspaceGrid?.(layout, ids);
  }

  async function disableWorkspaceGrid(): Promise<void> {
    await (_api as CallableTransport)?.disableWorkspaceGrid?.();
  }

  async function setGridLayout(layout: string): Promise<void> {
    // Backend setGridLayout truncates cellWorkspaceIds to the new layout's
    // slot count, taking the first N non-null entries. If the active
    // workspace lives in a cell that won't survive truncation, the active
    // would end up not-in-grid → isGridVisible flips false → entire grid
    // vanishes. Pre-empt that by reassigning activeWorkspaceId to the first
    // kept workspace before the layout change is committed, so the grid
    // stays visible across the layout swap.
    const grid = workspaceGrid.value;
    const activeWsId = myActiveWorkspaceId.value;
    if (grid && activeWsId) {
      const newSlots = LAYOUTS[layout]?.slots;
      if (newSlots) {
        const nonNull = (grid.cellWorkspaceIds as (string | null)[]).filter((id): id is string => id !== null);
        const kept = nonNull.slice(0, newSlots);
        if (kept.length > 0 && !kept.includes(activeWsId)) {
          await activateWorkspace(kept[0]);
        }
      }
    }
    await (_api as CallableTransport)?.setGridLayout?.(layout);
  }

  async function setGridCell(cellIndex: number, workspaceId: string | null): Promise<void> {
    await (_api as CallableTransport)?.setGridCell?.(cellIndex, workspaceId);
  }

  async function swapGridCells(a: number, b: number): Promise<void> {
    await (_api as CallableTransport)?.swapGridCells?.(a, b);
  }

  /**
   * Activate a workspace from a user-driven UI surface (sidebar click,
   * keyboard cycle). When the workspace grid is visible and the target is
   * not already in a cell, drop it into:
   *   1. the first empty cell (additive — no eviction), OR
   *   2. the currently focused cell (replace it, when grid is full).
   * This keeps the grid layout pinned. Without this wrapper, activation
   * would flip `isGridVisible` to false and the entire grid would vanish
   * into a single-pane PaneStage — surprising UX after the user spent
   * effort wiring up a split.
   *
   * Server-driven / bootstrap paths should keep calling
   * `activateWorkspace` directly so they don't reshuffle cells.
   */
  async function activateWorkspaceInGrid(workspaceId: string): Promise<void> {
    if (isGridVisible.value) {
      const ids = (workspaceGrid.value?.cellWorkspaceIds || []) as (string | null)[];
      if (!ids.includes(workspaceId)) {
        const emptyIdx = ids.indexOf(null);
        const targetIdx = emptyIdx >= 0 ? emptyIdx : Math.max(0, focusedGridCellIndex.value);
        await setGridCell(targetIdx, workspaceId);
      }
    }
    await activateWorkspace(workspaceId);
  }

  // --------------------------------

  let _prevAttention = { count: 0, waitingCount: 0 };
  const attentionSummary = computed(() => {
    // Scope to this window's active profile so the in-app badge / document
    // title don't include alerts the user can't see (workspaces in other
    // profiles). `otherProfileAttentionCount` separately exposes the
    // out-of-profile count for the ProfileBar indicator.
    const next = summarizeAttention(payload.value, myActiveProfileId.value || undefined);
    if (next.count === _prevAttention.count && next.waitingCount === _prevAttention.waitingCount) {
      return _prevAttention;
    }
    _prevAttention = next;
    return next;
  });

  // Count attention alerts whose workspace lives in a profile other than the
  // active one. Drives the small "work elsewhere" indicator on the ProfileBar
  // so background task agents in inactive profiles aren't invisible.
  const otherProfileAttentionCount = computed<number>(() => {
    const p = payload.value;
    if (!p) return 0;
    const activeId = myActiveProfileId.value;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime-only attention shape
    const byWorkspace = (p.attention as any)?.byWorkspace as Record<string, { alerts?: unknown[] }> | undefined;
    if (!byWorkspace) return 0;
    const workspaces = (p.appState?.workspaces || []) as AnyApi[];
    const profileByWs = new Map<string, string>();
    for (const ws of workspaces) profileByWs.set(ws.id, ws.profileId || "default");
    let count = 0;
    for (const [wsId, entry] of Object.entries(byWorkspace)) {
      const profileId = profileByWs.get(wsId) || "default";
      if (profileId === activeId) continue;
      count += entry?.alerts?.length || 0;
    }
    return count;
  });

  // A terminal drawn inside a Files commander has no tab; its view id resolves to the Files tab that hosts it.
  function resolveHostedView(viewId: string): { hostViewId: string; panelId: string } | null {
    const workspace = (payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    if (!activeWs || !viewId.startsWith(`${activeWs.id}:`)) return null;
    const panelId = viewId.slice(activeWs.id.length + 1);
    if (!hostedPanelIds(activeWs.panels).has(panelId)) return null;
    const panel = (activeWs.panels as AnyApi[]).find((p) => p.id === panelId);
    return panel?.hostedBy ? { hostViewId: panel.hostedBy as string, panelId } : null;
  }

  let _prevTabsKey = "";
  let _prevTabs: AnyApi[] = [];
  const workspaceTabs = computed(() => {
    const workspace = (payload.value as AnyApi)?.workspace;
    if (!workspace) return [];
    const result = getWorkspaceTabs({
      workspace,
      payload: payload.value,
      hiddenViewIds: hiddenViewIds.value,
      isContainerRunning,
      // On the remote slim core the git/docker/provider tab data lives in
      // summaries + on-demand detail, not in `payload` — route through the
      // transport-aware accessors. On desktop these read the full payload.
      accessors: {
        gitSummary: getGitSummary,
        dockerCounts,
        providerInbox,
        jiraWorkspaceViews: (workspaceId) => (payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId],
      },
    });
    // Fingerprint includes all visible fields: id, title, status, tone, the
    // revalidating spinner — plus the borrowed-Primary metadata, which changes
    // what the tab drives without changing anything it displays.
    const key = (result as AnyApi[])
      .map(
        (t: AnyApi) =>
          `${t.id}:${t.type}:${t.title}:${t.status}:${t.tone}:${t.isolation || ""}:${t.sessionId || ""}:${t.processRunning ? 1 : 0}:${t.borrowed ? 1 : 0}:${t.loading ? 1 : 0}:${t.revalidating ? 1 : 0}`,
      )
      .join("|");
    if (key === _prevTabsKey) return _prevTabs;
    _prevTabsKey = key;
    _prevTabs = result as AnyApi[];
    return result;
  });

  // One line per transition of the active workspace's Git tab (hidden / loading / "clean" /
  // "N dirty"), so a tab that vanishes and comes back can be traced in strideterm.log.
  watch(
    computed(() => {
      const workspaceId = String((payload.value as AnyApi)?.workspace?.workspace?.id || "");
      if (!workspaceId) return "";
      const tab = (workspaceTabs.value as AnyApi[]).find((t: AnyApi) => t.type === "git");
      return `${workspaceId}|${tab ? (tab.loading ? "loading" : tab.status) : "hidden"}`;
    }),
    (next, previous) => {
      if (!next) return;
      const [workspaceId, state] = next.split("|");
      const [previousWorkspaceId, previousState] = (previous || "").split("|");
      rlog("debug", "[git-tab] state", {
        workspaceId,
        state,
        previousState: previousWorkspaceId === workspaceId ? previousState : "(other workspace)",
      });
    },
  );

  /**
   * The split as it can actually be DRAWN right now: the authoritative
   * `splitGroup` minus any dormant (presentation-hidden) member, with the
   * layout stepped down to match the surviving pane count so a three-slot
   * layout doesn't render with an empty quadrant. `splitGroup` itself stays
   * untouched — it is the user's layout and what gets persisted.
   */
  const renderedSplitGroup = computed<SplitGroup | null>(() => {
    const group = splitGroup.value;
    if (!group) return null;
    const validIds = new Set((workspaceTabs.value as AnyApi[]).map((t: AnyApi) => t.id));
    const viewIds = group.viewIds.filter((id) => validIds.has(id));
    if (viewIds.length === group.viewIds.length) return group;
    if (viewIds.length < 2) return null;
    if ((LAYOUTS[group.layout]?.slots ?? viewIds.length) === viewIds.length) return { ...group, viewIds };
    return { layout: viewIds.length >= 4 ? "grid" : viewIds.length === 3 ? "top-split" : "cols", viewIds };
  });

  const visibleTabs = computed<AnyApi[]>(() => {
    const result = getVisibleTabs({
      tabs: workspaceTabs.value,
      activeViewId: activeViewId.value,
      splitGroup: renderedSplitGroup.value as AnyApi,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isInSplitGroup: (viewId: string | null, sg: any) => (viewId ? sg?.viewIds?.includes(viewId) : false) || false,
      // On phone-width / short viewports we collapse splits to just the active
      // tab so the user does not have to manually unsplit (the 3-pane task
      // agent layout did not fit a phone). The splitGroup state itself stays
      // intact, so resizing back to desktop restores the full layout.
      forceSoloLayout: isMobileViewport.value,
    });
    return (result as AnyApi).visibleTabs;
  });

  // Keep per-workspace split cache in sync with current splitGroup
  watch(splitGroup, (next) => {
    const wsId = myActiveWorkspaceId.value;
    if (!wsId) return;
    if (next) {
      _splitGroupCache.set(wsId, next);
    } else {
      _splitGroupCache.delete(wsId);
    }
    // Persist to backend so the layout survives restarts (fire-and-forget).
    // Skip while a workspace activation is pending — the splitGroup update during
    // that window is just us restoring the persisted state, not a user change.
    if (pendingWorkspaceActivationId.value) return;
    if ((_api as CallableTransport)?.setWorkspaceUIState) {
      (_api as CallableTransport)
        .setWorkspaceUIState(wsId, {
          splitLayout: next?.layout || null,
          splitViewIds: next?.viewIds ? [...next.viewIds] : [],
        })
        .catch(() => {});
    }
  });

  // Normalize activeViewId, activeSessionId and splitGroup when tabs change
  watch(workspaceTabs, (tabs: AnyApi[]) => {
    const workspaceId = myActiveWorkspaceId.value;
    const validIds = new Set((tabs as AnyApi[]).map((t: AnyApi) => t.id));
    // View and session identity must move together. When a hosted Primary
    // stops being available (loop completed, task deleted), fixing only
    // activeViewId would leave activeSessionId pointing at a session that is
    // no longer on screen — and the next keystroke from the mobile composer
    // would land in it.
    const requestedViewId = resolveHostedView(activeViewId.value || "")?.hostViewId ?? activeViewId.value;
    let activeTab = validIds.has(requestedViewId || "")
      ? (tabs as AnyApi[]).find((t: AnyApi) => t.id === requestedViewId)
      : (tabs as AnyApi[])[0] || null;
    const activeWorkspace = ((payload.value as AnyApi)?.workspace?.workspace ||
      (payload.value as AnyApi)?.workspace?.project) as AnyApi;
    if (workspaceId && (activeWorkspace?.kind === "jira" || activeWorkspace?.kind === "jira-board")) {
      const localViewId = _jiraLocalActiveViews.get(workspaceId);
      const localTabId = localViewId ? jiraViewTabId(workspaceId, localViewId) : "";
      if (localTabId && validIds.has(localTabId)) {
        activeTab = (tabs as AnyApi[]).find((tab: AnyApi) => tab.id === localTabId) || activeTab;
      } else {
        if (localViewId) _jiraLocalActiveViews.delete(workspaceId);
        const viewsState = (payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId];
        const savedViewId = String(viewsState?.activeViewId || "");
        const savedTabId =
          viewsState?.profileId === (activeWorkspace.profileId || "default") &&
          viewsState?.views?.some((view: AnyApi) => view.viewId === savedViewId)
            ? jiraViewTabId(workspaceId, savedViewId)
            : "";
        if (savedTabId && validIds.has(savedTabId)) {
          activeTab = (tabs as AnyApi[]).find((tab: AnyApi) => tab.id === savedTabId) || activeTab;
          _jiraLocalActiveViews.set(workspaceId, savedViewId);
        }
      }
    }
    const nextViewId = activeTab?.id || null;
    const hostedFocused =
      !!nextViewId &&
      hostedTerminal.value?.hostViewId === nextViewId &&
      activeSessionId.value === hostedTerminal.value?.sessionId;
    const nextSessionId =
      activeTab?.type === "terminal" ? tabSessionId(activeTab) : hostedFocused ? activeSessionId.value : null;
    if (activeViewId.value !== nextViewId) activeViewId.value = nextViewId;
    if (activeSessionId.value !== nextSessionId) activeSessionId.value = nextSessionId;

    reconcileCompanionPrimaryLayout(workspaceId, tabs);

    if (splitGroup.value) {
      // Dormant views (a presentation-hidden Primary on either side) are valid
      // — filtering them out here would persist a truncated layout and the tab
      // would not come back to its old slot.
      const dormant = dormantViewIdsFor(workspaceId);
      const validSplitIds = splitGroup.value.viewIds.filter((id) => validIds.has(id) || dormant.has(id));
      if (validSplitIds.length < 2) {
        splitGroup.value = null;
      } else if (validSplitIds.length !== splitGroup.value.viewIds.length) {
        splitGroup.value = { ...splitGroup.value, viewIds: validSplitIds };
      }
    }
  });

  // Sync the document theme and palette when settings change
  watch(
    [
      () => payload.value?.appState?.settings?.theme,
      () => payload.value?.appState?.settings?.palette,
      isMobileSession,
    ] as const,
    ([theme, palette, mobile]) => applyAppearance({ theme, palette, ...(mobile ? readMobileAppearance() : {}) }),
    { immediate: true },
  );

  // --- Helpers ---

  /**
   * Adopt a payload that came back from an API call.
   *
   * `payload.workspace` is always the DESKTOP's active workspace — the backend
   * builds it from the global `appState.activeWorkspaceId` and the remote
   * registry only injects `remoteClient` next to it. A viewer whose own active
   * workspace differs (a remote/mobile client, or a second desktop window) must
   * re-scope it to its OWN workspace before adopting, or its tab strip and pane
   * silently jump to whatever the desktop has open. Every write that adopts an
   * API response goes through here; locally-composed optimistic payloads keep
   * the already-scoped `workspace` and can assign `payload.value` directly.
   */
  function adoptPayload(nextPayload: StatePayload): void {
    // A remote v2 client gets a small `{ ok, changedResources, revision }` ack
    // from the ACK_MUTATION_ROUTES (git/provider refreshes, …) instead of a core;
    // the new core rides the WS broadcast. Adopting the ack as the whole state
    // would drop `appState` — every workspace and profile vanishes and the
    // welcome screen replaces the open workspace. `appState` is the same
    // discriminator the server uses (looksLikeStatePayload). Act on the ack the
    // way setPayload does: refetch the resources it names.
    if (!(nextPayload as AnyApi)?.appState) {
      const changed = (nextPayload as AnyApi)?.changedResources;
      if (isRemoteTransport.value && Array.isArray(changed) && changed.length) {
        useRemoteDetailsStore().invalidateResources(changed.filter((r: unknown): r is string => typeof r === "string"));
      }
      return;
    }
    payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
    _cacheCurrentWorkspace();
    reconcileNotificationHistory(nextPayload);
  }

  // --- Notification lifecycle -------------------------------------------
  // Resolved once in init() rather than per call: reconciliation has to run
  // synchronously with payload acceptance, and looking the store up lazily
  // raced the bootstrap payload — getState() resolves in one microtask, so the
  // very first (and most valuable) reconnect sweep silently no-opped.
  let _notifications: ReturnType<typeof useNotificationStore> | null = null;
  let _notificationLifecycleBound = false;

  /**
   * Drop notification history for workspaces that no longer exist.
   *
   * `sourcePayload` must be AUTHORITATIVE — an accepted broadcast, the
   * bootstrap/reconnect getState result, or an API response. A locally composed
   * payload must never reach here: an optimistic delete strips a workspace the
   * backend may yet refuse to remove, and the history purged on its behalf
   * could not be brought back.
   *
   * A no-op before init() has resolved the notification store. This is a
   * best-effort sweep for events missed while disconnected, and every
   * subsequent payload repeats it.
   */
  function reconcileNotificationHistory(sourcePayload: StatePayload | null): void {
    const workspaces = (sourcePayload as AnyApi)?.appState?.workspaces as AnyApi[] | undefined;
    if (!Array.isArray(workspaces)) return;
    _notifications?.reconcileWorkspaces(new Set(workspaces.map((ws: AnyApi) => String(ws.id))), {
      // A remote protocol-v2 core carries only the viewer's own profile, so
      // absence from it does not prove deletion for every session.
      partialByProfile: isRemoteTransport.value,
      viewerProfileId: resolveViewerProfileId(sourcePayload, {
        isRemote: isRemoteTransport.value,
        windowId: myWindowId,
      }),
    });
  }

  /** Save workspace-specific payload parts for the current workspace. */
  function _cacheCurrentWorkspace(): void {
    const p = payload.value as AnyApi;
    const wsId = myActiveWorkspaceId.value;
    if (!wsId || !p?.workspace) return;
    _workspacePayloadCache.set(wsId, {
      workspace: p.workspace,
      activeWorkspaceGit: p.git?.activeWorkspace,
    });
  }

  function buildWorkspacePayloadSnapshot(
    workspaceId: string,
    sourcePayload: StatePayload | null = payload.value,
  ): AnyApi {
    const appState = sourcePayload?.appState;
    if (!appState) return null;
    const workspace = (appState.workspaces || []).find((ws: AnyApi) => ws.id === workspaceId);
    if (!workspace) return null;

    // The panel list is always rebuilt from `appState.workspaces`, never taken
    // from the cache: the cached descriptor is a snapshot of the last broadcast,
    // so a tab added / renamed / closed since then would be missing from it. The
    // cache only contributes live per-session data (status, activity, exit code)
    // that `appState` doesn't carry — a panel with no cache entry stays "idle".
    const cachedSessions = new Map(
      (((_workspacePayloadCache.get(workspaceId)?.workspace as AnyApi)?.sessions || []) as AnyApi[]).map(
        (session: AnyApi) => [session.sessionId, session],
      ),
    );
    return {
      workspace,
      project: workspace,
      sessions: ((workspace as AnyApi).panels || [])
        .filter((panel: AnyApi) => !/^https?:\/\//i.test(panel.command || ""))
        .map((panel: AnyApi) => {
          const sessionId = `${(workspace as AnyApi).id}:${panel.id}`;
          const cached = cachedSessions.get(sessionId) as AnyApi | undefined;
          return {
            ...(cached || {}),
            sessionId,
            panelId: panel.id,
            title: panel.title,
            command: panel.command,
            launch: panel.launch,
            startup: panel.startup,
            status: cached?.status || "idle",
          };
        }),
    };
  }

  function getWindowWorkspaceIdFromPayload(sourcePayload: StatePayload | null): string {
    if (isRemoteTransport.value) {
      return resolveRemoteWorkspaceId(sourcePayload);
    }
    const appState = sourcePayload?.appState as AnyApi | undefined;
    const slots = appState?.windowSlots as AnyApi[] | undefined;
    const slot = slotWindowId && slots ? slots.find((s: AnyApi) => s.id === slotWindowId) : null;
    return slot?.activeWorkspaceId || appState?.activeWorkspaceId || "";
  }

  function scopePayloadToWindow(sourcePayload: StatePayload): StatePayload {
    const workspaceId = getWindowWorkspaceIdFromPayload(sourcePayload);
    if (!workspaceId) return sourcePayload;
    const currentWorkspaceId =
      ((sourcePayload as AnyApi).workspace?.workspace || (sourcePayload as AnyApi).workspace?.project)?.id || "";
    if (currentWorkspaceId === workspaceId) return sourcePayload;
    // Always rebuild rather than handing back the cached descriptor wholesale:
    // the cache is as old as the last broadcast, so a tab this viewer just
    // added/renamed/closed would be missing from it. The rebuild takes the
    // panel list from `sourcePayload.appState` and borrows live session state
    // from the cache — see buildWorkspacePayloadSnapshot.
    return {
      ...(sourcePayload as AnyApi),
      workspace: buildWorkspacePayloadSnapshot(workspaceId, sourcePayload),
    } as StatePayload;
  }

  function isSessionViewIdFor(viewId: string, workspaceId: string): boolean {
    if (typeof viewId !== "string" || !viewId || !workspaceId) return false;
    if (isGitViewId(viewId) || isDockerViewId(viewId) || isReviewProviderViewId(viewId) || isJiraViewId(viewId))
      return false;
    if (
      isReviewViewId(viewId) ||
      isBrowserViewId(viewId) ||
      isFilesViewId(viewId) ||
      isSftpViewId(viewId) ||
      isTaskDashboardViewId(viewId) ||
      isAutomationDashboardViewId(viewId)
    )
      return false;
    return viewId.startsWith(`${workspaceId}:`);
  }

  // --- Companion Primary relocation (see electron/shared/companion-primary.ts) ---
  // The Primary tab of a live companion loop is PRESENTED inside the task
  // workspace while its panel, session id and owner stay put. `viewId` says
  // where a tab is drawn, `sessionId` says which PTY it drives — the two are
  // only equal for ordinary terminals.

  /** Binding for a task workspace that currently hosts its Primary, else null. */
  function getCompanionPrimaryBinding(
    workspaceId: string,
    sourcePayload: StatePayload | null = payload.value,
  ): CompanionPrimaryBinding | null {
    return resolveCompanionPrimaryBinding(
      (sourcePayload as AnyApi)?.appState?.workspaces || [],
      (sourcePayload as AnyApi)?.taskRunner || null,
      workspaceId,
    );
  }

  /** Binding for a SOURCE workspace whose Primary is currently shown elsewhere. */
  function getCompanionPrimaryHost(
    sourceWorkspaceId: string,
    sourcePanelId?: string,
    sourcePayload: StatePayload | null = payload.value,
  ): CompanionPrimaryBinding | null {
    return findCompanionPrimaryHost(
      (sourcePayload as AnyApi)?.appState?.workspaces || [],
      (sourcePayload as AnyApi)?.taskRunner || null,
      sourceWorkspaceId,
      sourcePanelId,
    );
  }

  /**
   * The one view→PTY resolver. Returns the real session id a view renders, or
   * null when the view isn't a terminal. A virtual Primary id is only accepted
   * by the workspace it names — no workspace may adopt a foreign
   * `attached-primary:<id>` as its active or split view.
   */
  function resolveSessionIdForView(viewId: string | null | undefined, workspaceId: string): string | null {
    if (!viewId || !workspaceId) return null;
    if (isCompanionPrimaryViewId(viewId)) {
      if (parseCompanionPrimaryViewId(viewId) !== workspaceId) return null;
      return getCompanionPrimaryBinding(workspaceId)?.sourceSessionId || null;
    }
    return isSessionViewIdFor(viewId, workspaceId) ? viewId : null;
  }

  /** The two system-generated split shapes of an attached task workspace. */
  function companionPrimarySystemShapes(
    workspaceEntry: AnyApi,
    workspaceId: string,
  ): { aliasViewId: string; active: SplitGroup; terminal: SplitGroup } | null {
    if (workspaceEntry?.kind !== "task" || workspaceEntry.task?.mode !== "attached") return null;
    const dashboardPanel = (workspaceEntry.panels || []).find((p: AnyApi) => p?.command === "__task-dashboard__");
    const judgePanelId = workspaceEntry.task?.judgePanelId;
    if (!dashboardPanel?.id || !judgePanelId) return null;
    const dashboardViewId = `task-dashboard:${dashboardPanel.id}`;
    const companionViewId = `${workspaceId}:${judgePanelId}`;
    const aliasViewId = companionPrimaryViewId(workspaceId);
    return {
      aliasViewId,
      active: { layout: "top-split", viewIds: [dashboardViewId, aliasViewId, companionViewId] },
      terminal: { layout: "cols", viewIds: [dashboardViewId, companionViewId] },
    };
  }

  function isSameSplitShape(a: SplitGroup | null, b: SplitGroup | null): boolean {
    if (!a || !b) return false;
    return (
      a.layout === b.layout && a.viewIds.length === b.viewIds.length && a.viewIds.every((id, i) => id === b.viewIds[i])
    );
  }

  /**
   * Which system shape a split is, or null when the user arranged it themselves
   * (only a system shape may be rewritten by a lifecycle transition).
   *
   * The hosting shape is also recognised with its alias MISSING: state written
   * before the virtual view id was persistable had it stripped by
   * normalizeState, leaving `top-split` with two panes — a shape the layout
   * picker can produce but this workspace never chose, and one that renders as
   * a split with an empty quadrant. Treating it as the hosting shape lets the
   * next activation repair it instead of preserving the damage.
   */
  function companionSplitShapeKind(
    split: SplitGroup | null,
    shapes: { aliasViewId: string; active: SplitGroup; terminal: SplitGroup },
  ): "active" | "terminal" | null {
    if (!split) return null;
    if (isSameSplitShape(split, shapes.active)) return "active";
    if (isSameSplitShape(split, shapes.terminal)) return "terminal";
    const activeWithoutAlias: SplitGroup = {
      layout: shapes.active.layout,
      viewIds: shapes.active.viewIds.filter((id) => id !== shapes.aliasViewId),
    };
    return isSameSplitShape(split, activeWithoutAlias) ? "active" : null;
  }

  /**
   * Views that are valid but temporarily presentation-hidden: the source's own
   * Primary tab while it is hosted elsewhere, and an attached task's alias
   * while the loop sits in a terminal state. Dormant is NOT deleted — their
   * persisted layout must survive so the tab returns to where it was.
   */
  function dormantViewIdsFor(workspaceId: string): Set<string> {
    const dormant = new Set<string>();
    if (!workspaceId) return dormant;
    const workspaces = (payload.value as AnyApi)?.appState?.workspaces || [];
    const taskRunner = (payload.value as AnyApi)?.taskRunner || null;
    for (const panelId of companionPrimaryHostedPanelIds(workspaces, taskRunner, workspaceId)) {
      dormant.add(`${workspaceId}:${panelId}`);
    }
    const entry = workspaces.find((ws: AnyApi) => ws.id === workspaceId);
    if (entry?.kind === "task" && entry.task?.mode === "attached") {
      dormant.add(companionPrimaryViewId(workspaceId));
    }
    return dormant;
  }

  /**
   * Swap the attached task workspace between its two system layouts as the
   * Primary arrives and leaves. Only ever fires when the current layout is
   * exactly the other system shape (or absent) — a layout the user arranged
   * themselves is never rewritten by a lifecycle transition.
   */
  function reconcileCompanionPrimaryLayout(workspaceId: string, tabs: AnyApi[]): void {
    if (!workspaceId) return;
    const entry = ((payload.value as AnyApi)?.appState?.workspaces || []).find((ws: AnyApi) => ws.id === workspaceId);
    const shapes = companionPrimarySystemShapes(entry, workspaceId);
    if (!shapes) return;
    const hosting = (tabs as AnyApi[]).some((tab: AnyApi) => tab.id === shapes.aliasViewId);
    const current = splitGroup.value;
    const kind = companionSplitShapeKind(current, shapes);
    if (hosting) {
      if (!current || (kind && !isSameSplitShape(current, shapes.active))) splitGroup.value = { ...shapes.active };
      return;
    }
    if (kind === "active") splitGroup.value = { ...shapes.terminal };
  }

  function resolveSplitForWorkspace(workspaceEntry: AnyApi, workspaceId: string): SplitGroup | null {
    const base = resolveBaseSplitForWorkspace(workspaceEntry, workspaceId);
    const shapes = companionPrimarySystemShapes(workspaceEntry, workspaceId);
    if (shapes) {
      const hosting = Boolean(getCompanionPrimaryBinding(workspaceId));
      const kind = companionSplitShapeKind(base, shapes);
      if (hosting && (!base || (kind && !isSameSplitShape(base, shapes.active)))) return { ...shapes.active };
      if (!hosting && kind === "active") return { ...shapes.terminal };
    }
    return base;
  }

  function resolveBaseSplitForWorkspace(workspaceEntry: AnyApi, workspaceId: string): SplitGroup | null {
    if (
      workspaceEntry?.splitLayout &&
      Array.isArray(workspaceEntry.splitViewIds) &&
      workspaceEntry.splitViewIds.length >= 2
    ) {
      return { layout: workspaceEntry.splitLayout, viewIds: [...workspaceEntry.splitViewIds] };
    }
    const cached = _splitGroupCache.get(workspaceId);
    if (cached) return cached;
    if (workspaceEntry?.kind === "task" && workspaceEntry.panels?.length >= 3) {
      const viewIds = workspaceEntry.panels.slice(0, 3).map((p: AnyApi) => {
        if (p.command === "__task-dashboard__") return `task-dashboard:${p.id}`;
        return `${workspaceId}:${p.id}`;
      });
      return { layout: "top-split", viewIds };
    }
    if (workspaceEntry?.kind === "task" && workspaceEntry.panels?.length >= 2) {
      const viewIds = workspaceEntry.panels.slice(0, 2).map((p: AnyApi) => {
        if (p.command === "__task-dashboard__") return `task-dashboard:${p.id}`;
        return `${workspaceId}:${p.id}`;
      });
      return { layout: "cols", viewIds };
    }
    return null;
  }

  function applyWorkspaceUIStateFromEntry(wsEntry: AnyApi, workspaceId: string, { optimisticOnly = false } = {}): void {
    if (!workspaceId) return;
    const gitUiState = useGitUiStore().get(workspaceId);
    gitUiState.workspaceGitViewPreferences = {
      ...((gitUiState.workspaceGitViewPreferences as Record<string, unknown> | undefined) || {}),
      ...((wsEntry?.gitViewPreferences as Record<string, unknown> | undefined) || {}),
    };
    const nextSplit = resolveSplitForWorkspace(wsEntry, workspaceId);
    splitGroup.value = nextSplit;
    if (nextSplit) _splitGroupCache.set(workspaceId, nextSplit);

    if (pendingViewActivationId.value) return;
    const storedViewId = wsEntry?.activeViewId || "";
    const fallbackViewId = wsEntry?.activePanelId ? `${workspaceId}:${wsEntry.activePanelId}` : "";
    let nextViewId = storedViewId || fallbackViewId || null;

    // Provider inbox workspaces have exactly one virtual tab — `azure:<id>`,
    // `github:<id>` or `gitlab:<id>` (see src/app/selectors.ts). The persisted `activePanelId`
    // is a terminal-panel reference that doesn't correspond to any real tab
    // in the strip; without this override the inbox renders blank until the
    // user manually clicks the only tab. Always force the canonical viewId.
    const inboxProvider = providerFromWorkspaceKind(wsEntry?.kind);
    if (inboxProvider) {
      nextViewId = `${REVIEW_PROVIDERS[inboxProvider].viewPrefix}${workspaceId}`;
    } else if (wsEntry?.kind === "jira" || wsEntry?.kind === "jira-board") {
      const jiraViews = (payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId];
      const jiraWorkspaceTabs = (workspaceTabs.value as AnyApi[]).filter((tab: AnyApi) => tab.type === "jira");
      const localViewId = _jiraLocalActiveViews.get(workspaceId);
      const localTabId = localViewId ? jiraViewTabId(workspaceId, localViewId) : "";
      const localViewIsValid = jiraWorkspaceTabs.some((tab: AnyApi) => tab.id === localTabId);
      const activeViewIdFromState = jiraViews?.activeViewId;
      const activeViewExists = jiraViews?.views?.some((view: AnyApi) => view.viewId === activeViewIdFromState);
      nextViewId = localViewIsValid
        ? localTabId
        : activeViewExists
          ? jiraViewTabId(workspaceId, activeViewIdFromState)
          : jiraWorkspaceTabs[0]?.id || `jira:${workspaceId}`;
      if (localViewId && !localViewIsValid) _jiraLocalActiveViews.delete(workspaceId);
      if (!optimisticOnly && activeViewExists && !localViewIsValid) {
        _jiraLocalActiveViews.set(workspaceId, activeViewIdFromState);
      }
    }

    // Mobile override: on a phone-width viewport, task workspaces always
    // open on the Dashboard tab regardless of the persisted active view.
    // The 3-pane split collapses to one pane (forceSoloLayout) and the
    // persisted view is often Worker/Judge terminal — Dashboard is the
    // useful entry point. Runtime-only, not pushed to setWorkspaceUIState,
    // so the desktop preference is preserved when the viewport widens.
    // Skipped during optimisticOnly because the task-dashboard tab is not
    // in the workspaceTabs list yet (selectors fill it in once the real
    // payload arrives).
    if (!optimisticOnly && isMobileViewport.value && wsEntry?.kind === "automation") {
      const dashboard = (wsEntry?.panels || []).find((panel: AnyApi) => panel?.command === "__automation-dashboard__");
      if (dashboard?.id) nextViewId = `automation-dashboard:${dashboard.id}`;
    }
    if (!optimisticOnly && isMobileViewport.value && wsEntry?.kind === "task") {
      const dashPanel = (wsEntry?.panels || []).find((p: AnyApi) => p?.command === "__task-dashboard__");
      if (dashPanel?.id) {
        nextViewId = `task-dashboard:${dashPanel.id}`;
      }
    }

    // A persisted virtual Primary view is honoured only by the task workspace
    // it names, and only while that task still hosts the Primary. Otherwise it
    // is dormant/invalid and we fall back to the workspace's own panel.
    if (isCompanionPrimaryViewId(nextViewId)) {
      const binding =
        parseCompanionPrimaryViewId(nextViewId) === workspaceId ? getCompanionPrimaryBinding(workspaceId) : null;
      if (binding) {
        activeViewId.value = binding.viewId;
        activeSessionId.value = binding.sourceSessionId;
        return;
      }
      nextViewId = fallbackViewId || null;
    }

    if (!nextViewId) return;
    // Optimistic phase: the workspace snapshot lacks git/docker/azure data, so
    // special-prefix tabs aren't yet in the tabs list and the workspaceTabs watcher
    // would stomp them. Restore only session IDs here; handleBroadcastPayload and
    // activateWorkspace's await path restore the rest once the real payload arrives.
    if (optimisticOnly && !isSessionViewIdFor(nextViewId, workspaceId)) {
      if (fallbackViewId) {
        activeViewId.value = fallbackViewId;
        activeSessionId.value = fallbackViewId;
      }
      return;
    }
    activeViewId.value = nextViewId;
    activeSessionId.value = isSessionViewIdFor(nextViewId, workspaceId) ? nextViewId : null;
  }

  function applyOptimisticWorkspaceActivation(workspaceId: string): boolean {
    const appState = payload.value?.appState;
    if (!appState || !(appState.workspaces || []).some((ws: AnyApi) => ws.id === workspaceId)) {
      rlog("debug", "ws-activate optimistic: workspace missing in payload, bailing", {
        workspaceId,
        knownWorkspaceCount: appState?.workspaces?.length || 0,
      });
      return false;
    }
    rlog("debug", "ws-activate optimistic: applying", {
      workspaceId,
      prevMyActiveWsId: myActiveWorkspaceId.value,
      prevPendingId: pendingWorkspaceActivationId.value,
      myProfileId: myActiveProfileId.value,
      slotProfileId: myWindowSlot.value?.profileId || null,
    });

    // Cache current workspace state before switching away
    _cacheCurrentWorkspace();

    pendingWorkspaceActivationId.value = workspaceId;

    const cached = _workspacePayloadCache.get(workspaceId);
    const prevGit = (payload.value as AnyApi).git;
    // In remote mode, update remoteClient context instead of windowSlots.
    // In Electron mode, optimistically update the per-window slot.
    let updatedWindowSlots = appState.windowSlots as AnyApi[] | undefined;
    let updatedRemoteClient = (payload.value as AnyApi).remoteClient;
    if (isRemoteTransport.value) {
      updatedRemoteClient = updatedRemoteClient
        ? { ...updatedRemoteClient, activeWorkspaceId: workspaceId }
        : undefined;
    } else if (myWindowId && Array.isArray(appState.windowSlots)) {
      updatedWindowSlots = (appState.windowSlots as AnyApi[]).map((s: AnyApi) =>
        s.id === myWindowId ? { ...s, activeWorkspaceId: workspaceId } : s,
      );
    }
    payload.value = {
      ...(payload.value as AnyApi),
      appState: {
        ...appState,
        activeWorkspaceId: workspaceId,
        activeProjectId: workspaceId,
        ...(updatedWindowSlots !== undefined ? { windowSlots: updatedWindowSlots } : {}),
      },
      ...(updatedRemoteClient !== undefined ? { remoteClient: updatedRemoteClient } : {}),
      workspace: buildWorkspacePayloadSnapshot(workspaceId),
      // Restore cached workspace-specific data (active git only). `attention`
      // and `docker` are deliberately NOT restored — they are global
      // resources, so the newest broadcast value is always the correct one and
      // is carried through untouched by the spread above.
      ...(cached
        ? {
            git: {
              ...prevGit,
              activeWorkspace: cached.activeWorkspaceGit ?? prevGit?.activeWorkspace,
            },
          }
        : {}),
    } as StatePayload;

    const wsEntry = (appState.workspaces || []).find((ws: AnyApi) => ws.id === workspaceId);
    applyWorkspaceUIStateFromEntry(wsEntry, workspaceId, { optimisticOnly: true });
    return true;
  }

  // --- Broadcast handler ---
  function handleBroadcastPayload(nextPayload: StatePayload): void {
    // Drop a stale/out-of-order remote snapshot before any side effect — a
    // snapshot older than what we've already applied must not drive activation
    // completion or overwrite fresher state (bootstrap→WS handoff).
    if (!acceptCoreRevision(nextPayload)) return;
    // The backend's own view, captured before the optimistic-delete strip below
    // rewrites `nextPayload`. Reconciliation must never read the stripped list:
    // a workspace we removed locally can still come back if the delete fails.
    const authoritativePayload = nextPayload;
    const pendingWsId = pendingWorkspaceActivationId.value;
    const isBootstrap = Boolean((nextPayload as AnyApi)?.meta?.bootstrap);

    // Derive the workspace ID that is active in THIS window / remote client from the incoming payload.
    const incomingSlots = (nextPayload as AnyApi)?.appState?.windowSlots as AnyApi[] | undefined;
    const incomingSlot =
      slotWindowId && incomingSlots ? incomingSlots.find((s: AnyApi) => s.id === slotWindowId) : null;
    // Remote: derive the active workspace exactly like myActiveWorkspaceId does
    // (resolveRemoteWorkspaceId), so the broadcast handler and the computed view
    // agree. Critically this no longer falls back to the global
    // appState.activeWorkspaceId — see resolveRemoteWorkspaceId for why that
    // desktop-global fallback caused the mobile workspace to flip-flop.
    const incomingMyWsId: string = isRemoteTransport.value
      ? resolveRemoteWorkspaceId(nextPayload)
      : incomingSlot?.activeWorkspaceId || (nextPayload as AnyApi)?.appState?.activeWorkspaceId || "";

    if (pendingWsId && incomingMyWsId && incomingMyWsId !== pendingWsId) {
      rlog("debug", "ws-activate broadcast: skipped, mismatched pending", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
        bootstrap: isBootstrap,
      });
      return;
    }
    const completingActivation = pendingWsId && incomingMyWsId === pendingWsId && !isBootstrap;
    if (completingActivation) {
      rlog("debug", "ws-activate broadcast: completing pending", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
      });
      pendingWorkspaceActivationId.value = "";
    }

    bootstrapError.value = "";
    clearRemoteConnectionIssue();

    const workspaceChanged = incomingMyWsId !== myActiveWorkspaceId.value;
    if (workspaceChanged || completingActivation) {
      // activateWorkspace() already cached the outgoing workspace's split
      // BEFORE optimistic activation swapped splitGroup.value. Caching here
      // would overwrite that with the NEW workspace's split under the OLD
      // workspace id — the same bug that ate the layout on every switch.
      const nextWsId = incomingMyWsId;
      const nextWsEntry = nextWsId
        ? ((nextPayload as AnyApi)?.appState?.workspaces || []).find((ws: AnyApi) => ws.id === nextWsId)
        : null;
      applyWorkspaceUIStateFromEntry(nextWsEntry, nextWsId);
    }

    if (pendingViewActivationId.value) {
      const nextWorkspace = (scopePayloadToWindow(nextPayload) as AnyApi)?.workspace;
      const nextTabs = nextWorkspace
        ? getWorkspaceTabs({
            workspace: nextWorkspace,
            payload: nextPayload,
            hiddenViewIds: hiddenViewIds.value,
            isContainerRunning,
          })
        : [];
      if (!(nextTabs as AnyApi[]).some((tab: AnyApi) => tab.id === pendingViewActivationId.value)) return;
      activeViewId.value = pendingViewActivationId.value;
      activeSessionId.value = pendingViewActivationId.value;
      if (!isBootstrap) pendingViewActivationId.value = "";
    }

    if (suppressBroadcast.value) {
      rlog("debug", "ws-activate broadcast: payload write suppressed", {
        pendingWsId,
        incomingMyWsId,
        incomingSlotProfileId: incomingSlot?.profileId || null,
      });
      return;
    }
    // Strip out workspaces that the user just optimistically deleted but the
    // backend hasn't finished removing yet. Without this, every interim
    // broadcast would re-introduce the workspace into the sidebar until the
    // delete IPC call finally lands — visible as a "delete, flicker back,
    // then re-delete" cycle that defeats the whole optimistic UX.
    if (optimisticallyDeletedIds.value.size > 0 && (nextPayload as AnyApi)?.appState?.workspaces) {
      // Snapshot the workspace IDs the BACKEND reports BEFORE we strip,
      // because the "have I seen the delete land?" check below has to be
      // answered from the backend's view, not from our locally rewritten
      // payload. Earlier this read the stripped payload, so the very first
      // interim broadcast (where the backend was still mid-delete) would
      // clear the optimistic flag — and the next interim broadcast would
      // flicker the deleted workspace back into the sidebar. With the
      // longer backend pending window the same-cwd guard introduced, that
      // flicker became multi-frame visible.
      const incomingIds = ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).map((w: AnyApi) => w.id);
      const stripped = ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).filter(
        (w: AnyApi) => !optimisticallyDeletedIds.value.has(w.id),
      );
      if (stripped.length !== ((nextPayload as AnyApi).appState.workspaces as AnyApi[]).length) {
        const incomingActive = incomingMyWsId;
        const nextActiveId = optimisticallyDeletedIds.value.has(incomingActive)
          ? stripped[0]?.id || ""
          : incomingActive;
        nextPayload = {
          ...(nextPayload as AnyApi),
          appState: {
            ...((nextPayload as AnyApi).appState as AnyApi),
            workspaces: stripped,
            activeWorkspaceId: nextActiveId,
          },
        } as StatePayload;
      }
      // Once the BACKEND broadcast itself has the workspace gone, the
      // deletion has landed in the source-of-truth store and we can stop
      // suppressing. Use the pre-strip snapshot — the rewritten payload
      // above is our local optimistic view, not the backend's report.
      let mutated = false;
      for (const pendingId of Array.from(optimisticallyDeletedIds.value)) {
        if (!incomingIds.includes(pendingId)) {
          optimisticallyDeletedIds.value.delete(pendingId);
          mutated = true;
        }
      }
      if (mutated) optimisticallyDeletedIds.value = new Set(optimisticallyDeletedIds.value);
    }
    payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
    // Keep workspace cache fresh on every broadcast for the active workspace
    _cacheCurrentWorkspace();
    reconcileNotificationHistory(authoritativePayload);

    // Recovery decisions are GLOBAL per task: when another window resolves a
    // candidate, the backend drops it from meta.recoveryCandidates and
    // broadcasts — reconcile our local list so this window's dialog doesn't
    // offer an already-decided task again.
    const incomingCandidates = (nextPayload as AnyApi)?.meta?.recoveryCandidates as
      Array<{ workspaceId: string }> | undefined;
    if (Array.isArray(incomingCandidates) && recoveryCandidates.value.length > 0) {
      const liveIds = new Set(incomingCandidates.map((c) => c.workspaceId));
      const reconciled = recoveryCandidates.value.filter((c) => liveIds.has(c.workspaceId));
      if (reconciled.length !== recoveryCandidates.value.length) {
        recoveryCandidates.value = reconciled;
      }
    }
  }

  // --- Actions ---
  async function withSuppressedBroadcast(fn: () => Promise<void>): Promise<void> {
    suppressBroadcast.value = true;
    try {
      return await fn();
    } finally {
      setTimeout(() => {
        suppressBroadcast.value = false;
      }, 200);
    }
  }

  async function activateWorkspace(workspaceId: string): Promise<void> {
    // A group is a sidebar folder, never an active workspace.
    if (filteredWorkspaces.value.some((workspace) => workspace.id === workspaceId && workspace.kind === "group"))
      return;
    const prevWsId = myActiveWorkspaceId.value;
    rlog("debug", "ws-activate: entry", {
      workspaceId,
      prevWsId,
      myProfileId: myActiveProfileId.value,
      slotProfileId: myWindowSlot.value?.profileId || null,
      isGridVisible: isGridVisible.value,
    });
    if (prevWsId && splitGroup.value) {
      _splitGroupCache.set(prevWsId, splitGroup.value);
    }
    applyOptimisticWorkspaceActivation(workspaceId);
    try {
      const nextPayload = (await _api!.activateWorkspace(workspaceId)) as StatePayload;
      const nextSlots = (nextPayload as AnyApi)?.appState?.windowSlots as AnyApi[] | undefined;
      const nextMySlot = slotWindowId && nextSlots ? nextSlots.find((s: AnyApi) => s.id === slotWindowId) : null;
      const responseMyWsId = getWindowWorkspaceIdFromPayload(nextPayload);
      rlog("debug", "ws-activate: ipc response", {
        workspaceId,
        pendingId: pendingWorkspaceActivationId.value,
        globalActiveWsId: (nextPayload as AnyApi)?.appState?.activeWorkspaceId || null,
        responseMyWsId,
        slotActiveWsId: nextMySlot?.activeWorkspaceId || null,
        slotProfileId: nextMySlot?.profileId || null,
      });
      if (!pendingWorkspaceActivationId.value || responseMyWsId === pendingWorkspaceActivationId.value) {
        payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
        // Update cache with fresh server data for the newly activated workspace
        _cacheCurrentWorkspace();
        if (!(nextPayload as AnyApi)?.meta?.bootstrap) pendingWorkspaceActivationId.value = "";
        // Full restore (including special-prefix activeViewId) now that the real
        // payload is available — broadcastPayload may have already handled this, but
        // if the broadcast arrives after this await returns, the optimistic fallback
        // would otherwise stick.
        const wsEntry = ((nextPayload as AnyApi)?.appState?.workspaces || []).find(
          (ws: AnyApi) => ws.id === workspaceId,
        );
        applyWorkspaceUIStateFromEntry(wsEntry, workspaceId);
      } else {
        rlog("debug", "ws-activate: ipc response not adopted (global activeWsId !== pending)", {
          workspaceId,
          pendingId: pendingWorkspaceActivationId.value,
          globalActiveWsId: (nextPayload as AnyApi)?.appState?.activeWorkspaceId || null,
          responseMyWsId,
          note: "relies on broadcast (which is slot-aware) to update payload",
        });
      }
    } catch (err) {
      rlog("warn", "ws-activate: ipc threw", {
        workspaceId,
        err: (err as Error)?.message || String(err),
      });
      pendingWorkspaceActivationId.value = "";
      throw err;
    }
  }

  async function activateView(
    viewId: string,
    {
      focus: _focus = true,
      requireConfirmation = false,
      reviewEventId,
      activationGeneration: requestedGeneration,
      signal,
    }: {
      focus?: boolean;
      requireConfirmation?: boolean;
      reviewEventId?: string;
      activationGeneration?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (!viewId) return;
    const hosted = resolveHostedView(viewId);
    const requestedViewId = viewId;
    if (hosted) {
      hostedTerminalReveal.value = { panelId: hosted.panelId, nonce: (hostedTerminalReveal.value?.nonce ?? 0) + 1 };
      viewId = hosted.hostViewId;
    }
    // Only an explicit visit counts. Payload restoration and a terminal simply
    // being visible when a result arrives must leave it in Ready to review.
    const selectedTab = workspaceTabs.value.find((tab) => tab.id === viewId);
    const terminalId = hosted ? requestedViewId : selectedTab?.type === "terminal" ? tabSessionId(selectedTab) : "";
    if (reviewEventId && (!selectedTab || !terminalId)) throw new Error("Result terminal is no longer available");
    const resultId = reviewEventId ?? (terminalId && useNotificationStore().pendingResultId(terminalId));
    const reviewOpenedResult = () => {
      if (resultId && activeViewId.value === viewId && !signal?.aborted) {
        void useNotificationStore().reviewResult(terminalId, resultId);
      }
    };
    if (viewId === activeViewId.value && !requireConfirmation) {
      if (!pendingViewActivationId.value) reviewOpenedResult();
      return;
    }
    const generation = requestedGeneration ?? ++viewActivationGeneration;
    const isCurrent = () => generation === viewActivationGeneration && !signal?.aborted;
    if (!isCurrent()) throw new Error("View activation was superseded");

    // Borrowed Primary: activate the VIEW here, point the session at the
    // source PTY, and stop. Routing this through activateSession would send
    // the source session id to the backend, which derives the workspace from
    // its prefix and would yank the viewer over to the source workspace —
    // exactly the split-brain this relocation exists to remove.
    if (isCompanionPrimaryViewId(viewId)) {
      const workspaceId = myActiveWorkspaceId.value;
      const binding = getCompanionPrimaryBinding(workspaceId);
      if (!binding || binding.viewId !== viewId) return;
      pendingViewActivationId.value = "";
      activeViewId.value = viewId;
      activeSessionId.value = binding.sourceSessionId;
      reviewOpenedResult();
      if (workspaceId && (_api as CallableTransport)?.setWorkspaceUIState) {
        (_api as CallableTransport).setWorkspaceUIState(workspaceId, { activeViewId: viewId }).catch(() => {});
      }
      return;
    }

    activeViewId.value = viewId;
    if (
      (selectedTab && (selectedTab as AnyApi).type !== "terminal") ||
      isGitViewId(viewId) ||
      isDockerViewId(viewId) ||
      isReviewProviderViewId(viewId) ||
      isJiraViewId(viewId) ||
      isReviewViewId(viewId) ||
      isBrowserViewId(viewId) ||
      isFilesViewId(viewId) ||
      isSftpViewId(viewId) ||
      isTaskDashboardViewId(viewId) ||
      isAutomationDashboardViewId(viewId)
    ) {
      pendingViewActivationId.value = "";
      activeSessionId.value = null;
      if (hosted) reviewOpenedResult();
      const wsId = myActiveWorkspaceId.value;
      if (isJiraViewId(viewId) && wsId) {
        const jiraViewId = jiraViewIdFromTab(viewId, wsId);
        if (jiraViewId) {
          _jiraLocalActiveViews.set(wsId, jiraViewId);
          const jiraApi = _api as CallableTransport | null;
          if (jiraApi?.setJiraWorkspaceActiveView) {
            void jiraApi
              .setJiraWorkspaceActiveView({ workspaceId: wsId, viewId: jiraViewId })
              .then((state) => {
                if (!state || !isCurrent() || pendingWorkspaceActivationId.value) return;
                const currentPayload = payload.value as AnyApi;
                if (state.workspaceId === wsId && currentPayload) {
                  payload.value = {
                    ...currentPayload,
                    jiraWorkspaceViews: { ...(currentPayload.jiraWorkspaceViews || {}), [wsId]: state },
                  } as StatePayload;
                }
              })
              .catch((err: unknown) => {
                rlog("warn", "Jira view activation: couldn't persist active view", {
                  workspaceId: wsId,
                  err: (err as Error)?.message || String(err),
                });
              });
          }
        }
      } else if (wsId && (_api as CallableTransport)?.setWorkspaceUIState) {
        // Persist the non-session active view so it's restored on workspace switch/restart.
        // Sessions already persist via api.activateSession below.
        (_api as CallableTransport).setWorkspaceUIState(wsId, { activeViewId: viewId }).catch(() => {});
      }
      // Refresh git data on-demand when the Git tab is activated
      if (isGitViewId(viewId) && _api) {
        if (wsId) {
          adjustGitActivationRefresh(wsId, 1);
          const rootPath = useGitUiStore().getActiveRoot(wsId) || String(getGitWorkspaceEntry(wsId)?.primaryRoot || "");
          const refresh = (_api as CallableTransport).refreshGit(wsId, {
            ackOnly: true,
            ...(rootPath ? { rootPath } : {}),
          });
          refresh
            .then((nextPayload) => {
              if ((nextPayload as AnyApi)?.appState && isCurrent() && !pendingWorkspaceActivationId.value) {
                adoptPayload(nextPayload as StatePayload);
              }
            })
            .catch((err: unknown) => {
              rlog("warn", "git tab activate: refreshGit failed, showing stale git data", {
                workspaceId: wsId,
                err: (err as Error)?.message || String(err),
              });
            })
            .finally(() => adjustGitActivationRefresh(wsId, -1));
        }
      }
      return;
    }

    pendingViewActivationId.value = viewId;
    activeSessionId.value = viewId;

    try {
      const nextPayload = (await (_api as CallableTransport).activateSession(viewId)) as StatePayload;
      if (!isCurrent()) throw new Error("View activation was superseded");
      if (pendingViewActivationId.value === viewId && !(nextPayload as AnyApi)?.meta?.bootstrap) {
        pendingViewActivationId.value = "";
      }
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(nextPayload) as AnyApi) as StatePayload;
      if (!pendingViewActivationId.value) reviewOpenedResult();
    } catch (error) {
      if (pendingViewActivationId.value === viewId && generation === viewActivationGeneration) {
        pendingViewActivationId.value = "";
      }
      if (requireConfirmation) throw error;
    }
  }

  function setRemoteConnectionIssue(message: string, hint = "", reconnectAt?: unknown): void {
    remoteConnectionIssue.value = String(message || "").trim();
    remoteConnectionHint.value = String(hint || "").trim();
    remoteReconnectAt.value = typeof reconnectAt === "number" && Number.isFinite(reconnectAt) ? reconnectAt : null;
  }

  function clearRemoteConnectionIssue(): void {
    remoteConnectionIssue.value = "";
    remoteConnectionHint.value = "";
    remoteReconnectAt.value = null;
  }

  // --- Selectors exposed for components ---

  /**
   * Raw git entry (with multi-root `roots`) for a workspace. Desktop reads the
   * full snapshot straight off the IPC payload; a remote client reads the
   * on-demand detail cache (`git:<id>`, fetched when a Git/Review pane declares
   * interest). Missing on remote until fetched = a loading state, never a
   * partial object — summaries live separately in `gitSummaries`.
   */
  function getGitWorkspaceEntry(workspaceId: string): AnyApi {
    if (isRemoteTransport.value) {
      return (useRemoteDetailsStore().get(`git:${workspaceId}`) as AnyApi) || null;
    }
    return (
      (payload.value as AnyApi)?.git?.workspaces?.[workspaceId] ||
      (payload.value as AnyApi)?.git?.projects?.[workspaceId] ||
      null
    );
  }

  function getGitSnapshot(workspaceId: string, rootPath: string | null = null): unknown {
    const entry = getGitWorkspaceEntry(workspaceId);
    if (!entry) return null;
    if (!entry.roots) return entry; // legacy single-root payload
    const key = rootPath || entry.primaryRoot;
    return entry.roots?.[key] || entry.roots?.[entry.primaryRoot] || null;
  }

  function getActiveGitSnapshot(workspaceId: string): unknown {
    // Prefer in-memory active root from git-ui store (updates immediately on root selection).
    // Fall back to persisted activeRootPath from payload so the correct root shows on reload.
    const gitUiActiveRoot = useGitUiStore().getActiveRoot(workspaceId);
    if (gitUiActiveRoot) {
      // Validate that the active root still exists; reset to primary if stale
      const entry = getGitWorkspaceEntry(workspaceId);
      if (!entry?.roots || entry.roots[gitUiActiveRoot]) {
        return getGitSnapshot(workspaceId, gitUiActiveRoot);
      }
    }
    const ws =
      filteredWorkspaces.value?.find((w: AnyApi) => w.id === workspaceId) ||
      (payload.value?.appState?.workspaces as AnyApi[] | undefined)?.find?.((w: AnyApi) => w.id === workspaceId) ||
      null;
    return getGitSnapshot(workspaceId, (ws as AnyApi)?.activeRootPath || null);
  }

  /**
   * Six light git fields the always-on UI (sidebar cards, tab bar, hero) reads.
   * Remote: straight from the slim core's `gitSummaries` (present for every
   * profile workspace, no fetch needed). Desktop: derived from the full
   * snapshot's primary root — same values, so the one renderer is agnostic.
   */
  function getGitSummary(workspaceId: string): AnyApi {
    if (isRemoteTransport.value) {
      return (payload.value as AnyApi)?.gitSummaries?.[workspaceId] || null;
    }
    const snap = getGitSnapshot(workspaceId) as AnyApi;
    if (!snap) return null;
    return {
      available: snap.available,
      branch: snap.branch,
      dirty: snap.dirty,
      dirtyCount: snap.dirtyCount,
      branchMerged: snap.branchMerged,
      lastChangeAt: snap.lastChangeAt,
      summaryOnly: Boolean(snap.summaryOnly),
      refreshing: Boolean(snap.refreshing),
      stale: Boolean(snap.stale),
      refreshError: snap.refreshError ?? null,
      error: snap.error ?? null,
    };
  }

  /** Container counts for the Docker tab badge + hero. Remote reads the core
   *  summary's `counts`; desktop computes from the full container list. */
  function dockerCounts(): { available: boolean; total: number; running: number } {
    const d = (payload.value as AnyApi)?.docker;
    if (isRemoteTransport.value && d?.counts) {
      return {
        available: !!d.available,
        total: Number(d.counts.containers || 0),
        running: Number(d.counts.running || 0),
      };
    }
    const containers = (d?.containers || []) as AnyApi[];
    return {
      available: !!d?.available,
      total: containers.length,
      running: containers.filter(isContainerRunning).length,
    };
  }

  /** Full Docker snapshot for the Docker pane. Remote: on-demand `docker`
   *  detail cache, falling back to the core summary (empty lists) while
   *  loading. Desktop: the full IPC payload. */
  function dockerState(): AnyApi {
    if (isRemoteTransport.value) {
      return (useRemoteDetailsStore().get("docker") as AnyApi) || (payload.value as AnyApi)?.docker || null;
    }
    return (payload.value as AnyApi)?.docker || null;
  }

  /** Either vocabulary: registry id (`azure-devops`) or workspace kind (`azure`). An unknown value throws. */
  type ProviderRef = ReviewProviderId | ReviewWorkspaceKind;
  function resolveProvider(provider: ProviderRef) {
    return requireReviewProvider(providerFromWorkspaceKind(provider) ?? provider);
  }

  /** Provider snapshot for the inbox pane: core badges/connections merged with
   *  the on-demand inbox detail (lists + profile-scoped connections). Desktop
   *  returns the full payload provider state unchanged. */
  function providerState(provider: ProviderRef): AnyApi {
    const info = resolveProvider(provider);
    const core = (payload.value as AnyApi)?.[info.payloadKey] || {};
    if (!isRemoteTransport.value) return core;
    const detail = useRemoteDetailsStore().get(info.inboxResourceKey) as AnyApi;
    if (!detail) return core;
    // Only GitHub scopes the on-demand inbox to the core's accounts and their scope revision (below).
    if (info.id !== "github")
      return { ...core, inbox: detail.inbox, connections: detail.connections || core.connections };
    const accounts = new Map<string, AnyApi>((core.connections || []).map((account: AnyApi) => [account.id, account]));
    const detailAccounts = new Map<string, AnyApi>(
      (detail.connections || []).map((account: AnyApi) => [account.id, account]),
    );
    const inbox = Object.fromEntries(
      Object.entries(detail.inbox || {}).map(([category, items]) => [
        category,
        (Array.isArray(items) ? items : []).filter((item) => {
          const account = accounts.get(item?.connectionId);
          const prior = detailAccounts.get(item?.connectionId);
          return (
            account &&
            account.enabled !== false &&
            account.accessDenied !== true &&
            prior &&
            account.connectionScopeRevision === prior.connectionScopeRevision
          );
        }),
      ]),
    );
    return { ...core, inbox };
  }

  /** {inbox, connections} slice the tab-strip selector needs. */
  function providerInbox(provider: ProviderRef): AnyApi {
    const s = providerState(provider);
    return { inbox: s?.inbox, connections: s?.connections };
  }

  /** Full per-PR provider detail for the review pane. Remote: on-demand
   *  `<provider>-pr:<prKey>` cache; desktop: the full payload PR entry. */
  function providerPrDetail(provider: ProviderRef, prKey: string): AnyApi {
    const info = resolveProvider(provider);
    if (isRemoteTransport.value) {
      const detail = (useRemoteDetailsStore().get(`${info.prResourcePrefix}${prKey}`) as AnyApi) || null;
      if (info.id !== "github" || !detail) return detail;
      const core = (payload.value as AnyApi)?.[info.payloadKey];
      const current = core?.pullRequests?.[prKey];
      if (!current || current.connectionId !== detail.connectionId) return null;
      const account = (core.connections || []).find((entry: AnyApi) => entry.id === current.connectionId);
      return account &&
        account.enabled !== false &&
        account.accessDenied !== true &&
        account.connectionScopeRevision === detail.connectionScopeRevision
        ? detail
        : null;
    }
    return (payload.value as AnyApi)?.[info.payloadKey]?.pullRequests?.[prKey] || null;
  }

  /** Full per-PR review-bridge context for the review pane's Comments tab.
   *  Remote: on-demand `review-bridge:<prKey>` cache; desktop: the full payload
   *  context. */
  function reviewBridgePr(prKey: string): AnyApi {
    if (isRemoteTransport.value) {
      const cached = useRemoteDetailsStore().get(`review-bridge:${prKey}`) as AnyApi;
      if (cached) return cached;
      return null;
    }
    return (payload.value as AnyApi)?.reviewBridge?.pullRequests?.[prKey] || null;
  }

  /** Agent prompts for the review pane's Agent tab. NOT in the slim core (only a
   *  mounted review pane renders them). Remote: the global `agent-prompts` detail
   *  resource, fetched when a review pane declares interest in `agent-prompts`;
   *  its own revision bumps on reset/edit, so a reset repaints fresh prompts.
   *  Desktop: the global `reviewBridge.agentPrompts`. The prKey is unused on
   *  remote (prompts are install-global) but kept so callers stay transport-agnostic. */
  function reviewAgentPrompts(_prKey: string): AnyApi {
    if (isRemoteTransport.value) {
      const cached = useRemoteDetailsStore().get("agent-prompts") as AnyApi;
      return cached?.agentPrompts || [];
    }
    return (payload.value as AnyApi)?.reviewBridge?.agentPrompts || [];
  }

  function getWorkspaceAttentionForId(workspaceId: string): unknown {
    return getWorkspaceAttention(payload.value, workspaceId);
  }

  function getTabAttentionForView(workspaceId: string, viewId: string) {
    return getTabAttention(payload.value, workspaceId, viewId, { isGitViewId, isDockerViewId });
  }

  function getPanelByViewId(viewId: string, workspace = (payload.value as AnyApi)?.workspace): unknown {
    return getWorkspacePanelByViewId(viewId, workspace, {
      isGitViewId,
      isDockerViewId,
      isJiraViewId,
      isReviewViewId,
    });
  }

  // --- Delegated action groups ---
  const workspaceActions = createWorkspaceActions({
    payload,
    activeViewId,
    activeSessionId,
    myActiveWorkspaceId,
    myActiveProfileId,
    activateWorkspaceInGrid,
    splitGroup,
    hiddenViewIds,
    workspaceTabs: workspaceTabs as AnyApi,
    overlay,
    overlayProps,
    optimisticallyDeletedIds,
    isGridVisible,
    setGridLayout,
    enableWorkspaceGrid,
    layoutPickerMode,
    getApi,
    adoptPayload,
    withSuppressedBroadcast,
  });

  const dialogActions = createDialogActions({
    overlay,
    overlayProps,
    contextMenu,
    layoutPickerAnchor,
    layoutPickerMode,
    payload,
    activeViewId,
    activeSessionId,
    splitGroup,
    suppressBroadcast,
    hiddenViewIds,
    getApi,
    adoptPayload,
    withSuppressedBroadcast,
    getPanelByViewId,
    createWorktree: workspaceActions.createWorktree,
    activateWorkspace,
    createWorkspaceGroup: workspaceActions.createWorkspaceGroup,
    setWorkspaceGroup: workspaceActions.setWorkspaceGroup,
    subscribeReviewAgentPreparation: workspaceActions.subscribeReviewAgentPreparation,
    getReviewAgentPreparationResult: workspaceActions.getReviewAgentPreparationResult,
    quickAddTemplateTab: workspaceActions.quickAddTemplateTab,
    resolveViewerProfileId,
  });

  // --- Init ---
  function init(api: Transport): void {
    _api = api;
    isRemoteTransport.value = !!api.isRemote;
    const backend = windowBackend.value;
    if (backend.kind === "peer") {
      peerSession.value = createPeerWindowSession({
        backend,
        api,
        payload,
        myActiveProfileId,
        activateProfile: (profileId) => apiActions.activateProfile(profileId),
        setIssue: setRemoteConnectionIssue,
        clearIssue: clearRemoteConnectionIssue,
      });
      peerSession.value.watchProfile();
    }
    supportsPerformanceMetrics.value = typeof (api as AnyApi).getPerformanceSnapshot === "function";
    // Wire the slim-core detail cache (remote-only; a no-op on desktop). Must
    // run before any pane mounts so interest declarations reach the transport.
    useRemoteDetailsStore().init(api);

    // The transport hands us either a full StatePayload (desktop / legacy) or a
    // slim RemoteStateV2 core; the store adapts both through its transport-aware
    // accessors, so this single boundary cast is where the two shapes converge.
    api.onStateUpdated((nextPayload) => handleBroadcastPayload(nextPayload as StatePayload));

    if (api.isRemote) {
      remotePanelSelectionReceiver = (event: Event) => {
        const detail = (event as CustomEvent<RemotePanelSelectionDetail>).detail;
        if (!detail?.profileId || !detail.workspaceId || !detail.panelId) return;
        detail.handled = true;
        const activationGeneration = ++viewActivationGeneration;
        pendingViewActivationId.value = "";
        const isCurrent = () => activationGeneration === viewActivationGeneration && !detail.signal?.aborted;

        void (async () => {
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          const viewId = `${detail.workspaceId}:${detail.panelId}`;
          await new Promise<void>((resolve, reject) => {
            let timeout = 0;
            let stop = () => {};
            const finish = (complete: () => void) => {
              window.clearTimeout(timeout);
              detail.signal?.removeEventListener("abort", onAbort);
              stop();
              complete();
            };
            const onAbort = () => finish(() => reject(new Error("Panel selection was superseded")));
            const inspectTarget = () => {
              if (!isCurrent()) {
                finish(() => reject(new Error("Panel selection was superseded")));
                return;
              }
              if (myActiveProfileId.value !== detail.profileId || myActiveWorkspaceId.value !== detail.workspaceId) {
                return;
              }
              const scopedWorkspaceId = ((payload.value as AnyApi)?.workspace?.workspace as AnyApi)?.id;
              if (scopedWorkspaceId !== detail.workspaceId) return;
              const shownViewId = resolveHostedView(viewId)?.hostViewId ?? viewId;
              if (!(workspaceTabs.value as AnyApi[]).some((tab: AnyApi) => tab.id === shownViewId)) {
                finish(() => reject(new Error(`Target panel is missing: ${detail.panelId}`)));
                return;
              }
              finish(resolve);
            };
            stop = watch(
              [myActiveProfileId, myActiveWorkspaceId, payload, workspaceTabs, activeViewId],
              inspectTarget,
              {
                flush: "post",
              },
            );
            detail.signal?.addEventListener("abort", onAbort, { once: true });
            timeout = window.setTimeout(
              () => finish(() => reject(new Error("Renderer panel selection state did not become ready"))),
              5_000,
            );
            inspectTarget();
          });
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          await activateView(viewId, {
            requireConfirmation: true,
            activationGeneration,
            signal: detail.signal,
          });
          if (!isCurrent()) throw new Error("Panel selection was superseded");
          if (activeViewId.value !== (resolveHostedView(viewId)?.hostViewId ?? viewId)) {
            throw new Error(`Target panel was not selected: ${detail.panelId}`);
          }
          detail.resolve(payload.value);
        })().catch(detail.reject);
      };
      if (!remotePanelSelectionWindowListenerBound) {
        remotePanelSelectionWindowListenerBound = true;
        window.addEventListener("strideterm:remote-select-panel", (event: Event) =>
          remotePanelSelectionReceiver?.(event),
        );
      }
      window.dispatchEvent(new Event("strideterm:remote-panel-selection-ready"));
    }

    // Authoritative "a notification target disappeared" events. The transport's
    // listener API is renderer-lifetime and has no unsubscribe contract, so the
    // registration is guarded rather than torn down — a second init() must not
    // leave two handlers purging the same history twice.
    const notifications = useNotificationStore();
    _notifications = notifications;
    if (!_notificationLifecycleBound) {
      _notificationLifecycleBound = true;
      api.onNotificationTargetRemoved?.((event) => {
        if (event.target === "workspace") {
          notifications.removeByWorkspaceId(event.workspaceId);
        } else {
          notifications.removeByViewId(event.workspaceId, event.viewId);
        }
      });
      // Same guard: a second init() must not register these twice. The live
      // event covers a client that is connected when a closed-PR cleanup ends;
      // the payload's `lastRuns` covers one that was not (a locked phone, a
      // reload) and a window that switches to the run's profile later. Both
      // name the run by its runId, which is what makes it one entry.
      api.onAzureClosedPrCleanupFinished?.((event) => workspaceActions.reportAzureClosedPrCleanupFinished(event));
      // The provider-neutral channel (the only one a GitLab run uses). An Azure run arrives on both and is
      // deduped by its runId.
      api.onClosedPrCleanupFinished?.((event) => workspaceActions.reportAzureClosedPrCleanupFinished(event));
      // Same two paths for review Git operations: the live event, and the
      // payload's last runs for a client that was not connected when one ended.
      api.onReviewGitOperation?.((event) => reviewGit.reportOperation(event));
      watch(
        () => [(payload.value as AnyApi)?.reviewGit, myActiveProfileId.value],
        ([state]) => reviewGit.reconcilePayload(state),
        { immediate: true },
      );
      // SSH file transfers: the same two paths (live events, and the payload's runs for a client that missed them).
      const sshFileTransfers = useSshFileTransfersStore();
      sshFileTransfers.init(api, () => myActiveProfileId.value);
      watch(
        () => [(payload.value as AnyApi)?.sshFileTransfers, myActiveProfileId.value] as const,
        ([state, profile]) => {
          sshFileTransfers.setProfile(profile);
          sshFileTransfers.reconcile(state);
        },
        { immediate: true },
      );
      // Copies of a paired desktop's attachments: the same two paths (live event, and the payload for a missed one).
      // Only a desktop window has them: a remote client is handed none, and must not announce a copy it never started.
      if (hasPeerAttachmentCopy(api)) {
        const peerAttachmentCopies = usePeerAttachmentCopiesStore();
        peerAttachmentCopies.init(
          api,
          () => myActiveProfileId.value,
          (workspaceId) => {
            const profile = myActiveProfileId.value || "default";
            const workspace = ((payload.value as AnyApi)?.appState?.workspaces || []).find(
              (candidate: { id?: string; profileId?: string }) =>
                candidate.id === workspaceId && (candidate.profileId || "default") === profile,
            );
            return typeof workspace?.cwd === "string" ? workspace.cwd : "";
          },
        );
        watch(
          () => [(payload.value as AnyApi)?.peerAttachmentCopies, myActiveProfileId.value] as const,
          ([state, profile]) => {
            peerAttachmentCopies.setProfile(profile);
            peerAttachmentCopies.reconcile(state);
          },
          { immediate: true },
        );
      }
      watch(
        () => [(payload.value as AnyApi)?.azureClosedPrCleanup?.lastRuns, myActiveProfileId.value],
        ([runs]) => workspaceActions.reportAzureClosedPrCleanupRuns(runs),
        { immediate: true },
      );
      api.onOperationFinished?.((event) => workspaceActions.reportOperationFinished(event));
      const automations = useAutomationsStore();
      api.onAutomationRunFinished?.((event) => {
        automations.acceptRun(event);
        const summary = (payload.value as AnyApi)?.automations?.byWorkspaceId?.[event.workspaceId]?.lastRun;
        const fromManualRequest = automations.consumeManualRequest(event.runId);
        const fromRunSummary = summary?.runId === event.runId && summary?.trigger?.type === "manual";
        workspaceActions.reportAutomationRun(event, { userRequested: fromManualRequest || fromRunSummary });
      });
      watch(
        () => [(payload.value as AnyApi)?.automations?.recentRuns, myActiveProfileId.value],
        ([runs]) => {
          automations.reconcileRuns(runs);
          workspaceActions.reportAutomationRuns(runs);
        },
        { immediate: true },
      );
      watch(
        () => [(payload.value as AnyApi)?.automations?.recentAgentChanges, myActiveProfileId.value],
        ([changes]) => workspaceActions.reportAutomationAgentChanges(changes, { late: true }),
        { immediate: true },
      );
      watch(
        () => [(payload.value as AnyApi)?.operations?.lastResults, myActiveProfileId.value],
        ([results]) => workspaceActions.reportOperationRuns(results),
        { immediate: true },
      );
    }

    api.onConnectionState?.((connection) => {
      if ((connection as AnyApi)?.connected) {
        if (peerSession.value) peerSession.value.onConnectionState(connection);
        else clearRemoteConnectionIssue();
        return;
      }
      // Connection dropped → forget the revision baseline. The server's
      // coreRevision counter resets to 0 on restart, so the post-reconnect
      // bootstrap/stream can carry a LOWER revision than what we last applied;
      // without this reset the gate would wrongly drop every fresh snapshot and
      // wedge the client on stale state. A fresh connection starts a new baseline.
      lastAppliedCoreRevision = -1;
      if (peerSession.value) {
        peerSession.value.onConnectionState(connection);
        return;
      }
      if ((connection as AnyApi)?.message)
        setRemoteConnectionIssue(
          (connection as AnyApi).message,
          (connection as AnyApi).hint,
          (connection as AnyApi).reconnectAt,
        );
    });
    // A request the server refused while the connection is fine: same banner, same hint, but none of
    // the disconnect handling above — the revision baseline and the socket are still good.
    //
    // Inside the native app that banner is not rendered (WorkspaceHero hides it: the app has its own
    // connection status), so a refused action whose caller shows no toast of its own would end in
    // silence. There the refusal is a short toast instead — not the dock, which a caller's own error
    // toast already feeds, and once per message per window so a background route that keeps being
    // refused cannot flood the screen. The desktop logs every refused request in strideterm.log
    // (remote-server.ts, `remote API request failed`); this page cannot write there itself.
    const REFUSAL_TOAST_WINDOW_MS = 10_000;
    const refusalToastAt = new Map<string, number>();
    api.onRequestIssue?.((issue) => {
      if (!issue.message) return;
      setRemoteConnectionIssue(issue.message, issue.hint);
      if (typeof (window as AnyApi).StridetermHost?.postMessage !== "function") return;
      const now = Date.now();
      if (now - (refusalToastAt.get(issue.message) ?? -Infinity) < REFUSAL_TOAST_WINDOW_MS) return;
      refusalToastAt.set(issue.message, now);
      useNotificationStore().pushEphemeralToast({
        title: issue.message,
        body: issue.hint,
        kind: "error",
        durationMs: 6_000,
      });
    });

    // Mobile (plan §10.5/§10.3 "mobile:* runtime events pouze pro renderer
    // status/pairing UI"). Absent entirely on the remote transport (Electron-
    // only), hence the optional chaining.
    api.onMobilePairingProgress?.((progress) => {
      const claim = progress as AnyApi;
      // `claimed` IS NOT AN OUTCOME — it is "a phone scanned it and the desktop is working on it",
      // and it arrives BEFORE the key proof is verified and the record written. The QR must stay up
      // for it: the renderer covers it with a spinner, and clearing the invitation here would leave
      // an empty box to cover. Every other status does consume the invitation.
      if (claim?.status === "claimed") {
        mobilePairingClaimInFlight.value = true;
        return;
      }
      mobilePairingInvitation.value = null;
      mobilePairingClaimInFlight.value = false;
      if (claim?.status === "awaiting-approval") {
        // The short authentication string the backend never saw. MobileManager derives it from
        // both public keys, both device ids, the pair and the invitation; the phone derives the
        // same value from the same transcript and shows it (review 2 §P0.4). The renderer is NOT
        // handed it (review 3 §3.6): the user types what the phone shows and the backend compares,
        // so a code displayed beside an approve button cannot turn the comparison into a click.
        // `sasReady` is false when either key was unusable: there is then nothing to type a code
        // against, and the prompt is not raised.
        //
        // The status changed from `claimed` to `awaiting-approval` because what happens next changed
        // (review 3 §P0.1). A claim used to BE the pairing, and this code was advisory. Now the device
        // is inert until the user types the phone's code or chooses "Mismatch" in Remote Access → Mobile.
        mobilePairingSas.value =
          claim.sasReady === true ? { deviceId: claim.deviceId, label: claim.label, state: "awaiting-approval" } : null;
        // Picks up the newly-claimed device without waiting on a broadcast:
        // mobile-device-store.ts's mutateDevices (via the pairing claim path)
        // does not itself call broadcastState().
        void refreshMobileDevices();
      } else if (claim?.status === "active" || claim?.status === "rejected") {
        // The decision has been made — the prompt must go, or a user who approved would be asked again
        // and a user who rejected would still be looking at a code for a device that no longer exists.
        mobilePairingSas.value = null;
        void refreshMobileDevices();
      }
    });
    api.onMobileDeviceRevoked?.(() => {
      void refreshMobileDevices();
    });
    api.onMobileStatus?.((status) => {
      // The live "which phones are connected" list — a different signal from push-quota/health, so it
      // neither needs nor should trigger a connection-health round trip.
      if (Array.isArray((status as AnyApi)?.connectedDevices)) {
        setMobileConnectedDevices((status as AnyApi).connectedDevices);
        return;
      }
      void refreshMobileConnectionHealth();
      // Plan §7: "Desktop jednou denně ukáže souhrn Mobile push limit
      // reached" — a one-time-per-UTC-day summary toast, never a per-event
      // alert (the mobile-manager.ts side already guarantees the "once" part;
      // this just surfaces the single event it emits).
      if ((status as AnyApi)?.pushLimitReached) {
        import("./notifications.js")
          .then(({ useNotificationStore }) => {
            useNotificationStore().pushPersistentToast({
              title: "Mobile push limit reached",
              body: "Today's mobile push quota is used up. Alerts still appear on the desktop, but won't be pushed to your phone until the quota resets.",
              kind: "warning",
            });
          })
          .catch(() => {});
      }
    });

    // A renderer that loads while a phone is already connected would otherwise show nothing until the
    // next change. No-op on a transport without the getter (remote client).
    void refreshMobileRelayStatus().catch(() => {});
    // The manager may have emitted its initial status before this renderer subscribed. Seed the
    // authorization health once so the sidebar can surface a denied mobile connection immediately.
    void refreshMobileConnectionHealth().catch(() => {});

    window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const error = event.reason as AnyApi;
      if (!error?.isRemoteTransport) return;
      if (error.message) setRemoteConnectionIssue(error.message, error.hint);
      event.preventDefault();
    });

    api
      .getState()
      .then((nextPayload) => {
        const p = nextPayload as AnyApi;
        const pendingWsId = pendingWorkspaceActivationId.value;
        const incomingWsId = getWindowWorkspaceIdFromPayload(p as StatePayload);
        const isBootstrap = Boolean(p?.meta?.bootstrap);

        if (pendingWsId && incomingWsId && incomingWsId !== pendingWsId) return;
        if (pendingWsId && incomingWsId === pendingWsId && !isBootstrap) {
          pendingWorkspaceActivationId.value = "";
        }

        bootstrapError.value = "";
        clearRemoteConnectionIssue();

        if (pendingViewActivationId.value) {
          const nextWorkspace = p?.workspace;
          const nextTabs = nextWorkspace
            ? getWorkspaceTabs({
                workspace: nextWorkspace,
                payload: p as StatePayload,
                hiddenViewIds: hiddenViewIds.value,
                isContainerRunning,
              })
            : [];
          if ((nextTabs as AnyApi[]).some((tab: AnyApi) => tab.id === pendingViewActivationId.value)) {
            activeViewId.value = pendingViewActivationId.value;
            activeSessionId.value = pendingViewActivationId.value;
            if (!isBootstrap) pendingViewActivationId.value = "";
          }
        }

        // Apply the bootstrap snapshot only if a WS frame hasn't already applied
        // newer state (records the baseline revision for the handoff gate).
        if (acceptCoreRevision(p)) {
          payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(p as StatePayload) as AnyApi) as StatePayload;
          // Seed cache with the initial workspace state on bootstrap
          _cacheCurrentWorkspace();
          // Reconnect sweep: catches removals this renderer was disconnected for.
          reconcileNotificationHistory(p as StatePayload);
        }
        // Show recovery dialog if there are crash-recovery candidates.
        // The dialog is the only resume path — silent auto-resume was unreliable.
        const candidates: RecoveryCandidate[] = (p?.meta?.recoveryCandidates as RecoveryCandidate[]) ?? [];
        if (candidates.length > 0) {
          recoveryCandidates.value = candidates;
          dialogActions.openDialog("TaskRecoveryDialog", { onClose: () => dialogActions.closeDialog() });
        }
      })
      .catch((error: AnyApi) => {
        if (peerSession.value) {
          void peerSession.value.onBootstrapFailure(error);
          return;
        }
        // The STATUS, not the text. This used to sniff for "401" inside the message, which stopped
        // being true the moment the transport started mapping 401 to a sentence of its own — the
        // branch had quietly become unreachable, and a token problem fell through to whatever the
        // raw message happened to be. `createRemoteIssue` already produces both halves; read them.
        const message =
          error?.statusCode === 401
            ? "Remote token is missing or invalid. Use the token from the desktop strIDEterm state file."
            : error?.message || "Unknown startup error.";
        bootstrapError.value = message;
      });
  }

  // --- Review Git operations: start at once, learn the outcome by event / payload ---
  const reviewGit = createReviewGitOperations({
    payload,
    myActiveProfileId,
    getApi,
    confirmInApp: workspaceActions.confirmInApp,
  });

  const reviewPrActionApprovals = createReviewPrActionApprovals({
    payload,
    myActiveProfileId,
    getApi,
    getGitHubPrDetail: (prKey) => providerPrDetail("github", prKey),
  });
  const {
    pendingProposals: reviewPrActionProposals,
    approve: approveReviewPrAction,
    canSaveCheckpoint: canSaveReviewPrActionCheckpoint,
    reject: rejectReviewPrAction,
    isBusy: isReviewPrActionBusy,
  } = reviewPrActionApprovals;

  // --- Domain API actions (azure, review, docker, remote, profile) ---
  const apiActions = createApiActions({
    payload,
    activeViewId,
    activeSessionId,
    splitGroup,
    remoteAccessMode,
    selectedLanUrl,
    getApi,
    adoptPayload,
    withSuppressedBroadcast,
    confirmInApp: workspaceActions.confirmInApp,
    resolveViewerProfileId,
    reviewGit,
  });

  /** Fetch a process-metrics snapshot. Returns null on transports that don't
   *  support it (remote), so callers can no-op gracefully. */
  async function getPerformanceSnapshot(): Promise<PerformanceSnapshot | null> {
    const api = getApi() as CallableTransport;
    if (typeof api?.getPerformanceSnapshot !== "function") return null;
    return api.getPerformanceSnapshot();
  }

  /** Trigger a renderer CPU-profile capture (Ctrl+Shift+F12 equivalent). */
  async function captureRendererCpuProfile(): Promise<CpuProfileCaptureResult | null> {
    const api = getApi() as CallableTransport;
    if (typeof api?.captureRendererCpuProfile !== "function") return null;
    return api.captureRendererCpuProfile();
  }

  /** Reveal a captured .cpuprofile in the OS file manager. */
  async function revealCpuProfile(filePath: string): Promise<RevealResult | null> {
    const api = getApi() as CallableTransport;
    if (typeof api?.revealCpuProfile !== "function") return null;
    return api.revealCpuProfile(filePath);
  }

  /**
   * Resolve a recovery batch and report its per-workspace outcomes; the
   * payload half of the backend's result is applied by the transport.
   *
   * Nothing here trusts the response's shape. The previous version read
   * `outcomes[id] !== "failed"` and `ok: result?.ok !== false`, so a missing,
   * malformed or absent response meant "everything succeeded" AND dropped
   * every candidate from the local list — the exact false success the backend
   * side of V4 was written to remove (V5 review, §"P2 — recovery kontrakt
   * končí před transportní hranicí"). A candidate is now dropped only for an
   * outcome that EXPLICITLY says it is settled; anything else keeps it, and
   * the ids that came back unanswered are named so the dialog can report a
   * protocol failure instead of closing on a lie.
   */
  async function resolveTaskRecovery(
    decisions: Record<string, "continue" | "fresh" | "skip">,
  ): Promise<RecoveryDecisionReport> {
    const api = getApi();
    const response = (await api.resolveTaskRecovery?.({ decisions })) as Partial<RecoveryResult> | undefined;
    const raw = (response?.outcomes || {}) as Record<string, unknown>;
    const requested = Object.keys(decisions);

    // Keep only values that are actually part of the contract — an unknown
    // string is as unusable as a missing key and must not settle anything.
    const outcomes: Record<string, RecoveryOutcome> = {};
    for (const id of requested) {
      const value = raw[id];
      if (typeof value === "string" && (RECOVERY_OUTCOMES as readonly string[]).includes(value)) {
        outcomes[id] = value as RecoveryOutcome;
      }
    }
    const unanswered = requested.filter((id) => !outcomes[id]);

    // Drop the SETTLED candidates from the local list. The dialog uses this
    // both to decide when to close (list empty) and to know which candidate to
    // show next in sequential mode. A `failed` one stays so a recovery that did
    // not actually happen keeps its entry to retry or skip (V4 review, §"P1 —
    // task recovery hlásí úspěch", oprava 4); a `stale` one is dropped, because
    // another window already settled it.
    const settled = new Set(
      Object.entries(outcomes)
        .filter(([, outcome]) => SETTLED_RECOVERY_OUTCOMES.includes(outcome))
        .map(([id]) => id),
    );
    recoveryCandidates.value = recoveryCandidates.value.filter((c) => !settled.has(c.workspaceId));

    return {
      ok: response?.ok === true && unanswered.length === 0,
      outcomes,
      unanswered,
    };
  }

  /**
   * Switch the active profile's sidebar workspace list between "tree" (the
   * canonical tree alone) and "recent" (the same tree with the recently-worked
   * shortcuts above it). Saves a copy of the CURRENT profile with the new mode and
   * adopts the authoritative payload the runtime returns — on failure
   * nothing is mutated locally, so the previous mode simply stays in place
   * and the caller's error toast is the only visible effect.
   */
  async function saveSidebarWorkspaceViewMode(mode: "tree" | "recent"): Promise<void> {
    const profile = activeProfile.value as AnyApi;
    if (!profile?.id) return;
    if (isMobileSession()) {
      // A mobile session is denied `/api/profile/*`, so here the view mode is a
      // per-device display preference kept in this WebView's own storage.
      localSidebarViewModes.value = { ...localSidebarViewModes.value, [profile.id]: mode };
      try {
        window.localStorage.setItem(sidebarViewModeStorageKey(profile.id), mode);
      } catch {
        /* Storage unavailable: the in-memory override still applies for this load. */
      }
      return;
    }
    await apiActions.saveProfile({ ...profile, sidebarWorkspaceViewMode: mode });
  }

  // --- Mobile (plan §10.5) ---
  // `mobileEnabled` is derived from the normal state broadcast (every
  // settings mutation that changes it — including setMobileEnabled below —
  // calls broadcastState()). `mobileDevices` is a dedicated ref refreshed
  // explicitly (listMobileDevices()) instead: a device claiming pairing goes
  // through mobile-device-store.ts's mutateDevices WITHOUT a broadcastState()
  // call (see mobile-manager.ts/mobile-pairing.ts), so deriving devices from
  // `payload` alone would miss a freshly-paired device until some unrelated
  // broadcast happened to fire. Every action below goes through the injected
  // Transport (getApi()) — never window.electron directly — and is absent
  // over the remote transport (Electron-only, plan §10.5), so each throws a
  // clear error rather than silently no-op'ing when called there.
  const mobileEnabled = computed<boolean>(
    () => !!(payload.value as AnyApi)?.appState?.settings?.integrations?.mobile?.enabled,
  );
  /**
   * The managed relay's own flag, read from the same state broadcast as `mobileEnabled`.
   *
   * Two flags, not one: the relay is an outbound connector to a hosted origin, and turning the mobile
   * integration on must not start one by itself (relay plan §10). The UI shows it as a nested choice
   * for exactly that reason.
   */
  const mobileRelayEnabled = computed<boolean>(
    () => !!(payload.value as AnyApi)?.appState?.settings?.integrations?.mobile?.relay?.enabled,
  );
  /**
   * Whether a relay session requires end-to-end encryption from the phone. True unless the state
   * explicitly says false — a payload that predates the field reads as the safe answer.
   */
  const mobileRelayRequireE2e = computed<boolean>(
    () => (payload.value as AnyApi)?.appState?.settings?.integrations?.mobile?.relay?.requireE2e !== false,
  );
  /** Relay state/counters/origin, refreshed explicitly — runtime-only, never part of the payload. */
  const mobileRelayStatus = ref<AnyApi | null>(null);
  /** Phones holding a live session right now (desktop only; empty on the remote client). */
  const mobileConnectedDevices = ref<MobileConnectedDevice[]>([]);
  function setMobileConnectedDevices(list: unknown): void {
    const parsed = mobileConnectedDeviceSchema.array().safeParse(list);
    mobileConnectedDevices.value = parsed.success ? parsed.data : [];
  }
  const mobileDevices = ref<AnyApi[]>([]);
  const mobilePairingInvitation = ref<AnyApi | null>(null);
  /**
   * The just-claimed device whose pairing code the user has yet to type, until they dismiss it.
   *
   * Kept in the store rather than in MobileConnectionPanel.vue because the event that carries it
   * (`mobile:pairing-progress`) arrives on the transport, not on any component, and a claim can
   * land while the tab is being re-mounted. `{ deviceId, label, state }` or null — never the code
   * itself (review 3 §3.6).
   */
  const mobilePairingSas = ref<AnyApi | null>(null);
  /**
   * A phone has scanned the code and this desktop is verifying it.
   *
   * The window between the scan and the SAS appearing is real work — the key proof is recomputed,
   * the grants are checked against what the human ticked, the record is written — and the screen
   * showed an unchanged QR for all of it. A user who had just scanned could not tell that from a
   * scan that had done nothing, so they scanned again.
   */
  const mobilePairingClaimInFlight = ref(false);
  const mobileConnectionHealth = ref<AnyApi | null>(null);
  const mobileQuota = ref<AnyApi | null>(null);
  const mobileAuditLog = ref<{ entries: AnyApi[]; total: number }>({ entries: [], total: 0 });

  async function refreshMobileDevices(): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.listMobileDevices !== "function") return;
    const devices = await api.listMobileDevices();
    mobileDevices.value = Array.isArray(devices) ? devices : [];
  }

  async function createMobilePairingInvitation(
    options: TransportPayload<"createMobilePairingInvitation">,
  ): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.createMobilePairingInvitation !== "function") {
      throw new Error("Mobile pairing is only available in the desktop app.");
    }
    // A new pairing invalidates the previous claim's code — leaving it up would put two codes on
    // screen with nothing saying which pairing each belongs to.
    mobilePairingSas.value = null;
    mobilePairingClaimInFlight.value = false;
    mobilePairingInvitation.value = await api.createMobilePairingInvitation(options);
  }

  async function cancelMobilePairingInvitation(): Promise<void> {
    const api = getApi() as CallableTransport;
    mobilePairingInvitation.value = null;
    mobilePairingClaimInFlight.value = false;
    await api?.cancelMobilePairingInvitation?.();
  }

  /** The user has finished comparing the code against the phone. */
  function dismissMobilePairingSas(): void {
    mobilePairingSas.value = null;
  }

  async function renameMobileDevice(deviceId: string, label: string): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.renameMobileDevice !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    await api.renameMobileDevice({ deviceId, label });
    await refreshMobileDevices();
  }

  async function revokeMobileDevice(deviceId: string): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.revokeMobileDevice !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    await api.revokeMobileDevice(deviceId);
    await refreshMobileDevices();
  }

  /**
   * Removes an already-revoked device from the list. Returns the refusal rather than throwing it,
   * because the two reasons the backend says no are both things to show next to the row.
   */
  async function forgetMobileDevice(deviceId: string): Promise<{ ok: boolean; reason?: string }> {
    const api = getApi() as CallableTransport;
    if (typeof api?.forgetMobileDevice !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    const result = (await api.forgetMobileDevice(deviceId)) as { ok?: boolean; reason?: string } | null;
    await refreshMobileDevices();
    return { ok: result?.ok === true, ...(result?.reason ? { reason: result.reason } : {}) };
  }

  /**
   * "Activate" with the code the user typed from the phone: the one action that makes a paired phone
   * usable (review 3 §P0.1, §3.6). The backend compares `sas` with its own derivation.
   *
   * Returns the backend's outcome rather than swallowing it, because a failure here is meaningful and
   * must not look like success: the cloud can refuse the activation (a record it still considers merely
   * claimed cannot be activated by anyone) or be unreachable, and in both cases the device stays inert
   * and the user needs to be told.
   */
  async function approveMobileDevice(deviceId: string, sas: string): Promise<{ ok: boolean; reason?: string }> {
    const api = getApi() as CallableTransport;
    if (typeof api?.approveMobileDevice !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    const result = (await api.approveMobileDevice(deviceId, sas)) as { ok?: boolean; reason?: string } | null;
    // The prompt is cleared only on SUCCESS. A failed activation (a mistyped code included) leaves the
    // device inert, so the user still has a decision to make — retry, or reject — and taking the prompt
    // off the screen would leave them with a phone that looks paired and does nothing.
    if (result?.ok === true) mobilePairingSas.value = null;
    await refreshMobileDevices();
    return { ok: result?.ok === true, reason: result?.reason };
  }

  /** "Mismatch — revoke", or the dialog being dismissed. Revokes locally and in the cloud. */
  async function rejectMobileDevice(
    deviceId: string,
    reason: TransportPayload<"rejectMobileDevice">["reason"],
  ): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.rejectMobileDevice !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    await api.rejectMobileDevice({ deviceId, reason });
    mobilePairingSas.value = null;
    await refreshMobileDevices();
  }

  /**
   * Re-reads the devices waiting for a human decision, each with whether a pairing code exists to type.
   *
   * Called when Remote Access → Mobile opens, so a desktop that restarted between "the code appeared" and "the
   * user pressed something" shows the prompt again instead of leaving a device stuck in a state only a
   * TTL sweep can resolve (review 3 §P0.1's restart case).
   */
  async function refreshMobileDevicesAwaitingApproval(deviceId?: string): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.listMobileDevicesAwaitingApproval !== "function") return;
    const pending = (await api.listMobileDevicesAwaitingApproval()) as Array<{
      deviceId: string;
      label: string;
      sasReady: boolean;
      state: string;
    }> | null;
    const first = (pending || []).find((entry) => entry.sasReady && (!deviceId || entry.deviceId === deviceId));
    mobilePairingSas.value = first ? { deviceId: first.deviceId, label: first.label, state: first.state } : null;
  }

  async function updateMobileDeviceAllowlist(
    deviceId: string,
    update: Omit<TransportPayload<"updateMobileDeviceAllowlist">, "deviceId">,
  ): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.updateMobileDeviceAllowlist !== "function") {
      throw new Error("Managing mobile devices is only available in the desktop app.");
    }
    await api.updateMobileDeviceAllowlist({ deviceId, ...update });
    await refreshMobileDevices();
  }

  async function setMobileDeviceRemoteUiPaused(deviceId: string, paused: boolean): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.setMobileDeviceRemoteUiPaused !== "function") {
      throw new Error("Pausing a phone's remote UI is only available in the desktop app.");
    }
    const result = await api.setMobileDeviceRemoteUiPaused({ deviceId, paused });
    if (result) {
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(result as StatePayload) as AnyApi) as StatePayload;
      _cacheCurrentWorkspace();
    }
    await refreshMobileDevices();
  }

  async function setMobileEnabled(enabled: boolean): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.setMobileEnabled !== "function") {
      throw new Error("The Mobile feature can only be toggled from the desktop app.");
    }
    const result = await api.setMobileEnabled(enabled);
    if (result) {
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(result as StatePayload) as AnyApi) as StatePayload;
      _cacheCurrentWorkspace();
    }
  }

  /** Turns the managed relay on or off. Desktop-only, like every other mobile action here. */
  async function setMobileRelayEnabled(enabled: boolean): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.setMobileRelayEnabled !== "function") {
      throw new Error("The managed relay can only be toggled from the desktop app.");
    }
    const result = await api.setMobileRelayEnabled(enabled);
    if (result) {
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(result as StatePayload) as AnyApi) as StatePayload;
      _cacheCurrentWorkspace();
    }
    await refreshMobileRelayStatus();
  }

  /** Whether a relay session requires end-to-end encryption from the phone. Desktop-only. */
  async function setMobileRelayRequireE2e(requireE2e: boolean): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.setMobileRelayRequireE2e !== "function") {
      throw new Error("The relay's end-to-end requirement can only be changed from the desktop app.");
    }
    const result = await api.setMobileRelayRequireE2e(requireE2e);
    if (result) {
      payload.value = maybeApplyMockFromUrl(scopePayloadToWindow(result as StatePayload) as AnyApi) as StatePayload;
      _cacheCurrentWorkspace();
    }
  }

  /** Reads the relay's own state so the UI can say whether it actually connected. */
  async function refreshMobileRelayStatus(): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.getMobileRelayStatus !== "function") return;
    const status = ((await api.getMobileRelayStatus()) ?? null) as AnyApi;
    mobileRelayStatus.value = status;
    if (Array.isArray(status?.connectedDevices)) setMobileConnectedDevices(status.connectedDevices);
  }

  async function refreshMobileConnectionHealth(): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.refreshMobileConnectionHealth !== "function") return;
    const result = (await api.refreshMobileConnectionHealth()) as AnyApi;
    mobileConnectionHealth.value = result?.health ?? null;
    mobileQuota.value = result?.quota ?? null;
  }

  async function sendMobileTestPush(deviceId: string): Promise<{ ok: boolean; reason?: string }> {
    const api = getApi() as CallableTransport;
    if (typeof api?.sendMobileTestPush !== "function") {
      throw new Error("Sending a test push is only available in the desktop app.");
    }
    return (await api.sendMobileTestPush(deviceId)) as { ok: boolean; reason?: string };
  }

  async function queryMobileAuditLog(filters: Record<string, unknown> = {}): Promise<void> {
    const api = getApi() as CallableTransport;
    if (typeof api?.queryMobileAuditLog !== "function") return;
    const result = (await api.queryMobileAuditLog(filters)) as AnyApi;
    mobileAuditLog.value = {
      entries: Array.isArray(result?.entries) ? result.entries : [],
      total: Number(result?.total) || 0,
    };
  }

  return {
    reviewPrActionProposals,
    approveReviewPrAction,
    canSaveReviewPrActionCheckpoint,
    rejectReviewPrAction,
    isReviewPrActionBusy,
    // State
    payload,
    activeViewId,
    activeSessionId,
    hostedTerminal,
    hostedTerminalReveal,
    splitGroup,
    hiddenViewIds,
    sidebarCollapsed,
    overlay,
    overlayProps,
    bootstrapError,
    remoteConnectionIssue,
    remoteConnectionHint,
    remoteReconnectAt,
    peerFailure,
    peerProfilePending,
    reconnectPeerHost: () => peerSession.value?.reconnect() ?? Promise.resolve(),
    remoteAccessMode,
    selectedLanUrl,
    contextMenu,
    layoutPickerAnchor,
    layoutPickerMode,
    starFilterActive,
    workspaceSearchQuery,
    pendingWorkspaceActivationId,
    pendingViewActivationId,
    jiraBoardChooserRequest,
    requestJiraBoardChooser,
    clearJiraBoardChooserRequest,
    jiraIssueOpenRequest,
    requestJiraIssueOpen,
    clearJiraIssueOpenRequest,
    jiraSearchRequest,
    requestJiraSearch,
    clearJiraSearchRequest,
    suppressBroadcast,
    recoveryCandidates,
    inboxConnectionFocus,
    requestInboxConnectionFocus,
    inboxPullRequestFocus,
    requestInboxPullRequestFocus,
    reviewCommentFocus,
    requestReviewCommentFocus,
    clearReviewCommentFocus,
    // Per-window identity
    myWindowId,
    myWindowSlot,
    myActiveWorkspaceId,
    myActiveProfileId,
    isRemoteTransport,
    supportsPerformanceMetrics,
    isMobileSession,
    // Computed
    activeWorkspace,
    filteredWorkspaces,
    activeProfile,
    attentionSummary,
    otherProfileAttentionCount,
    workspaceTabs,
    visibleTabs,
    renderedSplitGroup,
    workspaceGrid,
    isGridVisible,
    gridCellWorkspaces,
    focusedGridCellIndex,
    // Core actions
    init,
    handleBroadcastPayload,
    adoptPayload,
    withSuppressedBroadcast,
    activateWorkspace,
    activateView,
    setRemoteConnectionIssue,
    clearRemoteConnectionIssue,
    getApi,
    resolveTaskRecovery,
    getPerformanceSnapshot,
    captureRendererCpuProfile,
    revealCpuProfile,
    saveSidebarWorkspaceViewMode,
    sidebarWorkspaceViewMode,
    // Mobile state + actions (plan §10.5)
    mobileEnabled,
    mobileDevices,
    mobilePairingInvitation,
    mobilePairingClaimInFlight,
    mobilePairingSas,
    mobileConnectionHealth,
    mobileQuota,
    mobileAuditLog,
    refreshMobileDevices,
    createMobilePairingInvitation,
    cancelMobilePairingInvitation,
    dismissMobilePairingSas,
    renameMobileDevice,
    revokeMobileDevice,
    forgetMobileDevice,
    approveMobileDevice,
    rejectMobileDevice,
    refreshMobileDevicesAwaitingApproval,
    updateMobileDeviceAllowlist,
    setMobileDeviceRemoteUiPaused,
    setMobileEnabled,
    mobileRelayEnabled,
    mobileRelayRequireE2e,
    mobileRelayStatus,
    mobileConnectedDevices,
    setMobileRelayEnabled,
    setMobileRelayRequireE2e,
    refreshMobileRelayStatus,
    refreshMobileConnectionHealth,
    sendMobileTestPush,
    queryMobileAuditLog,
    // Grid actions
    enableWorkspaceGrid,
    disableWorkspaceGrid,
    setGridLayout,
    setGridCell,
    swapGridCells,
    activateWorkspaceInGrid,
    // Delegated dialog actions
    ...dialogActions,
    // Delegated workspace actions
    ...workspaceActions,
    // Delegated API actions (azure, review, docker, remote, profile)
    ...apiActions,
    // Selectors
    getGitSnapshot,
    getActiveGitSnapshot,
    getGitWorkspaceEntry,
    getGitSummary,
    isGitActivationRefreshing,
    dockerCounts,
    dockerState,
    providerState,
    providerInbox,
    providerPrDetail,
    reviewBridgePr,
    reviewAgentPrompts,
    getWorkspaceAttentionForId,
    getTabAttentionForView,
    getPanelByViewId,
    // Companion Primary relocation
    getCompanionPrimaryBinding,
    getCompanionPrimaryHost,
    resolveSessionIdForView,
  };
});
