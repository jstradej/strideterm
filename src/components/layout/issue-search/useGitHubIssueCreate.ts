import { computed, ref } from "vue";
import { type GitHubIssueCreateResult, type GitHubIssue } from "../../../../electron/shared/github-issue.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { issueTitleFromQuery, mayHaveBeenCreated } from "../../../lib/new-issue.js";
import { isPeerWindow } from "../../../window-backend.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { rlog } from "../../../lib/renderer-log.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { useGitHubIssueAttachments } from "./useGitHubIssueAttachments.js";
import type { useGitHubIssueFilters } from "./useGitHubIssueFilters.js";
import type { IssueSearchShared } from "./issue-search-context.js";

export interface GitHubIssueCreateDeps
  extends
    Pick<
      ReturnType<typeof useIssueSearchState>,
      | "githubConnections"
      | "githubAccountId"
      | "busy"
      | "error"
      | "issueCreationResult"
      | "issueCreationNotice"
      | "issueCreation"
      | "store"
      | "text"
      | "failIssueCreationNotice"
      | "notifications"
    >,
    Pick<
      ReturnType<typeof useGitHubIssueAttachments>,
      "createAttachments" | "createAttachmentsOpen" | "createdAttachmentTarget" | "uploadCreatedIssueAttachments"
    >,
    Pick<ReturnType<typeof useGitHubIssueFilters>, "githubRepositoryScope" | "gitHubWorkspaceRepo"> {
  shared: IssueSearchShared;
  loadGitHubIssueDetail: (issue: GitHubIssue) => Promise<void>;
}

