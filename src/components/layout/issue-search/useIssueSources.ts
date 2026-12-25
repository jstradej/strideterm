import { issueSearchKey, quickOpenKey } from "../../../app/quick-open.js";
import { computed, inject, ref } from "vue";
import type { GitLabConnection } from "../../../../electron/shared/types/state.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";

export type GiteaConnectionRow = { id: string; label?: string; enabled?: boolean; profileId?: string };
export interface IssueSourcesDeps extends Pick<
  ReturnType<typeof useIssueSearchState>,
  "store" | "profileId" | "issueProvider" | "routes" | "githubConnections" | "ISSUE_PROVIDER_LABELS"
> {
  githubPane: boolean;
}

export function useIssueSources(ctx: IssueSourcesDeps) {
  const { githubPane, store, profileId, issueProvider, routes, githubConnections, ISSUE_PROVIDER_LABELS } = ctx;

  const giteaConnections = computed(() => {
    const settings = store.payload?.appState?.settings?.integrations?.gitea as
      { connections?: GiteaConnectionRow[] } | undefined;
    const snapshot = store.payload?.gitea as { connections?: GiteaConnectionRow[] } | undefined;
    return (settings?.connections || snapshot?.connections || []).filter(
      (connection) => connection.enabled !== false && (connection.profileId || "default") === profileId.value,
    );
  });
  const gitlabConnections = computed(() => {
    const snapshot = store.payload?.gitlab as
      { connections?: Array<GitLabConnection & { accessDenied?: boolean }> } | undefined;
    return (snapshot?.connections ?? []).filter(
      (account) =>
        account.enabled !== false && !account.accessDenied && (account.profileId || "default") === profileId.value,
    );
  });
  const issueSourceOptions = computed(() => {
    const sources: (typeof issueProvider.value)[] = [];
    if (routes.value.length) sources.push("jira");
    if (githubConnections.value.length) sources.push("github");
    if (gitlabConnections.value.length && store.getApi()?.searchGitLabIssues) sources.push("gitlab");
    if (giteaConnections.value.length && store.getApi()?.giteaRequest) sources.push("gitea");
    return sources.map((value) => ({ value, label: ISSUE_PROVIDER_LABELS[value] }));
  });
  const bridge = githubPane ? null : inject(issueSearchKey, null);
  const quickOpen = inject(quickOpenKey, null);
  // Search is never tied to a tracker or a folder: those only decide which sources it offers.
  const unified = computed(() => Boolean(bridge && quickOpen));
  const githubLinkBusy = ref(false);

  function sourcePreference(): string {
    return `strideterm.issue-search-provider.${profileId.value}`;
  }

  return { gitlabConnections, issueSourceOptions, bridge, quickOpen, unified, githubLinkBusy, sourcePreference };
}
