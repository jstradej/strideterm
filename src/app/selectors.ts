import type {
  StatePayload,
  TerminalProgramStatus,
  WorkspaceState,
  PanelState,
  WorkspaceGridState,
} from "../../electron/shared/types/state.js";
import type { JiraWorkspaceViewsState } from "../../electron/shared/types/jira-workspace-views.js";
import {
  companionPrimaryHostedPanelIds,
  findCompanionPrimaryHost,
  isCompanionPrimaryViewId,
  resolveCompanionPrimaryBinding,
  type CompanionPrimaryTaskRunner,
  type CompanionPrimaryWorkspaceLike,
} from "../../electron/shared/companion-primary.js";
import { TASK_ACTIVE_STATES, sessionIdFor } from "../../electron/shared/task-states.js";
import { isInputBlockingKind } from "../../electron/shared/attention-kinds.js";
import { isSandboxedPanel } from "../../electron/shared/sandbox-eligibility.js";
import { ancestorIdentities, buildWorkspaceTree, type WorkspaceAncestorIdentity } from "./workspace-tree.js";
import { jiraViewTabId } from "./jira-view-tabs.js";
import {
  providerFromViewId,
  providerFromWorkspaceKind,
  requireReviewProvider,
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewProviderId,
  type ReviewWorkspaceKind,
} from "../../electron/shared/review-providers.js";
import { joinTabTitle, type TabTitleParts } from "../../electron/shared/agent-topic.js";
import { tabAgent } from "./tab-templates.js";

// ---------------------------------------------------------------------------
// Local structural types used by selectors
// ---------------------------------------------------------------------------

interface SessionLike {
  sessionId: string;
  panelId: string;
  title: string;
  status: string;
  activity?: string;
  programStatus?: TerminalProgramStatus;
  alertKind?: string | null;
  lastExitCode?: number | null;
}

interface WorkspaceContainer {
  workspace?: WorkspaceState;
  project?: WorkspaceState;
  sessions: SessionLike[];
}

interface AttentionAlert {
  sessionId?: string;
  panelId?: string;
  kind?: string;
  at?: string;
  [key: string]: unknown;
}

interface AttentionEntry {
  alerts?: AttentionAlert[];
}

interface SplitGroup {
  viewIds: string[];
  [key: string]: unknown;
}

export type TabIsolation = "isolated" | "restart to isolate";

export interface WorkspaceTab {
  /** Presentation view id — where the tab lives in the UI. */
  id: string;
  type: string;
  title: string;
  /** Set when `title` carries the agent's topic: the two halves, drawn apart. Never save `title` back. */
  titleParts?: TabTitleParts;
  agentProvider?: string;
  agentIcon?: string;
  status: string;
  tone: string;
  /** Terminal tab only: the PTY exists (as opposed to a tab nobody started). */
  processRunning?: boolean;
  /** An active command or agent turn. An open shell and a completed turn are both inactive. */
  busy?: boolean;
  isolation?: TabIsolation;
  persistent?: boolean;
  closable?: boolean;
  /** Opaque SQLite-backed view id for native Jira tabs. */
  jiraViewId?: string;
  isolatedBrowserSession?: boolean;
  url?: string;
  /**
   * Real PTY target. Equal to `id` for every ordinary terminal tab; only the
   * relocated Companion Primary sets it to something else. ALWAYS resolve
   * terminal operations through tabSessionId(), never through `id`.
   */
  sessionId?: string;
  /** Workspace that owns the session (attention bucket, panel, layout). */
  ownerWorkspaceId?: string;
  /** True when this workspace only HOSTS the tab — no close/edit/drag/attach. */
  borrowed?: boolean;
  /** Overrides the tab-strip hover text when set. */
  tooltip?: string;
  /** Content not known yet (Git tab before the first inspect) — rendered with a spinner. */
  loading?: boolean;
  /** Cached Git data shown while the checkout is re-inspected — spinner beside the status. */
  revalidating?: boolean;
}

/**
 * The one place that turns a tab into a PTY target. Terminal rendering, input,
 * resize, find, export, clear, attention and remote subscriptions all go
 * through this — `tab.id` is a location, not a session.
 */
/**
 * Which workspace a terminal write should be credited to — the workspace whose
 * UI the user is actually typing in.
 *
 * Usually the workspace that owns the panel. An ATTACHED task (Companion loop)
 * presents its Primary tab INSIDE the task workspace while the physical
 * session id still names the source workspace, so typing there is work done in
 * the task workspace, not in the source one. The backend re-validates whatever
 * this returns before stamping (`resolveWorkOriginWorkspaceId`), so this is a
 * hint, never an authority.
 */
export function resolveInputOriginWorkspaceId(
  workspaces: readonly CompanionPrimaryWorkspaceLike[] | null | undefined,
  taskRunner: CompanionPrimaryTaskRunner,
  sessionId: string,
): string {
  const separator = String(sessionId || "").indexOf(":");
  if (separator <= 0) return "";
  const sourceWorkspaceId = sessionId.slice(0, separator);
  const sourcePanelId = sessionId.slice(separator + 1);
  const host = findCompanionPrimaryHost(workspaces, taskRunner, sourceWorkspaceId, sourcePanelId);
  return host?.taskWorkspaceId || sourceWorkspaceId;
}

/** The SSH tab a terminal session belongs to, within one profile; null for any other terminal. */
export function resolveSshPasteTarget(
  workspaces: readonly WorkspaceState[] | null | undefined,
  profileId: string,
  sessionId: string,
): { workspaceId: string; panelId: string } | null {
  const separator = String(sessionId || "").indexOf(":");
  if (separator <= 0) return null;
  const workspaceId = sessionId.slice(0, separator);
  const panelId = sessionId.slice(separator + 1);
  const workspace = workspaces?.find((item) => item.id === workspaceId);
  if (!workspace || (workspace.profileId || "default") !== profileId) return null;
  const panel = workspace.panels?.find((item) => item.id === panelId);
  return panel?.launch?.kind === "ssh" ? { workspaceId, panelId } : null;
}

export function tabSessionId(tab: { id: string; sessionId?: string } | null | undefined): string {
  return tab ? tab.sessionId || tab.id : "";
}