export function useGitHubIssueCreate(ctx: GitHubIssueCreateDeps) {
  const {
    shared,
    githubConnections,
    githubAccountId,
    busy,
    error,
    issueCreationResult,
    issueCreationNotice,
    createAttachments,
    createAttachmentsOpen,
    createdAttachmentTarget,
    issueCreation,
    githubRepositoryScope,
    gitHubWorkspaceRepo,
    store,
    text,
    failIssueCreationNotice,
    notifications,
    uploadCreatedIssueAttachments,
    loadGitHubIssueDetail,
  } = ctx;

  const issueCreationNeedsReview = ref(false);
  const savingIssueCreation = ref(false);

  // Over a remote connection only a paired phone may create, and only when its desktop has the route.
  const canCreateGitHubIssue = computed(() => {
    const api = store.getApi();
    if (!api?.createGitHubIssue) return false;
    if (!api.isRemote && !isPeerWindow()) return true;
    return store.isMobileSession() && store.payload?.meta?.capabilities?.mobileGitHubIssueCreate === true;
  });

  function startGitHubIssueCreation(): void {
    const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
    if (!account || savingIssueCreation.value || !canCreateGitHubIssue.value) return;
    shared.generation++;
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    busy.value = false;
    error.value = "";
    issueCreationResult.value = null;
    issueCreationNotice.value = "";
    issueCreationNeedsReview.value = false;
    createAttachments.reset();
    createAttachmentsOpen.value = false;
    createdAttachmentTarget.value = null;
    issueCreation.value = {
      account: account.currentUserLogin || account.label || account.id,
      host: URL.parse(account.hostUrl || "https://github.com")?.host || account.hostUrl || "github.com",
      repository:
        githubRepositoryScope.value ||
        gitHubWorkspaceRepo.value ||
        (account.repositoryFilters?.length === 1 ? account.repositoryFilters[0] : ""),
      title: issueTitleFromQuery(text.value),
      body: "",
    };
  }

  function closeGitHubIssueCreation(): void {
    if (!savingIssueCreation.value) issueCreation.value = null;
  }

  async function submitGitHubIssueCreation(): Promise<void> {
    const draft = issueCreation.value;
    const api = store.getApi();
    if (
      !draft ||
      !api?.createGitHubIssue ||
      !canCreateGitHubIssue.value ||
      savingIssueCreation.value ||
      issueCreationNeedsReview.value ||
      issueCreationResult.value?.state === "created"
    )
      return;
    const repository = draft.repository.trim();
    const title = draft.title.trim();
    if (!/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository) || !title) {
      failIssueCreationNotice("Enter a repository as owner/repo and a title.");
      return;
    }
    const current = shared.generation;
    const connectionId = githubAccountId.value;
    savingIssueCreation.value = true;
    issueCreationNotice.value = "";
    try {
      const result = await api.createGitHubIssue({ connectionId, repository, title, body: draft.body });
      if (current !== shared.generation || issueCreation.value !== draft) {
        reportHiddenGitHubIssueCreation(repository, result);
        return;
      }
      if (
        result.state === "created" &&
        (result.issue.connectionId !== connectionId ||
          result.issue.repository.toLowerCase() !== repository.toLowerCase())
      ) {
        throw new Error("GitHub returned an issue from a different repository.");
      }
      issueCreationResult.value = result;
      issueCreationNeedsReview.value = result.state === "uncertain";
      if (result.state === "created") {
        issueCreationNotice.value = "Issue created.";
      } else {
        // Returned as a result, not thrown: log it here so the failure reaches strideterm.log.
        rlog("warn", "[github-issue] issue was not created", {
          action: "create",
          repository,
          kind: result.state,
        });
        failIssueCreationNotice(
          result.state === "rejected"
            ? result.message
            : "The result could not be verified. Check the repository before creating another issue.",
        );
      }
    } catch (cause) {
      if (current === shared.generation && issueCreation.value === draft) {
        issueCreationNeedsReview.value = true;
        rlog("warn", "[github-issue] issue creation failed", {
          action: "create",
          repository,
          message: userFacingMessage(cause, "unknown error"),
        });
        failIssueCreationNotice(failureText(cause, repository));
      } else {
        notifications.showError("Could not create the GitHub issue", failureText(cause, repository));
      }
    } finally {
      savingIssueCreation.value = false;
    }
    // The issue exists and its link is on screen; the files follow and report per file (never throws).
    const created = issueCreationResult.value;
    if (created?.state !== "created" || current !== shared.generation) return;
    const uploaded = createAttachments.toSend.value.length ? await uploadCreatedIssueAttachments(created.issue) : true;
    // The result screen stays while files upload or when any failed; otherwise open the issue and confirm with a toast.
    if (
      !uploaded ||
      current !== shared.generation ||
      issueCreation.value !== draft ||
      issueCreationResult.value !== created
    ) {
      return;
    }
    notifications.pushEphemeralToast({
      title: "Issue created",
      body: `${created.issue.repository}#${created.issue.number}`,
    });
    await viewCreatedGitHubIssue();
  }

  function failureText(cause: unknown, repository: string): string {
    const reason = readableGitHubFailure(userFacingMessage(cause, "Check GitHub before creating another issue."));
    return mayHaveBeenCreated(cause)
      ? `${reason} The issue may have been created. Check ${repository} on GitHub before creating another.`
      : reason;
  }

  // The view moved on while the create request was in flight. The outcome still reaches the user: a success as a
  // short toast, anything else as an error toast, which is also logged.
  function reportHiddenGitHubIssueCreation(repository: string, result: GitHubIssueCreateResult): void {
    if (result.state === "created") {
      notifications.pushEphemeralToast({
        title: "Issue created",
        body: `${result.issue.repository}#${result.issue.number}`,
      });
    } else {
      notifications.showError(
        "Could not create the GitHub issue",
        result.state === "rejected"
          ? result.message
          : `The result could not be verified. Check ${repository} on GitHub before creating another issue.`,
      );
    }
  }

  async function viewCreatedGitHubIssue(): Promise<void> {
    const result = issueCreationResult.value;
    if (result?.state !== "created") return;
    issueCreation.value = null;
    await loadGitHubIssueDetail(result.issue);
  }

  return {
    issueCreationNeedsReview,
    savingIssueCreation,
    canCreateGitHubIssue,
    startGitHubIssueCreation,
    closeGitHubIssueCreation,
    submitGitHubIssueCreation,
    viewCreatedGitHubIssue,
  };
}
