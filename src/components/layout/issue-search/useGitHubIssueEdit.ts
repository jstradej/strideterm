import { computed, ref } from "vue";
import {
  sameGitHubIssueNames,
  type GitHubIssueUpdate,
  type GitHubIssueUpdateResult,
  type GitHubIssue,
  type GitHubIssueStatusOption,
  isGitHubDuplicateStatus,
} from "../../../../electron/shared/github-issue.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { isGitHubFailureText, readableGitHubFailure } from "../../../lib/github-failure.js";
import { rlog } from "../../../lib/renderer-log.js";
import { canRunRepositoryActions } from "../../../lib/repository-actions.js";
import { mayHaveBeenCreated } from "../../../lib/new-issue.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { IssueSearchShared } from "./issue-search-context.js";

const lostGitHubIssueChange = "The change may have reached GitHub. Refresh the issue and check it before trying again.";

export type IssueEdit = Pick<
  Extract<GitHubIssueUpdate, { action: "edit" }>,
  "action" | "title" | "body" | "labels" | "assignees"
>;
export interface GitHubIssueEditDeps extends Pick<
  ReturnType<typeof useIssueSearchState>,
  | "store"
  | "selectedGitHubIssue"
  | "busy"
  | "savingIssueState"
  | "issueStateNotice"
  | "closeIssueMoreMenu"
  | "results"
  | "notifications"
  | "issueCommentDraft"
  | "postedIssueComment"
  | "failIssueStateNotice"
> {
  shared: IssueSearchShared;
  matchesGitHubIssue: (detail: GitHubIssue, issue: GitHubIssue) => boolean;
}

