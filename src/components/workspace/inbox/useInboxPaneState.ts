import { computed, ref } from "vue";
import { useAppStore } from "../../../stores/app.js";
import { useAzurePipelinesStore } from "../../../stores/azure-pipelines.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { useMobileShellMenus } from "../../../composables/useMobileShellMenus.js";
import { formatRelativeAge } from "../../../app/relative-age.js";
import {
  useGitHubProjectsNavigation,
  type GitHubProjectsNavigation,
} from "../../../stores/github-projects-navigation.js";
import { type GitHubPullRequestLookup } from "../../../../electron/shared/github-pr-lookup.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import {
  REVIEW_PROVIDERS,
  providerFromWorkspaceKind,
  type ReviewWorkspaceKind,
} from "../../../../electron/shared/review-providers.js";
import { GITLAB_MIN_SUPPORTED_VERSION } from "../../../../electron/shared/gitlab-types.js";

// What each inbox offers: the feature flags (author filter, attention buckets, inbox Pipelines tab) come from the
// registry's `capabilities`; this table only holds the per-kind copy. The record type makes a new provider a compile error.
export interface InboxUi {
  accent: string;
  emptyHint: string;
  addLabel: string;
  quickFixTitle?: string;
  refreshTitle?: string;
  addConnectionTitle?: string;
  editConnectionTitle?: string;
  deleteConnectionTitle?: string;
  /** What a connection card shows under its name: the Azure organization URL, or host URL and signed-in login. */
  connectionHost: "org-url" | "host-url-and-login";
  /** Connection card body: which filters and facts it lists. */
  connectionDetails: ReviewWorkspaceKind;
  /** Open a merge request by pasted reference or URL (the form above the lists). */
  hasOpenByReference: boolean;
  /** Reviewer-group recognition status on the connection card (Azure DevOps). */
  hasGroupMembership: boolean;
  /** Azure DevOps errors carry multi-line server text. */
  preWrapErrors: boolean;
  /** Azure DevOps decorates the review root and right-aligns the card actions. */
  azureStyleCard: boolean;
}
export interface InboxPaneStateDeps {
  props: { workspaceId: string; showHeader?: boolean; provider: ReviewWorkspaceKind };
}