export interface TerminalTextSelectionTarget {
  /** The exact session the snapshot must be taken from. */
  sessionId: string;
  /** Workspace that owns the session — the panel closes when it moves out of
   *  the viewer's profile or disappears entirely. */
  workspaceId: string;
  panelId: string;
  /** Header label for the panel: "<workspace> — <tab>". */
  title: string;
}

/**
 * Validate a "Select text" request against the state the viewer can actually
 * see, and produce the panel's header label.
 *
 * The caller hands in the EXACT session id of the source pane (a borrowed
 * Companion Primary writes to another workspace's session, so deriving one
 * from the active tab would open the wrong terminal). What this adds is the
 * profile check: a snapshot is terminal output, and output belonging to a
 * workspace outside the viewer's profile must not be rendered into a panel
 * just because the session id was still reachable. A workspace that isn't in
 * the payload at all fails the same way — membership has to be provable, not
 * assumed. Returns null when the request can't be honoured.
 */
export function resolveTerminalTextSelectionTarget(
  workspaces: readonly WorkspaceState[] | null | undefined,
  activeProfileId: string | null | undefined,
  sessionId: string,
): TerminalTextSelectionTarget | null {
  const separator = String(sessionId || "").indexOf(":");
  if (separator <= 0) return null;
  const workspaceId = sessionId.slice(0, separator);
  const panelId = sessionId.slice(separator + 1);
  if (!panelId) return null;
  const workspace = (workspaces || []).find((ws) => ws?.id === workspaceId);
  if (!workspace) return null;
  if ((workspace.profileId || "default") !== (activeProfileId || "default")) return null;
  const panel = (workspace.panels || []).find((p: PanelState) => p?.id === panelId);
  if (!panel) return null;
  const tabTitle = panel.title || panel.command || "Terminal";
  return {
    sessionId,
    workspaceId,
    panelId,
    title: workspace.name ? `${workspace.name} — ${tabTitle}` : tabTitle,
  };
}

// ---------------------------------------------------------------------------

export function summarizeAttention(
  payload: StatePayload | null | undefined,
  profileId?: string | null,
): {
  count: number;
  waitingCount: number;
} {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byWorkspace = (payload?.attention as any)?.byWorkspace as Record<string, AttentionEntry> | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byProject = (payload?.attention as any)?.byProject as Record<string, AttentionEntry> | undefined;
  const buckets = (byWorkspace || byProject || {}) as Record<string, AttentionEntry>;

  // When a profileId is supplied, restrict the count to workspaces in that
  // profile. Without this filter the in-app title/badge in a multi-profile
  // setup includes alerts from profiles the window can't see — the user in
  // profile B sees "(5)" but only 3 are theirs.
  let visibleEntries: AttentionEntry[];
  if (profileId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workspaces = (payload?.appState?.workspaces as any[] | undefined) || [];
    const idsInProfile = new Set(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      workspaces.filter((ws: any) => (ws.profileId || "default") === profileId).map((ws: any) => ws.id),
    );
    visibleEntries = Object.entries(buckets)
      .filter(([wsId]) => idsInProfile.has(wsId))
      .map(([, entry]) => entry);
  } else {
    visibleEntries = Object.values(buckets);
  }

  const alerts = visibleEntries
    .flatMap((entry) => entry?.alerts || [])
    .sort((left, right) => new Date(right.at ?? "").getTime() - new Date(left.at ?? "").getTime());
  return {
    count: alerts.length,
    waitingCount: alerts.filter((alert) => isInputBlockingKind(alert.kind)).length,
  };
}

// The workspace descriptor can be cached or synthetic (another window, mobile, Sessions).
// Older desktops expose running local terminals through the isolation map only.
function processStatus(payload: StatePayload | null | undefined, id: string, fallback: string): string {
  const live = payload?.attention?.processStatus;
  if (live) return live[id] ?? "idle";
  return typeof payload?.attention?.isolation?.[id] === "boolean" ? "running" : fallback;
}

// Derive the status chip shown on a terminal tab. Backend sets activity to
// "running" between command start and end (OSC 133;C → ;D, or agent
// UserPromptSubmit → Stop), "done" for ~3 s after finish, then "idle".
// An idle tab gets no chip text — avoids the misleading permanent "running"
// label the old code showed for every open PTY.
function terminalStatusDisplay(session: SessionLike): { status: string; tone: string; busy?: boolean } {
  if (session.status === "exited") return { status: "exited", tone: "error" };
  // Mobile tabs have no separate alert chip. A redraw or clear must not
  // hide a question that is still awaiting a matching hook result.
  if (session.alertKind === "question" && !["permission", "question", "auth"].includes(session.programStatus ?? "")) {
    return { status: "Question", tone: "warning" };
  }
  switch (session.programStatus) {
    case "idle":
      return { status: "", tone: "idle" };
    case "working":
      return { status: "Working", tone: "running", busy: true };
    case "permission":
      return { status: "Permission", tone: "warning" };
    case "question":
      return { status: "Question", tone: "warning" };
    case "auth":
      return { status: "Sign in", tone: "warning" };
    case "blocked":
      return { status: "Blocked", tone: "warning" };
    case "done":
      return { status: "✓ Done", tone: "running" };
    case "error":
      return { status: "Error", tone: "error" };
  }
  const activity = session.activity || "idle";
  if (activity === "running") return { status: "running", tone: "running", busy: true };
  if (activity === "done") {
    const exit = session.lastExitCode;
    if (exit == null || exit === 0) return { status: "✓ done", tone: "running" };
    return { status: `✗ exit ${exit}`, tone: "error" };
  }
  return { status: "", tone: "idle" };
}

function getHeadlessJudgeTabMeta(
  activeWorkspace: WorkspaceState,
  payload: StatePayload | null | undefined,
  panelId: string,
): { type: string; status: string; tone: string } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const liveTask = (payload?.taskRunner as any)?.[activeWorkspace?.id] as Record<string, unknown> | undefined;
  if (!liveTask || liveTask.judgeExecutionMode !== "headless-copilot" || panelId !== liveTask.judgePanelId) {
    return null;
  }

  const state = String(liveTask.state || "idle");
  const running = !!liveTask.judgeProgrammaticRunning;
  let status = "headless judge";
  if (running || state === "judge-evaluating") status = "headless judge";
  else if (state === "completed") status = "headless result";
  else if (state === "failed") status = "headless error";
  else if (state === "paused") status = "headless paused";
  else if (state === "idle") status = "headless ready";

  return {
    type: "headless-judge",
    status,
    tone: state === "failed" ? "error" : running || state === "judge-evaluating" ? "running" : "idle",
  };
}

