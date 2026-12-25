import { computed, nextTick, ref } from "vue";
import {
  canLinkGitHubWorkItem,
  gitHubWorkItemOrigin,
  sameGitHubIssueRef,
} from "../../../../electron/shared/github-work-item.js";
import {
  sameGitHubIssueNames,
  collectGitHubIssueActivityEvent,
  type GitHubIssue,
} from "../../../../electron/shared/github-issue.js";
import { useGitHubIssuesNavigation } from "../../../stores/github-issues-navigation.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { rlog } from "../../../lib/renderer-log.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { useIssueSources } from "./useIssueSources.js";
import type { useGitHubIssueEdit } from "./useGitHubIssueEdit.js";
import type { IssueSearchShared } from "./issue-search-context.js";

export interface GitHubIssueDetailDeps
  extends
    Pick<
      ReturnType<typeof useIssueSearchState>,
      | "store"
      | "profileId"
      | "githubLinkWorkspaceId"
      | "selectedGitHubIssue"
      | "githubConnections"
      | "notifications"
      | "githubAccountId"
      | "busy"
      | "error"
      | "inputRef"
      | "readSelectedGitHubIssue"
      | "issueCreationResult"
      | "issueCreation"
      | "githubLinkNotice"
      | "githubLinkOpen"
      | "issueCommentDraft"
      | "postedIssueComment"
      | "issueStateNotice"
      | "cancelGitHubIssueRead"
    >,
    Pick<ReturnType<typeof useIssueSources>, "githubLinkBusy">,
    Pick<
      ReturnType<typeof useGitHubIssueEdit>,
      | "issueStateNeedsRefresh"
      | "gitHubIssueEdits"
      | "issueEditDraft"
      | "confirmIssueState"
      | "confirmIssueStatus"
      | "issueCloseReason"
      | "gitHubIssueDraft"
    > {
  githubPane: boolean;
  shared: IssueSearchShared;
  closeSearchFromButton: () => void;
  dismissSearch: () => void;
}

