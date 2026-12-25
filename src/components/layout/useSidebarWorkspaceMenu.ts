import { computed, ref } from "vue";
import { providerFromWorkspaceKind, reviewProviderInfo } from "../../../electron/shared/review-providers.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import { openQuickFixWizardForKind } from "../../app/review-provider-actions.js";
import { hasKindSpecificParent } from "../../app/workspace-tree.js";
import type { useAppStore } from "../../stores/app.js";
import type { useAutomationsStore } from "../../stores/automations.js";
import type { useNotificationStore } from "../../stores/notifications.js";

export interface SidebarWorkspaceMenuCtx {
  store: ReturnType<typeof useAppStore>;
  automations: ReturnType<typeof useAutomationsStore>;
  notifications: ReturnType<typeof useNotificationStore>;
  emit: {
    (e: "create-worktree", id: string): void;
    (e: "edit-workspace", id: string): void;
    (e: "delete-workspace", id: string): void;
    (e: "force-remove-workspace", id: string): void;
    (e: "create-task", id: string): void;
    (e: "save-template", id: string): void;
  };
}

/** The providers whose inbox workspace offers the closed-PR cleanup (the ones with a backend adapter). */
export function closedPrCleanupProvider(kind: unknown) {
  const info = reviewProviderInfo(providerFromWorkspaceKind(kind));
  return info?.capabilities.hasClosedPrCleanup ? info : null;
}

export function closedPrCleanupWords(kind: unknown): { closedStates: string } {
  return { closedStates: closedPrCleanupProvider(kind)?.closedStatesLabel ?? "" };
}

