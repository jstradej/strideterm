/**
 * Shared PR/MR-creation submit logic for GitPullRequestTab's inline form and
 * GitBranchesTab's CreatePullRequestDialog — both call
 * gitUiStore.createPullRequest for the provider that owns the remote and then
 * read gitUi.lastResult the same way; this normalizes that into one
 * {ok, summary, url, pullRequestId} shape so success/failure reporting can't
 * drift between the two entry points.
 */
import { REVIEW_PROVIDERS, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";

import type { GitHubForkTarget } from "../../../../electron/shared/github-repository-remote.js";

export interface CreatePullRequestPayload {
  title: string;
  description: string;
  sourceBranch: string;
  targetBranch: string;
  connectionId: string;
  isDraft?: boolean;
  /** GitLab fork: the project the merge request targets. */
  targetProjectId?: string;
  /** GitHub only: the repository the pull request must be created in. */
  expectedGitHubRepositoryUrl?: string;
  githubForkTarget?: GitHubForkTarget;
  stackBaseConfirmation?: string;
}

export interface PullRequestSubmitResult {
  ok: boolean;
  summary: string;
  url: string;
  operationId?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: pass-through of the raw backend id
  pullRequestId?: any;
}

export interface ProviderPullRequestStore {
  createPullRequest: (
    workspaceId: string,
    provider: ReviewProviderId,
    payload: CreatePullRequestPayload,
  ) => Promise<unknown>;
}

/** How each provider writes the number of a change request (`#42`, GitLab `!42`). */
const NUMBER_SIGIL: Record<ReviewProviderId, string> = { "azure-devops": "#", github: "#", gitlab: "!", gitea: "#" };

export async function submitPullRequest(
  gitUiStore: ProviderPullRequestStore,
  workspaceId: string,
  provider: ReviewProviderId,
  payload: CreatePullRequestPayload,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: gitUi prop is passed through untyped by both callers
  gitUi: Record<string, any>,
): Promise<PullRequestSubmitResult> {
  const info = REVIEW_PROVIDERS[provider];
  const response = (await gitUiStore.createPullRequest(workspaceId, provider, payload)) as
    { result?: typeof gitUi.lastResult } | undefined;
  const result = response?.result ?? gitUi.lastResult;
  if (result?.ok) {
    const id = result.pullRequestId ?? result.pullRequestNumber ?? result.iid;
    return {
      ok: true,
      // eslint-disable-next-line security/detect-object-injection -- provider is a ReviewProviderId
      summary: `${info.prNounShort} ${NUMBER_SIGIL[provider]}${id ?? ""} created.${
        result.stackRegistration?.status === "pending"
          ? " Stack registration is pending. Reopen this PR in the inbox to retry."
          : result.stackRegistration?.status === "registered"
            ? ` Registered in stack #${result.stackRegistration.stackNumber}.`
            : result.stackRegistration?.status === "not-saved"
              ? " Stack registration could not be saved. Open the PR on GitHub."
              : ""
      }`,
      url: result.url || "",
      pullRequestId: id,
    };
  }
  return {
    ok: false,
    summary: result?.summary || `Failed to create ${info.prNoun}.`,
    url: typeof result?.url === "string" ? result.url : "",
    ...(typeof result?.operationId === "string" && { operationId: result.operationId }),
  };
}