export function getWorkspaceAttention(
  payload: StatePayload | null | undefined,
  workspaceId: string,
): AttentionEntry | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byWorkspace = (payload?.attention as any)?.byWorkspace as Record<string, AttentionEntry> | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byProject = (payload?.attention as any)?.byProject as Record<string, AttentionEntry> | undefined;
  return byWorkspace?.[workspaceId] || byProject?.[workspaceId] || null;
}

export function getTabAttention(
  payload: StatePayload | null | undefined,
  workspaceId: string,
  viewId: string,
  helpers: { isGitViewId: (v: unknown) => boolean; isDockerViewId: (v: unknown) => boolean },
): AttentionAlert | null {
  if (!workspaceId || !viewId || helpers.isGitViewId(viewId) || helpers.isDockerViewId(viewId)) {
    return null;
  }
  // Attention is owned by the SOURCE session, never by the borrowing task
  // workspace. Callers must resolve tabSessionId()/ownerWorkspaceId first; a
  // raw alias id here would silently look in the wrong bucket.
  if (isCompanionPrimaryViewId(viewId)) {
    return null;
  }

  const workspaceAttention = getWorkspaceAttention(payload, workspaceId);
  if (!workspaceAttention?.alerts?.length) {
    return null;
  }

  const panelId = String(viewId).split(":").slice(1).join(":");
  return workspaceAttention.alerts.find((alert) => alert.sessionId === viewId || alert.panelId === panelId) || null;
}

/**
 * Transport-aware accessors for the always-on tab-strip data. On desktop these
 * are omitted and the fields are read straight off `payload` (full IPC). On the
 * remote slim core the store passes them so the git/docker/provider tabs read
 * `gitSummaries`, docker counts and the fetched inbox detail instead of the
 * heavy fields the core no longer carries.
 */
export interface TabAccessors {
  gitSummary?: (workspaceId: string) => {
    available?: boolean;
    dirty?: boolean;
    dirtyCount?: number;
    summaryOnly?: boolean;
    refreshing?: boolean;
    stale?: boolean;
    refreshError?: string | null;
    error?: string | null;
  } | null;
  dockerCounts?: () => { available: boolean; total: number; running: number };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  providerInbox?: (provider: ReviewWorkspaceKind) => { inbox?: any; connections?: any[] } | null;
  jiraWorkspaceViews?: (workspaceId: string) => JiraWorkspaceViewsState | undefined;
}

/**
 * Azure DevOps, GitHub and GitLab inbox tabs are built the same way: profile-scope
 * the connections, scope the PR lists to this workspace's own connections,
 * then produce the fixed-shape virtual tab. Only the provider id/title differ.
 */