export function useSidebarWorkspaceMenu(ctx: SidebarWorkspaceMenuCtx) {
  const { store, automations, notifications, emit } = ctx;

  interface WsMenuState {
    x: number;
    y: number;
    ws: Record<string, unknown>;
  }

  const wsMenu = ref<WsMenuState | null>(null);
  const wsMenuRef = ref<HTMLElement | null>(null);

  const wsMenuCanCleanGitHubReview = computed(() => {
    const workspace = store.payload?.appState?.workspaces.find((item) => item.id === wsMenu.value?.ws.id);
    return Boolean(
      store.getApi()?.cleanupGitHubReviewWorktree &&
      workspace?.review?.provider === "github" &&
      workspace.review.checkout?.mode === "managed-worktree" &&
      !workspace.quickfix,
    );
  });

  const wsMenuHasChildren = computed<boolean>(() => {
    const ws = wsMenu.value?.ws;
    if (!ws) return false;
    const allWs = store.filteredWorkspaces;
    return allWs.some((w) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = w as any;
      return (
        a.review?.parentWorkspaceId === ws.id ||
        a.quickfix?.parentWorkspaceId === ws.id ||
        a.task?.parentWorkspaceId === ws.id ||
        a.jiraBoard?.parentWorkspaceId === ws.id
      );
    });
  });

  // Any workspace carrying a PR review marker — managed review checkouts as well
  // as normal workspaces that were attached to a PR via the inbox's "Attach"
  // action. Detach is link management, never a prerequisite for Git; this entry
  // is the one place that works for every PR-linked workspace.
  const wsMenuIsPrLinked = computed<boolean>(() => {
    const id = wsMenu.value?.ws?.id;
    if (!id) return false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws = store.filteredWorkspaces.find((w) => w.id === id) as any;
    return !!ws?.review?.prKey;
  });

  const wsMenuWorkspace = computed((): WorkspaceState | undefined =>
    store.filteredWorkspaces.find((w) => w.id === wsMenu.value?.ws?.id),
  );

  // Only a root workspace can be filed in a group; a review, task or automation follows its parent instead.
  const wsMenuCanGroup = computed(() => {
    const ws = wsMenuWorkspace.value;
    return !!ws && ws.kind !== "group" && !hasKindSpecificParent(ws);
  });

  const wsMenuGroupId = computed(() => wsMenuWorkspace.value?.groupId || "");

  const wsMenuGroups = computed(() =>
    store.filteredWorkspaces.filter((w) => w.kind === "group" && w.id !== wsMenuGroupId.value),
  );

  function onOpenMenu(event: MouseEvent, ws: Record<string, unknown>): void {
    const btn = (event.target as Element).closest("button");
    if (btn) {
      const rect = btn.getBoundingClientRect();
      wsMenu.value = { x: rect.right + 4, y: rect.top, ws };
    } else {
      wsMenu.value = { x: event.clientX, y: event.clientY, ws };
    }
  }

  function dismissMenu(): void {
    wsMenu.value = null;
  }

  function onNewGroup(assignWorkspaceId?: string): void {
    store.openGroupDialog({ assignWorkspaceId });
  }

  function onMenuAction(action: string, argument = ""): void {
    const ws = wsMenu.value?.ws;
    dismissMenu();
    if (!ws) return;
    if (action === "move-to-group") {
      void notifications.runWithToast("Move to group failed", () => store.setWorkspaceGroup(ws.id as string, argument));
    } else if (action === "remove-from-group") {
      void notifications.runWithToast("Remove from group failed", () => store.setWorkspaceGroup(ws.id as string, ""));
    } else if (action === "new-group") {
      onNewGroup(ws.id as string);
    } else if (action === "quick-fix") {
      openQuickFixWizardForKind(store, ws.kind);
    } else if (action === "create-worktree") {
      emit("create-worktree", ws.id as string);
    } else if (action === "create-automation") {
      const parent = store.payload?.appState?.workspaces.find((workspace) => workspace.id === ws.id);
      if (parent) automations.openEditor(parent);
    } else if (action === "create-task") {
      emit("create-task", ws.id as string);
    } else if (action === "edit") {
      emit("edit-workspace", ws.id as string);
    } else if (action === "save-template") {
      emit("save-template", ws.id as string);
    } else if (action === "delete") {
      emit("delete-workspace", ws.id as string);
    } else if (action === "force-remove") {
      emit("force-remove-workspace", ws.id as string);
    } else if (action === "open-in-grid") {
      openInGrid(ws.id as string);
    } else if (action === "detach-review") {
      void detachReview(ws.id as string);
    } else if (action === "cleanup-github-review") {
      void cleanupGitHubReview(String(ws.id), String(ws.name || "GitHub review"));
    } else if (action === "cleanup-closed-prs") {
      void cleanupClosedPullRequests(ws.id as string, String(ws.name || ""), ws.kind);
    }
  }

  async function cleanupGitHubReview(workspaceId: string, name: string): Promise<void> {
    const api = store.getApi();
    if (!api?.cleanupGitHubReviewWorktree) return;
    try {
      const preview = await api.cleanupGitHubReviewWorktree(workspaceId);
      const confirmed = await store.confirmInApp({
        title: "Delete closed GitHub review worktree?",
        message: `Delete “${name}” and its local review worktree?\n\n${preview.path}`,
        confirmLabel: "Delete worktree",
        danger: true,
      });
      if (!confirmed) return;
      const result = await api.cleanupGitHubReviewWorktree(workspaceId, preview.confirmation);
      if (result.error) {
        notifications.showError("Workspace removed, but the worktree could not be deleted", result.error);
      }
    } catch (error) {
      notifications.showError("Could not clean up GitHub review worktree", error);
    }
  }

  async function cleanupClosedPullRequests(
    parentWorkspaceId: string,
    parentName: string,
    kind: unknown,
  ): Promise<void> {
    const info = closedPrCleanupProvider(kind);
    if (!info) return;
    const confirmed = await store.confirmInApp({
      title: `Delete closed ${info.prNounShort} workspaces?`,
      message: `Delete the review workspaces and their owned checkout directories for every ${closedPrCleanupWords(kind).closedStates} ${info.label} ${info.prNoun} under “${parentName || info.label}”? External or unmanaged checkout directories will be skipped and left untouched, and so will checkouts holding uncommitted changes, unpushed commits or other workspaces. This runs in the background and reports to the Notification Center when it finishes; other workspaces remain available.`,
      confirmLabel: `Delete closed ${info.prNounShort}s`,
      danger: true,
    });
    if (!confirmed) return;

    // Only the start is awaited: the summary arrives as an event when the
    // background run finishes (store.reportAzureClosedPrCleanupFinished).
    try {
      await store.cleanupAzureClosedPullRequests(parentWorkspaceId);
    } catch (err) {
      notifications.pushEphemeralToast({
        title: `Closed ${info.prNounShort} cleanup could not start`,
        body: (err as Error)?.message || `Could not start the closed ${info.label} ${info.prNoun} cleanup.`,
        kind: "error",
        durationMs: 8000,
      });
    }
  }

  async function detachReview(workspaceId: string): Promise<void> {
    const confirmed = await store.confirmInApp({
      title: "Detach from PR review?",
      message:
        "Unlink this workspace from its pull request. The Review tab disappears and agent tabs stop being launched with the review MCP bridge; Push then goes to this checkout's own branch instead of the pull request's source branch. The pull request on the server is not touched.",
      confirmLabel: "Detach",
    });
    if (!confirmed) return;
    try {
      await store.detachWorkspaceReview(workspaceId);
    } catch (err) {
      notifications.pushEphemeralToast({
        title: "Detach failed",
        body: (err as Error)?.message || "Could not detach the workspace from its PR review.",
        kind: "error",
        durationMs: 6000,
      });
    }
  }

  function openInGrid(parentId: string): void {
    const allWs = store.filteredWorkspaces;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const payload = store.payload as any;
    const sessions = payload?.attention?.sessions || {};
    const taskRunner = payload?.taskRunner || {};

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function wsActivity(w: any): number {
      if (taskRunner[w.id]?.state === "running") return Infinity;
      let latest = 0;
      for (const panel of w.panels || []) {
        for (const key of [`${w.id}:${panel.id}`, panel.id]) {
          const t = sessions[key]?.lastActivity ? new Date(sessions[key].lastActivity).getTime() : 0;
          if (t > latest) latest = t;
        }
      }
      return latest;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const children = allWs.filter((w: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = w as any;
      return (
        a.review?.parentWorkspaceId === parentId ||
        a.quickfix?.parentWorkspaceId === parentId ||
        a.task?.parentWorkspaceId === parentId ||
        a.jiraBoard?.parentWorkspaceId === parentId
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any[];

    // Sort children: starred first, then by descending activity
    children.sort((a, b) => {
      const starA = a.starred ? 1 : 0;
      const starB = b.starred ? 1 : 0;
      if (starB !== starA) return starB - starA;
      return wsActivity(b) - wsActivity(a);
    });

    const top3 = children.slice(0, 3).map((w) => w.id);
    const slots: (string | null)[] = [parentId, ...top3];

    // Fill remaining slots with starred workspaces from same profile (not already included)
    if (slots.length < 4) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pinned = allWs.filter((w: any) => w.starred && !slots.includes(w.id));
      for (const p of pinned) {
        if (slots.length >= 4) break;
        slots.push(p.id);
      }
    }

    while (slots.length < 4) slots.push(null);
    store.enableWorkspaceGrid("grid", { workspaceIds: slots.slice(0, 4) });
  }

  return {
    wsMenu,
    wsMenuRef,
    wsMenuCanCleanGitHubReview,
    wsMenuHasChildren,
    wsMenuIsPrLinked,
    wsMenuCanGroup,
    wsMenuGroupId,
    wsMenuGroups,
    onOpenMenu,
    dismissMenu,
    onNewGroup,
    onMenuAction,
  };
}
