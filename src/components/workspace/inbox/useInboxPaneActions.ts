import { computed, ref } from "vue";
import { useGitHubIssuesNavigation } from "../../../stores/github-issues-navigation.js";
import type { GitHubIssue } from "../../../../electron/shared/github-issue.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { type ReviewWorkspaceKind } from "../../../../electron/shared/review-providers.js";
import type { useGitHubLookup } from "./useGitHubLookup.js";
import type { useInboxSavedSearches } from "./useInboxSavedSearches.js";
import type { useInboxFilters } from "./useInboxFilters.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { InboxShared } from "./inbox-context.js";
import { lostAnswerAs } from "../../../lib/repository-actions.js";

// The Issues tab searches GitHub itself; the header Refresh searches it again along with the inbox.
export type IssuesSearchHandle = { refresh: () => Promise<void>; openIssue: (issue: GitHubIssue) => Promise<void> };
export interface InboxPaneActionsDeps
  extends
    Pick<
      ReturnType<typeof useGitHubLookup>,
      "savedLookupKey" | "savedLookupIdentityKey" | "savedLookupReferences" | "readSavedLookupReferences"
    >,
    Pick<
      ReturnType<typeof useInboxSavedSearches>,
      "savedProviderSearchKey" | "savedProviderSearches" | "readSavedProviderSearches"
    >,
    Pick<ReturnType<typeof useInboxFilters>, "savedInboxViewsKey" | "savedInboxViews" | "readInboxViews">,
    Pick<
      ReturnType<typeof useInboxPaneState>,
      | "inbox"
      | "ui"
      | "appStore"
      | "notifications"
      | "busyAction"
      | "isGitHub"
      | "activeTab"
      | "connections"
      | "openingPrKey"
      | "openError"
      | "isGitea"
      | "provider"
      | "followUpdatingKey"
    > {
  props: { workspaceId: string; showHeader?: boolean; provider: ReviewWorkspaceKind };
  shared: InboxShared;
}