function buildProviderInboxTab(
  provider: ReviewProviderId,
  activeWorkspace: WorkspaceState,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  providerData: { inbox?: any; connections?: any[] } | undefined,
  hiddenViewIds: Set<string>,
): WorkspaceTab[] {
  const data = providerData || {};
  const inbox = data.inbox;
  // Scope the tab's "N reviews waiting" status to PRs from this workspace's
  // own profile — the backend snapshot aggregates inbox across every open
  // profile, so without scoping a Default 2 workspace tab would still show
  // counts from an asdf-profile connection's PRs.
  const workspaceProfileId = activeWorkspace.profileId || "default";
  const myConnectionIds = new Set(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((data.connections || []) as any[])
      .filter((c) => (c.profileId || "default") === workspaceProfileId)
      .map((c) => c.id),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scopePrs = (prs: any) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Array.isArray(prs) ? (prs as any[]).filter((pr) => myConnectionIds.has(pr.connectionId)) : [];
  const needsMyReview = scopePrs(inbox?.needsMyReview);
  const needsAttention = scopePrs(inbox?.needsAttention);
  const info = requireReviewProvider(provider);
  const tab: WorkspaceTab = {
    id: `${info.viewPrefix}${activeWorkspace.id}`,
    type: info.workspaceKind,
    title: info.label,
    status: `${needsMyReview.length} reviews waiting`,
    tone: needsAttention.length > 0 ? "error" : "running",
    persistent: true,
    closable: false,
  };
  return hiddenViewIds.has(tab.id) ? [] : [tab];
}

/**
 * Presentation-only relocation of an attached loop's Primary tab (see
 * electron/shared/companion-primary.ts):
 *
 *  - inside the companion TASK workspace, insert a synthetic `Primary` tab
 *    between the Dashboard and the Companion terminal. Its `sessionId` is the
 *    untouched source session, so every terminal operation still targets the
 *    original PTY;
 *  - inside the SOURCE workspace the real tab is dropped from the strip —
 *    hidden, not removed: `workspace.panels`, its order and the persisted
 *    layout are all left alone so the tab reappears in place on return.
 *
 * Attached task workspaces always list the Dashboard first so the tab does not
 * hop around as the alias appears and disappears across the loop's lifecycle.
 * Standard task workspaces and ordinary terminals are untouched.
 */
function applyCompanionPrimaryProjection(
  tabs: WorkspaceTab[],
  activeWorkspace: WorkspaceState,
  payload: StatePayload | null | undefined,
): WorkspaceTab[] {
  const workspaces = (payload?.appState?.workspaces || []) as unknown as CompanionPrimaryWorkspaceLike[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const taskRunner = ((payload as any)?.taskRunner || null) as CompanionPrimaryTaskRunner;
  if (activeWorkspace.kind !== "task" || activeWorkspace.task?.mode !== "attached") return tabs;

  const dashboardIndex = tabs.findIndex((tab) => tab.type === "task-dashboard");
  const ordered =
    dashboardIndex > 0 ? [tabs[dashboardIndex], ...tabs.filter((_, i) => i !== dashboardIndex)] : [...tabs];

  const binding = resolveCompanionPrimaryBinding(workspaces, taskRunner, activeWorkspace.id);
  if (!binding) return ordered;

  const signal = payload?.attention?.sessions?.[binding.sourceSessionId];
  const status = processStatus(payload, binding.sourceSessionId, "");
  const display = terminalStatusDisplay({
    sessionId: binding.sourceSessionId,
    panelId: binding.sourcePanelId,
    title: binding.sourcePanelTitle,
    status,
    activity: signal?.activity,
    programStatus: signal?.programStatus,
    alertKind: signal?.alertKind,
    lastExitCode: signal?.lastExitCode,
  });

  const alias: WorkspaceTab = {
    id: binding.viewId,
    type: "terminal",
    title: "Primary",
    ...(status && { processRunning: status === "running" }),
    status: display.status,
    tone: display.tone,
    busy: display.busy,
    // Not a panel of THIS workspace: no drag-reorder, no double-click edit.
    persistent: false,
    closable: false,
    sessionId: binding.sourceSessionId,
    ownerWorkspaceId: binding.sourceWorkspaceId,
    borrowed: true,
    tooltip: `Primary conversation — ${binding.sourcePanelTitle} in ${binding.sourceWorkspaceName}. Shown here while the companion loop runs.`,
  };

  const insertAt = ordered[0]?.type === "task-dashboard" ? 1 : 0;
  return [...ordered.slice(0, insertAt), alias, ...ordered.slice(insertAt)];
}

/**
 * Terminal panels drawn inside a Files commander instead of the tab strip.
 * A panel whose host Files panel is gone is not listed, so it surfaces as an
 * ordinary tab again rather than becoming an invisible orphan.
 */
export function hostedPanelIds(panels: PanelState[] | null | undefined): Set<string> {
  const filesViewIds = new Set((panels || []).filter((p) => p.command === "__files__").map((p) => `files:${p.id}`));
  return new Set((panels || []).filter((p) => p.hostedBy && filesViewIds.has(p.hostedBy)).map((p) => p.id));
}

export function findHostedPanels(panels: PanelState[] | null | undefined, hostViewId: string): PanelState[] {
  const hosted = hostedPanelIds(panels);
  return (panels || []).filter((p) => hosted.has(p.id) && p.hostedBy === hostViewId);
}

export function getWorkspaceTabs({
  workspace,
  payload,
  hiddenViewIds,
  isContainerRunning,
  accessors,
}: {
  workspace: WorkspaceContainer | null | undefined;
  payload: StatePayload | null | undefined;
  hiddenViewIds: Set<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  isContainerRunning: (container: any) => boolean;
  accessors?: TabAccessors;
}): WorkspaceTab[] {
  if (!workspace) {
    return [];
  }

  const activeWorkspace = workspace.workspace ?? workspace.project;
  if (!activeWorkspace) {
    return [];
  }
  const panels: PanelState[] = activeWorkspace.panels || [];
  const panelMap = new Map(panels.map((panel) => [panel.id, panel]));

  const inboxProvider = providerFromWorkspaceKind(activeWorkspace.kind);
  if (inboxProvider) {
    const info = REVIEW_PROVIDERS[inboxProvider];
    const inboxData = accessors?.providerInbox
      ? accessors.providerInbox(info.workspaceKind)
      : // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ((payload as any)?.[info.payloadKey] as any);
    return buildProviderInboxTab(inboxProvider, activeWorkspace, inboxData, hiddenViewIds);
  }

  if (activeWorkspace.kind === "jira" || activeWorkspace.kind === "jira-board") {
    const viewsState =
      accessors?.jiraWorkspaceViews?.(activeWorkspace.id) ||
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((payload as any)?.jiraWorkspaceViews?.[activeWorkspace.id] as JiraWorkspaceViewsState | undefined);
    const profileId = activeWorkspace.profileId || "default";
    const savedViews =
      viewsState?.profileId === profileId ? viewsState.views.filter((view) => view.viewId !== "issues") : [];
    if (activeWorkspace.kind === "jira-board") {
      const activeSavedView =
        viewsState?.profileId === profileId
          ? savedViews.find((view) => view.viewId === viewsState.activeViewId) || savedViews[0]
          : undefined;
      const viewId = activeSavedView?.viewId || "issues";
      const tabId = jiraViewTabId(activeWorkspace.id, viewId);
      const sync = viewsState?.syncByViewId?.[viewId];
      const tab: WorkspaceTab = {
        id: tabId,
        type: "jira",
        title: activeSavedView?.title || activeWorkspace.jiraBoard?.boardName || "Jira",
        status: sync?.state === "error" ? sync.error || "Sync failed" : activeSavedView ? "Board" : "Issues and boards",
        tone: sync?.state === "error" ? "error" : "running",
        loading: sync?.state === "syncing",
        persistent: false,
        closable: false,
        jiraViewId: viewId,
      };
      return hiddenViewIds.has(tab.id) ? [] : [tab];
    }

    const loadedViews = viewsState?.profileId === profileId ? viewsState.views : null;
    const views = loadedViews
      ? [
          loadedViews.find((view) => view.viewId === "issues") ||
            ({ viewId: "issues", kind: "issues", title: "Issues" } as const),
          ...loadedViews.filter((view) => view.viewId !== "issues"),
        ]
      : [{ viewId: "issues" as const, kind: "issues" as const, title: "Issues" }];
    return views
      .map((view): WorkspaceTab => {
        const isIssues = view.viewId === "issues";
        const sync = viewsState?.syncByViewId?.[view.viewId];
        return {
          id: jiraViewTabId(activeWorkspace.id, view.viewId),
          type: "jira",
          title: isIssues ? "Inbox" : view.title,
          status:
            sync?.state === "error"
              ? sync.error || "Sync failed"
              : isIssues
                ? "Issues, boards and settings"
                : view.kind === "personal"
                  ? "Personal view"
                  : "Board",
          tone: sync?.state === "error" ? "error" : "running",
          loading: sync?.state === "syncing",
          persistent: false,
          closable: !isIssues,
          jiraViewId: view.viewId,
        };
      })
      .filter((tab) => !hiddenViewIds.has(tab.id));
  }

  // Identify browser panels (URL commands), files panels, and task-dashboard panels — these get virtual tabs, not terminal sessions
  const browserPanelIds = new Set(panels.filter((p) => /^https?:\/\//i.test(p.command || "")).map((p) => p.id));
  const filesPanelIds = new Set(panels.filter((p) => p.command === "__files__").map((p) => p.id));
  const sftpPanelIds = new Set(panels.filter((p) => p.command === "__sftp__").map((p) => p.id));
  const taskDashboardPanelIds = new Set(panels.filter((p) => p.command === "__task-dashboard__").map((p) => p.id));
  const automationDashboardPanelIds = new Set(
    panels.filter((p) => p.command === "__automation-dashboard__").map((p) => p.id),
  );
  const nonTerminalPanelIds = new Set([
    ...browserPanelIds,
    ...filesPanelIds,
    ...sftpPanelIds,
    ...taskDashboardPanelIds,
    ...automationDashboardPanelIds,
  ]);

  // Panels of THIS workspace whose tab is currently presented inside a
  // companion task workspace — hidden here, still fully owned here.
  const hostedElsewherePanelIds = companionPrimaryHostedPanelIds(
    (payload?.appState?.workspaces || []) as unknown as CompanionPrimaryWorkspaceLike[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((payload as any)?.taskRunner || null) as CompanionPrimaryTaskRunner,
    activeWorkspace.id,
  );

  const commanderHostedPanelIds = hostedPanelIds(panels);

  // Terminal tabs from real sessions (exclude sessions for non-terminal panels)
  const tabs: WorkspaceTab[] = [
    ...(reviewProviderInfo(activeWorkspace.review?.provider)
      ? [
          {
            id: `review:${activeWorkspace.id}`,
            type: "review",
            title:
              activeWorkspace.quickfix && !activeWorkspace.review?.pullRequest
                ? `${reviewProviderInfo(activeWorkspace.review?.provider)?.prNoun.replace(/^./, (c) => c.toUpperCase())}`
                : "Review",
            status:
              activeWorkspace.review?.pullRequest?.title ||
              (activeWorkspace.quickfix
                ? `No ${reviewProviderInfo(activeWorkspace.review?.provider)?.prNounShort} yet`
                : `${reviewProviderInfo(activeWorkspace.review?.provider)?.shortLabel} review`),
            tone: activeWorkspace.review?.pullRequest ? "running" : "idle",
            persistent: true,
            closable: false,
          },
        ]
      : []),
    ...workspace.sessions
      .filter(
        (session) =>
          !nonTerminalPanelIds.has(session.panelId) &&
          !hostedElsewherePanelIds.has(session.panelId) &&
          !commanderHostedPanelIds.has(session.panelId),
      )
      .map((session) => {
        const headlessJudge = getHeadlessJudgeTabMeta(activeWorkspace, payload, session.panelId);
        const signal = payload?.attention?.sessions?.[session.sessionId];
        const status = processStatus(payload, session.sessionId, session.status);
        // A retired session's signal disappears, but its last command can still be in the cache.
        const activity = signal ?? (payload?.attention?.processStatus ? undefined : session);
        const disp = terminalStatusDisplay({
          ...session,
          status,
          activity: activity?.activity,
          lastExitCode: activity?.lastExitCode,
          programStatus: activity?.programStatus,
          alertKind: signal?.alertKind,
        });
        const launchedIsolated = payload?.attention?.isolation?.[session.sessionId];
        const panel = panelMap.get(session.panelId);
        let isolation: TabIsolation | undefined;
        if (launchedIsolated === true) isolation = "isolated";
        else if (launchedIsolated === false && isSandboxedPanel(activeWorkspace, panel))
          isolation = "restart to isolate";
        const title = signal?.tabTitle ? joinTabTitle(signal.tabTitle) : session.title;
        return {
          id: session.sessionId,
          type: headlessJudge?.type || "terminal",
          title,
          ...tabAgent(activeWorkspace, panel, title, signal?.topicAgent, payload?.appState?.tabTemplates),
          ...(signal?.tabTitle && { titleParts: signal.tabTitle }),
          status: headlessJudge?.status ?? disp.status,
          tone: headlessJudge?.tone ?? disp.tone,
          busy: headlessJudge ? headlessJudge.tone === "running" : disp.busy,
          processRunning: status === "running",
          persistent: Boolean(panel),
          closable: true,
          ...(isolation ? { isolation } : {}),
        };
      }),
  ];

  // Browser tabs from panels directly (stable ID, no backend session dependency)
  for (const panel of panels) {
    if (browserPanelIds.has(panel.id)) {
      let domain = "";
      try {
        const h = new URL(panel.command).hostname;
        const p = h.split(".");
        domain =
          p.length <= 2
            ? h
            : p[p.length - 2].length <= 3 && p.length >= 3
              ? p.slice(-3).join(".")
              : p.slice(-2).join(".");
      } catch {}
      tabs.push({
        id: `browser:${panel.id}`,
        type: "browser",
        title: panel.title,
        status: domain || "browser",
        tone: "running",
        persistent: true,
        closable: true,
        url: panel.command,
        ...(panel.isolatedBrowserSession === true ? { isolatedBrowserSession: true } : {}),
      });
    }
  }

  // Files tabs from panels with __files__ command
  for (const panel of panels) {
    if (filesPanelIds.has(panel.id)) {
      tabs.push({
        id: `files:${panel.id}`,
        type: "files",
        title: panel.title || "Files",
        status: "browse",
        tone: "running",
        persistent: true,
        closable: true,
      });
    }
  }

  // SFTP browser tabs from panels with __sftp__ command
  for (const panel of panels) {
    if (sftpPanelIds.has(panel.id)) {
      tabs.push({
        id: `sftp:${panel.id}`,
        type: "sftp",
        title: panel.title || "SFTP",
        status: "sftp",
        tone: "running",
        persistent: true,
        closable: true,
      });
    }
  }

  // Task dashboard tabs from panels with __task-dashboard__ command
  for (const panel of panels) {
    if (taskDashboardPanelIds.has(panel.id)) {
      tabs.push({
        id: `task-dashboard:${panel.id}`,
        type: "task-dashboard",
        title: panel.title || "Dashboard",
        status: "dashboard",
        tone: "running",
        persistent: true,
        closable: false,
      });
    }
  }

  for (const panel of panels) {
    if (automationDashboardPanelIds.has(panel.id))
      tabs.push({
        id: `automation-dashboard:${panel.id}`,
        type: "automation-dashboard",
        title: panel.title || "Dashboard",
        status: "dashboard",
        tone: "running",
        persistent: true,
        closable: false,
      });
  }

  if (activeWorkspace.kind === "docker") {
    let total: number;
    let runningCount: number;
    if (accessors?.dockerCounts) {
      const c = accessors.dockerCounts();
      total = c.total;
      runningCount = c.running;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const containers: unknown[] = ((payload?.docker as any)?.containers as unknown[] | undefined) || [];
      total = containers.length;
      runningCount = containers.filter(isContainerRunning).length;
    }
    tabs.push({
      id: `docker:${activeWorkspace.id}`,
      type: "docker",
      title: "Docker",
      status: `${total} containers, ${runningCount} up`,
      tone: runningCount > 0 ? "running" : "idle",
      closable: true,
    });
  }

  const gitSnapshot = accessors?.gitSummary
    ? accessors.gitSummary(activeWorkspace.id)
    : payload?.git?.workspaces?.[activeWorkspace.id] || payload?.git?.projects?.[activeWorkspace.id] || null;
  // The backend publishes `{available: false, refreshing: true}` while the FIRST inspect of a
  // checkout runs (the same cold-refresh placeholder GitPane renders as its loading skeleton).
  // It is not a verdict that the directory has no repository, so it must not hide the tab.
  const freshness = gitSnapshot as {
    refreshing?: boolean;
    stale?: boolean;
    error?: string | null;
    refreshError?: string | null;
  } | null;
  const coldRefresh =
    freshness?.refreshing === true && !gitSnapshot?.available && !freshness.error && !freshness.refreshError;
  if (gitSnapshot?.available) {
    tabs.push({
      id: `git:${activeWorkspace.id}`,
      type: "git",
      title: "Git",
      status: gitSnapshot.dirty ? `${gitSnapshot.dirtyCount} dirty` : "clean",
      tone: gitSnapshot.dirty ? "error" : "running",
      closable: true,
      ...(freshness?.stale && !freshness.refreshError ? { revalidating: true } : {}),
    });
  } else if ((!gitSnapshot || coldRefresh) && activeWorkspace.cwd && activeWorkspace.kind !== "docker") {
    // No snapshot at all = the first inspect has not finished yet (a finished one
    // always records a snapshot, `available: false` included). Show the tab as
    // loading instead of letting it pop in seconds later on a large repo.
    tabs.push({
      id: `git:${activeWorkspace.id}`,
      type: "git",
      title: "Git",
      status: "loading",
      tone: "idle",
      closable: true,
      loading: true,
    });
  }

  // Terminal sessions are collected before virtual panels. Keep an automation's
  // dashboard first even when an existing workspace has older panel ordering.
  if (activeWorkspace.kind === "automation") {
    tabs.sort((a, b) => Number(b.type === "automation-dashboard") - Number(a.type === "automation-dashboard"));
  }
  return applyCompanionPrimaryProjection(tabs, activeWorkspace, payload).filter((tab) => !hiddenViewIds.has(tab.id));
}

export function getVisibleTabs({
  tabs,
  activeViewId,
  splitGroup,
  isInSplitGroup,
  forceSoloLayout = false,
}: {
  tabs: WorkspaceTab[];
  activeViewId: string | null;
  splitGroup: SplitGroup | null;
  isInSplitGroup: (viewId: string | null, group: SplitGroup) => boolean;
  /**
   * When true, only the active tab is rendered even if `splitGroup` is set.
   * The returned `splitGroup` is preserved so that flipping the flag back to
   * false (e.g. resizing from mobile to desktop) restores the original layout
   * without the caller having to re-create it.
   */
  forceSoloLayout?: boolean;
}): {
  activeViewId: string | null;
  splitGroup: SplitGroup | null;
  visibleTabs: WorkspaceTab[];
} {
  const validIds = new Set(tabs.map((tab) => tab.id));
  const next: { activeViewId: string | null; splitGroup: SplitGroup | null } = {
    activeViewId,
    splitGroup: splitGroup ? { ...splitGroup, viewIds: [...splitGroup.viewIds] } : null,
  };

  if (!next.activeViewId || !validIds.has(next.activeViewId)) {
    next.activeViewId = tabs[0]?.id || null;
  }

  if (next.splitGroup) {
    next.splitGroup.viewIds = next.splitGroup.viewIds.filter((id) => validIds.has(id));
    if (next.splitGroup.viewIds.length < 2) {
      next.splitGroup = null;
    }
  }

  let visibleIds: string[];
  if (forceSoloLayout) {
    // Phone-width viewport: hide every tab except the active one. The
    // splitGroup state is intentionally returned unchanged so that resizing
    // back to desktop re-renders the full split layout without the user
    // having to re-pick it.
    visibleIds = next.activeViewId ? [next.activeViewId] : [];
  } else if (next.splitGroup && isInSplitGroup(next.activeViewId, next.splitGroup)) {
    visibleIds = [...next.splitGroup.viewIds];
  } else {
    visibleIds = next.activeViewId ? [next.activeViewId] : [];
  }

  return {
    activeViewId: next.activeViewId,
    splitGroup: next.splitGroup,
    visibleTabs: visibleIds
      .map((viewId) => tabs.find((tab) => tab.id === viewId))
      .filter((t): t is WorkspaceTab => Boolean(t)),
  };
}

export function getWorkspacePanelByViewId(
  viewId: string,
  workspace: WorkspaceContainer | null | undefined,
  helpers: {
    isGitViewId: (v: unknown) => boolean;
    isDockerViewId: (v: unknown) => boolean;
    isJiraViewId?: (v: unknown) => boolean;
    isReviewViewId: (v: unknown) => boolean;
  },
): { workspace: WorkspaceState; panel: PanelState } | null {
  if (
    !workspace ||
    helpers.isGitViewId(viewId) ||
    helpers.isDockerViewId(viewId) ||
    providerFromViewId(viewId) !== null ||
    helpers.isJiraViewId?.(viewId) ||
    helpers.isReviewViewId(viewId)
  ) {
    return null;
  }

  const activeWorkspace = workspace.workspace ?? workspace.project;
  const panelId = String(viewId || "")
    .split(":")
    .slice(1)
    .join(":");
  if (!panelId) {
    return null;
  }

  const panel = activeWorkspace?.panels?.find((entry) => entry.id === panelId) || null;
  if (!panel || !activeWorkspace) {
    return null;
  }

  return { workspace: activeWorkspace, panel };
}

// ---------------------------------------------------------------------------
// Running agents — the single row model behind the sidebar RUNNING surface,
// the dock's Agents tab and the hero chip.
// ---------------------------------------------------------------------------

/** Session record as published in `payload.attention.sessions`. */
export interface RunningAgentSessionLike {
  workspaceId?: string;
  panelId?: string;
  activity?: string;
  agentLike?: boolean;
  hasUserInput?: boolean;
  activityStartedAt?: number;
  tabTitle?: TabTitleParts;
}

/** Live task record as published in `payload.taskRunner`. */
export interface RunningAgentTaskLike {
  state?: string;
  startedAt?: string | number | null;
  pausedAt?: string | number | null;
  finishedAt?: string | number | null;
  totalPausedMs?: number | null;
  [key: string]: unknown;
}

export interface RunningAgentRow {
  /** Canonical session id — dedupe key and Vue key. Never a workspace id. */
  key: string;
  /** Workspace to activate (the HOST — for an attached task the task workspace). */
  hostWorkspaceId: string;
  /** View to activate inside that workspace. */
  viewId: string;
  /** Name of the host workspace. */
  workspaceName: string;
  /** Icon of the host workspace — the row wears its own tree identity. */
  workspaceIcon: string;
  /** Accent colour of the host workspace. */
  workspaceColor: string;
  /** Ancestor names, root first — the flat form the chip and Agents tab glue inline. */
  ancestry: string[];
  /**
   * The SAME ancestry with identity, root first, from the same tree index the
   * recent shortcuts use — so the sidebar can draw a running task's hierarchy
   * with the same guards, the same dedupe and the same order as everything
   * else (V5 review, §"3. RUNNING použije stejnou activity-tree projekci").
   */
  ancestors: WorkspaceAncestorIdentity[];
  /** Panel title / role of the agent inside its workspace. */
  label: string;
  /** Task state for task rows, "running" for plain agent sessions. */
  state: string;
  startedAtMs: number;
  pausedAtMs: number;
  finishedAtMs: number;
  totalPausedMs: number;
  /** True when the HOST workspace is pinned to a slot in the caller's grid. */
  inGrid: boolean;
  /** 1-based slot number, matching the sidebar's `slotIndex` badge contract. */
  gridSlotIndex?: number;
  source: "task" | "session";
}

/**
 * Elapsed work time for a row with paused stretches removed — the same formula
 * TaskDashboardPane.vue's `updateElapsed` uses, so a task shows the same number
 * in both places. Clock-free: `now` is an explicit input. For a plain session
 * (`pausedAtMs` / `finishedAtMs` / `totalPausedMs` all 0) it reduces to
 * `now - startedAtMs`.
 */
export function runningAgentElapsedMs(
  row: Pick<RunningAgentRow, "startedAtMs" | "pausedAtMs" | "finishedAtMs" | "totalPausedMs">,
  now: number,
): number {
  if (!row.startedAtMs) return 0;
  const paused = row.totalPausedMs || 0;
  if (row.finishedAtMs) return Math.max(0, row.finishedAtMs - row.startedAtMs - paused);
  if (row.pausedAtMs) return Math.max(0, row.pausedAtMs - row.startedAtMs - paused);
  return Math.max(0, now - row.startedAtMs - paused);
}

/**
 * Elapsed rendered for a minute-granularity clock: the running-agent surfaces
 * tick once a minute, so seconds would only ever be stale. Shared by all three
 * so they cannot disagree about what "3h 07m" means.
 */
export function formatRunningAgentElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1m";
  const totalMinutes = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m`;
  return "<1m";
}

/**
 * Task timestamps are written by the runner as `Date.now()` values cast to
 * `string` (agent-task-runner.ts `_setTaskState`), so they arrive as numbers
 * behind a string type. Tolerate both shapes and never produce NaN.
 */
function toMs(value: unknown): number {
  if (value == null || value === "") return 0;
  const direct = Number(value);
  if (Number.isFinite(direct)) return direct;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Every agent currently working in `workspaces`, one row per agent.
 *
 * Purely derived — nothing here is persisted or acknowledged: an agent leaves
 * the list by ceasing to run. The criterion is kind-agnostic (a running task
 * or a running agent session, never `workspace.kind`), so an agent inside a
 * review or quickfix worktree shows up without a special case.
 *
 * Identity is the canonical SESSION id, never a workspace id. That makes the
 * consequences fall out on their own: an attached task and the same session
 * seen as a plain agent session collapse into one row, a judge session never
 * doubles its own task, and two parallel agent sessions in one workspace stay
 * two rows.
 *
 * `workspaces` must already be profile-scoped (the sidebar's
 * `filteredWorkspaces`). `workspaceGrid` is viewer-owned state and is passed
 * in explicitly — never read from a global — so two windows with different
 * grids get different slot numbers over the same rest of the input.
 */
export function collectRunningAgents({
  workspaces,
  taskRunnerSnapshot,
  sessionActivities,
  workspaceGrid,
}: {
  workspaces: WorkspaceState[];
  taskRunnerSnapshot?: Record<string, RunningAgentTaskLike | undefined> | null;
  sessionActivities?: Record<string, RunningAgentSessionLike | undefined> | null;
  workspaceGrid?: WorkspaceGridState | null;
}): RunningAgentRow[] {
  const list = workspaces || [];
  const byId = new Map(list.map((workspace) => [workspace.id, workspace]));

  // 1-based, matching SidebarPanel's slotIndex contract — WorkspaceCard only
  // renders the badge for a truthy value, so slot 0 must never be 0.
  const slotByWorkspace = new Map<string, number>();
  (workspaceGrid?.cellWorkspaceIds || []).forEach((id, index) => {
    if (id) slotByWorkspace.set(id, index + 1);
  });

  // ONE hierarchy index, the same one ALL WORKSPACES and the recent shortcuts
  // build — so the cycle, missing-parent and cross-profile guards cannot drift
  // apart between the sections that draw the same relationship (V5 review,
  // §"3. RUNNING použije stejnou activity-tree projekci").
  const tree = buildWorkspaceTree(list);

  function panelTitle(workspaceId: string, panelId: string): string {
    return byId.get(workspaceId)?.panels?.find((panel) => panel.id === panelId)?.title || "";
  }

  function hostFields(hostWorkspaceId: string): {
    workspaceName: string;
    workspaceIcon: string;
    workspaceColor: string;
    ancestry: string[];
    ancestors: WorkspaceAncestorIdentity[];
    inGrid: boolean;
    gridSlotIndex?: number;
  } {
    const slot = slotByWorkspace.get(hostWorkspaceId);
    const host = byId.get(hostWorkspaceId);
    const ancestors = ancestorIdentities(tree, list, hostWorkspaceId);
    return {
      workspaceName: host?.name || hostWorkspaceId,
      workspaceIcon: host?.icon || "",
      workspaceColor: host?.color || "",
      ancestry: ancestors.map((ancestor) => ancestor.name),
      ancestors,
      inGrid: slot != null,
      ...(slot != null ? { gridSlotIndex: slot } : {}),
    };
  }

  const rows: RunningAgentRow[] = [];
  /** Session ids already spoken for by an active task — worker AND judge. */
  const claimedSessionIds = new Set<string>();

  for (const workspace of list) {
    const persisted = workspace.task as RunningAgentTaskLike | null | undefined;
    if (!persisted) continue;
    const live = taskRunnerSnapshot?.[workspace.id];
    const state = String(live?.state || persisted.state || "");
    if (!TASK_ACTIVE_STATES.has(state)) continue;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workspaceLike = workspace as any;
    const workerSessionId = sessionIdFor(workspaceLike, "worker");
    claimedSessionIds.add(workerSessionId);
    claimedSessionIds.add(sessionIdFor(workspaceLike, "judge"));

    // Navigation target. `viewId` and `sessionId` are not interchangeable, so
    // the attached case is resolved by companion-primary.ts rather than
    // assembled by hand; when the Primary is not (or no longer) hosted the
    // session is reached where it actually lives.
    const binding = resolveCompanionPrimaryBinding(
      list as unknown as CompanionPrimaryWorkspaceLike[],
      (taskRunnerSnapshot || null) as CompanionPrimaryTaskRunner,
      workspace.id,
    );
    const sessionWorkspaceId = workerSessionId.split(":")[0] || workspace.id;
    const sessionPanelId = workerSessionId.split(":").slice(1).join(":");
    const hostWorkspaceId = binding ? binding.taskWorkspaceId : sessionWorkspaceId;
    const viewId = binding ? binding.viewId : workerSessionId;

    const timings = { ...persisted, ...(live || {}) };
    rows.push({
      key: workerSessionId,
      hostWorkspaceId,
      viewId,
      ...hostFields(hostWorkspaceId),
      label: (binding ? binding.sourcePanelTitle : panelTitle(sessionWorkspaceId, sessionPanelId)) || "Worker",
      state,
      startedAtMs: toMs(timings.startedAt),
      pausedAtMs: toMs(timings.pausedAt),
      finishedAtMs: toMs(timings.finishedAt),
      totalPausedMs: Number(timings.totalPausedMs || 0) || 0,
      source: "task",
    });
  }

  for (const [sessionId, session] of Object.entries(sessionActivities || {})) {
    if (!session) continue;
    // Same gate as buildWorkspaceCards (workspace-render.ts): only work the
    // user actually started in an agent-like session counts.
    if (!session.agentLike || !session.hasUserInput || session.activity !== "running") continue;
    if (claimedSessionIds.has(sessionId)) continue;
    const workspaceId = String(session.workspaceId || "");
    if (!byId.has(workspaceId)) continue;

    const panelId = String(session.panelId || "");
    rows.push({
      key: sessionId,
      hostWorkspaceId: workspaceId,
      viewId: sessionId,
      ...hostFields(workspaceId),
      label: session.tabTitle ? joinTabTitle(session.tabTitle) : panelTitle(workspaceId, panelId) || panelId || "Agent",
      state: "running",
      startedAtMs: Number(session.activityStartedAt || 0) || 0,
      pausedAtMs: 0,
      finishedAtMs: 0,
      totalPausedMs: 0,
      source: "session",
    });
  }

  // Longest-running first: the ten-hour agent the user is trying not to lose
  // stays at the top. Rows without a start time sort last; the key breaks ties
  // so the order is stable across renders.
  return rows.sort((left, right) => {
    const leftStart = left.startedAtMs || Infinity;
    const rightStart = right.startedAtMs || Infinity;
    if (leftStart !== rightStart) return leftStart - rightStart;
    return left.key.localeCompare(right.key);
  });
}

/**
 * THE definition of "Running agents" for every user-facing surface — the
 * sidebar RUNNING section, the hero chip, and the dock's Agents tab list and
 * count (V3 review, Fáze 1).
 *
 * Only SUPERVISED runs qualify: a standard task agent, an attached/Companion
 * task hosted in a task workspace, and its worker/judge phases, which are one
 * row on the stable worker session key either way. A plain agent-like terminal
 * session — a hand-opened Claude Code panel in a normal workspace — does not.
 *
 * Why the narrowing: a task has a long, legible lifecycle identity, while a
 * single Claude Code turn flips `running`/`done` constantly, so including it
 * turned navigation into an activity monitor whose rows appeared and vanished
 * under the pointer. That state has not been lost — it is still on the tab and
 * on the workspace card's status dot, where it does not move a click target.
 *
 * All three surfaces call THIS function, never `collectRunningAgents`
 * directly, so the chip can never say 2 while the sidebar shows 1. Should
 * plain AI terminals ever want their own surface, they get a separate
 * `Active terminal sessions` subsection rather than being mixed in here.
 *
 * There is deliberately no `sessionActivities` input: a supervised row is
 * derived from the workspace's task and the live runner snapshot alone, so
 * session activity cannot influence membership, order or count.
 */
export function collectSupervisedAgents(input: {
  workspaces: WorkspaceState[];
  taskRunnerSnapshot?: Record<string, RunningAgentTaskLike | undefined> | null;
  workspaceGrid?: WorkspaceGridState | null;
}): RunningAgentRow[] {
  return collectRunningAgents(input).filter((row) => row.source === "task");
}
