import { ref, type ComputedRef, type Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useGitUiStore } from "../../../stores/git-ui.js";
import { useContextMenu } from "../../../composables/useContextMenu.js";
import type { ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import type { BranchTreeNode } from "./BranchTreePane.vue";
import { useBranchActions } from "./branch-actions.js";
import { isRemoteRef } from "./base-ref.js";
import { submitPullRequest } from "./pull-request-submit.js";
import type { LocalBranch } from "./useBranchTree.js";

export interface UseBranchTabActionsOptions {
  props: {
    readonly workspaceId: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly snapshot: Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readonly gitUi: Record<string, any>;
    readonly activeRootPath: string;
    readonly reviewProvider: ReviewProviderId | null;
    readonly reviewConnectionId: string;
    readonly activeConnectionId: string;
    readonly baseBranch: string;
  };
  appStore: ReturnType<typeof useAppStore>;
  gitUiStore: ReturnType<typeof useGitUiStore>;
  prNoun: ComputedRef<string>;
  prNounShort: ComputedRef<string>;
  branchList: ComputedRef<{
    current: string;
    defaultBranch: string;
    local: LocalBranch[];
    remotes: { name: string; shortName: string }[];
  }>;
  branchTree: ComputedRef<BranchTreeNode[]>;
  effectiveRemoteNames: ComputedRef<string[]>;
  multiSelectedRefs: Ref<Set<string>>;
  selectedRef: Ref<string>;
  mobileView: Ref<"tree" | "commits" | "diff">;
  newBranchVisible: Ref<boolean>;
  newBranchName: Ref<string>;
  startFrom: Ref<string>;
  onSelectRef: (ref: string) => void;
  refreshAll: (force?: boolean) => void;
}

export function useBranchTabActions(options: UseBranchTabActionsOptions) {
  const { props, appStore, gitUiStore, prNoun, prNounShort, branchList, branchTree, effectiveRemoteNames } = options;
  const { multiSelectedRefs, selectedRef, mobileView, newBranchVisible, newBranchName, startFrom } = options;
  const { onSelectRef, refreshAll } = options;

  // Flat, deduped list of deletable local refs in tree display order. Used as
  // the index space for shift-click range selection.
  function collectLocalFlat(nodes: BranchTreeNode[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    function walk(arr: BranchTreeNode[]) {
      for (const n of arr) {
        if (n.kind === "branch-local" && n.ref && !n.isCurrent && !seen.has(n.ref)) {
          seen.add(n.ref);
          out.push(n.ref);
        }
        if (n.children?.length) walk(n.children);
      }
    }
    walk(nodes);
    return out;
  }

  function onRangeSelectRef(ref: string) {
    const flat = collectLocalFlat(branchTree.value);
    const targetIdx = flat.indexOf(ref);
    if (targetIdx < 0) return; // Target isn't a deletable local branch.
    // Anchor: current single selection if it's a local non-current branch.
    // No anchor (e.g. user shift-clicks first) → fall back to just selecting
    // the clicked ref, so shift+click never silently does nothing.
    const anchor = selectedRef.value;
    const anchorIdx = anchor ? flat.indexOf(anchor) : -1;
    if (anchorIdx < 0) {
      multiSelectedRefs.value = new Set([ref]);
      return;
    }
    const [lo, hi] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
    multiSelectedRefs.value = new Set(flat.slice(lo, hi + 1));
  }

  function onMobileSelectRef(ref: string) {
    onSelectRef(ref);
    if (ref) mobileView.value = "commits";
  }

  const branchActions = useBranchActions(
    () => props.workspaceId,
    () => refreshAll(true),
  );

  function onNewBranchFrom(ref: string) {
    startFrom.value = ref;
    newBranchName.value = "";
    newBranchVisible.value = true;
  }

  function cancelNewBranch() {
    newBranchVisible.value = false;
    newBranchName.value = "";
    startFrom.value = "";
  }

  async function onCreateBranch() {
    const name = newBranchName.value.trim();
    if (!name) return;
    await gitUiStore.gitCreateBranch(props.workspaceId, name, startFrom.value);
    cancelNewBranch();
    refreshAll(true);
  }

  async function onCheckout(ref: string) {
    await gitUiStore.gitCheckoutBranch(props.workspaceId, ref);
    refreshAll(true);
  }

  async function onCheckoutRemote(remoteRef: string) {
    await gitUiStore.gitCheckoutRemoteBranch(props.workspaceId, remoteRef);
    refreshAll(true);
  }

  function onDeleteLocal(ref: string) {
    // Bulk path: Ctrl/Cmd-clicked one or more branches and the right-click
    // target is in that set. Operate on the whole set instead of just `ref`.
    if (multiSelectedRefs.value.size > 1 && multiSelectedRefs.value.has(ref)) {
      onBulkDeleteLocal(Array.from(multiSelectedRefs.value));
      return;
    }
    const entry = branchList.value.local.find((b) => b.name === ref);
    if (entry) branchActions.deleteLocal(entry);
  }

  function onBulkDeleteLocal(refs: string[]) {
    // Resolve each ref against the current branchList so we know which are
    // checked out in a worktree (those go through `removeWorktree` instead
    // of `branch -d`) and which have unmerged commits (those need -D / force).
    const entries = refs
      .map((r) => branchList.value.local.find((b) => b.name === r))
      .filter((b): b is LocalBranch => !!b && !b.isCurrent);
    if (!entries.length) return;
    const worktreeEntries = entries.filter((b) => !!b.worktreePath);
    const unmergedEntries = entries.filter((b) => !b.merged);

    // One bulk confirm covers everything — no per-branch prompts during the
    // loop. Mirrors how IDEA handles multi-branch delete.
    const lines: string[] = entries.map((b) => {
      const tags: string[] = [];
      if (b.worktreePath) tags.push("worktree");
      if (!b.merged) tags.push("unmerged");
      return tags.length ? `• ${b.name} (${tags.join(", ")})` : `• ${b.name}`;
    });
    const extras: string[] = [];
    if (worktreeEntries.length) {
      extras.push(
        `${worktreeEntries.length} worktree director${worktreeEntries.length === 1 ? "y" : "ies"} will also be removed.`,
      );
    }
    if (unmergedEntries.length) {
      extras.push(
        `${unmergedEntries.length} branch${unmergedEntries.length === 1 ? " has" : "es have"} unmerged commits — they will be lost.`,
      );
    }
    appStore.openDialog("ConfirmDialog", {
      eyebrow: "Git",
      title: `Delete ${entries.length} branches?`,
      message: [...lines, ...(extras.length ? ["", ...extras] : [])].join("\n"),
      confirmLabel: "Delete all",
      danger: true,
      onCancel: () => appStore.closeDialog(),
      onConfirm: async () => {
        appStore.closeDialog();
        // Sequential — git on one repo serializes index writes anyway, and
        // any per-branch failure leaves the rest in a known state.
        for (const b of entries) {
          if (b.worktreePath) {
            await gitUiStore.gitRemoveWorktree(props.workspaceId, b.worktreePath, true);
          } else {
            await gitUiStore.gitDeleteBranch(props.workspaceId, b.name, !b.merged);
          }
        }
        multiSelectedRefs.value = new Set();
        refreshAll(true);
      },
    });
  }

  function onDeleteRemote(remoteRef: string) {
    branchActions.deleteRemote(remoteRef);
  }

  function onRename(ref: string) {
    branchActions.rename(ref);
  }

  // When the target is a remote-tracking ref (e.g. origin/develop), fetch first
  // so the rebase/merge runs against the latest — matches the Update card.
  function onMergeInto(ref: string) {
    gitUiStore.gitMergeBase(props.workspaceId, ref, { fetchFirst: isRemoteRef(ref, effectiveRemoteNames.value) });
  }

  function onRebaseOnto(ref: string) {
    gitUiStore.gitRebaseBase(props.workspaceId, ref, { fetchFirst: isRemoteRef(ref, effectiveRemoteNames.value) });
  }

  async function copyToClipboard(text: string) {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (err) {
      const notifStore = (await import("../../../stores/notifications.js")).useNotificationStore();
      notifStore.showError("Copy failed", err || "The browser blocked clipboard access.", {
        workspaceId: props.workspaceId,
      });
    }
  }

  // --- Commit file context menu (copy absolute / relative path) -----------
  const fileMenu = ref<{ x: number; y: number; path: string } | null>(null);
  const fileMenuRef = ref<HTMLElement | null>(null);

  function onCommitFileContextMenu(payload: {
    path: string;
    name: string;
    kind: "file" | "dir";
    x: number;
    y: number;
  }) {
    fileMenu.value = { x: payload.x, y: payload.y, path: payload.path };
  }

  // Join the repo-relative path onto activeRootPath using the root's own
  // separator, so the absolute path reads natively on Windows and POSIX alike.
  function toAbsolutePath(relPath: string): string {
    const root = props.activeRootPath || "";
    if (!root) return relPath;
    const sep = root.includes("\\") ? "\\" : "/";
    const rel = sep === "\\" ? relPath.replace(/\//g, "\\") : relPath;
    return `${root.replace(/[\\/]+$/, "")}${sep}${rel}`;
  }

  async function copyAbsolutePath() {
    const target = fileMenu.value;
    fileMenu.value = null;
    if (target) await copyToClipboard(toAbsolutePath(target.path));
  }

  async function copyRelativePath() {
    const target = fileMenu.value;
    fileMenu.value = null;
    if (target) await copyToClipboard(target.path);
  }

  useContextMenu({
    isOpen: () => !!fileMenu.value,
    menuRef: fileMenuRef,
    onClose: () => {
      fileMenu.value = null;
    },
  });

  // Branch-tree context menu → "Create pull request…". Routes through the same
  // dialog as the commit menu, just with the chosen branch ref as source.
  // Strips the remote prefix only when the ref matches an actual remote-tracking
  // branch — "feature/login" must NOT be turned into "login".
  async function onCreatePrForBranch(branchRef: string) {
    const remoteHit = branchList.value.remotes.find((r) => r.name === branchRef);
    const sourceBranch = remoteHit ? remoteHit.shortName : branchRef;
    await openCreatePullRequestDialog(sourceBranch);
  }

  // Build & open the CreatePullRequestDialog. Closes over the local notification
  // store so backend failures are surfaced both as inline dialog errors AND as a
  // top-level toast — the user can dismiss the dialog and still see what broke.
  async function openCreatePullRequestDialog(sourceBranchOverride = ""): Promise<void> {
    const sourceBranch = sourceBranchOverride || String(props.snapshot?.branch || branchList.value.current || "");
    if (!sourceBranch) {
      await showToast(`Cannot create ${prNoun.value} — current branch is unknown.`, "error");
      return;
    }
    // The provider opens the PR from the branch on the remote: refuse here instead of letting it answer with
    // "the source branch no longer exists" (Azure TF401398) or silently leaving unpushed commits out.
    const local = branchList.value.local.find((branch) => branch.name === sourceBranch);
    if (local && !branchList.value.remotes.some((branch) => branch.shortName === sourceBranch)) {
      await showToast(
        `Publish ${sourceBranch} first — it is not on the remote yet, so no ${prNounShort.value} can be opened from it.`,
        "error",
      );
      return;
    }
    if (local?.upstream && local.ahead > 0) {
      await showToast(
        `Push ${sourceBranch} first — ${local.ahead} commit${local.ahead === 1 ? " is" : "s are"} not on the remote yet and would be left out of the ${prNounShort.value}.`,
        "error",
      );
      return;
    }
    const provider = props.reviewProvider;
    if (!provider) {
      await showToast("Cannot create a change request — no connection matches this repository's remote.", "error");
      return;
    }
    // Target: prefer the symbolic default branch (origin/HEAD) — that's the
    // remote's authoritative "where PRs go". Falls back to the heuristic
    // baseBranch from inspectWorkspace when no symbolic default is configured.
    const defaultTargetBranch = branchList.value.defaultBranch || props.baseBranch || "";
    // The dialog's props are a snapshot taken here, so the branch list and the fork targets that arrive after the
    // load are pushed into the open dialog by `loadDialogBranches`.
    const needsLoad = !props.gitUi.remoteBranches?.length;
    const loading = needsLoad ? loadDialogBranches(provider) : Promise.resolve();
    appStore.openDialog("CreatePullRequestDialog", {
      workspaceId: props.workspaceId,
      sourceBranch,
      defaultTargetBranch,
      remoteBranches: props.gitUi.remoteBranches || [],
      loadingBranches: !!props.gitUi.remoteBranchesLoading,
      provider,
      targetProjects: props.gitUi.remoteTargetProjects || [],
      onCancel: () => appStore.closeDialog(),
      onRefreshBranches: () => loadDialogBranches(provider),
      onSubmit: async (payload: {
        title: string;
        description: string;
        targetBranch: string;
        isDraft: boolean;
        targetProjectId?: string;
      }) => {
        const result = await submitPullRequest(
          gitUiStore,
          props.workspaceId,
          provider,
          {
            title: payload.title,
            description: payload.description,
            sourceBranch,
            targetBranch: payload.targetBranch,
            isDraft: payload.isDraft,
            connectionId: props.reviewConnectionId || props.activeConnectionId || "",
            ...(payload.targetProjectId ? { targetProjectId: payload.targetProjectId } : {}),
          },
          props.gitUi,
        );
        if (!result.ok) {
          // Throw so CreatePullRequestDialog's own try/catch shows the error
          // inline and leaves the dialog open for the user to correct title /
          // target and retry — the dialog owns its busy/error lifecycle now.
          throw new Error(result.summary);
        }
        appStore.closeDialog();
        await showToast(result.summary + (result.url ? " Open in browser:" : ""), "success", result.url);
      },
    });
    await loading;
  }

  // Loads the remote branches (and GitLab fork targets), then hands them to the Create dialog when it is still the top
  // layer. A failed load is a toast (the store keeps the message in `remoteBranchesError`), not a silent empty list.
  async function loadDialogBranches(provider: ReviewProviderId): Promise<void> {
    await gitUiStore.listRemoteBranches(props.workspaceId, provider);
    if (appStore.dialogLayers.at(-1)?.name === "CreatePullRequestDialog") {
      appStore.updateTopDialogProps({
        remoteBranches: props.gitUi.remoteBranches || [],
        loadingBranches: !!props.gitUi.remoteBranchesLoading,
        targetProjects: props.gitUi.remoteTargetProjects || [],
      });
    }
    if (props.gitUi.remoteBranchesError) await showToast(props.gitUi.remoteBranchesError, "error");
  }

  async function showToast(body: string, kind: "info" | "error" | "success" = "info", url = "") {
    try {
      const notifStore = (await import("../../../stores/notifications.js")).useNotificationStore();
      const noun = prNoun.value.charAt(0).toUpperCase() + prNoun.value.slice(1);
      const title = kind === "error" ? `${noun} failed` : kind === "success" ? `${noun} created` : "Git";
      const bodyWithUrl = url ? `${body} ${url}` : body;
      if (kind === "error") {
        notifStore.showError(title, bodyWithUrl, { workspaceId: props.workspaceId });
      } else {
        // addEvent surfaces a transient toast + dock entry for success/info paths.
        notifStore.addEvent({
          title,
          body: bodyWithUrl,
          kind: kind === "success" ? "info" : kind,
          tier: 1,
          urgency: "normal",
          workspaceId: props.workspaceId,
          workspaceName: "",
          category: "info",
        });
      }
    } catch (err) {
      console.warn("[branches] toast notification failed:", err);
    }
  }

  return {
    onRangeSelectRef,
    onMobileSelectRef,
    onNewBranchFrom,
    cancelNewBranch,
    onCreateBranch,
    onCheckout,
    onCheckoutRemote,
    onDeleteLocal,
    onDeleteRemote,
    onRename,
    onMergeInto,
    onRebaseOnto,
    copyToClipboard,
    fileMenu,
    fileMenuRef,
    onCommitFileContextMenu,
    copyAbsolutePath,
    copyRelativePath,
    onCreatePrForBranch,
    openCreatePullRequestDialog,
  };
}
