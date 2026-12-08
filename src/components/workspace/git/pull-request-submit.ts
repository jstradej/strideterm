/**
 * Shared PR/MR-creation submit logic for GitPullRequestTab's inline form and
 * GitBranchesTab's CreatePullRequestDialog — both call
 * gitUiStore.createPullRequest for the provider that owns the remote and then
 * read gitUi.lastResult the same way; this normalizes that into one
 * {ok, summary, url, pullRequestId} shape so success/failure reporting can't
 * drift between the two entry points.
 */
import { REVIEW_PROVIDERS, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";

export interface CreatePullRequestPayload {
  title: string;
  description: string;
  sourceBranch: string;
  targetBranch: string;
  connectionId: string;
  isDraft?: boolean;
  /** GitLab fork: the project the merge request targets. */
  targetProjectId?: string;
}

export interface PullRequestSubmitResult {
  ok: boolean;
  summary: string;
  url: string;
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
const NUMBER_SIGIL: Record<ReviewProviderId, string> = { "azure-devops": "#", github: "#", gitlab: "!" };

export async function submitPullRequest(
  gitUiStore: ProviderPullRequestStore,
  workspaceId: string,
  provider: ReviewProviderId,
  payload: CreatePullRequestPayload,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: gitUi prop is passed through untyped by both callers
  gitUi: Record<string, any>,
): Promise<PullRequestSubmitResult> {
  const info = REVIEW_PROVIDERS[provider];
  await gitUiStore.createPullRequest(workspaceId, provider, payload);
  const result = gitUi.lastResult;
  if (result?.ok) {
    const id = result.pullRequestId ?? result.pullRequestNumber ?? result.iid;
    return {
      ok: true,
      // eslint-disable-next-line security/detect-object-injection -- provider is a ReviewProviderId
      summary: `${info.prNounShort} ${NUMBER_SIGIL[provider]}${id ?? ""} created.`,
      url: result.url || "",
      pullRequestId: id,
    };
  }
  return { ok: false, summary: result?.summary || `Failed to create ${info.prNoun}.`, url: "" };
}