export function useInboxPaneActions(ctx: InboxPaneActionsDeps) {
  const {
    props,
    shared,
    savedLookupKey,
    savedLookupIdentityKey,
    savedLookupReferences,
    readSavedLookupReferences,
    savedProviderSearchKey,
    savedProviderSearches,
    readSavedProviderSearches,
    savedInboxViewsKey,
    savedInboxViews,
    readInboxViews,
    inbox,
    ui,
    appStore,
    notifications,
    busyAction,
    isGitHub,
    activeTab,
    connections,
    openingPrKey,
    openError,
    isGitea,
    provider,
    followUpdatingKey,
  } = ctx;

  function syncSavedGitHubViews(event: StorageEvent) {
    if (
      event.key === savedLookupKey.value ||
      event.key === savedLookupIdentityKey(savedLookupKey.value) ||
      event.key === null
    ) {
      savedLookupReferences.value = readSavedLookupReferences(savedLookupKey.value);
    }
    if (event.key === savedProviderSearchKey.value || event.key === null) {
      savedProviderSearches.value = readSavedProviderSearches(savedProviderSearchKey.value);
    }
    if (event.key === savedInboxViewsKey.value || event.key === null) {
      savedInboxViews.value = readInboxViews(savedInboxViewsKey.value);
    }
  }

  const headerStatus = computed(
    () => `${inbox.value.recentlyUpdated?.length || 0} ${ui.value?.prNoun === "merge request" ? "MRs" : "PRs"}`,
  );
  const headerActions = computed(() => [
    {
      className: "workspace-pane__icon-btn",
      action: `refresh-${props.provider}`,
      title: `Refresh ${ui.value?.label ?? ""}`.trim(),
      label: "↻",
    },
  ]);

  // The provider's own store actions, one entry per workspace kind. An unknown provider has no entry and fails loudly
  // (the pane shows its error state long before any of these can be reached).
  function providerActions(kind = props.provider) {
    const actions = {
      azure: {
        openConnectionDialog: (id: string) => appStore.openAzureConnectionDialog(id),
        openQuickFixWizard: () => appStore.openQuickFixWizard(),
        refresh: () => appStore.refreshAzure(),
        deleteConnection: (id: string) => appStore.deleteAzureConnection(id),
        openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
          appStore.openAzurePullRequest(key, ws, o),
        markSeen: (key: string) => appStore.markAzurePrSeen(key),
      },
      github: {
        openConnectionDialog: (id: string) => appStore.openGitHubConnectionDialog(id),
        openQuickFixWizard: () => appStore.openGitHubQuickFixWizard(),
        refresh: () => appStore.refreshGitHub(),
        deleteConnection: (id: string) => appStore.deleteGitHubConnection(id),
        openPullRequest: (
          key: string,
          ws: string,
          o: { forceReview: boolean; expectedNodeId?: string; expectedRestId?: number },
        ) => appStore.openGitHubPullRequest(key, ws, o),
        markSeen: (key: string) => appStore.markGitHubPrSeen(key),
      },
      gitea: {
        openConnectionDialog: (id: string) => appStore.openGiteaConnectionDialog(id),
        openQuickFixWizard: () => appStore.openGiteaQuickFixWizard(),
        refresh: () => appStore.refreshGitea(),
        deleteConnection: (id: string) => appStore.deleteGiteaConnection(id),
        openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
          appStore.openGiteaPullRequest(key, ws, o),
        markSeen: (key: string) => appStore.markGiteaPrSeen(key),
      },
      gitlab: {
        openConnectionDialog: (id: string) => appStore.openGitLabConnectionDialog(id),
        openQuickFixWizard: () => appStore.openGitLabQuickFixWizard(),
        refresh: () => appStore.refreshGitLab(),
        deleteConnection: (id: string) => appStore.deleteGitLabConnection(id),
        openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
          appStore.openGitLabPullRequest(key, ws, o),
        markSeen: (key: string) => appStore.markGitLabPrSeen(key),
      },
    } satisfies Record<ReviewWorkspaceKind, unknown>;

    const entry = actions[kind];
    if (!entry) throw new Error(`Unsupported review provider: ${String(kind)}`);
    return entry;
  }

  function openConnectionDialog(connectionId: string) {
    providerActions().openConnectionDialog(connectionId);
  }

  function openQuickFixWizard() {
    providerActions().openQuickFixWizard();
  }
  let issuesSearch: IssuesSearchHandle | null = null;
  function setIssuesSearch(handle: unknown) {
    issuesSearch = (handle as IssuesSearchHandle | null) ?? null;
    deliverRequestedIssue();
  }

  // An issue opened from the header quick search: switch to the Issues tab, and show it once the tab's search exists.
  const issuesNavigation = useGitHubIssuesNavigation();
  function deliverRequestedIssue() {
    if (!shared.requestedIssue || !issuesSearch) return;
    const issue = shared.requestedIssue;
    shared.requestedIssue = null;
    // The detail view reports its own load failures inline; anything else still reaches the user.
    issuesSearch.openIssue(issue).catch((error: unknown) => notifications.showError("Could not open the issue", error));
  }

  async function handleRefresh() {
    busyAction.value = "refresh";
    try {
      await Promise.all([
        notifications.runWithToast("Refresh failed", () => providerActions().refresh()),
        isGitHub.value && activeTab.value === "issues" ? issuesSearch?.refresh() : undefined,
      ]);
    } finally {
      busyAction.value = "";
    }
  }

  async function handleDeleteConnection(connId: string) {
    busyAction.value = `delete-${connId}`;
    try {
      await notifications.runWithToast("Delete connection failed", () => providerActions().deleteConnection(connId));
    } finally {
      busyAction.value = "";
    }
  }

  async function onHeaderAction(action: { action: string }) {
    if (action.action.startsWith("refresh-")) await handleRefresh();
  }

  // --- Open a merge request by link or group/project!iid (GitLab) ---
  const openReference = ref("");
  const followedReference = ref<{
    reference: string;
    connectionId: string;
    prKey: string;
    projectId: number;
    iid: number;
    webUrl: string;
  } | null>(null);
  const openingReference = ref(false);
  const followReferenceBusy = ref(false);
  // With one connection the open request names it; with several the user picks, because the backend refuses to guess
  // ("Several GitLab connections match").
  const openConnectionId = ref("");
  const openConnectionOptions = computed(() =>
    connections.value.map((c) => ({ value: String(c.id), label: String(c.label || c.hostUrl || c.id) })),
  );
  // A full link names its host: the connections (already this profile's) whose host, and path prefix for an install under
  // a sub-path, match it. The longest prefix wins; the user is asked only when more than one is left.
  function connectionsMatchingReference(reference: string): string[] {
    let url: URL;
    try {
      url = new URL(reference);
    } catch {
      return [];
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return [];
    const matches: Array<{ id: string; prefixLength: number }> = [];
    for (const c of connections.value) {
      try {
        const host = new URL(String(c.hostUrl || ""));
        const prefix = host.pathname.replace(/\/+$/, "");
        if (
          host.origin.toLowerCase() === url.origin.toLowerCase() &&
          (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
        )
          matches.push({ id: String(c.id), prefixLength: prefix.length });
      } catch {
        // A connection without a usable host URL cannot match a link.
      }
    }
    const longest = Math.max(0, ...matches.map((m) => m.prefixLength));
    return matches.filter((m) => m.prefixLength === longest).map((m) => m.id);
  }
  const openTargetConnectionId = computed(() => {
    if (connections.value.length === 1) return String(connections.value[0].id);
    const byLink = connectionsMatchingReference(openReference.value.trim());
    if (byLink.length === 1) return byLink[0];
    const candidates = byLink.length ? byLink : connections.value.map((c) => String(c.id));
    return candidates.includes(openConnectionId.value) ? openConnectionId.value : "";
  });
  const openReferenceFollowed = computed(
    () =>
      followedReference.value?.reference === openReference.value.trim() &&
      followedReference.value?.connectionId === openTargetConnectionId.value,
  );

  async function toggleOpenReferenceFollow(): Promise<void> {
    const api = appStore.getApi();
    const reference = openReference.value.trim();
    const connectionId = openTargetConnectionId.value;
    const linked = openReferenceFollowed.value ? followedReference.value : null;
    if (!api?.setGitLabMergeRequestFollow || !reference || !connectionId || followReferenceBusy.value) return;
    followReferenceBusy.value = true;
    try {
      const result = await api
        .setGitLabMergeRequestFollow({
          connectionId,
          reference,
          ...(linked && { prKey: linked.prKey, expectedProjectId: linked.projectId, expectedIid: linked.iid }),
          follow: !linked,
        })
        .catch(lostAnswerAs("The change may have been saved. Find the merge request again and check it."));
      if (
        result.followed &&
        result.prKey &&
        Number.isSafeInteger(result.projectId) &&
        Number.isSafeInteger(result.iid) &&
        result.webUrl
      ) {
        followedReference.value = {
          reference,
          connectionId,
          prKey: result.prKey,
          projectId: result.projectId!,
          iid: result.iid!,
          webUrl: result.webUrl,
        };
      } else {
        followedReference.value = null;
      }
    } catch (error) {
      notifications.showError("Could not update merge request following", error);
    } finally {
      followReferenceBusy.value = false;
    }
  }

  async function handleOpenByReference() {
    const reference = openReference.value.trim();
    const connectionId = openTargetConnectionId.value;
    if (!reference || !connectionId || openingReference.value || openingPrKey.value) return;
    openError.value = "";
    openingReference.value = true;
    try {
      // A merge request that cannot be found is an error toast (and a log line), never a quiet "closed".
      const opened = await notifications.runWithToast(
        `Could not open the ${ui.value?.prNoun || "pull request"}`,
        async () => {
          if (isGitea.value) {
            const { prKey } = await appStore.giteaRequest<{ prKey: string }>({
              operation: "reference",
              reference,
              connectionId,
            });
            await appStore.openGiteaPullRequest(prKey, "");
            return true;
          }
          return appStore.gitlabOpenByReference({ reference, connectionId });
        },
      );
      if (opened) openReference.value = "";
    } finally {
      openingReference.value = false;
    }
  }

  async function onOpenPr({
    prKey,
    workspaceId,
    forceReview = false,
    targetProvider = props.provider,
    expectedNodeId,
    expectedRestId,
  }: {
    prKey: string;
    workspaceId: string;
    forceReview?: boolean;
    targetProvider?: ReviewWorkspaceKind;
    expectedNodeId?: string;
    expectedRestId?: number;
  }) {
    if (openingPrKey.value) return; // already opening one — ignore extra clicks
    openError.value = "";
    openingPrKey.value = prKey;
    try {
      await providerActions(targetProvider).openPullRequest(prKey, workspaceId, {
        forceReview,
        ...(expectedNodeId && { expectedNodeId }),
        ...(expectedRestId !== undefined && { expectedRestId }),
      });
    } catch (err) {
      openError.value = readableGitHubFailure(userFacingMessage(err, "Failed to open review workspace."));
    } finally {
      openingPrKey.value = "";
    }
  }

  function onOpenBrowser(url: string) {
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  }

  function onMarkSeen(prKey: string) {
    providerActions().markSeen(prKey);
  }

  async function onToggleGitLabFollow(item: Record<string, unknown>): Promise<void> {
    const api = appStore.getApi();
    const prKey = typeof item.prKey === "string" ? item.prKey : "";
    const connectionId = typeof item.connectionId === "string" ? item.connectionId : "";
    const reference = typeof item.webUrl === "string" ? item.webUrl : typeof item.url === "string" ? item.url : "";
    const projectId = typeof item.projectId === "number" ? item.projectId : undefined;
    const iid = typeof item.iid === "number" ? item.iid : undefined;
    if (
      provider.value !== "gitlab" ||
      !api?.setGitLabMergeRequestFollow ||
      !prKey ||
      !connectionId ||
      !reference ||
      followUpdatingKey.value
    ) {
      return;
    }
    followUpdatingKey.value = prKey;
    try {
      const updated = await api
        .setGitLabMergeRequestFollow({
          connectionId,
          reference,
          prKey,
          follow: item.followed !== true,
          ...(Number.isSafeInteger(projectId) && { expectedProjectId: projectId }),
          ...(Number.isSafeInteger(iid) && { expectedIid: iid }),
        })
        .catch(lostAnswerAs("The change may have been saved. Find the merge request again and check it."));
      item.followed = updated.followed;
    } catch (error) {
      notifications.showError("Could not update merge request following", error);
    } finally {
      followUpdatingKey.value = "";
    }
  }

  return {
    syncSavedGitHubViews,
    headerStatus,
    headerActions,
    openConnectionDialog,
    openQuickFixWizard,
    setIssuesSearch,
    issuesNavigation,
    deliverRequestedIssue,
    handleRefresh,
    handleDeleteConnection,
    onHeaderAction,
    openReference,
    followedReference,
    openingReference,
    followReferenceBusy,
    openConnectionId,
    openConnectionOptions,
    openTargetConnectionId,
    openReferenceFollowed,
    toggleOpenReferenceFollow,
    handleOpenByReference,
    onOpenPr,
    onOpenBrowser,
    onMarkSeen,
    onToggleGitLabFollow,
  };
}