export function useGitHubIssueEdit(ctx: GitHubIssueEditDeps) {
  const {
    shared,
    store,
    selectedGitHubIssue,
    busy,
    savingIssueState,
    issueStateNotice,
    closeIssueMoreMenu,
    matchesGitHubIssue,
    results,
    notifications,
    issueCommentDraft,
    postedIssueComment,
    failIssueStateNotice,
  } = ctx;

  const mobileGitHubIssueComments = computed(
    () =>
      store.isMobileSession() &&
      store.payload?.meta?.capabilities?.mobileGitHubIssueComments === true &&
      Boolean(store.getApi()?.commentGitHubIssue),
  );

  // The transport has the method on every remote client; the desktop answers only itself and a paired phone.
  const canEditIssues = computed(() => canRunRepositoryActions() && Boolean(store.getApi()?.updateGitHubIssue));

  function gitHubIssueDraft(issue: GitHubIssue, edits?: IssueEdit) {
    return {
      title: edits?.title?.value ?? issue.title,
      body: edits?.body?.value ?? issue.body ?? "",
      labels: (edits?.labels?.value ?? issue.labels ?? []).join("\n"),
      assignees: (edits?.assignees?.value ?? issue.assignees ?? []).join("\n"),
      // The id of the status shown in the Status field; "" when the issue has none the picker offers.
      statusId: issue.statusOptions?.find((option) => option.name === issue.status?.name)?.id ?? "",
    };
  }

  function gitHubIssueNameEdit(input: string, expected: string[] | undefined) {
    if (!expected || input === expected.join("\n")) return undefined;
    const names = new Map<string, string>();
    for (const line of input.split("\n")) {
      const name = line.trim();
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    const value = [...names.values()];
    return sameGitHubIssueNames(expected, value) ? undefined : { expected, value };
  }

  const issueEditDraft = ref<ReturnType<typeof gitHubIssueDraft> | null>(null);
  const canEditGitHubIssue = computed(() => {
    const permissions = selectedGitHubIssue.value?.permissions;
    return !permissions || permissions.edit || permissions.label || permissions.assign;
  });
  const gitHubIssueEdits = computed(() => {
    const draft = issueEditDraft.value;
    const issue = selectedGitHubIssue.value;
    if (!draft || !issue || !draft.title.trim()) return null;
    const title =
      issue.permissions?.edit !== false && draft.title.trim() !== issue.title
        ? { expected: issue.title, value: draft.title.trim() }
        : undefined;
    const body =
      issue.permissions?.edit !== false && issue.body !== undefined && !issue.bodyTruncated && draft.body !== issue.body
        ? { expected: issue.body ?? "", value: draft.body }
        : undefined;
    const labels = gitHubIssueNameEdit(
      draft.labels,
      issue.permissions?.label === false || issue.labelsTruncated ? undefined : issue.labels,
    );
    const assignees = gitHubIssueNameEdit(
      draft.assignees,
      issue.permissions?.assign === false || issue.assigneesTruncated ? undefined : issue.assignees,
    );
    return title || body || labels || assignees
      ? {
          action: "edit" as const,
          ...(title && { title }),
          ...(body && { body }),
          ...(labels && { labels }),
          ...(assignees && { assignees }),
        }
      : null;
  });
  /** The status the edit form's Status field changes to, or null when it is untouched. */
  const gitHubIssueStatusChange = computed(() => {
    const draft = issueEditDraft.value;
    if (!draft?.statusId || draft.statusId === gitHubIssueCurrentStatusId.value) return null;
    return gitHubIssueStatusOptions.value.find((option) => option.id === draft.statusId) ?? null;
  });
  const confirmIssueState = ref(false);
  // A closing status waits here for the user's confirmation, as Close does.
  const confirmIssueStatus = ref<GitHubIssueStatusOption | null>(null);
  const changingIssueStatus = ref(false);
  const issueCloseReason = ref<"completed" | "not_planned">("completed");
  const issueStateNeedsRefresh = ref(false);

  function startGitHubIssueEdit(): void {
    const issue = selectedGitHubIssue.value;
    if (issue && canEditGitHubIssue.value && !busy.value && !savingIssueState.value) {
      issueEditDraft.value = gitHubIssueDraft(issue);
      issueStateNotice.value = "";
    }
  }

  async function saveGitHubIssueEdit(): Promise<void> {
    const edit = gitHubIssueEdits.value;
    const status = gitHubIssueStatusChange.value;
    // The status follows the saved edit, so it is written against the issue's fresh updatedAt. A failed or conflicting
    // edit stays on screen for review and the status is not written. Save is the confirmation of a closing status.
    if (edit && !(await saveGitHubIssueUpdate(edit))) return;
    if (status) await changeSelectedGitHubIssueStatus(status);
  }

  async function changeSelectedGitHubIssueState(): Promise<void> {
    if (!selectedGitHubIssue.value || !confirmIssueState.value) return;
    await saveGitHubIssueUpdate(
      selectedGitHubIssue.value.state === "open"
        ? { action: "close", reason: issueCloseReason.value }
        : { action: "reopen" },
    );
  }

  /** The statuses the picker offers: only where the host has them, the viewer may set them and the transport can write. */
  const gitHubIssueStatusOptions = computed(() => {
    const issue = selectedGitHubIssue.value;
    if (!issue?.viewerCanSetStatus || !canEditIssues.value || !store.getApi()?.setGitHubIssueStatus) return [];
    // "Duplicate" needs the duplicate issue, which the picker cannot name: it stays on GitHub.
    return (issue.statusOptions ?? []).filter((option) => !isGitHubDuplicateStatus(option));
  });

  const gitHubIssueStatusSelectOptions = computed(() =>
    gitHubIssueStatusOptions.value.map((option) => ({ value: option.id, label: option.name })),
  );
  const gitHubIssueCurrentStatusId = computed(
    () =>
      gitHubIssueStatusOptions.value.find((option) => option.name === selectedGitHubIssue.value?.status?.name)?.id ??
      "",
  );

  async function chooseGitHubIssueStatusById(id: string): Promise<void> {
    const option = gitHubIssueStatusOptions.value.find((entry) => entry.id === id);
    if (option) await chooseGitHubIssueStatus(option);
  }

  async function chooseGitHubIssueStatus(option: GitHubIssueStatusOption): Promise<void> {
    closeIssueMoreMenu();
    if (busy.value || savingIssueState.value || option.name === selectedGitHubIssue.value?.status?.name) return;
    issueStateNotice.value = "";
    if (option.closes) {
      confirmIssueStatus.value = option;
      return;
    }
    await changeSelectedGitHubIssueStatus(option);
  }

  async function changeSelectedGitHubIssueStatus(option: GitHubIssueStatusOption): Promise<void> {
    const issue = selectedGitHubIssue.value;
    const api = store.getApi();
    if (!issue || !api?.setGitHubIssueStatus || busy.value || savingIssueState.value) return;
    const current = shared.generation;
    const label = `${issue.repository}#${issue.number}`;
    const title = `Could not change the status of ${label}`;
    confirmIssueStatus.value = null;
    issueStateNotice.value = "";
    savingIssueState.value = true;
    changingIssueStatus.value = true;
    // Whether this issue is still the one on screen; otherwise the outcome goes to a toast.
    const shownIssue = () => {
      const selected = selectedGitHubIssue.value;
      return current === shared.generation && selected && matchesGitHubIssue(selected, issue) ? selected : null;
    };
    try {
      const result = await api.setGitHubIssueStatus({
        connectionId: issue.connectionId,
        repository: issue.repository,
        number: issue.number,
        issueId: issue.id,
        ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
        expectedUpdatedAt: issue.updatedAt,
        statusId: option.id,
      });
      if (result.state === "uncertain" || result.state === "posted" || !matchesGitHubIssue(result.issue, issue)) {
        throw new GitHubIssueWriteUnverified();
      }
      const selected = shownIssue();
      if (result.state === "confirmed" || result.state === "conflict") {
        const { state, updatedAt, closeReason, closedAt, status } = result.issue;
        if (selected) {
          selectedGitHubIssue.value = { ...selected, state, updatedAt, closeReason, closedAt, status };
          if (state !== issue.state && issue.permissions) issueStateNeedsRefresh.value = true;
        }
        const row = results.value.find((entry) => entry.github && matchesGitHubIssue(entry.github, issue));
        if (row?.github) {
          row.status = state;
          row.updated = updatedAt;
          row.github = { ...row.github, state, updatedAt, status };
        }
      }
      if (result.state === "confirmed") {
        if (selected) {
          issueEditDraft.value = null;
          issueStateNotice.value = `Status changed to ${option.name}.`;
        } else notifications.pushEphemeralToast({ title: `Status changed to ${option.name}`, body: label });
      } else {
        // Returned as a result, not thrown; the error toast also writes it to strideterm.log.
        notifications.showError(
          title,
          result.state === "rejected"
            ? readableGitHubFailure(result.message)
            : "The issue changed on GitHub. Its current state is shown.",
        );
      }
    } catch (cause) {
      notifications.showError(
        title,
        mayHaveBeenCreated(cause)
          ? lostGitHubIssueChange
          : readableGitHubFailure(userFacingMessage(cause, "Refresh the issue to check its current state.")),
      );
      if (shownIssue()) issueStateNeedsRefresh.value = true;
    } finally {
      savingIssueState.value = false;
      changingIssueStatus.value = false;
    }
  }

  async function postGitHubIssueComment(): Promise<void> {
    const discussion = selectedGitHubIssue.value?.discussion;
    const body = issueCommentDraft.value?.trim();
    if (discussion && discussion.state !== "unavailable" && body) {
      await saveGitHubIssueUpdate({ action: "comment", body, expectedCommentCount: discussion.total });
    }
  }

  async function saveGitHubIssueUpdate(
    change:
      | IssueEdit
      | Pick<Extract<GitHubIssueUpdate, { action: "close" }>, "action" | "reason">
      | { action: "reopen" }
      | Pick<Extract<GitHubIssueUpdate, { action: "comment" }>, "action" | "body" | "expectedCommentCount">,
  ): Promise<boolean> {
    const issue = selectedGitHubIssue.value;
    const api = store.getApi();
    if (!issue || !api || busy.value || savingIssueState.value) return false;
    const request = {
      connectionId: issue.connectionId,
      repository: issue.repository,
      number: issue.number,
      issueId: issue.id,
      ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
      expectedUpdatedAt: issue.updatedAt,
      ...change,
    };
    const write =
      request.action === "comment" && mobileGitHubIssueComments.value
        ? () => api.commentGitHubIssue!(request)
        : canEditIssues.value
          ? () => api.updateGitHubIssue!(request)
          : undefined;
    if (!write) return false;
    const current = shared.generation;
    // Whether this issue is still the one on screen; otherwise the outcome goes to a toast.
    const shownIssue = () => {
      const selected = selectedGitHubIssue.value;
      return current === shared.generation && selected && matchesGitHubIssue(selected, issue) ? selected : null;
    };
    confirmIssueState.value = false;
    issueStateNotice.value = "";
    savingIssueState.value = true;
    let saved = false;
    try {
      const result = await write();
      const selected = shownIssue();
      if (!selected) {
        reportHiddenGitHubIssueWrite(issue, change.action, result);
        return false;
      }
      if (result.state === "posted" && change.action === "comment" && selected.discussion) {
        const discussion = selected.discussion;
        const comments = new Map(discussion.comments.map((comment) => [comment.id, comment]));
        comments.set(result.comment.id, result.comment);
        selected.discussion = {
          ...discussion,
          total: change.expectedCommentCount + 1,
          comments: [...comments.values()],
        };
        postedIssueComment.value = result.comment.url;
        issueCommentDraft.value = null;
        issueStateNotice.value = "Comment posted.";
        issueStateNeedsRefresh.value = true;
        return false;
      }
      if (result.state === "uncertain" || result.state === "posted" || !matchesGitHubIssue(result.issue, issue)) {
        throw new GitHubIssueWriteUnverified();
      }
      const {
        state,
        updatedAt,
        closeReason,
        closedAt,
        title,
        body,
        bodyTruncated,
        labels,
        assignees,
        labelsTruncated,
        assigneesTruncated,
      } = result.issue;
      selectedGitHubIssue.value = {
        ...selected,
        ...(result.issue.permissions && { permissions: result.issue.permissions }),
        state,
        updatedAt,
        closeReason,
        closedAt,
        title,
        ...(change.action === "edit" && {
          body,
          bodyTruncated,
          labels,
          assignees,
          labelsTruncated,
          assigneesTruncated,
        }),
      };
      if (change.action === "edit") {
        const row = results.value.find((entry) => entry.github && matchesGitHubIssue(entry.github, issue));
        if (row?.github) {
          row.summary = title;
          row.updated = updatedAt;
          row.github = { ...row.github, title, updatedAt };
        }
      }
      if (result.state === "confirmed") issueEditDraft.value = null;
      if (state !== issue.state && issue.permissions) issueStateNeedsRefresh.value = true;
      if (result.state === "conflict" && change.action === "edit" && issueEditDraft.value) {
        issueEditDraft.value = { ...gitHubIssueDraft(result.issue, change), statusId: issueEditDraft.value.statusId };
      }
      if (result.state === "conflict") {
        if (change.action === "comment") {
          issueStateNeedsRefresh.value = true;
          failIssueStateNotice("The issue changed on GitHub. Refresh and review the comments before posting.");
          return false;
        }
        failIssueStateNotice(
          change.action === "edit"
            ? "The issue changed on GitHub. Review the current issue and your edits before saving again."
            : "The issue changed on GitHub. Its current state is shown.",
        );
      } else if (result.state === "rejected") {
        // Returned as a result, not thrown: log it here so the failure reaches strideterm.log.
        logGitHubIssueWriteFailure(issue, change.action, "rejected");
        failIssueStateNotice(readableGitHubFailure(result.message));
      } else {
        saved = true;
        issueStateNotice.value =
          change.action === "edit" ? "Issue updated." : state === "closed" ? "Issue closed." : "Issue reopened.";
      }
    } catch (cause) {
      const unverified = cause instanceof GitHubIssueWriteUnverified;
      logGitHubIssueWriteFailure(issue, change.action, unverified ? "uncertain" : "failed", cause);
      const message = gitHubIssueWriteFailureMessage(change.action, cause);
      if (shownIssue()) {
        failIssueStateNotice(message);
        issueStateNeedsRefresh.value = true;
      } else {
        notifications.showError(gitHubIssueWriteFailureTitle(issue, change.action), message);
      }
    } finally {
      savingIssueState.value = false;
    }
    return saved;
  }

  /** The write result could not be confirmed (a returned result, not a rejected request). */
  class GitHubIssueWriteUnverified extends Error {
    constructor() {
      super("The issue update could not be verified. Refresh the issue before trying again.");
    }
  }

  // A lost response, not an answer from GitHub: the comment may or may not exist.
  const TRANSPORT_LOSS =
    /timed out|timeout|network|connection (?:was )?(?:lost|closed|reset)|fetch failed|ECONN|ETIMEDOUT/i;

  /**
   * What to tell the user about a failed issue write. "Check GitHub before posting again" is only for the one case
   * where the comment may exist (the outcome is unknown); every other failure says what actually went wrong.
   */
  function gitHubIssueWriteFailureMessage(action: GitHubIssueUpdate["action"], cause: unknown): string {
    const text = userFacingMessage(cause, "Refresh the issue to check its current state.");
    if (action !== "comment" && mayHaveBeenCreated(cause)) return lostGitHubIssueChange;
    const outcomeUnknown =
      cause instanceof GitHubIssueWriteUnverified || (!isGitHubFailureText(text) && TRANSPORT_LOSS.test(text));
    if (action === "comment") {
      return outcomeUnknown
        ? "The comment could not be verified. Check the discussion on GitHub before posting it again."
        : `Comment not posted: ${readableGitHubFailure(text)}`;
    }
    return readableGitHubFailure(text);
  }

  // Rejected and uncertain results are returned, not thrown, so nothing else logs them. No bodies.
  function logGitHubIssueWriteFailure(
    issue: GitHubIssue,
    action: GitHubIssueUpdate["action"],
    kind: "rejected" | "uncertain" | "failed",
    cause?: unknown,
  ): void {
    rlog("warn", "[github-issue] issue write did not succeed", {
      action,
      repository: issue.repository,
      number: issue.number,
      kind,
      ...(cause !== undefined && { message: userFacingMessage(cause, "unknown error") }),
    });
  }

  function gitHubIssueWriteFailureTitle(issue: GitHubIssue, action: GitHubIssueUpdate["action"]): string {
    const verb = { comment: "post the comment on", edit: "update", close: "close", reopen: "reopen" }[action];
    return `Could not ${verb} ${issue.repository}#${issue.number}`;
  }

  // The view moved on while the write was in flight (filters, provider or account changed). The outcome still
  // reaches the user: a success as a short toast, anything else as an error toast, which is also logged.
  function reportHiddenGitHubIssueWrite(
    issue: GitHubIssue,
    action: GitHubIssueUpdate["action"],
    result: GitHubIssueUpdateResult,
  ): void {
    const label = `${issue.repository}#${issue.number}`;
    const title = gitHubIssueWriteFailureTitle(issue, action);
    if (result.state === "posted" && action === "comment") {
      notifications.pushEphemeralToast({ title: "Comment posted", body: label });
    } else if (result.state === "confirmed" && action !== "comment" && matchesGitHubIssue(result.issue, issue)) {
      const done = action === "edit" ? "Issue updated" : action === "close" ? "Issue closed" : "Issue reopened";
      notifications.pushEphemeralToast({ title: done, body: label });
    } else if (result.state === "rejected") {
      notifications.showError(title, readableGitHubFailure(result.message));
    } else if (result.state === "conflict") {
      notifications.showError(
        title,
        "The issue changed on GitHub. Refresh it and review your change before trying again.",
      );
    } else {
      notifications.showError(title, "The issue update could not be verified. Refresh the issue before trying again.");
    }
  }

  return {
    mobileGitHubIssueComments,
    gitHubIssueDraft,
    canEditIssues,
    issueEditDraft,
    canEditGitHubIssue,
    gitHubIssueEdits,
    gitHubIssueStatusChange,
    confirmIssueState,
    confirmIssueStatus,
    changingIssueStatus,
    issueCloseReason,
    issueStateNeedsRefresh,
    startGitHubIssueEdit,
    saveGitHubIssueEdit,
    changeSelectedGitHubIssueState,
    gitHubIssueStatusOptions,
    gitHubIssueStatusSelectOptions,
    gitHubIssueCurrentStatusId,
    chooseGitHubIssueStatusById,
    chooseGitHubIssueStatus,
    changeSelectedGitHubIssueStatus,
    postGitHubIssueComment,
  };
}