export function useInboxPaneState(ctx: InboxPaneStateDeps) {
  const { props } = ctx;

  const INBOX_UI: Record<ReviewWorkspaceKind, InboxUi> = {
    azure: {
      accent: "var(--accent)",
      emptyHint: "Add a connection with organization URL, login, PAT and review checkout path.",
      addLabel: "Add Azure connection",
      quickFixTitle:
        "Open the Quick-fix wizard: pick an Azure project & repo, branch off and start work without leaving the IDE.",
      refreshTitle:
        "Force re-poll all Azure DevOps connections now (PR list, comments, votes). Skips the configured poll interval.",
      addConnectionTitle: "Add a new Azure DevOps connection (organization URL, login, PAT, project filters).",
      editConnectionTitle: "Edit this connection (organization URL, PAT, project filters, poll interval, review root).",
      deleteConnectionTitle:
        "Delete this Azure DevOps connection. PR cache and audit log entries for it remain on disk.",
      connectionHost: "org-url",
      connectionDetails: "azure",
      hasOpenByReference: false,
      hasGroupMembership: true,
      preWrapErrors: true,
      azureStyleCard: true,
    },
    github: {
      accent: REVIEW_PROVIDERS.github.color,
      emptyHint: "Add a connection with host URL, PAT, and review checkout path.",
      addLabel: "Add GitHub connection",
      editConnectionTitle:
        "Edit this connection (host URL, token, owner and repository filters, poll interval, review root).",
      deleteConnectionTitle: "Delete this GitHub connection and its stored token. Nothing changes on GitHub.",
      connectionHost: "host-url-and-login",
      connectionDetails: "github",
      hasOpenByReference: false,
      hasGroupMembership: false,
      preWrapErrors: false,
      azureStyleCard: false,
    },
    gitea: {
      accent: REVIEW_PROVIDERS.gitea.color,
      emptyHint: "Add a Gitea instance and access token from the desktop.",
      addLabel: "Add Gitea connection",
      quickFixTitle: "Create a branch workspace from a Gitea repository.",
      connectionHost: "host-url-and-login",
      connectionDetails: "gitea",
      hasOpenByReference: true,
      hasGroupMembership: false,
      preWrapErrors: false,
      azureStyleCard: false,
    },
    gitlab: {
      accent: REVIEW_PROVIDERS.gitlab.color,
      emptyHint: "Add a connection with the GitLab host URL, an access token and a review checkout path.",
      addLabel: "Add GitLab connection",
      quickFixTitle:
        "Open the Quick-fix wizard: pick a GitLab project, branch off and start work without leaving the IDE.",
      refreshTitle: "Force re-poll all GitLab connections now. Skips the configured poll interval.",
      addConnectionTitle: "Add a new GitLab connection (host URL, access token, project filters).",
      editConnectionTitle: "Edit this connection (host URL, token, project filters, poll interval, review root).",
      deleteConnectionTitle:
        "Delete this GitLab connection. The token is removed from the credential store; the audit log entries remain.",
      connectionHost: "host-url-and-login",
      connectionDetails: "gitlab",
      hasOpenByReference: true,
      hasGroupMembership: false,
      preWrapErrors: false,
      azureStyleCard: false,
    },
  };
  // An unknown provider is an error state, never another provider's inbox.
  const providerId = computed(() => providerFromWorkspaceKind(props.provider));
  const ui = computed(() => {
    const id = providerId.value;
    if (!id) return null;
    // eslint-disable-next-line security/detect-object-injection -- keyed by a registry workspace kind
    const info = REVIEW_PROVIDERS[id];
    const { hasAuthorFilter, hasPipelinesTab, hasProjectPipelinesTab, hasAttentionBuckets, hasWaitingOnMe } =
      info.capabilities;
    return {
      ...INBOX_UI[info.workspaceKind],
      hasAuthorFilter,
      hasSavedInboxViews: info.capabilities.hasSavedInboxViews,
      hasAttentionBuckets,
      hasWaitingOnMe,
      hasInboxPipelinesTab: hasPipelinesTab,
      hasProjectPipelinesTab,
      defaultTab: hasAttentionBuckets ? ("attention" as const) : ("all" as const),
      label: info.label,
      prNoun: info.prNoun,
      color: info.color,
      prNounShort: info.prNounShort,
      repoOwnerSplit: info.repoOwnerSplit,
      hasProjectLevel: info.capabilities.hasProjectLevel,
    };
  });
  const isGitHub = computed(() => providerId.value === "github");
  const isGitea = computed(() => providerId.value === "gitea");
  const giteaTabs = new Set(["issues", "actions", "projects", "closed", "find"]);

  const provider = computed(() => props.provider);

  const appStore = useAppStore();
  const pipelinesStore = useAzurePipelinesStore();
  const notifications = useNotificationStore();
  const canEditConnections = computed(() => !isGitea.value || !!appStore.getApi()?.saveGiteaConnection);
  const { isMobile, menuOpen, tabsMenuOpen, toggleActionsMenu, toggleTabsMenu, closeAllMenus, onTabClick } =
    useMobileShellMenus({
      onSelectTab: (id) => {
        activeTab.value = id;
      },
    });

  const busyAction = ref<string>("");
  // prKey currently being opened — drives the per-row spinner and disables the
  // button so a slow clone/checkout can't be double-clicked. Single-flight:
  // while one PR is opening, other Review buttons are ignored too.
  const openingPrKey = ref<string>("");
  const followUpdatingKey = ref<string>("");
  // Azure DevOps and GitLab default to "Needs attention" so the most actionable items surface first (they sub-bucket
  // it by role); GitHub has no equivalent tab content, so it defaults to the generic All tab.
  const activeTab = ref<string>(ui.value?.defaultTab ?? "all");
  const projectsNavigation = useGitHubProjectsNavigation();
  const projectsRequest = ref<GitHubProjectsNavigation | null>(null);
  function onProjectsViewConsumed(view: GitHubProjectsNavigation): void {
    if (projectsRequest.value === view) projectsRequest.value = null;
  }

  const openError = ref<string>("");

  // Provider state = core badges/connections + the on-demand inbox detail
  // fetched via the resource interest above. Backend ships connections for
  // every open profile (see getAzureConnections/getGitHubConnections); each
  // window shows only its own profile's connections.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const providerData = computed<Record<string, any>>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ui.value ? (appStore.providerState(props.provider) as any) || {} : {},
  );
  const connections = computed(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const all = (providerData.value.connections || []) as any[];
    const myProfileId = appStore.myActiveProfileId || "default";
    return all.filter((c) => (c.profileId || "default") === myProfileId);
  });
  function connectionErrorText(conn: { lastError: string; label: string }): string {
    // GitHub errors are rewritten into advice; the other providers' messages are shown as they are.
    if (isGitHub.value) return readableGitHubFailure(conn.lastError, conn.label, true);
    return conn.lastError;
  }
  const githubInboxSyncFailures = computed(() => {
    if (!isGitHub.value) return [];
    return connections.value.filter((account) => account.enabled !== false && account.status === "error");
  });
  /** The failure is the only thing that happened in this session: no list was ever loaded to keep showing. */
  const githubInboxNeverLoaded = computed(
    () =>
      githubInboxSyncFailures.value.some((account) => !account.inboxStale) &&
      !(inbox.value.recentlyUpdated?.length || inbox.value.needsAttention?.length),
  );
  function githubInboxStaleNote(account: { inboxStale?: boolean; lastSuccessAt?: string | null }): string {
    if (!account.inboxStale) return "";
    return account.lastSuccessAt
      ? `Showing pull requests from the last successful sync (${new Date(account.lastSuccessAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}).`
      : "Showing pull requests from the last successful sync.";
  }
  const githubInboxPartialAccounts = computed(() => {
    if (!isGitHub.value) return [];
    return connections.value.filter((account) => account.enabled !== false && account.inboxSearchPartial === true);
  });
  const githubInboxDeferredCount = computed(() => {
    if (!isGitHub.value) return 0;
    return connections.value.reduce(
      (sum, account) => sum + (account.enabled === false ? 0 : Number(account.inboxDeferred) || 0),
      0,
    );
  });
  // PR summaries in the backend snapshot aggregate across all profiles. Scope
  // them to this window by keeping only PRs whose connection belongs to the
  // filtered `connections` list. Without this, a window viewing profile A
  // still showed PR counts and listings for profile B's connections — and
  // clicking Review on one of those leaked PRs created the review sub-
  // workspace under profile B, surfacing the cross-profile leak visibly.
  // Read defensively: only a GitLab snapshot sets these (`partial`, `partialReason`).
  const partialConnections = computed(() => connections.value.filter((c) => c.partial === true));
  const lookupOpen = ref(false);
  const lookupInput = ref<HTMLInputElement | null>(null);
  const lookupConnection = ref("");
  const lookupText = ref("");
  const lookupResult = ref<GitHubPullRequestLookup | null>(null);
  const lookupAccount = computed(() => connections.value.find((item) => item.id === lookupConnection.value));
  const myConnectionIds = computed(() => new Set(connections.value.map((c) => c.id)));
  const inbox = computed(() => {
    const raw = providerData.value.inbox || {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mine = (prs: any) =>
      Array.isArray(prs)
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (prs as any[]).filter((pr) => myConnectionIds.value.has(pr.connectionId))
        : [];
    return {
      ...raw,
      needsAttention: mine(raw.needsAttention),
      needsMyReview: mine(raw.needsMyReview),
      myPullRequests: mine(raw.myPullRequests),
      recentlyUpdated: mine(raw.recentlyUpdated),
    };
  });
  /** One muted line per connection: host/org · account · scope · poll interval. */
  function connectionMeta(conn: (typeof connections.value)[number]): string {
    const poll = `poll ${conn.pollSeconds || 120}s`;
    if (isGitHub.value) {
      const scope = [
        conn.ownerFilters?.length ? conn.ownerFilters.join(", ") : "all owners",
        ...(conn.repositoryFilters?.length ? [conn.repositoryFilters.join(", ")] : []),
      ].join(" · ");
      return [conn.hostUrl, conn.currentUserLogin || "unknown user", scope, poll].filter(Boolean).join(" · ");
    }
    if (isGitea.value) {
      return [
        conn.hostUrl,
        conn.currentUserLogin,
        conn.version && `Gitea ${conn.version}`,
        conn.repositoryFilters?.join(", ") || "all repositories",
        poll,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    if (providerId.value === "gitlab") {
      return [
        conn.hostUrl,
        conn.currentUserLogin || "unknown user",
        conn.projectFilters?.join(", ") || "all projects",
        poll,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    return [conn.orgUrl, conn.login, conn.projectFilters?.join(", ") || "all projects", poll]
      .filter(Boolean)
      .join(" · ");
  }

  function syncAge(iso: string | number | undefined): string {
    const age = formatRelativeAge(typeof iso === "number" ? new Date(iso).toISOString() : iso);
    return age === "now" ? "just now" : /^\d+[mhdw]$/.test(age) ? `${age} ago` : `on ${age}`;
  }

  /** The single sync line of a connection card. A failed last attempt is told apart from the last good sync. */
  function connectionSync(conn: (typeof connections.value)[number]): { text: string; title: string; failed: boolean } {
    const attempt = conn.lastSyncAt;
    const success = conn.lastSuccessAt ?? (conn.status === "ok" ? attempt : undefined);
    const abs = (v: string | number | undefined) => (v ? new Date(v).toLocaleString() : "");
    if (conn.status === "error" || conn.lastError) {
      const last = success ? `last success ${syncAge(success)}` : "never synced successfully";
      return {
        text: `Last attempt failed${attempt ? ` ${syncAge(attempt)}` : ""} · ${last}`,
        title: [attempt && `Last attempt: ${abs(attempt)}`, success && `Last success: ${abs(success)}`]
          .filter(Boolean)
          .join("\n"),
        failed: true,
      };
    }
    const when = success ?? attempt;
    if (!when) return { text: "Not synced yet", title: "", failed: false };
    return { text: `Synced ${syncAge(when)}`, title: abs(when), failed: false };
  }

  const reviewRoot = computed(
    () =>
      (providerId.value
        ? appStore.payload?.appState?.settings?.integrations?.[REVIEW_PROVIDERS[providerId.value].settingsKey]
        : undefined
      )?.reviewRoot || "",
  );

  // Pipelines with a failed/canceled latest run (Azure only) — surfaced as the
  // Pipelines tab badge so failures stand out without opening the tab. Reflects
  // whatever the pipelines store has loaded (see the eager background load below).
  const failingPipelineCount = computed(() => {
    if (!ui.value?.hasInboxPipelinesTab) return 0;
    let n = 0;
    for (const c of connections.value) {
      const entry = pipelinesStore.byConnection[c.id];
      if (!entry) continue;
      for (const p of entry.pipelines) {
        const result = (p.lastRun?.result || "").toLowerCase();
        if (result === "failed" || result === "canceled") n++;
      }
    }
    return n;
  });

  const inboxTabs = computed(() => {
    const tabs = [
      {
        id: "all",
        label: "All",
        count: inbox.value.recentlyUpdated?.length || 0,
        alert: false,
        emptyMessage: `No active ${ui.value?.prNoun ?? "pull request"}s.`,
      },
      {
        id: "attention",
        label: "Needs attention",
        count: inbox.value.needsAttention?.length || 0,
        alert: false,
        emptyMessage: `No ${ui.value?.prNoun ?? "pull request"}s need your attention right now.`,
      },
      {
        id: "needs-review",
        label: "Needs review",
        count: inbox.value.needsMyReview?.length || 0,
        alert: false,
        emptyMessage: `No ${ui.value?.prNoun ?? "pull request"}s waiting for your review.`,
      },
      {
        id: "my-prs",
        label: `My ${ui.value?.prNounShort ?? "PR"}s`,
        count: inbox.value.myPullRequests?.length || 0,
        alert: false,
        emptyMessage: `You have no active ${ui.value?.prNoun ?? "pull request"}s.`,
      },
    ];
    if (ui.value?.hasWaitingOnMe) {
      tabs.push({ id: "waiting", label: "Waiting on me", count: null, alert: false, emptyMessage: "" });
    }
    if (isGitHub.value) {
      if (appStore.getApi()?.listGitHubClosedPullRequests) {
        tabs.push({ id: "closed", label: "Recently closed", count: null, alert: false, emptyMessage: "" });
      }
      if (appStore.getApi()?.getGitHubActionsCatalog) {
        tabs.push({ id: "actions", label: "Actions", count: null, alert: false, emptyMessage: "" });
      }
      tabs.push({ id: "issues", label: "Issues", count: null, alert: false, emptyMessage: "" });
      tabs.push({ id: "projects", label: "Projects", count: null, alert: false, emptyMessage: "" });
    } else if (
      providerId.value === "gitlab" &&
      appStore.getApi()?.listGitLabIssueProjects &&
      appStore.getApi()?.searchGitLabIssues
    ) {
      tabs.push({ id: "issues", label: "Issues", count: null, alert: false, emptyMessage: "" });
    } else if (isGitea.value) {
      for (const [id, label] of [
        ["find", "Find PR"],
        ["closed", "Recently closed"],
        ["actions", "Actions"],
        ["issues", "Issues"],
        ["projects", "Projects"],
      ]) {
        tabs.push({ id, label, count: null, alert: false, emptyMessage: "" });
      }
    } else if (ui.value?.hasInboxPipelinesTab) {
      tabs.push({
        id: "pipelines",
        label: "Pipelines",
        count: failingPipelineCount.value || null,
        alert: false,
      } as (typeof tabs)[number]);
    }
    if (
      ui.value?.hasProjectPipelinesTab &&
      appStore.getApi()?.listGitLabProjectPipelines &&
      appStore.getApi()?.listGitLabProjectPipelineProjects
    ) {
      tabs.push({ id: "project-pipelines", label: "CI/CD", count: null, alert: false } as (typeof tabs)[number]);
    }
    tabs.push(
      {
        id: "connections",
        label: "Connections",
        count: connections.value.length,
        alert: connections.value.some((c) => c.status === "error"),
      } as (typeof tabs)[number],
      { id: "activity", label: "Activity Log", count: null, alert: false } as (typeof tabs)[number],
    );
    return tabs;
  });

  // Several repositories / authors can be picked at once; an empty list means all.
  const repoFilter = ref<string[]>([]);
  const lookupRepository = computed(() => (repoFilter.value.length === 1 ? repoFilter.value[0] : ""));

  function connectionLogin(connectionId: string): string {
    return (connections.value.find((c) => c.id === connectionId)?.currentUserLogin as string) || "";
  }

  // --- GitLab connection health (shown in the Connections tab) ---
  const TOKEN_EXPIRY_WARN_DAYS = 14;

  function tokenExpiryText(expiresAt: string | null | undefined): string {
    if (!expiresAt) return "no expiry set";
    const ms = Date.parse(expiresAt);
    if (Number.isNaN(ms)) return expiresAt;
    const days = Math.floor((ms - Date.now()) / 86_400_000);
    const date = new Date(ms).toLocaleDateString();
    if (days < 0) return `${date} (expired)`;
    return days <= TOKEN_EXPIRY_WARN_DAYS ? `${date} (in ${days} day${days === 1 ? "" : "s"})` : date;
  }

  function versionBelow(version: string, minimum: string): boolean {
    const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
    const [a, b] = [parse(version), parse(minimum)];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
    }
    return false;
  }

  // Warnings come only from what the connection probe reported; nothing is guessed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function connectionWarnings(conn: Record<string, any>): string[] {
    const warnings: string[] = [];
    const version = String(conn.server?.version || "");
    if (version && versionBelow(version, GITLAB_MIN_SUPPORTED_VERSION)) {
      warnings.push(
        `GitLab ${version} is older than the supported ${GITLAB_MIN_SUPPORTED_VERSION}; some features may fail.`,
      );
    }
    const expiresAt = conn.token?.expiresAt ? Date.parse(conn.token.expiresAt) : NaN;
    if (!Number.isNaN(expiresAt)) {
      const days = Math.floor((expiresAt - Date.now()) / 86_400_000);
      if (days < 0) warnings.push("The access token has expired. Create a new one and edit this connection.");
      else if (days <= TOKEN_EXPIRY_WARN_DAYS)
        warnings.push(`The access token expires in ${days} day${days === 1 ? "" : "s"}.`);
    }
    const scopes: string[] = Array.isArray(conn.token?.scopes) ? conn.token.scopes : [];
    if (conn.token && !conn.token.granular && scopes.length && !scopes.includes("api")) {
      warnings.push(
        "The token has no api scope: you can read merge requests, but comments, approvals and re-runs will fail.",
      );
    }
    if (conn.partial === true) {
      warnings.push(conn.partialReason || "The merge request list is incomplete: GitLab returned more than were read.");
    }
    if (conn.capabilities?.requestChanges === "no") {
      warnings.push("This GitLab does not support “Request changes”; the button is hidden.");
    }
    return warnings;
  }

  return {
    providerId,
    ui,
    isGitHub,
    isGitea,
    giteaTabs,
    provider,
    appStore,
    pipelinesStore,
    notifications,
    canEditConnections,
    isMobile,
    menuOpen,
    tabsMenuOpen,
    toggleActionsMenu,
    toggleTabsMenu,
    closeAllMenus,
    onTabClick,
    busyAction,
    openingPrKey,
    followUpdatingKey,
    activeTab,
    projectsNavigation,
    projectsRequest,
    onProjectsViewConsumed,
    openError,
    connections,
    connectionErrorText,
    githubInboxSyncFailures,
    githubInboxNeverLoaded,
    githubInboxStaleNote,
    githubInboxPartialAccounts,
    githubInboxDeferredCount,
    partialConnections,
    lookupOpen,
    lookupInput,
    lookupConnection,
    lookupText,
    lookupResult,
    lookupAccount,
    myConnectionIds,
    inbox,
    connectionMeta,
    connectionSync,
    reviewRoot,
    inboxTabs,
    repoFilter,
    lookupRepository,
    connectionLogin,
    tokenExpiryText,
    connectionWarnings,
  };
}