export function useGitHubIssueDetail(ctx: GitHubIssueDetailDeps) {
  const {
    githubPane,
    shared,
    store,
    profileId,
    githubLinkWorkspaceId,
    selectedGitHubIssue,
    githubConnections,
    closeSearchFromButton,
    notifications,
    githubAccountId,
    busy,
    error,
    inputRef,
    readSelectedGitHubIssue,
    issueCreationResult,
    issueCreation,
    dismissSearch,
    githubLinkBusy,
    githubLinkNotice,
    githubLinkOpen,
    issueStateNeedsRefresh,
    gitHubIssueEdits,
    issueEditDraft,
    issueCommentDraft,
    postedIssueComment,
    confirmIssueState,
    confirmIssueStatus,
    issueCloseReason,
    issueStateNotice,
    cancelGitHubIssueRead,
    gitHubIssueDraft,
  } = ctx;

  const githubLinkTargets = computed(() =>
    (store.payload?.appState?.workspaces || []).filter(
      (workspace) => (workspace.profileId || "default") === profileId.value && canLinkGitHubWorkItem(workspace),
    ),
  );
  const githubLinkWorkspace = computed(() =>
    githubLinkTargets.value.find(({ id }) => id === githubLinkWorkspaceId.value),
  );
  const githubLinkRef = computed(() => {
    const issue = selectedGitHubIssue.value;
    return (
      issue && {
        connectionId: issue.connectionId,
        issueId: issue.id,
        repository: issue.repository,
        number: issue.number,
      }
    );
  });
  const linkedGitHubIssue = computed(() => {
    const ref = githubLinkRef.value;
    const origin = gitHubWorkItemOrigin(selectedGitHubIssue.value?.url);
    return (
      ref &&
      githubLinkWorkspace.value?.githubWorkItems?.some(
        (item) => item.ref.origin === origin && sameGitHubIssueRef(item.ref, ref),
      )
    );
  });

  const selectedGitHubAccount = computed(() => {
    const account = githubConnections.value.find(({ id }) => id === selectedGitHubIssue.value?.connectionId);
    return account?.currentUserLogin || account?.label || account?.id;
  });
  const loadingDiscussionIssue = ref<GitHubIssue | null>(null);
  const discussionPageNeedsRetry = ref(false);
  const conflictingDiscussionComments = new Set<string>();
  const activityPageNeedsRetry = ref(false);
  const conflictingIssueActivity = new Set<string>();
  const projectsPageNeedsRetry = ref(false);
  const projectActivityPageNeedsRetry = ref(false);
  const loadingActivityIssue = ref<GitHubIssue | null>(null);
  const loadingProjectsIssue = ref<GitHubIssue | null>(null);
  const loadingProjectActivityIssue = ref<GitHubIssue | null>(null);

  const canLinkGitHubIssue = computed(() =>
    Boolean(
      githubPane &&
      store.getApi()?.linkGitHubIssue &&
      store.getApi()?.unlinkGitHubIssue &&
      githubLinkTargets.value.length,
    ),
  );

  /** The GitHub inbox of this profile, where quick search can hand an issue over to the Issues tab. */
  const githubInboxId = computed(
    () =>
      (store.payload?.appState?.workspaces || []).find(
        (workspace) => workspace.kind === "github" && (workspace.profileId || "default") === profileId.value,
      )?.id || "",
  );

  async function openSelectedGitHubIssueInInbox(): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const workspaceId = githubInboxId.value;
    if (!issue || !workspaceId) return;
    const copy = JSON.parse(JSON.stringify(issue)) as GitHubIssue;
    closeSearchFromButton();
    await notifications.runWithToast("Could not open the GitHub inbox", () =>
      useGitHubIssuesNavigation().open({ workspaceId, issue: copy }, store.activateWorkspace),
    );
  }

  /**
   * Shows an issue handed over from quick search: switches to its connection when it is another one, then loads its
   * detail the way a click on a result does.
   */
  async function openGitHubIssue(issue: GitHubIssue): Promise<void> {
    if (
      githubAccountId.value !== issue.connectionId &&
      githubConnections.value.some(({ id }) => id === issue.connectionId)
    ) {
      githubAccountId.value = issue.connectionId;
    }
    // A tab that has just mounted restores its connection and filters in watchers, and a change there clears the
    // selected issue; let them run first.
    await nextTick();
    // runSearch reports its own failure; the issue opens either way.
    await shared.enterSearch.catch(() => undefined);
    await loadGitHubIssueDetail(issue);
  }

  function jiraInboxId(): string {
    return (
      (store.payload?.appState?.workspaces || []).find(
        (workspace) => workspace.kind === "jira" && (workspace.profileId || "default") === profileId.value,
      )?.id || ""
    );
  }

  async function ensureJiraInbox(): Promise<string> {
    const existing = jiraInboxId();
    if (existing) return existing;
    if (store.isMobileSession() && store.payload?.meta?.capabilities?.mobileJiraInboxCreation !== true) return "";
    const api = store.getApi() as { ensureJiraWorkspace?: () => Promise<unknown> };
    if (!api.ensureJiraWorkspace) return "";
    const result = (await api.ensureJiraWorkspace()) as { id?: string; workspaceId?: string };
    const workspaceId = result.workspaceId || result.id || "";
    if (!workspaceId) throw new Error("The Jira workspace was not returned by the runtime.");
    return workspaceId;
  }

  function backToGitHubResults(): void {
    shared.generation++;
    selectedGitHubIssue.value = null;
    busy.value = false;
    error.value = "";
    inputRef.value?.focus();
  }

  function matchesGitHubIssue(detail: GitHubIssue, issue: GitHubIssue): boolean {
    return (
      detail.connectionId === issue.connectionId &&
      detail.id === issue.id &&
      (!issue.nodeId || detail.nodeId === issue.nodeId) &&
      detail.number === issue.number &&
      detail.repository.toLowerCase() === issue.repository.toLowerCase() &&
      detail.url.toLowerCase() === issue.url.toLowerCase()
    );
  }

  async function loadMoreGitHubIssueComments(): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const discussion = issue?.discussion;
    if (!issue || !discussion?.nextPage || busy.value || loadingDiscussionIssue.value === issue) return;
    const current = shared.generation;
    loadingDiscussionIssue.value = issue;
    discussionPageNeedsRetry.value = false;
    try {
      const result = await readSelectedGitHubIssue({
        connectionId: issue.connectionId,
        query: `${issue.repository}#${issue.number}`,
        expectedIssueId: issue.id,
        discussionPage: discussion.nextPage,
      });
      if (current !== shared.generation || selectedGitHubIssue.value !== issue) return;
      const detail = result?.issues[0];
      const page = detail?.discussion;
      if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
        throw new Error("GitHub could not verify the comment page for this issue.");
      }
      if (page.state === "unavailable" || page.total === 0) {
        issue.discussion = page;
        return;
      }
      if (page.state === "partial" && page.nextPage === discussion.nextPage && !page.comments.length) {
        discussionPageNeedsRetry.value = true;
        return;
      }
      const comments = new Map(discussion.comments.map((comment) => [comment.id, comment]));
      for (const comment of page.comments) {
        if (conflictingDiscussionComments.has(comment.id)) continue;
        const previous = comments.get(comment.id);
        if (
          previous &&
          (Date.parse(previous.createdAt) !== Date.parse(comment.createdAt) || previous.url !== comment.url)
        ) {
          conflictingDiscussionComments.add(comment.id);
          comments.delete(comment.id);
        } else {
          comments.set(comment.id, comment);
        }
      }
      issue.discussion = {
        ...page,
        comments: [...comments.values()],
        state:
          page.state === "complete" && !conflictingDiscussionComments.size && comments.size === page.total
            ? "complete"
            : "partial",
      };
    } catch (cause) {
      if (current === shared.generation && selectedGitHubIssue.value === issue) {
        // Keep the comments already shown (and comment posting); only this page needs another try.
        discussionPageNeedsRetry.value = true;
        rlog("warn", "[github-issue] could not load more comments", {
          message: userFacingMessage(cause, "unknown error"),
        });
      }
    } finally {
      if (loadingDiscussionIssue.value === issue) loadingDiscussionIssue.value = null;
    }
  }

  async function loadMoreGitHubIssueActivity(): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const activity = issue?.activity;
    if (!issue || !activity?.nextPage || busy.value || loadingActivityIssue.value === issue) return;
    const current = shared.generation;
    loadingActivityIssue.value = issue;
    activityPageNeedsRetry.value = false;
    try {
      const result = await readSelectedGitHubIssue({
        connectionId: issue.connectionId,
        query: `${issue.repository}#${issue.number}`,
        expectedIssueId: issue.id,
        activityPage: activity.nextPage,
      });
      if (current !== shared.generation || selectedGitHubIssue.value !== issue) return;
      const detail = result?.issues[0];
      const page = detail?.activity;
      if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
        throw new Error("GitHub could not verify the activity page for this issue.");
      }
      if (page.state === "unavailable") {
        issue.activity = page;
        return;
      }
      if (page.state === "partial" && page.nextPage === activity.nextPage && !page.events.length) {
        activityPageNeedsRetry.value = true;
        return;
      }
      const events = new Map(activity.events.map((event) => [event.id, event]));
      for (const event of page.events) collectGitHubIssueActivityEvent(events, conflictingIssueActivity, event);
      issue.activity = {
        ...page,
        events: [...events.values()],
        ...(conflictingIssueActivity.size && { state: "partial" as const }),
      };
    } catch (cause) {
      if (current === shared.generation && selectedGitHubIssue.value === issue) {
        activityPageNeedsRetry.value = true;
        rlog("warn", "[github-issue] could not load more activity", {
          message: userFacingMessage(cause, "unknown error"),
        });
      }
    } finally {
      if (loadingActivityIssue.value === issue) loadingActivityIssue.value = null;
    }
  }

  async function loadMoreGitHubIssueProjects(): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const projects = issue?.projects;
    const next = projects?.nextPage;
    if (!issue || !projects || !next || busy.value || loadingProjectsIssue.value === issue) return;
    const current = shared.generation;
    loadingProjectsIssue.value = issue;
    projectsPageNeedsRetry.value = false;
    try {
      const result = await readSelectedGitHubIssue({
        connectionId: issue.connectionId,
        query: `${issue.repository}#${issue.number}`,
        expectedIssueId: issue.id,
        projectPage: next,
      });
      if (current !== shared.generation || selectedGitHubIssue.value !== issue) return;
      const detail = result?.issues[0];
      const page = detail?.projects;
      if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
        throw new Error("GitHub could not verify the project page for this issue.");
      }
      if (page.state === "unavailable") {
        issue.projects = page;
        return;
      }
      if (
        page.state === "partial" &&
        !page.entries.length &&
        page.nextPage?.cursor === next.cursor &&
        page.nextPage.number === next.number
      ) {
        projectsPageNeedsRetry.value = true;
        return;
      }
      const entries = new Map(projects.entries.map((project) => [project.url, project]));
      for (const project of page.entries) entries.set(project.url, project);
      issue.projects = { ...page, entries: [...entries.values()] };
    } catch (cause) {
      if (current === shared.generation && selectedGitHubIssue.value === issue) {
        projectsPageNeedsRetry.value = true;
        rlog("warn", "[github-issue] could not load more projects", {
          message: userFacingMessage(cause, "unknown error"),
        });
      }
    } finally {
      if (loadingProjectsIssue.value === issue) loadingProjectsIssue.value = null;
    }
  }

  async function loadOlderGitHubIssueProjectActivity(): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const activity = issue?.projectActivity;
    const next = activity?.nextPage;
    if (!issue || !activity || !next || busy.value || loadingProjectActivityIssue.value === issue) return;
    const current = shared.generation;
    loadingProjectActivityIssue.value = issue;
    projectActivityPageNeedsRetry.value = false;
    try {
      const result = await readSelectedGitHubIssue({
        connectionId: issue.connectionId,
        query: `${issue.repository}#${issue.number}`,
        expectedIssueId: issue.id,
        projectActivityPage: next,
      });
      if (current !== shared.generation || selectedGitHubIssue.value !== issue) return;
      const detail = result?.issues[0];
      const page = detail?.projectActivity;
      if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
        throw new Error("GitHub could not verify project activity for this issue.");
      }
      if (page.state === "unavailable") {
        issue.projectActivity = page;
        return;
      }
      if (
        page.state === "partial" &&
        !page.events.length &&
        page.nextPage?.cursor === next.cursor &&
        page.nextPage.number === next.number
      ) {
        projectActivityPageNeedsRetry.value = true;
        return;
      }
      const events = new Map([...page.events, ...activity.events].map((event) => [event.id, event]));
      const incomplete = activity.incomplete || page.incomplete;
      issue.projectActivity = {
        ...page,
        ...(incomplete && { state: "partial", incomplete: true }),
        events: [...events.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
      };
    } catch (cause) {
      if (current === shared.generation && selectedGitHubIssue.value === issue) {
        projectActivityPageNeedsRetry.value = true;
        rlog("warn", "[github-issue] could not load older project activity", {
          message: userFacingMessage(cause, "unknown error"),
        });
      }
    } finally {
      if (loadingProjectActivityIssue.value === issue) loadingProjectActivityIssue.value = null;
    }
  }

  /** Starting development clones on this machine: desktop only, and only where the transport offers it. */
  const canStartGitHubDevelopment = computed(() =>
    Boolean(store.getApi()?.githubQuickFixCreate && !store.getApi()?.isRemote),
  );

  function startDevelopmentFromCreatedGitHubIssue(): void {
    const result = issueCreationResult.value;
    if (result?.state !== "created") return;
    issueCreation.value = null;
    store.openGitHubIssueDevelopment(result.issue);
    dismissSearch();
  }

  function startDevelopmentFromGitHubIssue(issue: GitHubIssue | null | undefined = selectedGitHubIssue.value): void {
    if (!issue) return;
    store.openGitHubIssueDevelopment(issue);
    dismissSearch();
  }

  async function toggleGitHubWorkspaceLink(): Promise<void> {
    const ref = githubLinkRef.value;
    const workspace = githubLinkWorkspace.value;
    const issue = selectedGitHubIssue.value;
    const api = store.getApi();
    if (!ref || !workspace || !issue || !api?.linkGitHubIssue || !api.unlinkGitHubIssue || githubLinkBusy.value) return;
    const origin = gitHubWorkItemOrigin(issue.url);
    if (!origin) return;
    const current = shared.generation;
    const unlink = linkedGitHubIssue.value;
    githubLinkBusy.value = true;
    githubLinkNotice.value = "";
    try {
      const payload = { workspaceId: workspace.id, ref };
      if (unlink) await api.unlinkGitHubIssue({ ...payload, origin });
      else await api.linkGitHubIssue(payload);
      if (current === shared.generation && githubLinkWorkspaceId.value === workspace.id) {
        githubLinkNotice.value = unlink ? "Issue unlinked." : "Issue linked.";
      }
    } catch (cause) {
      if (current === shared.generation && githubLinkWorkspaceId.value === workspace.id) {
        githubLinkNotice.value = readableGitHubFailure(userFacingMessage(cause, "Could not update the issue link."));
      }
    } finally {
      githubLinkBusy.value = false;
    }
  }

  async function loadGitHubIssueDetail(issue: GitHubIssue): Promise<void> {
    githubLinkNotice.value = "";
    githubLinkWorkspaceId.value = "";
    const selected = selectedGitHubIssue.value;
    if (!selected || !matchesGitHubIssue(selected, issue)) githubLinkOpen.value = false;
    const unverifiedEdit =
      issueStateNeedsRefresh.value && selected && matchesGitHubIssue(selected, issue) ? gitHubIssueEdits.value : null;
    if (!unverifiedEdit) issueEditDraft.value = null;
    const unverifiedComment =
      issueStateNeedsRefresh.value && selected && matchesGitHubIssue(selected, issue) ? issueCommentDraft.value : null;
    if (!unverifiedComment) issueCommentDraft.value = null;
    postedIssueComment.value = "";
    confirmIssueState.value = false;
    confirmIssueStatus.value = null;
    issueCloseReason.value = "completed";
    issueStateNotice.value = "";
    issueStateNeedsRefresh.value = false;
    const current = ++shared.generation;
    selectedGitHubIssue.value = issue;
    cancelGitHubIssueRead();
    busy.value = true;
    error.value = "";
    try {
      const result = await readSelectedGitHubIssue({
        connectionId: issue.connectionId,
        query: `${issue.repository}#${issue.number}`,
        expectedIssueId: issue.id,
        includeBody: true,
      });
      if (current !== shared.generation || !selectedGitHubIssue.value) return;
      const detail = result?.issues[0];
      if (!detail) throw new Error("This issue is no longer available.");
      if (!result.exact || !matchesGitHubIssue(detail, issue)) {
        throw new Error("GitHub returned details for a different issue. Search again to refresh the results.");
      }
      selectedGitHubIssue.value = detail;
      if (unverifiedComment) {
        issueStateNotice.value = "Review the discussion before posting your draft.";
      }
      if (unverifiedEdit) {
        issueEditDraft.value = gitHubIssueDraft(detail, unverifiedEdit);
        const matchesEdit =
          (!unverifiedEdit.title || unverifiedEdit.title.value === detail.title) &&
          (!unverifiedEdit.body || (!detail.bodyTruncated && unverifiedEdit.body.value === detail.body)) &&
          (!unverifiedEdit.labels ||
            (!detail.labelsTruncated && sameGitHubIssueNames(unverifiedEdit.labels.value, detail.labels))) &&
          (!unverifiedEdit.assignees ||
            (!detail.assigneesTruncated && sameGitHubIssueNames(unverifiedEdit.assignees.value, detail.assignees)));
        if (matchesEdit) issueEditDraft.value = null;
        issueStateNotice.value = matchesEdit
          ? "The current issue matches your edits."
          : "Review your edits against the current issue before saving again.";
      }
    } catch (cause) {
      if (current === shared.generation) {
        error.value = readableGitHubFailure(userFacingMessage(cause, "GitHub could not load the issue."));
        issueStateNeedsRefresh.value = Boolean(unverifiedEdit || unverifiedComment);
      }
    } finally {
      if (current === shared.generation) busy.value = false;
    }
  }

  return {
    githubLinkTargets,
    githubLinkWorkspace,
    linkedGitHubIssue,
    selectedGitHubAccount,
    loadingDiscussionIssue,
    discussionPageNeedsRetry,
    conflictingDiscussionComments,
    activityPageNeedsRetry,
    conflictingIssueActivity,
    projectsPageNeedsRetry,
    projectActivityPageNeedsRetry,
    loadingActivityIssue,
    loadingProjectsIssue,
    loadingProjectActivityIssue,
    canLinkGitHubIssue,
    githubInboxId,
    openSelectedGitHubIssueInInbox,
    openGitHubIssue,
    ensureJiraInbox,
    backToGitHubResults,
    matchesGitHubIssue,
    loadMoreGitHubIssueComments,
    loadMoreGitHubIssueActivity,
    loadMoreGitHubIssueProjects,
    loadOlderGitHubIssueProjectActivity,
    canStartGitHubDevelopment,
    startDevelopmentFromCreatedGitHubIssue,
    startDevelopmentFromGitHubIssue,
    toggleGitHubWorkspaceLink,
    loadGitHubIssueDetail,
  };
}
